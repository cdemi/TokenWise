#!/usr/bin/env node
/**
 * TokenWise black-box acceptance harness for one-command setup.
 *
 *   node e2e/setup.js [--verbose]
 *
 * The harness copies the package to a temporary "downloaded repository" and
 * runs the real CLI with an isolated HOME, XDG directories, and a scrubbed
 * environment. It starts a local loopback mock of OpenChamber's quota routes
 * and managed agent-tool channel with fresh synthetic data. No real provider,
 * network service, global OpenCode service, credential, or live configuration
 * is touched.
 *
 * Optional proof of real plugin auto-loading uses installed OpenCode 2.5.1 in
 * `--standalone` mode and only inspects `debug agents` (no models are called).
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const OPENCODE_BIN = process.env.OPENCODE_BIN || 'opencode';
const REQUIRED_OPENCODE_VERSION = '2.5.1';
const SUPPORTED_SUBSCRIPTIONS = ['claude-agent', 'openai', 'opencode-go'];
const QUOTA_PATHS = [
  '/api/quota/providers',
  '/api/quota/codex',
  '/api/quota/claude',
  '/api/quota/opencode-go',
];
const CONFIG_KEYS = new Set(['stateDir', 'policy', 'baseUrl', 'snapshot', 'snapshotFile', 'quotaSource', 'enrichment']);
const PLUGIN_DIR_REL = 'opencode/plugins/tokenwise';
const AGENT_TOOL_PATH = '/api/openchamber/agent-tool';
const FAKE_AGENT_TOOL_TOKEN = 'fixture-agent-tool-token-not-a-real-secret';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const opts = { verbose: false, help: false };
for (const arg of process.argv.slice(2)) {
  if (arg === '--verbose') opts.verbose = true;
  else if (arg === '--help' || arg === '-h') opts.help = true;
  else throw new Error(`Unknown argument: ${arg}`);
}

const results = [];
let tempRoot;
let activeMock;
let opencodeAvailable = false;

function log(...args) {
  process.stdout.write(`${args.join(' ')}\n`);
}

function debug(...args) {
  if (opts.verbose) process.stdout.write(`[debug] ${args.join(' ')}\n`);
}

async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    log(`PASS ${name}`);
  } catch (error) {
    results.push({ name, ok: false, error });
    log(`FAIL ${name}`);
    log(`  ${error?.message || String(error)}`);
    if (opts.verbose && error?.stack) log(error.stack);
  }
}

function skip(name, reason) {
  results.push({ name, ok: true, skipped: true });
  log(`SKIP ${name} (${reason})`);
}

function short(text, max = 1600) {
  const value = String(text ?? '').replace(/\r\n/g, '\n');
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function usage() {
  return `Usage: node e2e/setup.js [--verbose]\n\nIsolated acceptance harness for TokenWise install, doctor, uninstall, routing dry-run, and managed OpenChamber setup.\n`;
}

function assertCli(result, expectedCodes, label) {
  const codes = Array.isArray(expectedCodes) ? expectedCodes : [expectedCodes];
  assert(!result.error, `${label}: failed to start CLI: ${result.error?.message || result.error}`);
  assert(!result.timedOut, `${label}: CLI timed out\nSTDOUT:\n${short(result.stdout)}\nSTDERR:\n${short(result.stderr)}`);
  assert(codes.includes(result.code),
    `${label}: expected exit ${codes.join(' or ')}, got ${result.code}\nSTDOUT:\n${short(result.stdout)}\nSTDERR:\n${short(result.stderr)}`);
  return result;
}

function sortedSubscriptions(config, expected = SUPPORTED_SUBSCRIPTIONS) {
  assert(Array.isArray(config?.policy?.subscriptions), 'config.policy.subscriptions must be an array');
  const subscriptions = config.policy.subscriptions;
  assert.equal(new Set(subscriptions).size, subscriptions.length, 'policy.subscriptions must not contain duplicates');
  assert(subscriptions.every((id) => typeof id === 'string'), 'policy.subscriptions entries must be strings');
  assert.deepEqual([...subscriptions].sort(), [...expected].sort(),
    `policy.subscriptions must contain exactly the confirmed supported IDs; got ${JSON.stringify(subscriptions)}`);
}

async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

async function writeJson(file, value, mode = 0o600) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, { mode });
}

async function listFiles(root) {
  const files = [];
  async function walk(directory) {
    if (!existsSync(directory)) return;
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(full);
      else files.push(full);
    }
  }
  await walk(root);
  return files;
}

/** Snapshot file contents and modes so config changes can be checked exactly. */
async function snapshotTree(root) {
  const snapshot = {};
  const files = await listFiles(root);
  for (const file of files) {
    const relative = path.relative(root, file).split(path.sep).join('/');
    try {
      const info = await stat(file);
      if (!info.isFile()) {
        snapshot[relative] = 'non-file';
        continue;
      }
      const content = await readFile(file);
      const digest = createHash('sha256').update(content).digest('hex');
      snapshot[relative] = `${info.mode & 0o777}:${digest}`;
    } catch (error) {
      snapshot[relative] = `unreadable:${error.code || 'error'}`;
    }
  }
  return snapshot;
}

function changedPaths(before, after) {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].filter((key) => before[key] !== after[key]).sort();
}

function isolatedEnv(layout) {
  // Explicit allowlist: no inherited provider keys, tokens, cookies, proxies,
  // OPENCODE_CONFIG, TOKENWISE_* or other live settings can enter the child.
  return {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: layout.home,
    XDG_CONFIG_HOME: layout.xdgConfig,
    XDG_DATA_HOME: layout.xdgData,
    XDG_CACHE_HOME: layout.xdgCache,
    XDG_STATE_HOME: layout.xdgState,
    TMPDIR: layout.tmp,
    LANG: 'C.UTF-8',
    TZ: 'UTC',
    OPENCODE_DISABLE_FREE_MODELS: '1',
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_CLAUDE_CODE: '1',
    OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: '1',
    OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: '1',
  };
}

function assertScrubbedEnv(env) {
  const forbidden = /(?:API_KEY|TOKEN|SECRET|COOKIE|PASSWORD|CREDENTIAL|AUTH|PROXY|OPENCHAMBER|TOKENWISE)/i;
  const suspicious = Object.keys(env).filter((key) => forbidden.test(key));
  assert.deepEqual(suspicious, [], `child environment leaked sensitive or live variables: ${suspicious.join(', ')}`);
}

async function runProcess(command, args, { cwd, env, input = '', timeoutMs = 30_000 } = {}) {
  return await new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ code: null, signal: null, stdout: '', stderr: '', timedOut: false, error });
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const signalGroup = (signal) => {
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        // Process already exited.
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      signalGroup('SIGKILL');
      setTimeout(() => finish({
        code: null, signal: 'SIGKILL', stdout, stderr, timedOut, error: new Error('process timed out'),
      }), 500);
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.once('error', (error) => finish({
      code: null, signal: null, stdout, stderr, timedOut, error,
    }));
    child.once('close', (code, signal) => finish({
      code, signal, stdout, stderr, timedOut,
    }));
    child.stdin.on('error', () => {});
    if (input !== undefined && input !== null) child.stdin.end(String(input));
    else child.stdin.end();
  });
}

