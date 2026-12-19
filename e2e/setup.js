#!/usr/bin/env node
/**
 * TokenWise black-box acceptance harness for one-command setup.
 *
 *   node e2e/setup.js [--verbose]
 *
 * The harness copies the package to a temporary "downloaded repository" and
 * runs the real CLI with isolated HOME/XDG directories and a fake usage tool.
 * The skill lifecycle also installs tarballs and checks the OpenCode skill API.
 */
import assert from 'node:assert/strict';
import { AGENT_TOOL_PATH, FAKE_AGENT_TOOL_TOKEN, startAgentTool } from './openchamber.js';
import { skillAssetPath, skillID, startDiscoveryServer, tokenwiseSkills, waitFor } from './discovery.js';
import { parseRoutingSkill } from '../src/skill.js';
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
const SUPPORTED_SUBSCRIPTIONS = ['claude-agent', 'openai', 'opencode-go'];
const CONFIG_KEYS = new Set(['stateDir', 'policy', 'enrichment']);
const PLUGIN_DIR_REL = 'opencode/plugins/tokenwise';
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

async function installPacked(layout, source, label) {
  const distribution = path.join(layout.base, label);
  const installation = path.join(distribution, 'installation');
  await mkdir(distribution, { recursive: true });
  try {
    const pack = assertCli(await runProcess('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', distribution],
      { cwd: source, env: layout.env }), 0, 'npm pack');
    const [archive] = JSON.parse(pack.stdout);
    assert(archive.files.some(({ path: filename }) => filename === 'src/skills/tokenwise-routing/SKILL.md'));
    assertCli(await runProcess('npm', [
      'install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock', '--prefix', installation,
      path.join(distribution, archive.filename),
    ], { cwd: layout.projectDir, env: layout.env }), 0, 'npm install local tarball');
    const repoDir = path.join(installation, 'node_modules', '@cdemi', 'tokenwise');
    const result = await runCli({ ...layout, repoDir }, ['install', '--providers', 'openai', '--yes', '--no-enrichment', '--json']);
    return JSON.parse(assertCli(result, 0, label).stdout);
  } finally {
    await rm(distribution, { recursive: true, force: true });
  }
}

async function discoverSkills(layout, env) {
  const server = await startDiscoveryServer({ project: layout.projectDir, env });
  try {
    // Cold catalog reads can answer before the location activates its plugins.
    await waitFor(async () => (await server.list('plugin')).length > 0, { message: 'location plugin activation' });
    return tokenwiseSkills(await server.list('skill'));
  } finally {
    await server.stop();
  }
}

function usageData() {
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
  const now = Date.now();
  return { providers: ['codex', 'claude', 'opencode-go', 'openrouter'].map(id =>
    quotaRecord(id, now) ?? { ...quotaRecord('codex', now), providerId: id }) };
}

