#!/usr/bin/env node
/**
 * TokenWise on supported OpenCode runtimes with a fake OpenChamber agent usage tool.
 *
 *   node e2e/opencode.js [--plugin <path>] [--verbose]
 *
 * Isolation guarantees:
 *   - Temporary HOME and every XDG directory, plus TMPDIR, live under one
 *     mkdtemp root that is removed in finally.
 *   - The child environment is built from an allowlist; no inherited API keys,
 *     tokens, OPENCODE_CONFIG, TOKENWISE_* or proxy variables are passed.
 *   - Every configured provider points at a loopback mock server started by
 *     this script. The mock only speaks Chat Completions on 127.0.0.1.
 *   - Models catalog network fetching is disabled; no real inference is used.
 *   - The server is a private `opencode serve` child killed as a process group.
 */
import http from 'node:http';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkOpenChamber, startAgentTool } from './openchamber.js';
import { skillID, tokenwiseSkills } from './discovery.js';
import { createRouter } from '../src/router.js';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const OPENCODE_BIN = process.env.OPENCODE_BIN || 'opencode';
const FAKE_CLAUDE_KEY = 'dummy-tokenwise-claude-key';
const FAKE_GO_KEY = 'dummy-tokenwise-go-key';
const CHILD_HEADER = 'You are a subagent spawned by another session.';
const DEFAULT_TIMEOUT_MS = 20_000;

const opts = parseArgs(process.argv.slice(2));
const results = [];
let tempRoot;
let activeCleanups = new Set();

function parseArgs(argv) {
  const parsed = { plugin: undefined, verbose: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--verbose') parsed.verbose = true;
    else if (arg === '--help' || arg === '-h') parsed.help = true;
    else if (arg === '--plugin') {
      const value = argv[i + 1];
      if (!value) throw new Error('--plugin requires a path');
      parsed.plugin = path.resolve(value);
      i += 1;
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  return parsed;
}

function log(...args) {
  process.stdout.write(`${args.join(' ')}\n`);
}

function debug(...args) {
  if (opts.verbose) process.stdout.write(`[debug] ${args.join(' ')}\n`);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`${message} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
  }
}

async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    log(`PASS ${name}`);
  } catch (error) {
    results.push({ name, ok: false, error: error?.stack || String(error) });
    log(`FAIL ${name}`);
    log(`  ${error?.message || String(error)}`);
  }
}

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, { timeoutMs = DEFAULT_TIMEOUT_MS, intervalMs = 100, message = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${message}${lastError ? `: ${lastError.message}` : ''}`);
}

async function readJsonFile(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

async function listFilesRecursive(directory) {
  if (!existsSync(directory)) return [];
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await listFilesRecursive(full));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

async function readJsonRecords(directory) {
  const files = await listFilesRecursive(directory);
  const records = [];
  for (const file of files.filter((name) => name.endsWith('.json'))) {
    try {
      records.push({ file, value: await readJsonFile(file) });
    } catch {
      // An incomplete or pruned state file is not part of this assertion.
    }
  }
  return records;
}

async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function isolatedEnv(homeRoot, extra = {}) {
  return {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: homeRoot,
    XDG_CONFIG_HOME: path.join(homeRoot, '.config'),
    XDG_DATA_HOME: path.join(homeRoot, '.local', 'share'),
    XDG_CACHE_HOME: path.join(homeRoot, '.cache'),
    XDG_STATE_HOME: path.join(homeRoot, '.local', 'state'),
    TMPDIR: path.join(homeRoot, 'tmp'),
    LANG: 'C.UTF-8',
    TZ: 'UTC',
    OPENCODE_DISABLE_FREE_MODELS: '1',
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_CLAUDE_CODE: '1',
    OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: '1',
    OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: '1',
    ...extra,
  };
}

function checkOpencodeVersion() {
  const home = path.join(tempRoot, 'home');
  const child = spawnSync(OPENCODE_BIN, ['--version'], {
    encoding: 'utf8',
    timeout: 15_000,
    cwd: tempRoot,
    env: isolatedEnv(home),
  });
  if (child.error) throw new Error(`Unable to run ${OPENCODE_BIN}: ${child.error.message}`);
  const version = (child.stdout || '').trim().split(/\s+/).pop()?.replace(/^v/, '');
  assert(child.status === 0 && /^(?:2\.5\.1|2\.6\.\d+)$/.test(version),
    `Expected OpenCode 2.5.1 or 2.6.x from ${OPENCODE_BIN}, got ${version || child.stderr}`);
  return version;
}

function fakeModel(name, { cost = { input: 0, output: 0 } } = {}) {
  return {
    name,
    limit: { context: 100_000, output: 4_096 },
    capabilities: { tools: true, input: ['text'], output: ['text'] },
    cost,
    variants: [
      { id: 'low', body: { tokenwise_variant: 'low' } },
      { id: 'high', body: { tokenwise_variant: 'high' } },
    ],
  };
}

function providerConfig(mockPort) {
  return {
    'claude-agent': {
      name: 'TokenWise e2e fake claude-agent',
      env: ['TOKENWISE_E2E_CLAUDE_KEY'],
      package: '@opencode/ai/providers/openai-compatible',
      settings: {
        baseURL: `http://127.0.0.1:${mockPort}/claude-agent/v1`,
        encoding: 'none',
      },
      models: {
        test: fakeModel('Claude Test', { cost: { input: 0.1, output: 0.2 } }),
        'test-alt': fakeModel('Claude Test Alt', { cost: { input: 0.1, output: 0.2 } }),
      },
    },
    'opencode-go': {
      name: 'TokenWise e2e fake opencode-go',
      env: ['TOKENWISE_E2E_GO_KEY'],
      package: '@opencode/ai/providers/openai-compatible',
      settings: {
        baseURL: `http://127.0.0.1:${mockPort}/opencode-go/v1`,
        encoding: 'none',
      },
      // The bundled catalog maps this override into the available
      // opencode-go/deepseek-v4.1-flash route; all catalog models inherit the
      // loopback baseURL above.
      models: {
        'deepseek-v4-pro': fakeModel('TokenWise e2e fake deepseek'),
      },
    },
  };
}

function assertLocalProviderConfig(config, mockPort) {
  for (const [providerID, provider] of Object.entries(config.providers ?? {})) {
    const baseURL = provider?.settings?.baseURL;
    assert(typeof baseURL === 'string', `Provider ${providerID} must have settings.baseURL`);
    const parsed = new URL(baseURL);
    assertEqual(parsed.protocol, 'http:', `Provider ${providerID} must use plain local http`);
    assertEqual(parsed.hostname, '127.0.0.1', `Provider ${providerID} must target loopback`);
    assertEqual(Number(parsed.port), mockPort, `Provider ${providerID} must target the mock port`);
  }
}

function collectStrings(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) collectStrings(item, out);
  }
  return out;
}