async function copyDownloadedRepo(destination) {
  // Copy only package files needed to run and load the plugin. Avoid touching
  // any unrelated/credential-bearing files that might exist in a working tree.
  const topLevel = new Set(['package.json', 'bin', 'src']);
  await cp(REPO_ROOT, destination, {
    recursive: true,
    filter: (source) => {
      const relative = path.relative(REPO_ROOT, source);
      if (relative === '') return true;
      const top = relative.split(path.sep)[0];
      return topLevel.has(top);
    },
  });
  assert(existsSync(path.join(destination, 'bin', 'tokenwise.js')), 'downloaded repo copy is missing bin/tokenwise.js');
  assert(existsSync(path.join(destination, 'src', 'plugin.js')), 'downloaded repo copy is missing src/plugin.js');
  assert(existsSync(path.join(destination, 'package.json')), 'downloaded repo copy is missing package.json');
}

async function createLayout({ name, repoDir, seed = true }) {
  const base = path.join(tempRoot, name);
  const layout = {
    base,
    home: path.join(base, 'home'),
    xdgConfig: path.join(base, 'xdg-config'),
    xdgData: path.join(base, 'xdg-data'),
    xdgCache: path.join(base, 'xdg-cache'),
    xdgState: path.join(base, 'xdg-state'),
    tmp: path.join(base, 'tmp'),
    projectDir: path.join(base, 'project'),
    repoDir,
  };
  layout.env = isolatedEnv(layout);
  assertScrubbedEnv(layout.env);
  layout.tokenwiseConfigPath = path.join(layout.xdgConfig, 'tokenwise', 'config.json');
  layout.opencodeConfigPath = path.join(layout.xdgConfig, 'opencode', 'opencode.json');
  layout.pluginTarget = path.join(layout.xdgConfig, 'opencode', 'plugins', 'tokenwise');

  for (const directory of [
    layout.home,
    path.join(layout.home, '.config'),
    layout.xdgConfig,
    layout.xdgData,
    layout.xdgCache,
    layout.xdgState,
    layout.tmp,
    layout.projectDir,
  ]) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
  }
  // Sentinel under default HOME to prove XDG_CONFIG_HOME is honored and the
  // harness/CLI did not fall back to $HOME/.config.
  await writeFile(path.join(layout.home, '.config', 'keep.txt'), 'home-config-sentinel\n', { mode: 0o600 });
  await writeJson(path.join(layout.xdgConfig, 'openchamber', 'settings.json'), {
    sentinel: 'openchamber-settings-must-not-change',
  });
  await writeJson(path.join(layout.xdgConfig, 'unrelated-app', 'config.json'), {
    sentinel: 'unrelated-app-config-must-not-change',
  });

  if (seed) {
    layout.otherPluginDir = path.join(base, 'other-plugin');
    await mkdir(layout.otherPluginDir, { recursive: true });
    await writeJson(path.join(layout.otherPluginDir, 'package.json'), {
      name: 'tokenwise-e2e-other-plugin',
      version: '0.0.0',
      type: 'module',
      exports: './server.js',
    });
    await writeFile(path.join(layout.otherPluginDir, 'server.js'),
      `export default { id: 'tokenwise-e2e-other-plugin', setup() { return () => {}; } };\n`,
      { mode: 0o600 });
    layout.opencodeSeed = {
      $schema: 'https://opencode.ai/config.json',
      autoupdate: false,
      plugins: [layout.otherPluginDir],
    };
    await writeJson(layout.opencodeConfigPath, layout.opencodeSeed);

    // Unrelated plugin directory under the same user plugins root must survive
    // install/uninstall and must not be treated as managed TokenWise state.
    layout.unrelatedPluginDir = path.join(layout.xdgConfig, 'opencode', 'plugins', 'unrelated-plugin');
    await mkdir(layout.unrelatedPluginDir, { recursive: true });
    await writeJson(path.join(layout.unrelatedPluginDir, 'package.json'), {
      name: 'tokenwise-e2e-unrelated-plugin',
      version: '0.0.0',
      type: 'module',
      exports: './server.js',
    });
    await writeFile(path.join(layout.unrelatedPluginDir, 'server.js'),
      `export default { id: 'tokenwise-e2e-unrelated-plugin', setup() { return () => {}; } };\n`,
      { mode: 0o600 });
  }
  return layout;
}

async function runCli(layout, args, options = {}) {
  const env = options.env ?? layout.env;
  return await runProcess(process.execPath, ['bin/tokenwise.js', ...args], {
    cwd: layout.repoDir,
    env,
    timeoutMs: options.timeoutMs ?? 25_000,
    input: options.stdin ?? '',
  });
}

