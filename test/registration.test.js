import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { pluginStatus, registerPlugin, unregisterPlugin } from '../src/registration.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MARKER_NAME = '.tokenwise-registration.json';

async function makeTempRoot(prefix) {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  await chmod(root, 0o700);
  return root;
}

async function makeFixturePackage(root, { version = '0.1.0', helper = 'fixture-v1', extra = false } = {}) {
  const packageDir = path.join(root, 'fixture-package');
  await mkdir(path.join(packageDir, 'src'), { recursive: true });
  await mkdir(path.join(packageDir, 'bin'), { recursive: true });
  await writeFile(path.join(packageDir, 'package.json'), `${JSON.stringify({
    name: '@cdemi/tokenwise',
    version,
    type: 'module',
    exports: { '.': './src/plugin.js' },
    bin: { tokenwise: './bin/tokenwise.js' },
  }, null, 2)}\n`);
  await writeFile(path.join(packageDir, 'src', 'helper.js'), `export const helperValue = ${JSON.stringify(helper)};\n`);
  await writeFile(path.join(packageDir, 'src', 'plugin.js'), [
    "import { helperValue } from './helper.js';",
    'export const fixtureHelper = helperValue;',
    "export default { id: 'tokenwise', setup() { return () => {}; } };",
    '',
  ].join('\n'));
  if (extra) await writeFile(path.join(packageDir, 'src', 'extra.js'), 'export const extra = true;\n');
  await writeFile(path.join(packageDir, 'bin', 'tokenwise.js'), '#!/usr/bin/env node\nconsole.log("fixture bin");\n');
  await chmod(path.join(packageDir, 'bin', 'tokenwise.js'), 0o755);
  return packageDir;
}

function registrationPath(configHome) {
  return path.join(configHome, 'opencode', 'plugins', 'tokenwise');
}

async function readMarker(configHome) {
  return JSON.parse(await readFile(path.join(registrationPath(configHome), MARKER_NAME), 'utf8'));
}