function messageContentText(message) {
  if (typeof message?.content === 'string') return message.content;
  if (Array.isArray(message?.content)) {
    return message.content
      .filter((part) => part?.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('');
  }
  return '';
}

function sseText(text, record) {
  const created = Math.floor(Date.now() / 1000);
  const model = record.model || 'unknown';
  return {
    sse: [
      {
        id: `chatcmpl-${record.seq}`,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
      },
      {
        id: `chatcmpl-${record.seq}`,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
      },
    ],
  };
}

function sseToolCall(toolCalls, record) {
  const created = Math.floor(Date.now() / 1000);
  const model = record.model || 'unknown';
  return {
    sse: [
      {
        id: `chatcmpl-${record.seq}`,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{
          index: 0,
          delta: {
            role: 'assistant',
            content: null,
            tool_calls: toolCalls.map((call, index) => ({
              index,
              id: call.id,
              type: 'function',
              function: { name: call.name, arguments: call.arguments },
            })),
          },
          finish_reason: null,
        }],
      },
      {
        id: `chatcmpl-${record.seq}`,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
      },
    ],
  };
}

function writeSse(res, chunks) {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'close',
  });
  for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  res.end('data: [DONE]\n\n');
}

async function startMock() {
  const requests = [];
  const faults = [];
  let remaining = {};
  const tool = await startAgentTool(({ providerId }) => usageData(providerId, remaining));
  activeCleanups.add(tool.close);
  let responder = null;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body;
    try {
      body = raw ? JSON.parse(raw) : undefined;
    } catch {
      body = undefined;
    }
    const requestPath = req.url || '/';
    const provider = requestPath.split('/')[1] || 'unknown';
    const kindHeaderName = Object.keys(req.headers).find((name) => name.startsWith('x-opencode-') && name.endsWith('-kind'));
    const systemText = body?.messages?.[0]?.content;
    const kindFromBody = typeof systemText === 'string' && /name conversations so the user can find them/.test(systemText)
      ? 'title'
      : 'primary';
    const record = {
      seq: requests.length + 1,
      at: Date.now(),
      method: req.method,
      path: requestPath,
      provider,
      kind: (kindHeaderName && req.headers[kindHeaderName]) || kindFromBody,
      model: body?.model ?? null,
      reasoningEffort: body?.reasoning_effort ?? null,
      variantMarker: body?.tokenwise_variant ?? body?.reasoning_effort ?? null,
      authorization: req.headers.authorization ?? null,
      messages: body?.messages ?? [],
      tools: (body?.tools ?? []).map((tool) => tool?.function?.name ?? tool?.name).filter(Boolean),
      body,
      status: null,
    };

    if (req.method === 'POST' && requestPath.endsWith('/chat/completions')) {
      const faultIndex = faults.findIndex((fault) => !fault.provider || fault.provider === provider);
      if (faultIndex !== -1) {
        const [fault] = faults.splice(faultIndex, 1);
        record.status = fault.status;
        requests.push(record);
        res.writeHead(fault.status, {
          'content-type': 'application/json',
          ...(fault.headers || {}),
        });
        res.end(JSON.stringify({ error: { message: 'mock rate limit', type: 'rate_limit_error' } }));
        return;
      }

      record.status = 200;
      requests.push(record);
      if (responder) {
        const scripted = await responder(record);
        if (scripted) {
          writeSse(res, scripted.sse);
          return;
        }
      }
      const variant = record.variantMarker || 'default';
      writeSse(res, sseText(`MOCK_OK:${provider}:${record.model || 'unknown'}:${variant}`, record).sse);
      return;
    }

    record.status = 404;
    requests.push(record);
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'mock only serves chat completions' } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  let closed = false;
  const handle = {
    port,
    requests,
    tool,
    setUsage(values) { remaining = values; },
    modelRequests: () => requests.filter((request) => request.method === 'POST' && request.path.endsWith('/chat/completions')),
    enqueueFault(fault) {
      faults.push(fault);
    },
    setResponder(fn) {
      responder = fn;
    },
    async close() {
      if (closed) return;
      closed = true;
      activeCleanups.delete(tool.close);
      await tool.close();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
  activeCleanups.add(handle.close);
  return handle;
}

async function writePluginModule(directory, moduleSource) {
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'server.js'), moduleSource, { mode: 0o600 });
  return directory;
}

async function makeObserverPlugin(rootDir, logPath) {
  const directory = path.join(rootDir, 'plugins', 'observer');
  return await writePluginModule(directory, `
import { appendFileSync } from "node:fs";
const log = (entry) => appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ t: Date.now(), id: "e2e-observer", ...entry }) + "\\n");
export default {
  id: "e2e-observer",
  async setup(ctx) {
    log({ hook: "setup" });
    await ctx.session.hook("prompt", (event) => {
      log({ hook: "prompt", sessionID: event.sessionID, text: event.prompt.text });
    });
    await ctx.session.hook("experimental.model.resolve", (event) => {
      log({ hook: "model.resolve", sessionID: event.sessionID, kind: event.kind, model: event.model });
    });
    await ctx.session.hook("model.request", (event) => {
      log({ hook: "model.request", sessionID: event.sessionID, kind: event.kind, model: event.model });
    });
    await ctx.session.hook("retry", (event) => {
      log({
        hook: "retry",
        sessionID: event.sessionID,
        attempt: event.attempt,
        status: event.error?.status,
        type: event.error?.type,
        model: event.model,
        decision: event.decision,
      });
    });
    log({ hook: "setup-done" });
    return () => log({ hook: "dispose" });
  },
};
`);
}

async function resolveTokenWisePluginLoadPath(workRoot) {
  if (opts.plugin) {
    assert(existsSync(opts.plugin), `--plugin path does not exist: ${opts.plugin}`);
    return opts.plugin;
  }
  const srcPlugin = path.join(REPO_ROOT, 'src', 'plugin.js');
  const packageJsonPath = path.join(REPO_ROOT, 'package.json');
  if (existsSync(packageJsonPath)) {
    try {
      const pkg = await readJsonFile(packageJsonPath);
      const target = typeof pkg.exports === 'string'
        ? pkg.exports
        : typeof pkg.exports?.['.'] === 'string'
          ? pkg.exports['.']
          : pkg.exports?.['.']?.import || pkg.exports?.['.']?.default;
      if (typeof target === 'string') {
        const entry = path.resolve(REPO_ROOT, target);
        if (existsSync(entry)) return REPO_ROOT;
      }
    } catch {
      // Fall through to the src/plugin.js wrapper below.
    }
  }
  if (!existsSync(srcPlugin)) {
    throw new Error(`TokenWise plugin is not ready: missing ${srcPlugin}`);
  }
  const wrapper = path.join(workRoot, 'tokenwise-plugin-wrapper');
  await mkdir(wrapper, { recursive: true });
  await writeFile(
    path.join(wrapper, 'server.js'),
    `export { default } from ${JSON.stringify(pathToFileURL(srcPlugin).href)};\n`,
    { mode: 0o600 },
  );
  return wrapper;
}