function assertAgentToolRequests(requests, token, label) {
  assert(requests.length > 0, `${label}: expected managed agent-tool request(s), got none`);
  for (const request of requests) {
    assert.equal(request.method, 'POST', `${label}: managed tool requests must be POST`);
    assert.equal(request.path, AGENT_TOOL_PATH, `${label}: unexpected request path ${request.path}`);
    assert.deepEqual(request.body, { tool: 'openchamber_usage', input: { action: 'usage.read' } },
      `${label}: managed tool request body must be {tool:'openchamber_usage',input:{action:'usage.read'}}`);
    assert.equal(request.headers.authorization, `Bearer ${token}`);
    assert.equal(request.headers.cookie, undefined);
    assert.equal(request.headers['x-api-key'], undefined);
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
  for (const relative of ['package.json', 'src/plugin.js', 'bin/tokenwise.js', skillAssetPath, '.tokenwise-registration.json']) {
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
  assert.equal(marker.files['src/skills/tokenwise-routing/SKILL.md'],
    createHash('sha256').update(await readFile(path.join(target, skillAssetPath))).digest('hex'));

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

  let disabled = false;
  const mock = await startAgentTool(() => {
    if (disabled) throw new Error('The usage tool is turned off in OpenChamber settings');
    return usageData();
  });
  activeMock = mock;
  const main = await createLayout({ name: 'main', repoDir, seed: true });
  Object.assign(main.env, mock.env);
  const managed = await createLayout({ name: 'managed', repoDir, seed: true });

  try {
    await test('install --yes discovers supported subscriptions, writes private XDG config, and registers user-level plugin', async () => {
      const xdgBefore = await snapshotTree(main.xdgConfig);
      const repoBefore = await snapshotTree(repoDir);
      const homeConfigBefore = await snapshotTree(path.join(main.home, '.config'));
      const requestStart = mock.requests.length;

      const result = assertCli(await runCli(main, ['install', '--yes']), 0, 'install');
      const output = `${result.stdout}\n${result.stderr}`;
      assert.match(output, /TokenWise is set up/i, `real setup output missing success line:\n${short(output)}`);
      assert.match(output, /OpenChamber Settings → General → Usage limits \(the agent usage tool\)/);
      assert(!output.includes(FAKE_AGENT_TOOL_TOKEN));
      await assertNoSecretInTree(main.xdgConfig, FAKE_AGENT_TOOL_TOKEN, 'install');
      assert.match(output, /overage|extra usage|credits/i, `setup output must mention the overage-off responsibility:\n${short(output)}`);
      assert.ok(result.stdout.includes(main.tokenwiseConfigPath), `setup output must identify the created config path:\n${short(result.stdout)}`);
      assert.match(result.stdout, /OpenCode plugin:/i, `setup output must identify plugin registration:\n${short(result.stdout)}`);
      for (const id of SUPPORTED_SUBSCRIPTIONS) {
        assert.ok(result.stdout.includes(id), `setup output must list confirmed subscription ${id}:\n${short(result.stdout)}`);
      }

      assert(existsSync(main.tokenwiseConfigPath), `install must create ${main.tokenwiseConfigPath}`);
      await assertPrivateFile(main.tokenwiseConfigPath, 'TokenWise config');
      const config = await readJson(main.tokenwiseConfigPath);
      assert.equal(typeof config, 'object');
      assert.equal(config.enrichment, true);
      const unsupportedKeys = Object.keys(config).filter((key) => !CONFIG_KEYS.has(key));
      assert.deepEqual(unsupportedKeys, [], `config contains unsupported keys: ${unsupportedKeys.join(', ')}`);
      assert(!Object.keys(config).some((key) => /token|cookie|secret|auth|credential|api.?key|password/i.test(key)),
        `config must not contain credential keys: ${Object.keys(config).join(', ')}`);
      sortedSubscriptions(config);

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

      assertAgentToolRequests(mock.requests.slice(requestStart), FAKE_AGENT_TOOL_TOKEN, 'install');
      debug('install output:', result.stdout.trim().split('\n').join(' | '));
    });

    await test('rerunning install is safe and idempotent (no duplicate registration or config rewrite)', async () => {
      const configBytesBefore = await readFile(main.tokenwiseConfigPath);
      const configStatBefore = await stat(main.tokenwiseConfigPath);
      const opencodeBytesBefore = await readFile(main.opencodeConfigPath);
      const pluginSnapshotBefore = await snapshotTree(main.pluginTarget);
      const xdgBefore = await snapshotTree(main.xdgConfig);
      const repoBefore = await snapshotTree(repoDir);
      const requestStart = mock.requests.length;

      const result = assertCli(await runCli(main, ['install', '--yes']), 0, 'install rerun');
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
      assertAgentToolRequests(mock.requests.slice(requestStart), FAKE_AGENT_TOOL_TOKEN, 'install rerun');
    });

    await test('install --no-enrichment keeps subscriptions/plugin intact and disables network enrichment for route dry-run', async () => {
      const opencodeBefore = await readFile(main.opencodeConfigPath);
      const pluginSnapshotBefore = await snapshotTree(main.pluginTarget);
      const xdgBefore = await snapshotTree(main.xdgConfig);
      const result = assertCli(
        await runCli(main, ['install', '--yes', '--no-enrichment']),
        0,
        'install --no-enrichment',
      );
      const config = await readJson(main.tokenwiseConfigPath);
      assert.equal(config.enrichment, false, '--no-enrichment must set enrichment false in the installed config');
      sortedSubscriptions(config);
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

    await test('doctor checks registration and every confirmed subscription against fresh OpenChamber quota and is read-only', async () => {
      const xdgBefore = await snapshotTree(main.xdgConfig);
      const stateBefore = await snapshotTree(main.xdgState);
      const repoBefore = await snapshotTree(repoDir);
      const requestStart = mock.requests.length;

      const result = assertCli(await runCli(main, ['doctor']), 0, 'doctor');
      const output = `${result.stdout}\n${result.stderr}`;
      assert.match(output, /\[ok\][^\n]*plugin registration/i, `doctor output missing plugin registration check:\n${short(output)}`);
      assert.match(output, /\[ok\] skill bundle: .*Runtime visibility is not checked/);
      assert.match(output, /\[ok\][^\n]*config/i, `doctor output missing config check:\n${short(output)}`);
      assert.match(output, /\[ok\][^\n]*quota source/i, `doctor output missing quota source check:\n${short(output)}`);
      assert.match(output, /\[ok\][^\n]*openai[^\n]*fresh quota/i, `doctor output missing OpenAI quota check:\n${short(output)}`);
      assert.match(output, /\[ok\][^\n]*claude-agent[^\n]*fresh quota/i, `doctor output missing Claude quota check:\n${short(output)}`);
      assert.match(output, /\[ok\][^\n]*opencode-go[^\n]*fresh quota/i, `doctor output missing OpenCode Go quota check:\n${short(output)}`);
      assert.match(output, /Ready:/i, `doctor should report ready:\n${short(output)}`);
      assert(!output.includes(FAKE_AGENT_TOOL_TOKEN));

      assertAgentToolRequests(mock.requests.slice(requestStart), FAKE_AGENT_TOOL_TOKEN, 'doctor');
      assert.deepEqual(await snapshotTree(main.xdgConfig), xdgBefore, 'doctor must be read-only for config');
      assert.deepEqual(await snapshotTree(main.xdgState), stateBefore, 'doctor must be read-only for state');
      assert.deepEqual(await snapshotTree(repoDir), repoBefore, 'doctor must not change repository config');
    });

    await test('a disabled tool blocks detection and verification instead of allowing pending setup', async () => {
      const layout = await createLayout({ name: 'disabled', repoDir });
      const before = await snapshotTree(layout.xdgConfig);
      disabled = true;
      try {
        const install = assertCli(await runCli(layout, ['install', '--providers', 'openai', '--yes'], {
          env: { ...layout.env, ...mock.env },
        }), 1, 'disabled install');
        const doctor = assertCli(await runCli(main, ['doctor']), 2, 'disabled doctor');
        for (const result of [install, doctor]) {
          const output = `${result.stdout}${result.stderr}`;
          assert.match(output, /disabled.*Usage limits \(the agent usage tool\)/);
          assert(!output.includes(FAKE_AGENT_TOOL_TOKEN));
        }
        assert.deepEqual(await snapshotTree(layout.xdgConfig), before);
      } finally {
        disabled = false;
      }
    });

    await test('route dry-run uses the installed config, live OpenChamber quota, and a simulated catalog (exit 0 route)', async () => {
      const request = simulatedRouteRequest('ses_tokenwise_setup_e2e_route');
      const xdgBefore = await snapshotTree(main.xdgConfig);
      const requestStart = mock.requests.length;
      const result = assertCli(
        await runCli(main, ['route', '--pretty'], { stdin: `${JSON.stringify(request)}\n` }),
        0,
        'route dry-run',
      );
      assertRoutedOutput(result, ['openai', 'claude-agent', 'opencode-go'], 'route dry-run');
      assert(!`${result.stdout}${result.stderr}`.includes(FAKE_AGENT_TOOL_TOKEN));
      await assertNoSecretInTree(main.xdgState, FAKE_AGENT_TOOL_TOKEN, 'route dry-run');
      assertAgentToolRequests(mock.requests.slice(requestStart), FAKE_AGENT_TOOL_TOKEN, 'route dry-run');
      assert.deepEqual(await snapshotTree(main.xdgConfig), xdgBefore, 'route dry-run must not change config');
    });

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

    await test('install without --yes rejects non-interactive/piped consent and writes nothing', async () => {
      const layout = await createLayout({ name: 'no-yes', repoDir, seed: true });
      const xdgBefore = await snapshotTree(layout.xdgConfig);
      const repoBefore = await snapshotTree(repoDir);
      const result = await runCli(layout, ['install', '--providers', 'openai'], { stdin: 'y\n' });
      assert(!result.timedOut, 'install without --yes must not wait for input on a pipe');
      assert.notEqual(result.code, 0, `install without --yes must fail\nSTDOUT:\n${short(result.stdout)}\nSTDERR:\n${short(result.stderr)}`);
      const output = `${result.stdout}\n${result.stderr}`;
      assert.match(output, /confirmation required|--yes/i, `install without --yes must explain confirmation/--yes:\n${short(output)}`);
      assert.match(output, /overage|extra usage|credits/i, `confirmation refusal should mention overage responsibilities:\n${short(output)}`);
      assert(!existsSync(layout.tokenwiseConfigPath), 'install without confirmation must not create TokenWise config');
      assert.deepEqual(await snapshotTree(layout.xdgConfig), xdgBefore, 'install without confirmation must not change any config');
      assert.deepEqual(await snapshotTree(repoDir), repoBefore, 'install without confirmation must not change repository config');
    });

    await test('install --providers in a plain shell writes a pending config for confirmed subscriptions, registers plugin, and persists no secrets', async () => {
      assert.equal(managed.env.OPENCHAMBER_AGENT_TOOL_URL, undefined, 'plain shell must not have the host tool URL');
      assert.equal(managed.env.OPENCHAMBER_AGENT_TOOL_TOKEN, undefined, 'plain shell must not have the host tool token');
      const xdgBefore = await snapshotTree(managed.xdgConfig);
      const repoBefore = await snapshotTree(repoDir);
      const homeConfigBefore = await snapshotTree(path.join(managed.home, '.config'));
      const requestStart = mock.requests.length;

      const result = assertCli(await runCli(managed, ['install', '--providers', SUPPORTED_SUBSCRIPTIONS.join(','), '--yes']), 0, 'install --providers');
      const output = `${result.stdout}\n${result.stderr}`;
      assert.match(output, /pending until the first tokenwise: prompt/i,
        `managed plain-shell install must report pending/unverified quota:\n${short(output)}`);
      assert.match(output, /OpenChamber Settings → General → Usage limits \(the agent usage tool\)/i,
        `managed install output must state the agent usage tool prerequisite:\n${short(output)}`);
      assert.match(output, /OpenCode plugin:/i, `managed install output must identify plugin registration:\n${short(output)}`);
      assert.ok(result.stdout.includes(managed.tokenwiseConfigPath), 'managed install output must identify config path');
      assert.ok(!output.includes(FAKE_AGENT_TOOL_TOKEN), 'managed install must not print a host token');
      assert.equal(mock.requests.length, requestStart, 'plain-shell managed install must not contact a host or managed channel');

      assert(existsSync(managed.tokenwiseConfigPath), `managed install must create ${managed.tokenwiseConfigPath}`);
      await assertPrivateFile(managed.tokenwiseConfigPath, 'managed TokenWise config');
      const config = await readJson(managed.tokenwiseConfigPath);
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
      assert.match(pendingOutput, /\[pending\][^\n]*quota source[^\n]*OpenChamber/i,
        `plain managed doctor must mark managed quota pending:\n${short(pendingOutput)}`);
      assert.match(pendingOutput, /OpenChamber Settings → General → Usage limits \(the agent usage tool\)/i, 'plain managed doctor must state prerequisite');
      assert(!/^Ready:/m.test(pendingOutput), 'plain managed doctor must not claim ready');
      assert.equal(mock.requests.length, requestStart, 'plain-shell managed doctor must not contact host/channel');
    });

    await test('managed install rerun with --no-enrichment preserves managed config and registration for offline routing', async () => {
      const pluginBefore = await snapshotTree(managed.pluginTarget);
      const opencodeBefore = await readFile(managed.opencodeConfigPath);
      const xdgBefore = await snapshotTree(managed.xdgConfig);
      assertCli(await runCli(managed, ['install', '--yes', '--no-enrichment']), 0, 'managed --no-enrichment');
      const config = await readJson(managed.tokenwiseConfigPath);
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

    await test('pending setup blocks without a channel, accepts offline replay and verifies in OpenChamber', async () => {
      const request = simulatedRouteRequest('ses_pending');
      const blocked = assertCli(await runCli(managed, ['route'], { stdin: JSON.stringify(request) }), 2, 'missing channel');
      assert.match(JSON.parse(blocked.stdout).reasons[0], /TokenWise needs OpenChamber/);
      const replay = assertCli(await runCli(managed, ['route'], {
        stdin: JSON.stringify({ ...request, usageRead: usageData() }),
      }), 0, 'offline replay');
      assertRoutedOutput(replay, SUPPORTED_SUBSCRIPTIONS, 'offline replay');
      const env = { ...managed.env, ...mock.env };
      assertCli(await runCli(managed, ['doctor'], { env }), 0, 'verification in OpenChamber');
    });

    await test('GET /api/skill discovers the packed skill, refreshes on upgrade and removes it on uninstall', async () => {
      const layout = await createLayout({ name: 'packed', repoDir });
      const env = { ...layout.env, ...mock.env };
      const managedConfig = path.join(layout.base, 'opencode.managed.json');
      await writeJson(managedConfig, { skills: [], plugins: ['-opencode.browser', '-opencode.tool.codemode-agents'] });
      env.OPENCODE_CONFIG = managedConfig;
      const first = await installPacked(layout, REPO_ROOT, 'install packed TokenWise');
      assert.equal(first.status, 'installed');
      const source = await readFile(path.join(REPO_ROOT, skillAssetPath), 'utf8');
      const expected = parseRoutingSkill(source);
      assert.deepEqual(await discoverSkills(layout, layout.env), [], 'plain OpenCode must not advertise the skill');
      assert.deepEqual(await discoverSkills(layout, env), [expected]);
      assert.equal((await installPacked(layout, REPO_ROOT, 'reinstall the identical archive')).status, 'unchanged');

      disabled = true;
      const before = mock.requests.length;
      try {
        assert.deepEqual(await discoverSkills(layout, env), [expected], 'disabled quota must not hide setup guidance');
        assert.equal(mock.requests.length, before, 'discovery must not query quota');
      } finally {
        disabled = false;
      }

      const upgradeSource = path.join(layout.base, 'upgrade-source');
      await copyDownloadedRepo(upgradeSource);
      const manifestPath = path.join(upgradeSource, 'package.json');
      const manifest = await readJson(manifestPath);
      await writeJson(manifestPath, { ...manifest, version: '0.0.0-skill-upgrade-e2e' });
      const updatedSource = `${source}\nSynthetic upgrade marker.\n`;
      await writeFile(path.join(upgradeSource, skillAssetPath), updatedSource);
      const update = await installPacked(layout, upgradeSource, 'upgrade packed TokenWise');
      await rm(upgradeSource, { recursive: true });
      assert.equal(update.registration.changed, true);
      assert.equal((await readJson(path.join(layout.pluginTarget, 'package.json'))).version, '0.0.0-skill-upgrade-e2e');
      assert.deepEqual(await discoverSkills(layout, env), [parseRoutingSkill(updatedSource)]);

      const installedAsset = path.join(layout.pluginTarget, skillAssetPath);
      for (const [status, damage] of [
        ['missing', () => rm(installedAsset)],
        ['invalid', () => writeFile(installedAsset, `${updatedSource}\nUnexpected local edit.\n`)],
      ]) {
        await damage();
        const check = assertCli(await runCli(layout, ['doctor', '--json']), 2, `doctor ${status} skill`);
        assert.match(JSON.parse(check.stdout).checks.find(item => item.name === 'skill bundle')?.detail, new RegExp(status));
        assert.equal((await installPacked(layout, REPO_ROOT, `repair ${status} skill`)).registration.changed, true);
      }

      assertCli(await runCli(layout, ['uninstall']), 0, 'uninstall packed TokenWise');
      assert.deepEqual(await discoverSkills(layout, env), []);
    });

    await test('GET /api/skill preserves individual user and project collisions across uninstall', async () => {
      const layout = await createLayout({ name: 'skill-collisions', repoDir });
      const env = { ...layout.env, ...mock.env };
      const targets = [
        path.join(layout.xdgConfig, 'opencode', 'skills', skillID, 'SKILL.md'),
        path.join(layout.projectDir, '.opencode', 'skills', skillID, 'SKILL.md'),
      ];
      for (const [index, target] of targets.entries()) {
        await mkdir(path.dirname(target), { recursive: true });
        const description = index === 0 ? 'Independent user skill' : 'Independent project skill';
        const content = `${description} body.`;
        const fullText = `---\nname: ${skillID}\ndescription: "${description}"\n---\n${content}\n`;
        await writeFile(target, fullText);
        assertCli(await runCli(layout, ['install', '--providers', 'openai', '--yes', '--no-enrichment']), 0, 'install with collision');
        const assertCollision = async () => {
          const found = await discoverSkills(layout, env);
          assert.equal(found.length, 1);
          assert.equal(found[0].path, target);
          assert.equal(found[0].description, description);
          assert.equal(found[0].content.trim(), content);
          assert.equal(await readFile(target, 'utf8'), fullText);
        };
        await assertCollision();
        assertCli(await runCli(layout, ['uninstall']), 0, 'uninstall with collision');
        await assertCollision();
        await rm(target);
      }
    });
  } finally {
    if (activeMock) await activeMock.close().catch(() => {});
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }

  const failed = results.filter((result) => !result.ok);
  log('');
  log(`Summary: ${results.length - failed.length} passed, ${failed.length} failed`);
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