async function startQuotaMock() {
  const requests = [];
  let mode = 'ok';
  const quotaWindow = (now, remainingPercent, windowSeconds, resetInMs) => ({
    usedPercent: 100 - remainingPercent,
    remainingPercent,
    windowSeconds,
    resetAt: now + resetInMs,
    resetAfterSeconds: Math.floor(resetInMs / 1_000),
  });
  const quotaRecord = (providerId, now) => {
    if (providerId === 'codex') {
      return {
        providerId: 'codex',
        providerName: 'Codex',
        ok: true,
        configured: true,
        fetchedAt: now,
        planLabel: 'plus',
        usage: {
          windows: {
            '5h': quotaWindow(now, 88, 5 * 60 * 60, 2 * HOUR + 10 * MINUTE),
            weekly: quotaWindow(now, 76, 7 * 24 * 60 * 60, 4 * DAY + 3 * HOUR),
          },
        },
      };
    }
    if (providerId === 'claude') {
      return {
        providerId: 'claude',
        providerName: 'Claude',
        ok: true,
        configured: true,
        fetchedAt: now,
        planLabel: 'max',
        usage: {
          windows: {
            '5h': quotaWindow(now, 84, 5 * 60 * 60, 2 * HOUR + 45 * MINUTE),
            '7d': quotaWindow(now, 78, 7 * 24 * 60 * 60, 5 * DAY + 2 * HOUR),
          },
          // Realistic OpenChamber Claude shape: scoped model quota is present,
          // while extra usage is off (no extra_usage window).
          models: {
            'Claude Opus': {
              windows: {
                '7d': quotaWindow(now, 64, 7 * 24 * 60 * 60, 6 * DAY),
              },
            },
          },
        },
      };
    }
    if (providerId === 'opencode-go') {
      return {
        providerId: 'opencode-go',
        providerName: 'OpenCode Go',
        ok: true,
        configured: true,
        fetchedAt: now,
        planLabel: 'Go',
        usage: {
          windows: {
            '5h': quotaWindow(now, 80, null, HOUR + 30 * MINUTE),
            weekly: quotaWindow(now, 85, null, 5 * DAY),
            monthly: quotaWindow(now, 90, null, 20 * DAY),
          },
        },
      };
    }
    return undefined;
  };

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
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const record = {
      method: req.method,
      path: url.pathname,
      headers: { ...req.headers },
      ...(body === undefined ? {} : { body }),
      at: Date.now(),
    };
    requests.push(record);
    const send = (status, responseBody) => {
      res.writeHead(status, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
      });
      res.end(JSON.stringify(responseBody));
    };

    if (mode === 'auth') {
      send(401, { code: 'UNAUTHORIZED', error: 'Authentication required' });
      return;
    }

    if (url.pathname === AGENT_TOOL_PATH) {
      if (req.method !== 'POST') {
        send(405, { error: 'managed agent tool route requires POST' });
        return;
      }
      if (body?.tool !== 'openchamber_usage' || body?.input?.action !== 'usage.read') {
        send(400, { error: 'unexpected agent tool request' });
        return;
      }
      const now = Date.now();
      send(200, {
        schemaVersion: 1,
        ok: true,
        action: 'usage.read',
        data: { providers: ['codex', 'claude', 'opencode-go'].map((id) => quotaRecord(id, now)) },
      });
      return;
    }

    if (req.method !== 'GET') {
      send(405, { error: 'mock quota routes only accept GET' });
      return;
    }
    if (url.pathname === '/api/quota/providers') {
      // Include unsupported quota IDs to prove only supported subscriptions are
      // confirmed/configured (and unsupported IDs are not enabled).
      send(200, { providers: ['cursor', 'codex', 'claude', 'opencode-go', 'openrouter'] });
      return;
    }
    if (url.pathname.startsWith('/api/quota/')) {
      const providerId = decodeURIComponent(url.pathname.slice('/api/quota/'.length));
      const recordBody = quotaRecord(providerId, Date.now());
      if (!recordBody) {
        send(404, { error: `unknown quota provider: ${providerId}` });
        return;
      }
      send(200, recordBody);
      return;
    }
    send(404, { error: 'unknown mock route' });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  let closed = false;
  const handle = {
    baseUrl: `http://127.0.0.1:${port}`,
    port,
    requests,
    setMode(next) {
      assert(next === 'ok' || next === 'auth', `invalid mock mode: ${next}`);
      mode = next;
    },
    clearRequests() {
      requests.length = 0;
    },
    async close() {
      if (closed) return;
      closed = true;
      server.closeAllConnections?.();
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
  return handle;
}

function assertQuotaRequests(requests, label) {
  assert(requests.length > 0, `${label}: expected loopback quota requests, got none`);
  for (const request of requests) {
    assert.equal(request.method, 'GET', `${label}: quota requests must be GET (got ${request.method} ${request.path})`);
    assert(request.path.startsWith('/api/quota/'), `${label}: unexpected non-quota request ${request.method} ${request.path}`);
    assert.equal(request.headers.authorization, undefined, `${label}: no Authorization header should be sent without configured auth`);
    assert.equal(request.headers.cookie, undefined, `${label}: no Cookie header should be sent without configured auth`);
    assert.equal(request.headers['x-api-key'], undefined, `${label}: no API key header should be sent`);
  }
  const paths = new Set(requests.map((request) => request.path));
  for (const required of QUOTA_PATHS) {
    assert(paths.has(required), `${label}: expected ${required}; saw ${[...paths].join(', ')}`);
  }
}

function assertAgentToolRequests(requests, token, label) {
  assert(requests.length > 0, `${label}: expected managed agent-tool request(s), got none`);
  for (const request of requests) {
    assert.equal(request.method, 'POST', `${label}: managed tool requests must be POST`);
    assert.equal(request.path, AGENT_TOOL_PATH, `${label}: unexpected request path ${request.path}`);
    assert.deepEqual(request.body, { tool: 'openchamber_usage', input: { action: 'usage.read' } },
      `${label}: managed tool request body must be {tool:'openchamber_usage',input:{action:'usage.read'}}`);
    const headerText = JSON.stringify(request.headers);
    assert(headerText.includes(token), `${label}: host-injected token must be sent in a request header`);
    assert(!JSON.stringify(request.body).includes(token), `${label}: token must never be placed in the request body`);
  }
}

async function assertNoSecretInTree(root, secret, label) {
  for (const file of await listFiles(root)) {
    const content = await readFile(file, 'utf8');
    assert(!content.includes(secret), `${label}: secret persisted in ${file}`);
  }
}

async function assertTokenwisePluginRegistered(layout) {
  const target = layout.pluginTarget;
  assert(existsSync(target), `TokenWise user-level plugin registration missing at ${target}`);
  assert((await stat(target)).isDirectory(), `${target} must be a directory`);
  for (const relative of ['package.json', 'src/plugin.js', 'bin/tokenwise.js', '.tokenwise-registration.json']) {
    assert(existsSync(path.join(target, relative)), `registered plugin copy is missing ${relative}`);
  }
  assert.deepEqual(await readFile(path.join(target, 'package.json')),
    await readFile(path.join(layout.repoDir, 'package.json')),
    'registered plugin package.json must match the downloaded repository package');
  assert.deepEqual(await readFile(path.join(target, 'src', 'plugin.js')),
    await readFile(path.join(layout.repoDir, 'src', 'plugin.js')),
    'registered plugin entrypoint must match the downloaded repository plugin');
  const marker = await readJson(path.join(target, '.tokenwise-registration.json'));
  assert.equal(marker.schemaVersion, 1, 'registration marker schemaVersion must be 1');
  assert.equal(marker.kind, 'tokenwise-opencode-plugin-registration', 'registration marker kind must be managed TokenWise');
  assert.equal(marker.plugin?.id, 'tokenwise', 'registration marker must identify the TokenWise plugin');
  assert.equal(marker.plugin?.name, '@cdemi/tokenwise', 'registration marker must identify the TokenWise package');

  // Registration must be additive: the user's OpenCode config, its other
  // plugins/settings, and unrelated files in the plugins root stay unchanged.
  assert.deepEqual(await readJson(layout.opencodeConfigPath), layout.opencodeSeed,
    'install must not modify the user OpenCode config or its pre-existing plugins/settings');
  assert(existsSync(path.join(layout.unrelatedPluginDir, 'package.json')),
    'unrelated sibling plugin directory must be preserved');
  const opencodeEntries = await readdir(path.join(layout.xdgConfig, 'opencode'));
  assert(!opencodeEntries.some((name) => name.startsWith('.tokenwise-registration-stage-')
    || name.startsWith('.tokenwise-registration-backup-')),
  'no registration staging/backup directories may be left behind');
  return { target, marker };
}

async function assertNoTempRegistrationDirs(layout) {
  const opencodeRoot = path.join(layout.xdgConfig, 'opencode');
  const entries = await readdir(opencodeRoot);
  assert(!entries.some((name) => name.startsWith('.tokenwise-registration-stage-')
    || name.startsWith('.tokenwise-registration-backup-')),
  `registration temp directories left behind: ${entries.join(', ')}`);
}

function assertPrivateFile(file, label) {
  return stat(file).then((info) => {
    assert.equal(info.mode & 0o077, 0, `${label} must not be group/world accessible (mode ${(info.mode & 0o777).toString(8)})`);
  });
}

function assertInstallConfigChanges(before, after) {
  const changed = changedPaths(before, after);
  assert(changed.includes('tokenwise/config.json'), 'install must create or update tokenwise/config.json');
  assert(changed.some((key) => key.startsWith(`${PLUGIN_DIR_REL}/`)),
    'install must materialize the user-level TokenWise plugin registration');
  for (const key of changed) {
    assert(key === 'tokenwise/config.json' || key.startsWith(`${PLUGIN_DIR_REL}/`),
      `unexpected config file changed by install: ${key}`);
  }
  assert.equal(before['opencode/opencode.json'], after['opencode/opencode.json'],
    'install must leave existing user OpenCode config byte-identical');
  for (const key of Object.keys(before)) {
    if (key === 'opencode/opencode.json' || key.startsWith(`${PLUGIN_DIR_REL}/`)) continue;
    assert.equal(after[key], before[key], `unexpected change to pre-existing config file: ${key}`);
  }
}

async function detectOpencode(layout) {
  const result = await runProcess(OPENCODE_BIN, ['--version'], {
    cwd: layout.projectDir,
    env: layout.env,
    timeoutMs: 15_000,
  });
  if (result.error?.code === 'ENOENT') return { available: false, reason: `${OPENCODE_BIN} not found on PATH` };
  assert(!result.error, `opencode --version failed: ${result.error?.message || result.error}`);
  assert.equal(result.code, 0, `opencode --version exited ${result.code}: ${short(result.stderr || result.stdout)}`);
  const version = result.stdout.trim().split(/\s+/).pop()?.replace(/^v/, '');
  return { available: true, version };
}

async function listAgentsStandalone(layout) {
  const result = await runProcess(OPENCODE_BIN, ['debug', 'agents', '--standalone'], {
    cwd: layout.projectDir,
    env: layout.env,
    timeoutMs: 35_000,
  });
  assert(!result.error, `OpenCode standalone agent inspection failed to start: ${result.error?.message || result.error}`);
  assert(!result.timedOut, `OpenCode standalone agent inspection timed out\nSTDOUT:\n${short(result.stdout)}\nSTDERR:\n${short(result.stderr)}`);
  assert.equal(result.code, 0, `OpenCode standalone agent inspection exited ${result.code}\nSTDOUT:\n${short(result.stdout)}\nSTDERR:\n${short(result.stderr)}`);
  let agents;
  try {
    agents = JSON.parse(result.stdout);
  } catch {
    const start = result.stdout.indexOf('[');
    const end = result.stdout.lastIndexOf(']');
    if (start < 0 || end <= start) throw new Error(`unable to parse OpenCode agent list: ${short(result.stdout)}`);
    agents = JSON.parse(result.stdout.slice(start, end + 1));
  }
  assert(Array.isArray(agents), 'OpenCode agent list must be an array');
  return agents;
}

function assertAuthGuidance(result, label) {
  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /TOKENWISE_CLIENT_TOKEN|TOKENWISE_COOKIE/,
    `${label}: auth failure must name TOKENWISE_CLIENT_TOKEN or TOKENWISE_COOKIE\n${short(output)}`);
  assert.match(output, /auth|login|401|unauthor|cookie|token/i,
    `${label}: auth failure must explain authentication guidance\n${short(output)}`);
}