async function makeLoopbackSubscriptionPlugin(pluginLoadPath) {
  const packageFile = path.join(pluginLoadPath, 'package.json');
  const exports = existsSync(packageFile) ? (await readJsonFile(packageFile)).exports : undefined;
  const entry = typeof exports === 'string' ? exports : exports?.['.'] ?? 'server.js';
  return writePluginModule(path.join(tempRoot, 'plugins', 'loopback-subscriptions'), `
import tokenwise from ${JSON.stringify(pathToFileURL(path.resolve(pluginLoadPath, entry)).href)};
// OpenCode sends real HTTP requests to loopback. Only TokenWise's view of
// subscription metadata is simulated; the OpenCode hook, session and retry
// APIs here are real. The unwrapped plugin is tested separately below.
const definitions = {
  "claude-agent": { package: "aisdk:@opencode/claude-agent" },
  "opencode-go": { package: "@opencode/ai/providers/openai-compatible",
    settings: { baseURL: "https://opencode.ai/inference/go/openai/v1" } },
};
export default {
  id: tokenwise.id,
  setup(ctx) {
    const rewrite = async (domain, adapt) => {
      const listing = await ctx[domain].list();
      return { ...listing, data: listing.data.map(adapt) };
    };
    return tokenwise.setup({
      ...ctx,
      provider: { list: () => rewrite("provider", provider => definitions[provider.id]
        ? { ...provider, ...definitions[provider.id], settings: definitions[provider.id].settings } : provider) },
      model: { list: () => rewrite("model", model => definitions[model.providerID]
        ? { ...model, package: definitions[model.providerID].package, settings: undefined } : model) },
      integration: { list: async () => ({ data: [
        { id: "claude-agent", connections: [{ type: "credential", method: "external" }] },
        { id: "opencode-go", connections: [{ type: "credential", method: "key" }] },
      ] }) },
    });
  },
};
`);
}