function isolatedEnv(root, configHome, extra = {}) {
  const home = path.join(root, 'home');
  return {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: home,
    XDG_CONFIG_HOME: configHome,
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
    TMPDIR: path.join(home, 'tmp'),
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

function opencodeVersion() {
  const child = spawnSync('opencode', ['--version'], {
    encoding: 'utf8',
    timeout: 15_000,
    env: {
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      HOME: path.join(tmpdir(), 'tokenwise-version-home'),
      LANG: 'C.UTF-8',
    },
  });
  if (child.error || child.status !== 0) return undefined;
  return (child.stdout || '').trim().split(/\s+/).pop()?.replace(/^v/, '');
}

async function sleep(ms) {
  await new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor(predicate, { timeoutMs = 15_000, intervalMs = 100, message = 'condition' } = {}) {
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

async function stopServer(child) {
  if (!child || child.exitCode !== null) return;
  const signal = sig => {
    try {
      if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, sig);
      else child.kill(sig);
    } catch {
      // Already gone.
    }
  };
  await new Promise(resolve => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    child.once('exit', finish);
    signal('SIGTERM');
    const timer = setTimeout(() => {
      if (child.exitCode === null) signal('SIGKILL');
      setTimeout(finish, 500);
    }, 5_000);
  });
}

async function startOpencodeServe({ root, configHome, project, extraEnv = {} }) {
  const env = isolatedEnv(root, configHome, extraEnv);
  await mkdir(path.join(env.HOME, 'tmp'), { recursive: true });
  const child = spawn('opencode', ['serve', '--hostname', '127.0.0.1', '--port', '0'], {
    cwd: project,
    env,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk.toString(); });
  child.stderr.on('data', chunk => { output += chunk.toString(); });
  try {
    await waitFor(
      () => {
        if (child.exitCode !== null) throw new Error(`OpenCode exited with ${child.exitCode}: ${output.slice(-1_000)}`);
        return /server password \S+/.test(output) && /server listening on http:\/\/\S+/.test(output);
      },
      { timeoutMs: 20_000, message: 'OpenCode sandbox server readiness' },
    );
  } catch (error) {
    await stopServer(child);
    throw error;
  }
  const password = /server password (\S+)/.exec(output)[1];
  const baseUrl = /server listening on (http:\/\/\S+)/.exec(output)[1];
  const headers = {
    authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`,
    'content-type': 'application/json',
  };
  return {
    env,
    child,
    async agents() {
      const response = await fetch(`${baseUrl}/api/agent`, { headers, signal: AbortSignal.timeout(10_000) });
      assert.equal(response.status, 200, `GET /api/agent failed: ${response.status}`);
      const body = await response.json();
      return body.data || [];
    },
    async stop() {
      await stopServer(child);
    },
  };
}

test('registerPlugin validates arguments and package shape with sanitized actionable errors', async () => {
  const root = await makeTempRoot('tokenwise-registration-validation-');
  try {
    await assert.rejects(
      registerPlugin({ configHome: 'relative/config', packageDir: REPO_ROOT }),
      error => error.code === 'invalid_argument' && /configHome must be an absolute path/.test(error.message),
    );
    await assert.rejects(
      registerPlugin({ configHome: path.join(root, 'config'), packageDir: 'relative/package' }),
      error => error.code === 'invalid_argument' && /packageDir must be an absolute path/.test(error.message),
    );
    await assert.rejects(
      registerPlugin({ configHome: path.join(root, 'config'), packageDir: path.join(root, 'missing') }),
      error => error.code === 'invalid_package' && /package root not found/.test(error.message)
        && !/[\r\n]/.test(error.message),
    );

    const fixture = await makeFixturePackage(root);
    const packageJson = path.join(fixture, 'package.json');
    await writeFile(packageJson, '{not json');
    await assert.rejects(
      registerPlugin({ configHome: path.join(root, 'config'), packageDir: fixture }),
      error => error.code === 'invalid_package' && /not valid JSON/.test(error.message),
    );
    await writeFile(packageJson, JSON.stringify({ name: 'tokenwise', version: '1.0.0', type: 'module' }));
    await assert.rejects(
      registerPlugin({ configHome: path.join(root, 'config'), packageDir: fixture }),
      error => error.code === 'invalid_package' && /name must be "@cdemi\/tokenwise"/.test(error.message),
    );
    await writeFile(packageJson, JSON.stringify({
      name: '@cdemi/tokenwise', version: '1.0.0', type: 'module',
      exports: { '.': './src/plugin.js' }, bin: { tokenwise: './bin/tokenwise.js' },
    }));
    await rm(path.join(fixture, 'bin'), { recursive: true, force: true });
    await assert.rejects(
      registerPlugin({ configHome: path.join(root, 'config'), packageDir: fixture }),
      error => error.code === 'invalid_package' && /missing its "bin" directory/.test(error.message),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('registerPlugin installs a self-contained copy, is idempotent, and updates safely', async () => {
  const root = await makeTempRoot('tokenwise-registration-install-');
  try {
    const configHome = path.join(root, 'xdg-config');
    const fixture = await makeFixturePackage(root, { version: '0.1.0', helper: 'fixture-v1' });
    const target = registrationPath(configHome);

    const first = await registerPlugin({ configHome, packageDir: fixture });
    assert.deepEqual(first, { path: target, changed: true });
    for (const relativePath of ['package.json', 'src/plugin.js', 'src/helper.js', 'bin/tokenwise.js', MARKER_NAME]) {
      assert(existsSync(path.join(target, relativePath)), `missing installed file ${relativePath}`);
    }
    const marker = await readMarker(configHome);
    assert.equal(marker.schemaVersion, 1);
    assert.equal(marker.kind, 'tokenwise-opencode-plugin-registration');
    assert.equal(marker.plugin.id, 'tokenwise');
    assert.equal(marker.plugin.name, '@cdemi/tokenwise');
    assert.equal(marker.plugin.version, '0.1.0');
    assert(marker.files['src/plugin.js']);
    assert.deepEqual(await pluginStatus({ configHome }), { path: target, installed: true });

    const markerBefore = await stat(path.join(target, MARKER_NAME));
    const second = await registerPlugin({ configHome, packageDir: fixture });
    assert.deepEqual(second, { path: target, changed: false });
    const markerAfter = await stat(path.join(target, MARKER_NAME));
    assert.equal(markerAfter.mtimeMs, markerBefore.mtimeMs);
    assert.equal(markerAfter.ino, markerBefore.ino);

    await writeFile(path.join(fixture, 'package.json'), `${JSON.stringify({
      name: '@cdemi/tokenwise', version: '0.2.0', type: 'module',
      exports: { '.': './src/plugin.js' }, bin: { tokenwise: './bin/tokenwise.js' },
    }, null, 2)}\n`);
    await writeFile(path.join(fixture, 'src', 'helper.js'), 'export const helperValue = "fixture-v2";\n');
    await writeFile(path.join(fixture, 'src', 'extra.js'), 'export const extra = true;\n');
    const updated = await registerPlugin({ configHome, packageDir: fixture });
    assert.deepEqual(updated, { path: target, changed: true });
    assert.equal((await readMarker(configHome)).plugin.version, '0.2.0');
    assert.match(await readFile(path.join(target, 'src', 'helper.js'), 'utf8'), /fixture-v2/);
    assert(existsSync(path.join(target, 'src', 'extra.js')));
    assert.deepEqual(await pluginStatus({ configHome }), { path: target, installed: true });

    await rm(path.join(fixture, 'src', 'extra.js'));
    const updatedAgain = await registerPlugin({ configHome, packageDir: fixture });
    assert.equal(updatedAgain.changed, true);
    assert(!existsSync(path.join(target, 'src', 'extra.js')), 'stale generated file must not remain after update');

    const siblingEntries = await readdir(path.join(configHome, 'opencode'));
    assert(!siblingEntries.some(name => name.startsWith('.tokenwise-registration-')), 'update must not leave staging or backup directories');

    await rm(fixture, { recursive: true, force: true });
    const module = await import(pathToFileURL(path.join(target, 'src', 'plugin.js')).href);
    assert.equal(module.default.id, 'tokenwise');
    assert.equal(module.fixtureHelper, 'fixture-v2');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('registerPlugin upgrades a copied plugin registration created under the legacy package name', async () => {
  const root = await makeTempRoot('tokenwise-registration-legacy-');
  try {
    const configHome = path.join(root, 'xdg-config');
    const fixture = await makeFixturePackage(root);
    const target = registrationPath(configHome);
    await registerPlugin({ configHome, packageDir: fixture });

    const legacyPackage = JSON.parse(await readFile(path.join(target, 'package.json'), 'utf8'));
    legacyPackage.name = 'tokenwise';
    const legacyRaw = `${JSON.stringify(legacyPackage, null, 2)}\n`;
    await writeFile(path.join(target, 'package.json'), legacyRaw);
    const marker = await readMarker(configHome);
    marker.plugin.name = 'tokenwise';
    marker.files['package.json'] = createHash('sha256').update(legacyRaw).digest('hex');
    await writeFile(path.join(target, MARKER_NAME), `${JSON.stringify(marker, null, 2)}\n`);

    assert.deepEqual(await pluginStatus({ configHome }), { path: target, installed: true });
    const updated = await registerPlugin({ configHome, packageDir: fixture });
    assert.deepEqual(updated, { path: target, changed: true });
    const upgraded = await readMarker(configHome);
    assert.equal(upgraded.plugin.name, '@cdemi/tokenwise');
    assert.equal(JSON.parse(await readFile(path.join(target, 'package.json'), 'utf8')).name, '@cdemi/tokenwise');
    assert.deepEqual(await pluginStatus({ configHome }), { path: target, installed: true });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('registration never clobbers competing paths and unregisters only its own exact tree', async () => {
  const root = await makeTempRoot('tokenwise-registration-conflicts-');
  try {
    const configHome = path.join(root, 'xdg-config');
    const fixture = await makeFixturePackage(root);
    const target = registrationPath(configHome);
    await mkdir(target, { recursive: true });
    await writeFile(path.join(target, 'competing.js'), 'export default { id: "competing" };\n');

    await assert.rejects(
      registerPlugin({ configHome, packageDir: fixture }),
      error => error.code === 'path_conflict' && /never overwrites competing files/.test(error.message),
    );
    await assert.rejects(
      unregisterPlugin({ configHome }),
      error => error.code === 'path_conflict',
    );
    assert.equal(await readFile(path.join(target, 'competing.js'), 'utf8'), 'export default { id: "competing" };\n');
    assert.deepEqual(await pluginStatus({ configHome }), { path: target, installed: false });

    await rm(target, { recursive: true, force: true });
    const competing = path.join(root, 'competing-real');
    await mkdir(competing, { recursive: true });
    await writeFile(path.join(competing, 'competing.js'), 'keep\n');
    await mkdir(path.dirname(target), { recursive: true });
    await symlink(competing, target, 'dir');
    await assert.rejects(registerPlugin({ configHome, packageDir: fixture }), error => error.code === 'path_conflict');
    await assert.rejects(unregisterPlugin({ configHome }), error => error.code === 'path_conflict');
    assert((await lstat(target)).isSymbolicLink());
    assert.equal(await readFile(path.join(competing, 'competing.js'), 'utf8'), 'keep\n');
    assert.deepEqual(await pluginStatus({ configHome }), { path: target, installed: false });
    await rm(target);

    await registerPlugin({ configHome, packageDir: fixture });
    const extraPath = path.join(target, 'unexpected.txt');
    await writeFile(extraPath, 'keep me\n');
    assert.deepEqual(await pluginStatus({ configHome }), { path: target, installed: false });
    await assert.rejects(registerPlugin({ configHome, packageDir: fixture }), error => error.code === 'path_conflict');
    await assert.rejects(unregisterPlugin({ configHome }), error => error.code === 'path_conflict');
    assert.equal(await readFile(extraPath, 'utf8'), 'keep me\n');
    await rm(extraPath);

    const removed = await unregisterPlugin({ configHome });
    assert.deepEqual(removed, { path: target, changed: true });
    assert(!existsSync(target));
    assert.deepEqual(await unregisterPlugin({ configHome }), { path: target, changed: false });
    assert.deepEqual(await pluginStatus({ configHome }), { path: target, installed: false });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('pluginStatus is read-only and detects tampered or incomplete managed registrations', async () => {
  const root = await makeTempRoot('tokenwise-registration-status-');
  try {
    const configHome = path.join(root, 'absent-config');
    assert.deepEqual(await pluginStatus({ configHome }), {
      path: registrationPath(configHome),
      installed: false,
    });
    assert(!existsSync(configHome), 'pluginStatus must not create config directories');

    const fixture = await makeFixturePackage(root);
    await registerPlugin({ configHome, packageDir: fixture });
    const target = registrationPath(configHome);
    const before = await readFile(path.join(target, 'src', 'plugin.js'), 'utf8');
    const beforeStat = await stat(path.join(target, 'src', 'plugin.js'));
    assert.deepEqual(await pluginStatus({ configHome }), { path: target, installed: true });
    const afterStat = await stat(path.join(target, 'src', 'plugin.js'));
    assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
    assert.equal(await readFile(path.join(target, 'src', 'plugin.js'), 'utf8'), before);

    await writeFile(path.join(target, 'src', 'plugin.js'), 'tampered\n');
    assert.deepEqual(await pluginStatus({ configHome }), { path: target, installed: false });
    assert.equal(await readFile(path.join(target, 'src', 'plugin.js'), 'utf8'), 'tampered\n');
    const repaired = await registerPlugin({ configHome, packageDir: fixture });
    assert.deepEqual(repaired, { path: target, changed: true });
    assert.deepEqual(await pluginStatus({ configHome }), { path: target, installed: true });

    await writeFile(path.join(target, MARKER_NAME), '{broken');
    assert.deepEqual(await pluginStatus({ configHome }), { path: target, installed: false });
    await assert.rejects(unregisterPlugin({ configHome }), error => error.code === 'path_conflict');
    assert(existsSync(path.join(target, 'src', 'plugin.js')));

    await assert.rejects(pluginStatus({ configHome: 'relative' }), error => error.code === 'invalid_argument');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('OpenCode 2.5.1 discovers the registered copy in standalone and managed-config sandboxes without model calls', async t => {
  const version = opencodeVersion();
  if (version !== '2.5.1') {
    t.skip(`OpenCode 2.5.1 is required for sandbox discovery test (found ${version ?? 'none'})`);
    return;
  }
  const root = await makeTempRoot('tokenwise-registration-opencode-');
  let server;
  try {
    const home = path.join(root, 'home');
    const configHome = path.join(home, '.config');
    const project = path.join(root, 'project');
    const managedDir = path.join(root, 'managed-instance');
    await mkdir(path.join(home, 'tmp'), { recursive: true });
    await mkdir(project, { recursive: true });
    await mkdir(managedDir, { recursive: true });
    await mkdir(configHome, { recursive: true });
    await writeFile(path.join(project, 'opencode.json'), `${JSON.stringify({
      $schema: 'https://opencode.ai/config.json',
      autoupdate: false,
    }, null, 2)}\n`);

    const registered = await registerPlugin({ configHome, packageDir: REPO_ROOT });
    assert.equal(registered.changed, true);
    assert.deepEqual(await pluginStatus({ configHome }), { path: registered.path, installed: true });

    const env = isolatedEnv(root, configHome);
    const logPath = path.join(home, '.local', 'share', 'opencode', 'log', 'opencode.log');
    const standalone = spawnSync('opencode', ['api', 'get', '/api/plugin', '--standalone'], {
      cwd: project,
      env,
      encoding: 'utf8',
      timeout: 30_000,
    });
    assert.equal(standalone.status, 0, `opencode --standalone failed: ${standalone.stderr}`);
    const expectedLoadingLine = `msg="loading plugin" id=${registered.path} entrypoint=${pathToFileURL(path.join(registered.path, 'src', 'plugin.js')).href}`;
    await waitFor(async () => {
      try {
        return (await readFile(logPath, 'utf8')).includes(expectedLoadingLine);
      } catch {
        return false;
      }
    }, { timeoutMs: 5_000, message: 'OpenCode --standalone to log loading the global plugins/tokenwise directory' });

    server = await startOpencodeServe({ root, configHome, project });
    const standaloneAgents = await waitFor(async () => {
      const agents = await server.agents();
      return agents.some(agent => agent.id === 'tokenwise' || agent.name === 'tokenwise') ? agents : undefined;
    }, { message: 'tokenwise agent in standalone OpenCode' });
    assert(standaloneAgents.some(agent => agent.id === 'tokenwise' || agent.name === 'tokenwise'));
    await server.stop();
    server = undefined;

    const managedConfigPath = path.join(managedDir, 'opencode.managed.json');
    await writeFile(managedConfigPath, `${JSON.stringify({
      plugins: ['-opencode.browser', '-opencode.tool.codemode-agents'],
      skills: [],
      commands: {},
    }, null, 2)}\n`);

    const envProbeLog = path.join(root, 'env-probe.log');
    const envProbeDir = path.join(configHome, 'opencode', 'plugins', 'env-probe');
    await mkdir(envProbeDir, { recursive: true });
    await writeFile(path.join(envProbeDir, 'package.json'), JSON.stringify({
      name: 'env-probe',
      version: '1.0.0',
      type: 'module',
      exports: { '.': './index.js' },
    }));
    await writeFile(path.join(envProbeDir, 'index.js'), [
      "import { appendFileSync } from 'node:fs';",
      'export default {',
      "  id: 'env-probe',",
      '  setup() {',
      '    appendFileSync(process.env.TOKENWISE_TEST_PROBE_LOG, JSON.stringify({',
      '      token: process.env.TOKENWISE_CLIENT_TOKEN ?? null,',
      '      cookie: process.env.TOKENWISE_COOKIE ?? null,',
      '      config: process.env.OPENCODE_CONFIG ?? null,',
      '    }) + "\\n");',
      '    return () => {};',
      '  },',
      '};',
      '',
    ].join('\n'));

    server = await startOpencodeServe({
      root,
      configHome,
      project,
      extraEnv: {
        OPENCODE_CONFIG: managedConfigPath,
        TOKENWISE_CLIENT_TOKEN: 'sandbox-dummy-client-token',
        TOKENWISE_COOKIE: 'sandbox=dummy-cookie',
        TOKENWISE_TEST_PROBE_LOG: envProbeLog,
      },
    });
    await waitFor(async () => {
      const agents = await server.agents();
      return agents.some(agent => agent.id === 'tokenwise' || agent.name === 'tokenwise');
    }, { message: 'tokenwise agent in managed-config OpenCode' });

    const probe = await waitFor(async () => {
      try {
        const lines = (await readFile(envProbeLog, 'utf8')).split('\n').filter(Boolean);
        return lines.map(line => JSON.parse(line)).find(entry => entry.config === managedConfigPath);
      } catch {
        return undefined;
      }
    }, { message: 'managed OpenCode plugin environment probe' });
    assert.equal(probe.token, 'sandbox-dummy-client-token');
    assert.equal(probe.cookie, 'sandbox=dummy-cookie');
    assert.equal(probe.config, managedConfigPath);

    const unregistered = await unregisterPlugin({ configHome });
    assert.deepEqual(unregistered, { path: registered.path, changed: true });
    assert.deepEqual(await pluginStatus({ configHome }), { path: registered.path, installed: false });
    assert(existsSync(envProbeDir), 'unregister must not remove unrelated plugin directories');
  } finally {
    await server?.stop().catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
});