function simulatedRouteRequest(sessionID) {
  const now = Date.now();
  return {
    prompt: 'Summarize the release notes in three bullets.',
    sessionID,
    task: { complexity: 'routine', role: 'regular' },
    models: [
      {
        provider: 'openai', id: 'gpt-5-setup-fixture', name: 'GPT-5 Setup Fixture',
        variants: ['low', 'medium'], price: { input: 0.25, output: 2 },
        context: 400_000, tools: true, image: true, reasoning: true,
        available: true, released: now - 20 * DAY,
      },
      {
        provider: 'claude-agent', id: 'claude-sonnet-setup-fixture', name: 'Claude Sonnet Setup Fixture',
        variants: ['low', 'high'], price: { input: 3, output: 15 },
        context: 200_000, tools: true, image: true, reasoning: true,
        available: true, released: now - 10 * DAY,
      },
      {
        provider: 'opencode-go', id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash 1214',
        variants: ['medium', 'high', 'max'], price: { input: 0.15, output: 0.6 },
        context: 128_000, tools: true, image: false, reasoning: true,
        available: true, released: now - 5 * DAY,
      },
    ],
  };
}

function assertRoutedOutput(result, expectedProviderSet, label) {
  let routed;
  try {
    routed = JSON.parse(result.stdout);
  } catch {
    throw new Error(`${label}: route must print JSON on stdout:\n${short(result.stdout)}`);
  }
  assert.equal(routed.status, 'route', `${label}: route must succeed: ${short(result.stdout)}`);
  assert.notEqual(routed.demo, true, `${label}: route must use the real installed config, not demo mode`);
  assert(expectedProviderSet.includes(routed.model?.providerID),
    `${label}: route selected an unconfirmed provider: ${JSON.stringify(routed.model)}`);
  assert(typeof routed.model?.id === 'string' && routed.model.id.length > 0,
    `${label}: route must select a model id`);
  return routed;
}