async function startOpencodeServer({ name, mock, plugins, tokenwiseConfigPath }) {
  const serverRoot = path.join(tempRoot, 'servers', name);
  const projectDir = path.join(serverRoot, 'project');
  const homeRoot = path.join(serverRoot, 'home');
  await mkdir(projectDir, { recursive: true });
  await mkdir(path.join(homeRoot, 'tmp'), { recursive: true });

  const config = {
    $schema: 'https://opencode.ai/config.json',
    model: 'claude-agent/test',
    autoupdate: false,
    plugins,
    providers: providerConfig(mock.port),
  };
  assertLocalProviderConfig(config, mock.port);
  await writeFile(path.join(projectDir, 'opencode.json'), JSON.stringify(config, null, 2), { mode: 0o600 });

  const env = isolatedEnv(homeRoot, {
    ...mock.tool.env,
    TOKENWISE_E2E_CLAUDE_KEY: FAKE_CLAUDE_KEY,
    TOKENWISE_E2E_GO_KEY: FAKE_GO_KEY,
    ...(tokenwiseConfigPath ? { TOKENWISE_CONFIG: tokenwiseConfigPath } : {}),
  });
  const port = await freePort();
  const child = spawn(
    OPENCODE_BIN,
    ['serve', '--hostname', '127.0.0.1', '--port', String(port)],
    {
      cwd: projectDir,
      env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let stdout = '';
  let stderr = '';
  let password;
  let baseURL = `http://127.0.0.1:${port}`;
  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString();
    const passwordMatch = stdout.match(/server password (\S+)/);
    if (passwordMatch) password = passwordMatch[1];
    const urlMatch = stdout.match(/server listening on (http:\/\/\S+)/);
    if (urlMatch) baseURL = urlMatch[1];
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  let exited = false;
  child.once('exit', () => {
    exited = true;
  });

  const auth = () => ({
    authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`,
    'content-type': 'application/json',
  });

  try {
    await waitFor(() => {
      if (exited) {
        throw new Error(`OpenCode server ${name} failed to start (exit=${exited}, code=${child.exitCode}).\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`);
      }
      return password && /server listening on http:\/\//.test(stdout);
    }, { timeoutMs: 20_000, message: `OpenCode server ${name} readiness` });
  } catch (error) {
    if (!exited) await stopProcess(child);
    throw error;
  }

  async function api(method, endpoint, body, timeoutMs = 30_000) {
    const response = await fetch(`${baseURL}${endpoint}`, {
      method,
      headers: auth(),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let json;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    return { status: response.status, text, json };
  }

  const logPath = path.join(env.HOME, '.local', 'share', 'opencode', 'log', 'opencode.log');
  const handle = {
    name,
    projectDir,
    env,
    logPath,
    api,
    async readServerLog() {
      try {
        return await readFile(logPath, 'utf8');
      } catch {
        return '';
      }
    },
    async createSession({ title, model = { providerID: 'claude-agent', id: 'test', variant: 'low' }, parentID, metadata, permissions } = {}) {
      const body = {
        title: title || `${name} session`,
        model,
        metadata,
        permissions,
        location: { directory: projectDir },
      };
      if (parentID) {
        body.parentID = parentID;
        delete body.location;
      }
      const response = await api('POST', '/api/session', body);
      assertEqual(response.status, 200, `create session failed: ${response.text.slice(0, 300)}`);
      return response.json.data;
    },
    async prompt(sessionID, text, metadata) {
      return await api('POST', `/api/session/${sessionID}/prompt`, { text, metadata });
    },
    async wait(sessionID) {
      const response = await api('POST', `/api/experimental/session/${sessionID}/wait`, undefined, 60_000);
      assertEqual(response.status, 204, `wait failed: ${response.status} ${response.text.slice(0, 200)}`);
    },
    async context(sessionID) {
      const response = await api('GET', `/api/session/${sessionID}/context`);
      assertEqual(response.status, 200, `context failed: ${response.status} ${response.text.slice(0, 200)}`);
      return response.json.data;
    },
    async sessions(parentID) {
      const query = parentID
        ? `?parentID=${encodeURIComponent(parentID)}&limit=100`
        : '?limit=100';
      const response = await api('GET', `/api/session${query}`);
      assertEqual(response.status, 200, `session list failed: ${response.status} ${response.text.slice(0, 200)}`);
      return response.json.data;
    },
    async sessionInfo(sessionID) {
      const response = await api('GET', `/api/session/${sessionID}`);
      assertEqual(response.status, 200, `session get failed: ${response.status} ${response.text.slice(0, 200)}`);
      return response.json.data;
    },
    async switchModel(sessionID, model) {
      const response = await api('POST', `/api/session/${sessionID}/model`, { model });
      assertEqual(response.status, 204, `switchModel failed: ${response.status} ${response.text.slice(0, 300)}`);
    },
    async stop() {
      await stopProcess(child);
      activeCleanups.delete(handle.stop);
    },
  };
  activeCleanups.add(handle.stop);
  return handle;
}

async function stopProcess(child) {
  if (!child || child.exitCode !== null) return;
  const signal = (sig) => {
    try {
      if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, sig);
      else child.kill(sig);
    } catch {
      // Process already gone.
    }
  };
  await new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      resolve();
    };
    child.once('exit', done);
    signal('SIGTERM');
    const killTimer = setTimeout(() => {
      if (child.exitCode === null) signal('SIGKILL');
      setTimeout(done, 500);
    }, 5_000);
  });
}

async function waitForObserverHook(observerLogPath, predicate, message, timeoutMs = 10_000) {
  return await waitFor(async () => {
    const entries = await readLogEntries(observerLogPath);
    return entries.find(predicate);
  }, { timeoutMs, message });
}

async function readLogEntries(logPath) {
  try {
    const content = await readFile(logPath, 'utf8');
    return content.split('\n').filter(Boolean).map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return { raw: line };
      }
    });
  } catch {
    return [];
  }
}

function usageData(only, remaining) {
  const now = Date.now();
  const perProvider = {
    claude: remaining.claude ?? 80,
    'opencode-go': remaining['opencode-go'] ?? 80,
  };
  const providers = Object.entries(perProvider).map(([providerId, remainingPercent]) => ({
    providerId,
    ok: true,
    configured: true,
    fetchedAt: now,
    usage: {
      windows: {
        '5h': {
          remainingPercent,
          resetAt: now + 3_600_000,
          windowSeconds: 18_000,
        },
      },
    },
  }));
  // An unreadable third meter keeps full reads uncached, so the next prompt
  // sees quota changes immediately. Exact dispatch checks can still reuse quota.
  providers.push({ providerId: 'codex', ok: false, configured: true, fetchedAt: now });
  return { providers: providers.filter(record => !only || record.providerId === only) };
}

async function writeTokenWiseFiles(rootDir, { config }) {
  const configDir = path.join(rootDir, 'tokenwise');
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  const stateDir = path.join(configDir, 'state');
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await chmod(stateDir, 0o700);
  const configFile = path.join(configDir, 'config.json');
  await writeFile(configFile, JSON.stringify({
    stateDir,
    ...config,
  }, null, 2), { mode: 0o600 });
  await chmod(configFile, 0o600);
  return { configFile, stateDir };
}

function userMessages(context) {
  return context.filter((message) => message.type === 'user');
}

function assistantMessages(context) {
  return context.filter((message) => message.type === 'assistant');
}

function messageText(message) {
  return (message.content || [])
    .filter((part) => part?.type === 'text')
    .map((part) => part.text)
    .join('');
}

function lastAssistant(context) {
  const messages = assistantMessages(context);
  return messages[messages.length - 1];
}

function modelSwitchedEntries(context) {
  return context.filter((message) => message.type === 'model-switched');
}

function modelMatches(left, right) {
  return left?.providerID === right?.providerID
    && left?.id === right?.id
    && (left?.variant ?? 'default') === (right?.variant ?? 'default');
}

function assertRequestMatchesModel(request, model, label) {
  assertEqual(request.provider, model.providerID, `${label}: request provider must match selected model`);
  assertEqual(request.model, model.id, `${label}: wire model must match selected model`);
  if (model.variant) {
    assertEqual(
      request.variantMarker,
      model.variant,
      `${label}: wire variant marker must match selected variant ${model.variant}`,
    );
  }
}

async function waitForObservation(stateDir, predicate, message, timeoutMs = 8_000) {
  return await waitFor(async () => {
    const records = await readJsonRecords(path.join(stateDir, 'observations'));
    return records.map(({ value }) => value).find(predicate);
  }, { timeoutMs, message });
}

async function assertSuccessfulObservation(stateDir, model, label) {
  const observation = await waitForObservation(
    stateDir,
    (entry) => entry?.ok === true
      && entry.providerID === model.providerID
      && entry.id === model.id
      && (entry.variant ?? null) === (model.variant ?? null),
    `successful observation for ${label} (${model.providerID}/${model.id}/${model.variant ?? 'default'})`,
  );
  assert(Number.isFinite(observation.latencyMs) && observation.latencyMs >= 0, `${label}: successful observation must include non-negative latencyMs`);
  return observation;
}

async function runActual() {
  log('Mode: actual TokenWise plugin');
  const pluginLoadPath = await resolveTokenWisePluginLoadPath(path.join(tempRoot, 'actual'));
  log(`Plugin load path: ${pluginLoadPath}`);
  const mock = await startMock();
  const observerLogPath = path.join(tempRoot, 'actual', 'observer.jsonl');
  const observerDir = await makeObserverPlugin(path.join(tempRoot, 'actual'), observerLogPath);
  const fixturePlugin = await makeLoopbackSubscriptionPlugin(pluginLoadPath);
  const tw = await writeTokenWiseFiles(path.join(tempRoot, 'actual'), {
    config: { policy: { subscriptions: ['opencode-go', 'claude-agent'] } },
  });
  const server = await startOpencodeServer({
    name: 'actual',
    mock,
    plugins: [fixturePlugin, observerDir],
    tokenwiseConfigPath: tw.configFile,
  });

  try {
    const initialModel = { providerID: 'claude-agent', id: 'test', variant: 'low' };
    let activeSession;
    let chosenModel;

    await test('GET /api/skill lists exactly one managed TokenWise skill without querying quota', async () => {
      const before = mock.tool.requests.length;
      await waitFor(async () => (await server.api('GET', '/api/plugin')).json?.data?.length > 0,
        { message: 'location plugin activation' });
      const response = await server.api('GET', '/api/skill');
      assertEqual(response.status, 200, 'skill discovery must succeed');
      const found = tokenwiseSkills(response.json.data);
      assertEqual(found.length, 1, 'skill discovery must return one managed skill');
      assertEqual(found[0].path, `skill://${skillID}/SKILL.md`, 'skill location must be virtual');
      assert(found[0].description.includes('diagnose subscription quota or failover'), 'skill discovery must include the trigger');
      assert(found[0].content.startsWith('# Operate TokenWise in OpenChamber\n'), 'skill discovery must include the Markdown body');
      assertEqual(mock.tool.requests.length, before, 'listing skills must not query quota');
    });

    await test('the unwrapped plugin blocks configured providers impersonating subscriptions', async () => {
      const state = await writeTokenWiseFiles(path.join(tempRoot, 'untrusted'), {
        config: { policy: { subscriptions: ['opencode-go', 'claude-agent'] } },
      });
      const unsafe = await startOpencodeServer({
        name: 'untrusted-catalog', mock, plugins: [pluginLoadPath], tokenwiseConfigPath: state.configFile,
      });
      try {
        const session = await unsafe.createSession({ model: initialModel });
        const before = mock.modelRequests().length;
        const reply = await unsafe.prompt(session.id, 'tokenwise: inspect');
        assert(reply.status >= 400, `untrusted route was not rejected: ${reply.text}`);
        const [rejection] = await readJsonRecords(path.join(state.stateDir, 'decisions'));
        assertEqual(rejection?.value?.status, 'blocked', 'the saved explanation must verify a routing rejection');
        assertEqual(mock.modelRequests().length, before, 'untrusted route must send no local requests');
      } finally {
        await unsafe.stop();
      }
    });

    await test('no activation by default: unprefixed prompt stays on selected model without TokenWise state', async () => {
      const usageReads = mock.tool.requests.length;
      const session = await server.createSession({ title: 'actual-plain', model: initialModel });
      const before = mock.modelRequests().length;
      const response = await server.prompt(session.id, 'plain hello');
      assertEqual(response.status, 200, `unprefixed prompt failed: ${response.status} ${response.text.slice(0, 300)}`);
      await server.wait(session.id);
      const requests = mock.modelRequests().slice(before);
      assertEqual(requests.length, 1, 'plain prompt must make exactly one local request');
      assertRequestMatchesModel(requests[0], initialModel, 'plain prompt');
      const context = await server.context(session.id);
      assertEqual(userMessages(context)[0]?.text, 'plain hello', 'plain prompt text must be unchanged');
      assert(modelMatches(lastAssistant(context).model, initialModel), 'plain prompt must keep selected model');
      assertEqual(modelSwitchedEntries(context).length, 0, 'plain prompt must not switch models');
      const decisions = await readJsonRecords(path.join(tw.stateDir, 'decisions'));
      assertEqual(decisions.length, 0, 'plain prompt must not write TokenWise decisions');
      assertEqual(mock.tool.requests.length, usageReads, 'plain prompt must not read quota');
      const observerEntry = await waitForObserverHook(observerLogPath, (entry) => entry.hook === 'prompt' && entry.sessionID === session.id, 'observer prompt log for plain prompt');
      assertEqual(observerEntry.text, 'plain hello', 'observer after TokenWise must see unchanged plain prompt');
    });

    await test('tokenwise: prompt activates routing, strips prefix and switches provider+variant via session model', async () => {
      const session = await server.createSession({ title: 'actual-active', model: initialModel });
      activeSession = session;
      const before = mock.modelRequests().length;
      const response = await server.prompt(session.id, 'tokenwise: architect a multi-step migration plan');
      assertEqual(response.status, 200, `tokenwise prompt failed: ${response.status} ${response.text.slice(0, 300)}`);
      await server.wait(session.id);
      const requests = mock.modelRequests().slice(before);
      assertEqual(requests.length, 1, 'tokenwise prompt must make exactly one local request');
      assertEqual(requests[0].status, 200, 'tokenwise local request must succeed');
      const afterInfo = await server.sessionInfo(session.id);
      chosenModel = afterInfo.model;
      assert(modelMatches(chosenModel, { providerID: 'opencode-go', id: 'deepseek-v4.1-flash', variant: 'max' }), `complex routing must select opencode-go/deepseek-v4.1-flash#max (got ${JSON.stringify(chosenModel)})`);
      assertRequestMatchesModel(requests[0], chosenModel, 'routed request');
      assertEqual(requests[0].authorization, `Bearer ${FAKE_GO_KEY}`, 'routed opencode-go request must use only the dummy local key');
      const context = await server.context(session.id);
      assertEqual(userMessages(context)[0]?.text, 'architect a multi-step migration plan', 'prompt hook must strip tokenwise: directive from persisted prompt');
      assert(modelSwitchedEntries(context).some((entry) => modelMatches(entry.model, chosenModel)), 'session must record model-switched to routed model');
      const assistant = lastAssistant(context);
      assert(modelMatches(assistant.model, chosenModel), 'assistant must use routed model');
      assert(messageText(assistant).includes('MOCK_OK:opencode-go:deepseek-v4.1-flash:max'), 'assistant must contain local mock reply from routed provider');
      const decisions = await readJsonRecords(path.join(tw.stateDir, 'decisions'));
      assertEqual(decisions.filter(({ value }) => value?.model?.providerID === chosenModel.providerID).length, 1, 'dispatch recheck must keep the original automatic explanation');
      assert(!decisions.some(({ value }) => value.reasons?.some(reason => /explicit override/.test(reason))), 'automatic routing must not be recorded as a pin');
      assert(decisions.some(({ value }) => value?.model?.providerID === chosenModel.providerID && value?.model?.id === chosenModel.id), 'decision record must contain routed model');
      const observerEntry = await waitForObserverHook(observerLogPath, (entry) => entry.hook === 'prompt' && entry.sessionID === session.id, 'observer prompt log for active prompt');
      assertEqual(observerEntry.text, 'architect a multi-step migration plan', 'observer registered after TokenWise must see stripped, processed prompt');
      await assertSuccessfulObservation(tw.stateDir, chosenModel, 'routed lead prompt');
    });

    await test('native skill tool loads guidance on demand and honors a session denial without changing routing', async () => {
      const guides = 'Loading this skill does not opt';
      for (const effect of ['allow', 'deny']) {
        const session = await server.createSession({
          title: `TokenWise skill permission ${effect}`,
          model: initialModel,
          permissions: [{ action: 'skill', resource: skillID, effect }],
        });
        const start = mock.modelRequests().length;
        const quotaStart = mock.tool.requests.length;
        let called = false;
        mock.setResponder(record => {
          if (record.kind !== 'primary' || called) return null;
          called = true;
          assert(record.tools.includes('skill'), 'the model must receive the native skill tool');
          return sseToolCall([{ id: `skill-${effect}`, name: 'skill', arguments: JSON.stringify({ id: skillID }) }], record);
        });
        try {
          const text = 'Why did TokenWise choose Flash?';
          const response = await server.prompt(session.id, effect === 'deny' ? `tokenwise: ${text}` : text);
          assertEqual(response.status, 200, `skill prompt failed: ${response.text}`);
          await server.wait(session.id);
          const requests = mock.modelRequests().slice(start).filter(request => request.kind === 'primary');
          assertEqual(requests.length, 2, 'the model must see a skill result in a follow-up request');
          const toolResult = collectStrings(requests[1].messages.filter(message => message.role === 'tool')).join('\n');
          if (effect === 'allow') {
            assert(toolResult.includes(guides), 'the native tool must actually load the bundled body');
            assertEqual(mock.tool.requests.length, quotaStart, 'loading in an ordinary session must not opt in');
            for (const request of requests) assertRequestMatchesModel(request, initialModel, 'ordinary skill invocation');
          } else {
            assert(!toolResult.includes(guides), 'permission denial must withhold the skill body');
            assert(/denied|blocked|permission|rejected/i.test(toolResult), `expected a permission rejection: ${toolResult}`);
            const routed = (await server.sessionInfo(session.id)).model;
            for (const request of requests) assertRequestMatchesModel(request, routed, 'routed skill denial');
            const decision = await createRouter({ stateDir: tw.stateDir }).explain(session.id);
            assertEqual(decision?.status, 'route',
              'denying the skill must not stop routing an opted-in prompt');
          }
        } finally {
          mock.setResponder(null);
        }
      }
    });

    await test('OpenChamber lead and managed operator child keep their native role and default effort', async () => {
      const lead = await server.createSession({
        model: initialModel, metadata: { openchamber: { lead: { at: Date.now() } } },
      });
      const leadResponse = await server.prompt(lead.id, 'tokenwise: coordinate rollout');
      assertEqual(leadResponse.status, 200, `lead prompt failed: ${leadResponse.text}`);
      await server.wait(lead.id);

      const defaultModel = { providerID: initialModel.providerID, id: initialModel.id };
      const child = await server.createSession({
        model: defaultModel, metadata: { openchamber: { kind: 'operator-child', parentID: lead.id } },
      });
      const before = mock.modelRequests().length;
      const childResponse = await server.prompt(child.id, 'Review findings', { openchamber: { promptedBy: { sessionID: lead.id } } });
      assertEqual(childResponse.status, 200, `operator child prompt failed: ${childResponse.text}`);
      await server.wait(child.id);
      const requests = mock.modelRequests().slice(before);
      assertEqual(requests.length, 1, 'operator child must send only one request, with no auxiliary title inference');
      assertRequestMatchesModel(requests[0], defaultModel, 'operator child pinned model');
      assertEqual(requests[0].variantMarker, null, 'operator child must retain the default effort');
      assert(modelMatches((await server.sessionInfo(child.id)).model, defaultModel), 'selected model and default effort must remain intact');
    });

    await test('tokenwise: pin switches provider and variant explicitly via session.switchModel', async () => {
      assert(activeSession && chosenModel, 'active routing test must complete first');
      const targetVariant = chosenModel.variant === 'low' ? 'high' : 'low';
      const pinned = { providerID: 'claude-agent', id: 'test', variant: targetVariant };
      const before = mock.modelRequests().length;
      const response = await server.prompt(activeSession.id, `tokenwise: pin claude-agent/test#${targetVariant} -- pinned task`);
      assertEqual(response.status, 200, `pinned prompt failed: ${response.status} ${response.text.slice(0, 300)}`);
      await server.wait(activeSession.id);
      const requests = mock.modelRequests().slice(before);
      assertEqual(requests.length, 1, 'pinned prompt must make exactly one local request');
      assertRequestMatchesModel(requests[0], pinned, 'pinned request');
      assert(requests[0].provider === 'claude-agent' && pinned.variant !== chosenModel.variant, 'pin must switch provider and variant');
      const info = await server.sessionInfo(activeSession.id);
      assert(modelMatches(info.model, pinned), 'session model must be pinned target');
      const context = await server.context(activeSession.id);
      const lastSwitch = modelSwitchedEntries(context).at(-1);
      assert(lastSwitch && modelMatches(lastSwitch.model, pinned), 'session must record model-switched to pinned provider/variant');
      const assistant = lastAssistant(context);
      assert(modelMatches(assistant.model, pinned), 'pinned assistant must use pinned model');
      assert(messageText(assistant).includes(`MOCK_OK:claude-agent:test:${targetVariant}`), 'pinned assistant must receive marker from pinned variant');
      assertEqual(userMessages(context).at(-1)?.text, 'pinned task', 'pin directive must be stripped from persisted prompt');
      const observerEntry = await waitForObserverHook(observerLogPath, (entry) => entry.hook === 'prompt' && entry.sessionID === activeSession.id && entry.text === 'pinned task', 'observer to see stripped pinned prompt');
      assertEqual(observerEntry.text, 'pinned task', 'observer after TokenWise must see pin directive stripped');
      await assertSuccessfulObservation(tw.stateDir, pinned, 'pinned prompt');
    });

    await test('follow-up prompt on managed session reroutes across providers as quota changes and back', async () => {
      mock.setUsage({ claude: 80, 'opencode-go': 80 });
      const session = await server.createSession({ title: 'actual-quota-followup', model: initialModel });
      const expectedOpenCode = { providerID: 'opencode-go', id: 'deepseek-v4.1-flash', variant: 'max' };
      const expectedClaude = { providerID: 'claude-agent', id: 'test', variant: 'high' };

      const runTurn = async (prompt, expected, label) => {
        const before = mock.modelRequests().length;
        const response = await server.prompt(session.id, prompt);
        assertEqual(response.status, 200, `${label}: prompt failed: ${response.status} ${response.text.slice(0, 300)}`);
        await server.wait(session.id);
        const requests = mock.modelRequests().slice(before);
        assertEqual(requests.length, 1, `${label}: expected exactly one local model request`);
        const info = await server.sessionInfo(session.id);
        assert(modelMatches(info.model, expected), `${label}: session must select ${JSON.stringify(expected)} (got ${JSON.stringify(info.model)})`);
        assertRequestMatchesModel(requests[0], expected, label);
        const context = await server.context(session.id);
        assertEqual(userMessages(context).at(-1)?.text, prompt.replace(/^tokenwise:\s*/, ''), `${label}: persisted prompt must be stripped`);
        const lastSwitch = modelSwitchedEntries(context).at(-1);
        assert(lastSwitch && modelMatches(lastSwitch.model, expected), `${label}: context must record model-switched to routed model`);
        const assistant = lastAssistant(context);
        assert(modelMatches(assistant.model, expected), `${label}: assistant must use routed model`);
        assert(messageText(assistant).includes(`MOCK_OK:${expected.providerID}:${expected.id}:${expected.variant}`), `${label}: assistant must receive routed mock reply`);
        await assertSuccessfulObservation(tw.stateDir, expected, label);
      };

      await runTurn('tokenwise: architect migration baseline', expectedOpenCode, 'baseline');
      mock.setUsage({ claude: 99, 'opencode-go': 15 });
      await runTurn('tokenwise: architect migration followup', expectedClaude, 'quota moves away from opencode-go');
      mock.setUsage({ claude: 15, 'opencode-go': 99 });
      await runTurn('tokenwise: architect migration return', expectedOpenCode, 'quota returns to opencode-go');
    });

    await test('native subagent tool call: lead tool call opts unprefixed child prompt in, routes child to different model/variant and completes', async () => {
      mock.setUsage({ claude: 80, 'opencode-go': 80 });
      const parent = await server.createSession({ title: 'actual-subagent-parent', model: initialModel });
      const expectedParent = { providerID: 'opencode-go', id: 'deepseek-v4.1-flash', variant: 'max' };
      const expectedChild = { providerID: 'claude-agent', id: 'test', variant: 'low' };
      let toolCallSent = false;
      mock.setResponder((record) => {
        if (!record.path.endsWith('/chat/completions')) return null;
        const texts = collectStrings(record.messages);
        if (texts.some((text) => text.includes(CHILD_HEADER))) {
          return sseText(`CHILD_SUBAGENT_DONE:${record.provider}:${record.model}:${record.variantMarker || 'default'}`, record);
        }
        if (texts.some((text) => text.includes('<background-result kind="subagent"'))) {
          return sseText('PARENT_FINAL_AFTER_CHILD', record);
        }
        if (!toolCallSent && texts.some((text) => text.includes('TOKENWISE_NATIVE_SUBAGENT_LEAD'))) {
          toolCallSent = true;
          return sseToolCall([{
            id: 'call_subagent_e2e',
            name: 'subagent',
            arguments: JSON.stringify({
              agent: 'explore',
              description: 'e2e native child',
              prompt: 'summarize child findings',
            }),
          }], record);
        }
        if (texts.some((text) => text.includes('TOKENWISE_NATIVE_SUBAGENT_LEAD'))) {
          return sseText('PARENT_WAITING_FOR_CHILD', record);
        }
        return null;
      });
      try {
        const before = mock.modelRequests().length;
        const response = await server.prompt(parent.id, 'tokenwise: architect migration TOKENWISE_NATIVE_SUBAGENT_LEAD');
        assertEqual(response.status, 200, `subagent lead prompt failed: ${response.status} ${response.text.slice(0, 300)}`);

        const child = await waitFor(async () => {
          const filtered = await server.sessions(parent.id);
          const found = filtered.find((session) => session.parentID === parent.id);
          if (found) return found;
          const all = await server.sessions();
          return all.find((session) => session.parentID === parent.id);
        }, { timeoutMs: 15_000, message: 'native subagent child session creation' });

        const parentContext = await waitFor(async () => {
          const context = await server.context(parent.id);
          const texts = collectStrings(context);
          const finished = texts.some((text) => text.includes('PARENT_FINAL_AFTER_CHILD'))
            && texts.some((text) => text.includes('CHILD_SUBAGENT_DONE'));
          return finished ? context : undefined;
        }, { timeoutMs: 20_000, message: 'lead completion after background subagent result' });
        await server.wait(parent.id);
        await server.wait(child.id);
        const finalParentContext = await server.context(parent.id);
        const finalChildContext = await server.context(child.id);
        const parentInfo = await server.sessionInfo(parent.id);
        const childInfo = await server.sessionInfo(child.id);

        assert(modelMatches(parentInfo.model, expectedParent), `lead must be routed to ${JSON.stringify(expectedParent)} (got ${JSON.stringify(parentInfo.model)})`);
        assert(modelMatches(childInfo.model, expectedChild), `child must be routed to ${JSON.stringify(expectedChild)} (got ${JSON.stringify(childInfo.model)})`);
        assert(parentInfo.model.providerID !== childInfo.model.providerID
          && parentInfo.model.id !== childInfo.model.id
          && parentInfo.model.variant !== childInfo.model.variant, 'parent and child models/providers/variants must differ');
        assert(assistantMessages(finalParentContext).some((message) => messageText(message).includes('PARENT_FINAL_AFTER_CHILD')), 'lead must finish with final assistant reply after child result');
        assert(assistantMessages(finalChildContext).some((message) => messageText(message).includes('CHILD_SUBAGENT_DONE:claude-agent:test:low')), 'child must finish with local mock reply');
        const toolPart = assistantMessages(finalParentContext)
          .flatMap((message) => message.content || [])
          .find((part) => part?.type === 'tool' && part.name === 'subagent');
        assert(toolPart, 'lead context must contain native subagent tool call');
        assertEqual(toolPart.state?.metadata?.sessionID, child.id, 'native subagent tool must link the created child session');

        const requests = mock.modelRequests().slice(before);
        const isChildRequest = (request) => collectStrings(request.messages).some((text) => text.includes(CHILD_HEADER));
        const parentRequests = requests.filter((request) => !isChildRequest(request));
        const childRequests = requests.filter(isChildRequest);
        assert(parentRequests.length >= 2, 'lead must make tool-call request and later completion request');
        assertEqual(childRequests.length, 1, 'child must make exactly one model request');
        assert(parentRequests.every((request) => request.status === 200), 'all lead requests must succeed locally');
        parentRequests.forEach((request, index) => assertRequestMatchesModel(request, expectedParent, `lead request ${index + 1}`));
        assert(parentRequests.some((request) => request.tools.includes('subagent')), 'lead request must advertise the native subagent tool');
        assertEqual(childRequests[0].status, 200, 'child request must succeed locally');
        assertRequestMatchesModel(childRequests[0], expectedChild, 'native child request');
        const childUserTexts = childRequests[0].messages
          .filter((message) => message.role === 'user')
          .map(messageContentText)
          .join('\n');
        assert(childUserTexts.includes(CHILD_HEADER), 'native child wire prompt must include OpenCode child header');
        assert(childUserTexts.includes('summarize child findings'), 'native child wire prompt must include the tool call task');
        assert(!childUserTexts.includes('tokenwise:'), 'TokenWise directive must be stripped from native child wire prompt');

        const childObserver = await waitForObserverHook(observerLogPath, (entry) => entry.hook === 'prompt' && entry.sessionID === child.id, 'observer prompt log for native child');
        assert(childObserver.text.includes('summarize child findings') && !childObserver.text.includes('tokenwise:'), 'observer after TokenWise must see stripped unprefixed child prompt');
        await assertSuccessfulObservation(tw.stateDir, expectedParent, 'native subagent lead');
        await assertSuccessfulObservation(tw.stateDir, expectedChild, 'native subagent child');
      } finally {
        mock.setResponder(null);
      }
    });

    await test('fail closed: missing policy.subscriptions blocks prompt, records TokenWise error and makes no outgoing request', async () => {
      const blockedMock = await startMock();
      const blockedObserverLog = path.join(tempRoot, 'actual-blocked', 'observer.jsonl');
      const blockedObserver = await makeObserverPlugin(path.join(tempRoot, 'actual-blocked'), blockedObserverLog);
      const blockedTw = await writeTokenWiseFiles(path.join(tempRoot, 'actual-blocked'), {
        config: {},
      });
      const blockedServer = await startOpencodeServer({
        name: 'blocked',
        mock: blockedMock,
        plugins: [pluginLoadPath, blockedObserver],
        tokenwiseConfigPath: blockedTw.configFile,
      });
      try {
        const session = await blockedServer.createSession({ title: 'actual-blocked', model: initialModel });
        const response = await blockedServer.prompt(session.id, 'tokenwise: must be blocked');
        assert(response.status >= 400, `blocked prompt must fail (got ${response.status})`);
        await blockedServer.wait(session.id);
        await waitFor(async () => {
          const entries = await readLogEntries(blockedObserverLog);
          return entries.some((entry) => entry.hook === 'setup-done');
        }, { timeoutMs: 10_000, message: 'blocked server observer setup' });
        await sleep(150);
        assertEqual(blockedMock.modelRequests().length, 0, 'blocked prompt must make zero outgoing model requests');
        const serverLog = await waitFor(async () => {
          const content = await blockedServer.readServerLog();
          return content.includes('TokenWise:') && /Confirm subscription/i.test(content) ? content : undefined;
        }, { timeoutMs: 5_000, message: 'blocked TokenWise error in server log' });
        assert(/Confirm subscription/i.test(serverLog), 'blocked log must mention subscription confirmation');
        const blockedEntries = await readLogEntries(blockedObserverLog);
        assertEqual(blockedEntries.filter((entry) => entry.hook === 'prompt').length, 0, 'TokenWise prompt hook throwing first must prevent later observer prompt hook from running');
        const context = await blockedServer.context(session.id);
        assertEqual(assistantMessages(context).length, 0, 'blocked prompt must not create an assistant message');
      } finally {
        await blockedServer.stop().catch(() => {});
        await blockedMock.close().catch(() => {});
      }
    });

    await test('HTTP 429 failover: retry observes failure, switches provider immediately and records success', async () => {
      mock.setUsage({ claude: 80, 'opencode-go': 80 });
      const session = await server.createSession({ title: 'actual-retry', model: initialModel });
      mock.enqueueFault({ status: 429, headers: { 'retry-after': '0' } });
      const beforeRequests = mock.modelRequests().length;
      const response = await server.prompt(session.id, 'tokenwise: architect retry routed task');
      assertEqual(response.status, 200, `retry prompt failed: ${response.status} ${response.text.slice(0, 300)}`);
      await server.wait(session.id);
      const requests = mock.modelRequests().slice(beforeRequests);
      assertEqual(requests.length, 2, `expected one 429 and one retry request, got ${requests.length}`);
      assertEqual(requests[0].status, 429, 'first attempt must be the injected 429');
      assertEqual(requests[1].status, 200, 'retry must succeed');
      assert(requests[1].provider !== requests[0].provider, 'TokenWise failover must switch provider after retryable failure');
      const finalRequest = requests[1];
      const info = await server.sessionInfo(session.id);
      assertRequestMatchesModel(finalRequest, info.model, 'failover request');
      const context = await server.context(session.id);
      const assistant = lastAssistant(context);
      assert(messageText(assistant).includes(`MOCK_OK:${finalRequest.provider}:${finalRequest.model}`), 'assistant must receive mock reply from failover provider');
      assert(modelMatches(assistant.model, info.model), 'assistant model must match failover route');
      const observations = await readJsonRecords(path.join(tw.stateDir, 'observations'));
      assert(observations.some(({ value }) => value?.ok === false
        && value?.providerID === requests[0].provider
        && value?.id === requests[0].model
        && Number.isFinite(value?.cooldownUntil)), 'retry must persist a failed observation with cooldown for the failed model');
      await assertSuccessfulObservation(tw.stateDir, info.model, 'failover prompt');
      const retryEntry = await waitForObserverHook(observerLogPath, (entry) => entry.hook === 'retry' && entry.sessionID === session.id, 'observer retry event');
      assertEqual(retryEntry.attempt, 2, 'retry hook attempt must be 2');
      assertEqual(retryEntry.status, 429, 'retry hook must see 429');
      assertEqual(retryEntry.decision?.retry, true, 'TokenWise failover must request retry');
      assertEqual(retryEntry.decision?.delay, 0, 'observer after TokenWise retry hook must see delay 0 failover decision');
      assertEqual(retryEntry.model?.providerID, requests[0].provider, 'retry hook model must be the failed provider model');
    });
  } finally {
    if (opts.verbose && results.some((result) => !result.ok)) {
      const content = await server.readServerLog();
      if (content) log(`--- server log tail ---\n${content.slice(-6_000)}`);
    }
    await server.stop().catch(() => {});
    await mock.close().catch(() => {});
  }
}

async function cleanup() {
  for (const cleanupFn of [...activeCleanups].reverse()) {
    try {
      await cleanupFn();
    } catch {
      // Best-effort cleanup during teardown.
    }
  }
  activeCleanups = new Set();
  if (tempRoot) {
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
}

async function main() {
  if (opts.help) {
    log('Usage: node e2e/opencode.js [--plugin <path>] [--verbose]');
    log('');
    log('  --plugin <path>   Override the TokenWise plugin package root or wrapper directory.');
    log('  --verbose         Print debug details.');
    return 0;
  }
  tempRoot = await mkdtemp(path.join(tmpdir(), 'tokenwise-e2e-'));
  await chmod(tempRoot, 0o700);
  await mkdir(path.join(tempRoot, 'home', 'tmp'), { recursive: true });
  const version = checkOpencodeVersion();
  log(`OpenCode ${version}; isolated root under temp directory; all providers loopback-only.`);
  await runActual();
  if (!await checkOpenChamber(test)) log('SKIP OpenChamber contract: install @openchamber/web or set OPENCHAMBER_WEB_ROOT.');
  const failed = results.filter((result) => !result.ok);
  log('');
  log(`Summary: ${results.length - failed.length}/${results.length} checks passed.`);
  if (failed.length) {
    log('Failed checks:');
    for (const result of failed) log(`- ${result.name}`);
    return 1;
  }
  return 0;
}

main()
  .then(async (code) => {
    await cleanup();
    process.exitCode = code;
  })
  .catch(async (error) => {
    log(`ERROR ${error?.stack || String(error)}`);
    if (tempRoot) {
      try {
        const logFiles = await listFilesRecursive(path.join(tempRoot, 'home'));
        for (const file of logFiles.filter((name) => name.endsWith('.log'))) {
          const content = await readFile(file, 'utf8').catch(() => '');
          if (content) debug(`--- ${file}\n${content.slice(-4_000)}`);
        }
      } catch {
        // Ignore diagnostic log read failures.
      }
    }
    await cleanup();
    process.exitCode = 1;
  });