async function main() {
  if (opts.help) {
    process.stdout.write(usage());
    return 0;
  }
  const tempBase = existsSync('/tmp/opencode') ? '/tmp/opencode' : tmpdir();
  await mkdir(tempBase, { recursive: true });
  tempRoot = await realpath(await mkdtemp(path.join(tempBase, 'tokenwise-setup-e2e-')));

  // A "downloaded repository" copy, not the shared working tree.
  const repoDir = path.join(tempRoot, 'downloaded-repo');
  await copyDownloadedRepo(repoDir);
  await writeJson(path.join(repoDir, 'opencode.json'), {
    $schema: 'https://opencode.ai/config.json',
    autoupdate: false,
  });

  const mock = await startQuotaMock();
  activeMock = mock;
  const main = await createLayout({ name: 'main', repoDir, seed: true });
  const managed = await createLayout({ name: 'managed', repoDir, seed: true });
  let opencodeSkipReason;

  try {
    // ---- 1. install ------------------------------------------------------
    await test('install --base-url --yes discovers supported subscriptions, writes private XDG config, and registers user-level plugin', async () => {
      const xdgBefore = await snapshotTree(main.xdgConfig);
      const repoBefore = await snapshotTree(repoDir);
      const homeConfigBefore = await snapshotTree(path.join(main.home, '.config'));
      const requestStart = mock.requests.length;

      const result = assertCli(await runCli(main, ['install', '--base-url', mock.baseUrl, '--yes']), 0, 'install');
      const output = `${result.stdout}\n${result.stderr}`;
      assert.match(output, /TokenWise is set up/i, `real setup output missing success line:\n${short(output)}`);
      assert.match(output, /overage|extra usage|credits/i, `setup output must mention the overage-off responsibility:\n${short(output)}`);
      assert.ok(result.stdout.includes(main.tokenwiseConfigPath), `setup output must identify the created config path:\n${short(result.stdout)}`);
      assert.ok(result.stdout.includes(mock.baseUrl), `setup output must identify the loopback quota source:\n${short(result.stdout)}`);
      assert.match(result.stdout, /OpenCode plugin:/i, `setup output must identify plugin registration:\n${short(result.stdout)}`);
      for (const id of SUPPORTED_SUBSCRIPTIONS) {
        assert.ok(result.stdout.includes(id), `setup output must list confirmed subscription ${id}:\n${short(result.stdout)}`);
      }

      assert(existsSync(main.tokenwiseConfigPath), `install must create ${main.tokenwiseConfigPath}`);
      await assertPrivateFile(main.tokenwiseConfigPath, 'TokenWise config');
      const config = await readJson(main.tokenwiseConfigPath);
      assert.equal(typeof config, 'object');
      const unsupportedKeys = Object.keys(config).filter((key) => !CONFIG_KEYS.has(key));
      assert.deepEqual(unsupportedKeys, [], `config contains unsupported keys: ${unsupportedKeys.join(', ')}`);
      assert(!Object.keys(config).some((key) => /token|cookie|secret|auth|credential|api.?key|password/i.test(key)),
        `config must not contain credential keys: ${Object.keys(config).join(', ')}`);
      assert(!JSON.stringify(config).toLowerCase().includes('tokenwise_cookie')
        && !JSON.stringify(config).toLowerCase().includes('tokenwise_client_token'),
      'config must not store auth env values');
      sortedSubscriptions(config);
      assert.equal(config.baseUrl, mock.baseUrl, 'config.baseUrl must equal the installed loopback base URL');

      await assertTokenwisePluginRegistered(main);
      assert.ok(result.stdout.includes(main.pluginTarget),
        `setup output must identify the registered user plugin directory:\n${short(result.stdout)}`);

      const xdgAfter = await snapshotTree(main.xdgConfig);
      assertInstallConfigChanges(xdgBefore, xdgAfter);
      assert.deepEqual(await snapshotTree(repoDir), repoBefore, 'install must not change project/repository config files');
      assert.deepEqual(await snapshotTree(path.join(main.home, '.config')), homeConfigBefore,
        'install must honor XDG_CONFIG_HOME and leave $HOME/.config untouched');
      assert(!existsSync(path.join(main.home, '.config', 'tokenwise')), 'TokenWise config must not be written under $HOME/.config when XDG_CONFIG_HOME is set');
      assert(!existsSync(path.join(main.home, '.config', 'opencode')), 'OpenCode config must not be written under $HOME/.config when XDG_CONFIG_HOME is set');

      assertQuotaRequests(mock.requests.slice(requestStart), 'install');
      debug('install output:', result.stdout.trim().split('\n').join(' | '));
    });

    // ---- 2. idempotent rerun --------------------------------------------
    await test('rerunning install is safe and idempotent (no duplicate registration or config rewrite)', async () => {
      const configBytesBefore = await readFile(main.tokenwiseConfigPath);
      const configStatBefore = await stat(main.tokenwiseConfigPath);
      const opencodeBytesBefore = await readFile(main.opencodeConfigPath);
      const pluginSnapshotBefore = await snapshotTree(main.pluginTarget);
      const xdgBefore = await snapshotTree(main.xdgConfig);
      const repoBefore = await snapshotTree(repoDir);
      const requestStart = mock.requests.length;

      const result = assertCli(await runCli(main, ['install', '--base-url', mock.baseUrl, '--yes']), 0, 'install rerun');
      assert.match(`${result.stdout}\n${result.stderr}`, /already set up|nothing changed|unchanged/i,
        `rerun should report no changes:\n${short(result.stdout)}\n${short(result.stderr)}`);
      assert.deepEqual(await readFile(main.tokenwiseConfigPath), configBytesBefore, 'rerun must not rewrite TokenWise config');
      assert.equal((await stat(main.tokenwiseConfigPath)).mode & 0o777, configStatBefore.mode & 0o777,
        'rerun must not change TokenWise config mode');
      assert.deepEqual(await readFile(main.opencodeConfigPath), opencodeBytesBefore,
        'rerun must not rewrite user OpenCode config');
      assert.deepEqual(await snapshotTree(main.pluginTarget), pluginSnapshotBefore,
        'rerun must not rewrite the registered plugin copy');
      assert.deepEqual(await snapshotTree(main.xdgConfig), xdgBefore, 'rerun must not change any config files');
      assert.deepEqual(await snapshotTree(repoDir), repoBefore, 'rerun must not change repository config');
      await assertTokenwisePluginRegistered(main);
      assertQuotaRequests(mock.requests.slice(requestStart), 'install rerun');
    });

    // ---- 3. explicitly opt out of public enrichment for offline routing --
    await test('install --no-enrichment keeps subscriptions/plugin intact and disables network enrichment for route dry-run', async () => {
      const opencodeBefore = await readFile(main.opencodeConfigPath);
      const pluginSnapshotBefore = await snapshotTree(main.pluginTarget);
      const xdgBefore = await snapshotTree(main.xdgConfig);
      const result = assertCli(
        await runCli(main, ['install', '--base-url', mock.baseUrl, '--yes', '--no-enrichment']),
        0,
        'install --no-enrichment',
      );
      const config = await readJson(main.tokenwiseConfigPath);
      assert.equal(config.enrichment, false, '--no-enrichment must set enrichment false in the installed config');
      sortedSubscriptions(config);
      assert.equal(config.baseUrl, mock.baseUrl, '--no-enrichment must preserve baseUrl');
      assert.deepEqual(await readFile(main.opencodeConfigPath), opencodeBefore,
        '--no-enrichment rerun must not rewrite user OpenCode config');
      assert.deepEqual(await snapshotTree(main.pluginTarget), pluginSnapshotBefore,
        '--no-enrichment rerun must not rewrite the plugin registration');
      const changed = changedPaths(xdgBefore, await snapshotTree(main.xdgConfig));
      assert(changed.length === 0 || (changed.length === 1 && changed[0] === 'tokenwise/config.json'),
        `--no-enrichment may only update tokenwise/config.json; changed: ${changed.join(', ')}`);
      await assertTokenwisePluginRegistered(main);
      assert.match(`${result.stdout}\n${result.stderr}`, /TokenWise is (?:already )?set up/i);
    });

    // ---- 4. doctor success ----------------------------------------------
    await test('doctor checks registration and every confirmed subscription against fresh loopback quota and is read-only', async () => {
      const xdgBefore = await snapshotTree(main.xdgConfig);
      const stateBefore = await snapshotTree(main.xdgState);
      const repoBefore = await snapshotTree(repoDir);
      const requestStart = mock.requests.length;

      const result = assertCli(await runCli(main, ['doctor']), 0, 'doctor');
      const output = `${result.stdout}\n${result.stderr}`;
      assert.match(output, /\[ok\][^\n]*plugin registration/i, `doctor output missing plugin registration check:\n${short(output)}`);
      assert.match(output, /\[ok\][^\n]*config/i, `doctor output missing config check:\n${short(output)}`);
      assert.match(output, /\[ok\][^\n]*quota source/i, `doctor output missing quota source check:\n${short(output)}`);
      assert.match(output, /\[ok\][^\n]*openai[^\n]*fresh quota/i, `doctor output missing OpenAI quota check:\n${short(output)}`);
      assert.match(output, /\[ok\][^\n]*claude-agent[^\n]*fresh quota/i, `doctor output missing Claude quota check:\n${short(output)}`);
      assert.match(output, /\[ok\][^\n]*opencode-go[^\n]*fresh quota/i, `doctor output missing OpenCode Go quota check:\n${short(output)}`);
      assert.match(output, /Ready:/i, `doctor should report ready:\n${short(output)}`);

      assertQuotaRequests(mock.requests.slice(requestStart), 'doctor');
      assert.deepEqual(await snapshotTree(main.xdgConfig), xdgBefore, 'doctor must be read-only for config');
      assert.deepEqual(await snapshotTree(main.xdgState), stateBefore, 'doctor must be read-only for state');
      assert.deepEqual(await snapshotTree(repoDir), repoBefore, 'doctor must not change repository config');
    });

    // ---- 5. doctor auth guidance ----------------------------------------
    await test('doctor reports authentication guidance and non-ready status on a 401 quota host', async () => {
      const xdgBefore = await snapshotTree(main.xdgConfig);
      const requestStart = mock.requests.length;
      mock.setMode('auth');
      try {
        const result = await runCli(main, ['doctor']);
        assert(!result.timedOut, 'doctor with 401 must not hang');
        assert.notEqual(result.code, 0, `doctor must fail when quota host returns 401\nSTDOUT:\n${short(result.stdout)}\nSTDERR:\n${short(result.stderr)}`);
        assertAuthGuidance(result, 'doctor 401');
        const output = `${result.stdout}\n${result.stderr}`;
        assert.match(output, /\[fail\][^\n]*quota source/i, `doctor should mark quota source failed:\n${short(output)}`);
        assert(!/Ready: the plugin is registered/i.test(output), 'doctor must not report ready after 401');
        const requests = mock.requests.slice(requestStart);
        assert(requests.some((request) => request.path === '/api/quota/providers'), 'doctor 401 must have hit the quota host');
        assert(requests.every((request) => request.path.startsWith('/api/quota/') && request.method === 'GET'),
          'auth failure test must only issue loopback quota GET requests');
        assert.deepEqual(await snapshotTree(main.xdgConfig), xdgBefore, 'doctor auth failure must not change config');
      } finally {
        mock.setMode('ok');
      }
    });

    // ---- 6. route dry-run with installed config + simulated catalog ------
    await test('route dry-run uses the installed config, live loopback quota, and a simulated catalog (exit 0 route)', async () => {
      const request = simulatedRouteRequest('ses_tokenwise_setup_e2e_route');
      const xdgBefore = await snapshotTree(main.xdgConfig);
      const requestStart = mock.requests.length;
      const result = assertCli(
        await runCli(main, ['route', '--pretty'], { stdin: `${JSON.stringify(request)}\n` }),
        0,
        'route dry-run',
      );
      assertRoutedOutput(result, ['openai', 'claude-agent', 'opencode-go'], 'route dry-run');
      assertQuotaRequests(mock.requests.slice(requestStart), 'route dry-run');
      assert.deepEqual(await snapshotTree(main.xdgConfig), xdgBefore, 'route dry-run must not change config');
    });

    // ---- 7. real OpenCode standalone auto-load proof ---------------------
    await test('installed OpenCode 2.5.1 auto-loads the registered user-level plugin in --standalone mode (agent list only)', async () => {
      const detected = await detectOpencode(main);
      if (!detected.available) {
        opencodeSkipReason = detected.reason;
        skip('OpenCode standalone plugin auto-load proof', detected.reason);
        return;
      }
      assert.equal(detected.version, REQUIRED_OPENCODE_VERSION,
        `OpenCode ${REQUIRED_OPENCODE_VERSION} is required for the standalone auto-load proof (found ${detected.version})`);
      opencodeAvailable = true;
      const requestStart = mock.requests.length;
      const agents = await listAgentsStandalone(main);
      const tokenwise = agents.find((agent) => agent?.id === 'tokenwise');
      assert(tokenwise, `OpenCode did not auto-load the TokenWise agent; agent ids: ${agents.map((agent) => agent?.id).join(', ')}`);
      assert.equal(tokenwise.mode, 'primary', 'TokenWise agent must be a primary agent');
      assert.equal(tokenwise.hidden, false, 'TokenWise agent must be visible');
      assert.match(String(tokenwise.description || ''), /TokenWise/i, 'TokenWise agent description must identify TokenWise');
      assert(agents.some((agent) => agent?.id === 'build'), 'usual OpenCode agents must still be present');
      assert.equal(mock.requests.length, requestStart,
        'OpenCode --standalone agent inspection must not call quota or model routes');
    });

    // ---- 8. uninstall ----------------------------------------------------
    await test('uninstall removes only the managed TokenWise registration, preserving other plugin, config, and state', async () => {
      const configBytesBeforeUninstall = await readFile(main.tokenwiseConfigPath);
      const stateBefore = await snapshotTree(main.xdgState);
      const xdgBefore = await snapshotTree(main.xdgConfig);
      const repoBefore = await snapshotTree(repoDir);
      const homeConfigBefore = await snapshotTree(path.join(main.home, '.config'));
      const requestStart = mock.requests.length;

      const result = assertCli(await runCli(main, ['uninstall']), 0, 'uninstall');
      const output = `${result.stdout}\n${result.stderr}`;
      assert.match(output, /TokenWise plugin removed/i, `uninstall output should report removal:\n${short(output)}`);
      assert.ok(output.includes(main.tokenwiseConfigPath),
        `uninstall output should say the TokenWise config is kept:\n${short(output)}`);

      assert(!existsSync(main.pluginTarget), 'uninstall must remove the managed TokenWise plugin directory');
      assert(existsSync(path.join(main.unrelatedPluginDir, 'package.json')),
        'uninstall must preserve unrelated sibling plugin directories');
      assert.deepEqual(await readJson(main.opencodeConfigPath), main.opencodeSeed,
        'uninstall must preserve the user OpenCode config and its other plugin/settings');
      assert(existsSync(main.tokenwiseConfigPath), 'uninstall must keep the TokenWise config file');
      assert.deepEqual(await readFile(main.tokenwiseConfigPath), configBytesBeforeUninstall,
        'uninstall must not modify the TokenWise config');
      assert.deepEqual(await snapshotTree(main.xdgState), stateBefore, 'uninstall must preserve TokenWise state');
      assert.deepEqual(await snapshotTree(repoDir), repoBefore, 'uninstall must not modify repository files');
      assert.deepEqual(await snapshotTree(path.join(main.home, '.config')), homeConfigBefore,
        'uninstall must not touch $HOME/.config');

      const changed = changedPaths(xdgBefore, await snapshotTree(main.xdgConfig));
      assert(changed.length > 0, 'uninstall must remove the tokenwise plugin files');
      for (const key of changed) {
        assert(key.startsWith(`${PLUGIN_DIR_REL}/`), `uninstall must not touch ${key}`);
      }
      for (const key of changed) {
        assert(!(key in (await snapshotTree(main.xdgConfig))), `uninstall left managed file behind: ${key}`);
      }
      await assertNoTempRegistrationDirs(main);
      assert.equal(mock.requests.length, requestStart, 'uninstall must not call quota or model routes');
    });

    // ---- 9. OpenCode after uninstall -------------------------------------
    await test('installed OpenCode no longer loads TokenWise after uninstall', async () => {
      if (!opencodeAvailable) {
        skip('OpenCode post-uninstall proof', opencodeSkipReason || 'OpenCode unavailable');
        return;
      }
      const agents = await listAgentsStandalone(main);
      assert(!agents.some((agent) => agent?.id === 'tokenwise'),
        'TokenWise agent must not be auto-loaded after uninstall');
      assert(agents.some((agent) => agent?.id === 'build'), 'OpenCode must remain usable after uninstall');
    });

    // ---- 10. no confirmation without --yes ------------------------------
    await test('install without --yes rejects non-interactive/piped consent and writes nothing', async () => {
      const layout = await createLayout({ name: 'no-yes', repoDir, seed: true });
      const xdgBefore = await snapshotTree(layout.xdgConfig);
      const repoBefore = await snapshotTree(repoDir);
      const result = await runCli(layout, ['install', '--base-url', mock.baseUrl], { stdin: 'y\n' });
      assert(!result.timedOut, 'install without --yes must not wait for input on a pipe');
      assert.notEqual(result.code, 0, `install without --yes must fail\nSTDOUT:\n${short(result.stdout)}\nSTDERR:\n${short(result.stderr)}`);
      const output = `${result.stdout}\n${result.stderr}`;
      assert.match(output, /confirmation required|--yes/i, `install without --yes must explain confirmation/--yes:\n${short(output)}`);
      assert.match(output, /overage|extra usage|credits/i, `confirmation refusal should mention overage responsibilities:\n${short(output)}`);
      assert(!existsSync(layout.tokenwiseConfigPath), 'install without confirmation must not create TokenWise config');
      assert.deepEqual(await snapshotTree(layout.xdgConfig), xdgBefore, 'install without confirmation must not change any config');
      assert.deepEqual(await snapshotTree(repoDir), repoBefore, 'install without confirmation must not change repository config');
    });

    // ---- 11. invalid auth guidance on install ----------------------------
    await test('install against a 401 host gives auth guidance and writes no partial config or registration', async () => {
      const layout = await createLayout({ name: 'auth', repoDir, seed: true });
      const xdgBefore = await snapshotTree(layout.xdgConfig);
      const repoBefore = await snapshotTree(repoDir);
      const requestStart = mock.requests.length;
      mock.setMode('auth');
      try {
        const result = await runCli(layout, ['install', '--base-url', mock.baseUrl, '--yes', '--no-enrichment']);
        assert(!result.timedOut, 'install with 401 must not hang');
        assert.notEqual(result.code, 0, `install must fail when quota host returns 401\nSTDOUT:\n${short(result.stdout)}\nSTDERR:\n${short(result.stderr)}`);
        assertAuthGuidance(result, 'install 401');
        assert(!existsSync(layout.tokenwiseConfigPath), 'failed install must not create TokenWise config');
        assert.deepEqual(await snapshotTree(layout.xdgConfig), xdgBefore, 'failed install must not change any config');
        assert.deepEqual(await snapshotTree(repoDir), repoBefore, 'failed install must not change repository config');
        const requests = mock.requests.slice(requestStart);
        assert(requests.length > 0, 'failed install should have attempted the quota host');
        assert(requests.every((request) => request.path.startsWith('/api/quota/') && request.method === 'GET'),
          'failed install must only issue loopback quota GET requests');
        assert(requests.every((request) => request.headers.authorization === undefined && request.headers.cookie === undefined),
          'failed install must not send credentials');
      } finally {
        mock.setMode('ok');
      }
    });

    // ---- 12. managed OpenChamber install in a plain shell ----------------
    await test('install --managed --yes in a plain shell writes quotaSource managed config for confirmed subscriptions, registers plugin, and persists no secrets', async () => {
      assert.equal(managed.env.OPENCHAMBER_AGENT_TOOL_URL, undefined, 'plain shell must not have the host tool URL');
      assert.equal(managed.env.OPENCHAMBER_AGENT_TOOL_TOKEN, undefined, 'plain shell must not have the host tool token');
      const xdgBefore = await snapshotTree(managed.xdgConfig);
      const repoBefore = await snapshotTree(repoDir);
      const homeConfigBefore = await snapshotTree(path.join(managed.home, '.config'));
      const requestStart = mock.requests.length;

      const result = assertCli(await runCli(managed, ['install', '--managed', '--yes']), 0, 'install --managed');
      const output = `${result.stdout}\n${result.stderr}`;
      assert.match(output, /quota is NOT verified yet|installed, but quota/i,
        `managed plain-shell install must report pending/unverified quota:\n${short(output)}`);
      assert.match(output, /managed usage channel|quotaSource "managed"/i,
        `managed install output must identify quotaSource managed:\n${short(output)}`);
      assert.match(output, /Agent usage tool \(usage\.read\)/i,
        `managed install output must state the Agent usage tool prerequisite:\n${short(output)}`);
      assert.match(output, /OpenCode plugin:/i, `managed install output must identify plugin registration:\n${short(output)}`);
      assert.ok(result.stdout.includes(managed.tokenwiseConfigPath), 'managed install output must identify config path');
      assert.ok(!output.includes(FAKE_AGENT_TOOL_TOKEN), 'managed install must not print a host token');
      assert.equal(mock.requests.length, requestStart, 'plain-shell managed install must not contact a host or managed channel');

      assert(existsSync(managed.tokenwiseConfigPath), `managed install must create ${managed.tokenwiseConfigPath}`);
      await assertPrivateFile(managed.tokenwiseConfigPath, 'managed TokenWise config');
      const config = await readJson(managed.tokenwiseConfigPath);
      assert.equal(config.quotaSource, 'managed', 'managed install must write quotaSource:"managed"');
      assert.equal(Object.hasOwn(config, 'baseUrl'), false, 'managed config must not contain baseUrl');
      sortedSubscriptions(config);
      const unsupportedKeys = Object.keys(config).filter((key) => !CONFIG_KEYS.has(key));
      assert.deepEqual(unsupportedKeys, [], `managed config contains unsupported keys: ${unsupportedKeys.join(', ')}`);
      assert(!Object.keys(config).some((key) => /token|cookie|secret|auth|credential|api.?key|password/i.test(key)),
        `managed config must not contain credential keys: ${Object.keys(config).join(', ')}`);
      const configText = await readFile(managed.tokenwiseConfigPath, 'utf8');
      assert(!configText.includes(FAKE_AGENT_TOOL_TOKEN), 'managed config must not persist the host token');
      assert(!/OPENCHAMBER_AGENT_TOOL/i.test(configText), 'managed config must not persist host tool env details');

      await assertTokenwisePluginRegistered(managed);
      assertInstallConfigChanges(xdgBefore, await snapshotTree(managed.xdgConfig));
      assert.deepEqual(await snapshotTree(repoDir), repoBefore, 'managed install must not change repository config');
      assert.deepEqual(await snapshotTree(path.join(managed.home, '.config')), homeConfigBefore,
        'managed install must honor XDG_CONFIG_HOME and leave $HOME/.config untouched');
      await assertNoSecretInTree(managed.xdgConfig, FAKE_AGENT_TOOL_TOKEN, 'managed install');

      // In a plain shell doctor reports pending (exit 3) instead of claiming ready.
      const pending = assertCli(await runCli(managed, ['doctor']), 3, 'managed doctor plain shell');
      const pendingOutput = `${pending.stdout}\n${pending.stderr}`;
      assert.match(pendingOutput, /\[ok\][^\n]*plugin registration/i, `plain managed doctor missing plugin check:\n${short(pendingOutput)}`);
      assert.match(pendingOutput, /\[pending\][^\n]*quota source[^\n]*managed/i,
        `plain managed doctor must mark managed quota pending:\n${short(pendingOutput)}`);
      assert.match(pendingOutput, /Agent usage tool \(usage\.read\)/i, 'plain managed doctor must state prerequisite');
      assert(!/^Ready:/m.test(pendingOutput), 'plain managed doctor must not claim ready');
      assert.equal(mock.requests.length, requestStart, 'plain-shell managed doctor must not contact host/channel');
    });

    // ---- 13. managed opt out of enrichment before offline routing -------
    await test('managed install rerun with --no-enrichment preserves managed config and registration for offline routing', async () => {
      const pluginBefore = await snapshotTree(managed.pluginTarget);
      const opencodeBefore = await readFile(managed.opencodeConfigPath);
      const xdgBefore = await snapshotTree(managed.xdgConfig);
      assertCli(await runCli(managed, ['install', '--managed', '--yes', '--no-enrichment']), 0, 'managed --no-enrichment');
      const config = await readJson(managed.tokenwiseConfigPath);
      assert.equal(config.quotaSource, 'managed', 'managed rerun must keep quotaSource managed');
      assert.equal(config.enrichment, false, 'managed --no-enrichment must disable enrichment');
      sortedSubscriptions(config);
      assert.equal(Object.hasOwn(config, 'baseUrl'), false, 'managed config must remain free of baseUrl');
      assert.deepEqual(await readFile(managed.opencodeConfigPath), opencodeBefore,
        'managed --no-enrichment rerun must not rewrite user OpenCode config');
      assert.deepEqual(await snapshotTree(managed.pluginTarget), pluginBefore,
        'managed --no-enrichment rerun must not rewrite plugin registration');
      const changed = changedPaths(xdgBefore, await snapshotTree(managed.xdgConfig));
      assert(changed.length === 0 || (changed.length === 1 && changed[0] === 'tokenwise/config.json'),
        `managed --no-enrichment may only update tokenwise/config.json; changed: ${changed.join(', ')}`);
      await assertTokenwisePluginRegistered(managed);
    });

    // ---- 14. managed doctor with injected host tool fixture -------------
    await test('doctor verifies managed quota through OPENCHAMBER_AGENT_TOOL_URL/TOKEN fixture and does not persist or print the token', async () => {
      const managedEnv = {
        ...managed.env,
        OPENCHAMBER_AGENT_TOOL_URL: `${mock.baseUrl}${AGENT_TOOL_PATH}`,
        OPENCHAMBER_AGENT_TOOL_TOKEN: FAKE_AGENT_TOOL_TOKEN,
      };
      const xdgBefore = await snapshotTree(managed.xdgConfig);
      const stateBefore = await snapshotTree(managed.xdgState);
      const requestStart = mock.requests.length;

      const result = assertCli(await runCli(managed, ['doctor'], { env: managedEnv }), 0, 'managed doctor');
      const output = `${result.stdout}\n${result.stderr}`;
      assert.match(output, /\[ok\][^\n]*plugin registration/i, `managed doctor missing plugin registration check:\n${short(output)}`);
      assert.match(output, /\[ok\][^\n]*config/i, `managed doctor missing config check:\n${short(output)}`);
      assert.match(output, /\[ok\][^\n]*quota source[^\n]*managed usage channel/i,
        `managed doctor must verify managed usage channel:\n${short(output)}`);
      assert.match(output, /\[ok\][^\n]*openai[^\n]*fresh quota/i, `managed doctor missing OpenAI quota check:\n${short(output)}`);
      assert.match(output, /\[ok\][^\n]*claude-agent[^\n]*fresh quota/i, `managed doctor missing Claude quota check:\n${short(output)}`);
      assert.match(output, /\[ok\][^\n]*opencode-go[^\n]*fresh quota/i, `managed doctor missing OpenCode Go quota check:\n${short(output)}`);
      assert.match(output, /Ready:/i, `managed doctor should report ready:\n${short(output)}`);
      assert(!output.includes(FAKE_AGENT_TOOL_TOKEN), 'managed doctor output must never print the injected token');

      const requests = mock.requests.slice(requestStart);
      assertAgentToolRequests(requests, FAKE_AGENT_TOOL_TOKEN, 'managed doctor');
      assert(requests.every((request) => request.path === AGENT_TOOL_PATH),
        'managed doctor must use the managed agent tool, not a loopback quota endpoint');
      assert.deepEqual(await snapshotTree(managed.xdgConfig), xdgBefore, 'managed doctor must be read-only for config');
      assert.deepEqual(await snapshotTree(managed.xdgState), stateBefore, 'managed doctor must be read-only for state');
      await assertNoSecretInTree(managed.xdgConfig, FAKE_AGENT_TOOL_TOKEN, 'managed doctor');
      await assertNoSecretInTree(managed.xdgState, FAKE_AGENT_TOOL_TOKEN, 'managed doctor');
    });

    // ---- 15. managed route dry-run with simulated catalog ----------------
    await test('route dry-run uses managed quota channel with simulated catalog, selects a confirmed model, and does not persist or print the token', async () => {
      const managedEnv = {
        ...managed.env,
        OPENCHAMBER_AGENT_TOOL_URL: `${mock.baseUrl}${AGENT_TOOL_PATH}`,
        OPENCHAMBER_AGENT_TOOL_TOKEN: FAKE_AGENT_TOOL_TOKEN,
      };
      const request = simulatedRouteRequest('ses_tokenwise_setup_e2e_managed_route');
      const configBefore = await readFile(managed.tokenwiseConfigPath);
      const requestStart = mock.requests.length;

      const result = assertCli(
        await runCli(managed, ['route', '--pretty'], { env: managedEnv, stdin: `${JSON.stringify(request)}\n` }),
        0,
        'managed route dry-run',
      );
      assertRoutedOutput(result, ['openai', 'claude-agent', 'opencode-go'], 'managed route dry-run');
      const output = `${result.stdout}\n${result.stderr}`;
      assert(!output.includes(FAKE_AGENT_TOOL_TOKEN), 'managed route output must never print the injected token');

      const requests = mock.requests.slice(requestStart);
      assertAgentToolRequests(requests, FAKE_AGENT_TOOL_TOKEN, 'managed route dry-run');
      assert(requests.every((request) => request.path === AGENT_TOOL_PATH),
        'managed route must use the managed agent tool, not a loopback quota endpoint');
      assert.deepEqual(await readFile(managed.tokenwiseConfigPath), configBefore,
        'managed route must not modify the TokenWise config');
      assert.deepEqual(await readJson(managed.opencodeConfigPath), managed.opencodeSeed,
        'managed route must not modify user OpenCode config');
      await assertNoSecretInTree(managed.xdgConfig, FAKE_AGENT_TOOL_TOKEN, 'managed route');
      await assertNoSecretInTree(managed.xdgState, FAKE_AGENT_TOOL_TOKEN, 'managed route');
    });
  } finally {
    if (activeMock) await activeMock.close().catch(() => {});
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }

  const failed = results.filter((result) => !result.ok);
  const skipped = results.filter((result) => result.skipped);
  log('');
  log(`Summary: ${results.length - failed.length - skipped.length} passed, ${failed.length} failed, ${skipped.length} skipped`);
  if (failed.length > 0 && !opts.verbose) {
    for (const failure of failed) {
      log(`- ${failure.name}: ${failure.error?.message || String(failure.error)}`);
    }
  }
  return failed.length > 0 ? 1 : 0;
}

try {
  process.exitCode = await main();
} catch (error) {
  process.stderr.write(`Harness error: ${error?.stack || String(error)}\n`);
  if (activeMock) await activeMock.close().catch(() => {});
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  process.exitCode = 1;
}
