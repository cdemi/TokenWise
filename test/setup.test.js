import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { doctor, install, SetupError, uninstall } from '../src/setup.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI = join(ROOT, 'bin', 'tokenwise.js');
const NOW = 1_760_000_000_000;
const SECRET = 'fixture-agent-token-value-123';
const channel = {
  OPENCHAMBER_AGENT_TOOL_URL: 'http://127.0.0.1:1234/api/openchamber/agent-tool',
  OPENCHAMBER_AGENT_TOOL_TOKEN: SECRET,
};

async function tempDir(t) {
  const directory = await mkdtemp(join(tmpdir(), 'tokenwise-setup-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

const window = { usedPercent: 20, remainingPercent: 80, windowSeconds: 18_000, resetAt: NOW + 3_600_000, resetAfterSeconds: 3_600 };
const quota = (providerId, windows = { '5h': window }, extra = {}) =>
  ({ providerId, ok: true, configured: true, fetchedAt: NOW, usage: { windows }, ...extra });

function agentFetch(records, calls = []) {
  return async (url, init) => {
    calls.push({ url, ...init });
    return Response.json({ schemaVersion: 1, action: 'usage.read', ok: true, data: { providers: Object.values(records) } });
  };
}

async function sandbox(t, { records = { codex: quota('codex') }, env = channel, registration, confirm } = {}) {
  const root = await tempDir(t);
  const calls = [];
  const registrations = [];
  const confirmations = [];
  const logs = [];
  const home = join(root, 'home');
  const state = { registered: false };
  const deps = {
    env: { XDG_CONFIG_HOME: join(root, 'xdg'), ...env },
    homeDir: home,
    now: () => NOW,
    fetchImpl: agentFetch(records, calls),
    packageDir: '/opt/tokenwise',
    log: line => logs.push(line),
    registration: registration ?? {
      async registerPlugin(args) {
        registrations.push(args);
        const changed = !state.registered;
        state.registered = true;
        return { path: '/cfg/opencode/opencode.json', changed };
      },
      async unregisterPlugin(args) {
        registrations.push({ unregister: args });
        const changed = state.registered;
        state.registered = false;
        return { path: '/cfg/opencode/opencode.json', changed };
      },
      async pluginStatus() { return { path: '/cfg/opencode/plugins/tokenwise', installed: state.registered }; },
    },
    ...(confirm === undefined ? {} : {
      confirm: async question => { confirmations.push(question); return confirm; },
    }),
  };
  return { root, deps, state, calls, registrations, confirmations, logs, configPath: join(root, 'xdg', 'tokenwise', 'config.json') };
}

const writeConfigFile = async (box, value) => {
  await mkdir(join(box.root, 'xdg', 'tokenwise'), { recursive: true });
  await writeFile(box.configPath, JSON.stringify(value), { mode: 0o600 });
};

const readJson = async path => JSON.parse(await readFile(path, 'utf8'));

async function failure(promise) {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof SetupError, `expected SetupError, got ${error}`);
    return error;
  }
  assert.fail('expected a SetupError');
}

test('install creates a private default config, registers the plugin, and asks one overage confirmation', async t => {
  const box = await sandbox(t, {
    records: { codex: quota('codex'), claude: quota('claude'), 'opencode-go': quota('opencode-go', { '5h': { ...window, windowSeconds: null } }) },
    confirm: true,
  });
  const result = await install({}, box.deps);

  assert.equal(result.exitCode, 0);
  assert.equal(result.data.status, 'installed');
  assert.deepEqual(await readJson(box.configPath), {
    policy: { subscriptions: ['openai', 'claude-agent', 'opencode-go'] },
    enrichment: true,
  });
  assert.equal((await stat(box.configPath)).mode & 0o777, 0o600);
  assert.deepEqual((await readdir(join(box.root, 'xdg', 'tokenwise'))), ['config.json'], 'no temp files left behind');
  assert.equal(box.confirmations.length, 1);
  assert.match(box.confirmations[0], /overage.*extra usage.*credits.*OFF/i);
  assert.match(box.logs.join('\n'), /models\.dev/, 'enrichment is disclosed before the confirmation');
  assert.deepEqual(box.registrations, [{ configHome: join(box.root, 'xdg'), packageDir: '/opt/tokenwise' }]);
  assert.equal(result.data.registration.path, '/cfg/opencode/opencode.json');
});

test('rerun is idempotent: no question, config bytes unchanged, registration still ensured', async t => {
  const box = await sandbox(t, { confirm: true });
  await install({}, box.deps);
  const before = await readFile(box.configPath, 'utf8');
  const second = await install({}, { ...box.deps, confirm: async () => assert.fail('must not ask again') });
  assert.equal(await readFile(box.configPath, 'utf8'), before);
  assert.equal(second.data.configChanged, false);
  assert.equal(second.data.status, 'unchanged');
  assert.equal(second.exitCode, 0);
  assert.equal(box.registrations.length, 2);
});

test('--yes asserts overage is off; non-interactive without it fails before any write or registration', async t => {
  const box = await sandbox(t);
  const refusal = await failure(install({}, box.deps));
  assert.equal(refusal.code, 'confirmation_required');
  assert.match(refusal.hints.join(' '), /--yes/);
  await assert.rejects(access(box.configPath));
  assert.equal(box.registrations.length, 0);

  const accepted = await install({ yes: true }, box.deps);
  assert.deepEqual(accepted.data.subscriptions, ['openai']);
  assert.equal(box.confirmations.length, 0);
});

test('declining the confirmation changes nothing', async t => {
  const box = await sandbox(t, { confirm: false });
  assert.equal((await failure(install({}, box.deps))).code, 'declined');
  await assert.rejects(access(box.configPath));
  assert.equal(box.registrations.length, 0);
});

test('never enables providers with extra usage active, stale quota, no quota windows, or missing connection', async t => {
  const stale = { ...quota('opencode-go'), fetchedAt: NOW - 10 * 60_000 };
  const box = await sandbox(t, {
    records: {
      codex: quota('codex'),
      claude: quota('claude', { '5h': window, extra_usage: { remainingPercent: null, resetAt: null, windowSeconds: null } }),
      'opencode-go': stale,
    },
  });
  const result = await install({ yes: true }, box.deps);
  assert.deepEqual(result.data.subscriptions, ['openai']);
  assert.deepEqual(Object.fromEntries(result.data.providers.map(provider => [provider.id, provider.state])), {
    openai: 'usable', 'claude-agent': 'overage', 'opencode-go': 'unavailable',
  });
  assert.match(result.lines.join('\n'), /Skipped:.*Claude.*overage/);

  const onlyOverage = await sandbox(t, {
    records: { claude: quota('claude', { extra_usage: { remainingPercent: null, resetAt: null, windowSeconds: null }, '5h': window }) },
  });
  const error = await failure(install({ yes: true }, onlyOverage.deps));
  assert.equal(error.code, 'no_subscription');
  assert.match(error.hints.join('\n'), /overage/);
  await assert.rejects(access(onlyOverage.configPath));
  assert.equal(onlyOverage.registrations.length, 0);
});

test('existing config is preserved, only new subscriptions are added, and enrichment choices stand', async t => {
  const box = await sandbox(t, { records: { codex: quota('codex'), 'opencode-go': quota('opencode-go') }, confirm: true });
  await mkdir(join(box.root, 'xdg', 'tokenwise'), { recursive: true });
  const original = { stateDir: join(box.root, 'state'), policy: { subscriptions: ['openai'], reserve: 1 } };
  await writeFile(box.configPath, JSON.stringify(original), { mode: 0o640 });

  const result = await install({}, box.deps);
  assert.deepEqual(result.data.added, ['opencode-go']);
  assert.match(box.confirmations[0], /OpenCode Go/);
  assert.doesNotMatch(box.confirmations[0], /ChatGPT/, 'only the newly enabled subscription is asked about');
  const written = await readJson(box.configPath);
  assert.deepEqual(written, {
    ...original,
    policy: { subscriptions: ['openai', 'opencode-go'], reserve: 1 },
  });
  assert.equal(written.enrichment, undefined, 'an existing config without the key is not silently enrolled');
  assert.equal((await stat(box.configPath)).mode & 0o777, 0o640, 'existing mode is kept');
  assert.match(result.lines.join('\n'), /enrichment is off/i);

  const optOut = await install({ enrichment: false }, box.deps);
  assert.equal(optOut.data.configChanged, true);
  assert.equal((await readJson(box.configPath)).enrichment, false);
  const rerun = await install({}, box.deps);
  assert.equal(rerun.data.configChanged, false);
  assert.equal((await readJson(box.configPath)).enrichment, false);
});

test('a brand-new config honours --no-enrichment and an existing subscription on a stale reading keeps the config', async t => {
  const box = await sandbox(t);
  const result = await install({ yes: true, enrichment: false }, box.deps);
  assert.equal(result.data.enrichment, false);
  assert.equal((await readJson(box.configPath)).enrichment, false);
  assert.doesNotMatch(box.logs.join('\n'), /models\.dev/, 'no enrichment disclosure when it is off');

  const stale = await sandbox(t, { records: { codex: { ...quota('codex'), fetchedAt: NOW - 600_000 } } });
  await mkdir(join(stale.root, 'xdg', 'tokenwise'), { recursive: true });
  await writeFile(stale.configPath, JSON.stringify({ policy: { subscriptions: ['openai'] } }), { mode: 0o600 });
  const before = await readFile(stale.configPath, 'utf8');
  const notReady = await install({}, stale.deps);
  assert.equal(notReady.exitCode, 2, 'no false ready');
  assert.equal(notReady.data.ready, false);
  assert.match(notReady.lines.join('\n'), /Warning:.*not ready.*no usable quota|Warning:.*none of your enabled subscriptions has usable quota/i);
  assert.equal(await readFile(stale.configPath, 'utf8'), before);
});

test('unsafe, invalid, or unsupported existing configs are never overwritten', async t => {
  const cases = [
    ['not json', '{oops', 0o600, 'config_unsafe'],
    ['group-writable', '{}', 0o666, 'config_unsafe'],
    ['unsupported option', JSON.stringify({ headers: { Cookie: 'x' } }), 0o600, 'config_invalid'],
    ['baseUrl config', JSON.stringify({ baseUrl: 'http://localhost:3000' }), 0o600, 'config_invalid'],
    ['quotaSource config', JSON.stringify({ quotaSource: 'managed' }), 0o600, 'config_invalid'],
    ['unknown subscription', JSON.stringify({ policy: { subscriptions: ['paygo'] } }), 0o600, 'config_invalid'],
    ['not an object', '[]', 0o600, 'config_invalid'],
  ];
  for (const [name, content, mode, code] of cases) {
    const box = await sandbox(t);
    await mkdir(join(box.root, 'xdg', 'tokenwise'), { recursive: true });
    await writeFile(box.configPath, content);
    await chmod(box.configPath, mode);
    const error = await failure(install({ yes: true }, box.deps));
    assert.equal(error.code, code, name);
    assert.equal(await readFile(box.configPath, 'utf8'), content, `${name}: untouched`);
    assert.equal(box.registrations.length, 0, `${name}: not registered`);
  }

  const box = await sandbox(t);
  await mkdir(join(box.root, 'xdg', 'tokenwise'), { recursive: true });
  await writeFile(join(box.root, 'target.json'), '{}', { mode: 0o600 });
  await symlink(join(box.root, 'target.json'), box.configPath);
  assert.equal((await failure(install({ yes: true }, box.deps))).code, 'config_unsafe');
  assert.equal(await readFile(join(box.root, 'target.json'), 'utf8'), '{}');
});

test('a config that appears during install is not clobbered', async t => {
  const box = await sandbox(t);
  const racing = {
    ...box.deps,
    registration: {
      async registerPlugin() { return { changed: true }; },
    },
    fetchImpl: async (...args) => {
      await mkdir(join(box.root, 'xdg', 'tokenwise'), { recursive: true });
      await writeFile(box.configPath, '{"policy":{"subscriptions":[]}}', { mode: 0o600 });
      return agentFetch({ codex: quota('codex') })(...args);
    },
  };
  assert.equal((await failure(install({ yes: true }, racing))).code, 'config_changed');
  assert.equal(await readFile(box.configPath, 'utf8'), '{"policy":{"subscriptions":[]}}');
});

test('registration failures are reported without losing the written config, and a rerun recovers', async t => {
  let failing = true;
  const box = await sandbox(t, {
    registration: {
      async registerPlugin() {
        if (failing) throw new Error('opencode.json is not valid JSON');
        return { path: '/cfg/opencode.json', changed: true };
      },
    },
  });
  const error = await failure(install({ yes: true }, box.deps));
  assert.equal(error.code, 'registration_failed');
  assert.match(error.message, /not valid JSON/);
  assert.deepEqual((await readJson(box.configPath)).policy, { subscriptions: ['openai'] });

  failing = false;
  const recovered = await install({}, { ...box.deps, confirm: async () => assert.fail('must not ask on rerun') });
  assert.equal(recovered.data.status, 'installed');
  assert.equal(recovered.data.configChanged, false);

  const missing = await sandbox(t);
  missing.deps.registration = {};
  assert.equal((await failure(install({ yes: true }, missing.deps))).code, 'registration_unavailable');
});

const CMD = 'node /opt/tokenwise/bin/tokenwise.js';
const SOLE_CONFIG = { policy: { subscriptions: ['openai'] } };

test('doctor is read-only and reports readiness, missing config, stale quota, and unconfigured sources', async t => {
  const box = await sandbox(t, {
    records: { codex: quota('codex'), claude: { ...quota('claude'), fetchedAt: NOW - 900_000 } },
  });
  const missing = await doctor({}, box.deps);
  assert.equal(missing.exitCode, 2);
  assert.match(missing.lines.join('\n'), /\[fail\] config.*does not exist.*node \/opt\/tokenwise\/bin\/tokenwise\.js install/s,
    'guidance works without tokenwise on PATH');
  await assert.rejects(access(join(box.root, 'xdg')), 'doctor never creates anything');

  await writeConfigFile(box, { policy: { subscriptions: ['openai', 'claude-agent'] } });
  box.state.registered = true;
  const before = await readFile(box.configPath, 'utf8');
  const ready = await doctor({}, box.deps);
  assert.equal(ready.exitCode, 0);
  assert.match(ready.lines.join('\n'), /\[ok\] plugin registration: registered/);
  assert.match(ready.lines.join('\n'), /\[ok\] ChatGPT\/Codex \(openai\)/);
  assert.match(ready.lines.join('\n'), /\[warn\] Claude \(claude-agent\).*older than 5 minutes/);
  assert.match(ready.lines.at(-1), /Not verified here: .*model catalog.*provider permissions/s, 'no claim that routing is fully verified');
  assert.deepEqual(ready.data.verified, ['registration', 'quota']);
  assert.ok(ready.data.unverified.includes('model catalog'));
  assert.equal(box.calls.length, 1);
  assert.equal(box.calls[0].headers.authorization, `Bearer ${SECRET}`);
  assert.ok(!JSON.stringify(ready).includes(SECRET));
  assert.equal(await readFile(box.configPath, 'utf8'), before);

  const allStale = await doctor({}, { ...box.deps, fetchImpl: agentFetch({ codex: { ...quota('codex'), fetchedAt: NOW - 900_000 } }) });
  assert.equal(allStale.exitCode, 2);
  assert.match(allStale.lines.join('\n'), /\[fail\] ChatGPT\/Codex/);

  const hostDown = await doctor({}, { ...box.deps, fetchImpl: async () => { throw new Error(SECRET); } });
  assert.equal(hostDown.exitCode, 2);
  assert.match(hostDown.lines.join('\n'), /\[fail\] quota source: .*request failed.*Usage limits \(the agent usage tool\)/s);
  assert.ok(!JSON.stringify(hostDown).includes(SECRET));

  const emptyPolicy = await sandbox(t);
  await writeConfigFile(emptyPolicy, { policy: { subscriptions: [] } });
  const empty = await doctor({}, emptyPolicy.deps);
  assert.equal(empty.exitCode, 2);
  assert.match(empty.lines.join('\n'), /policy\.subscriptions is empty/);

});

test('doctor is not ready after uninstall or when registration cannot be verified, even with perfect quota', async t => {
  const box = await sandbox(t);
  await install({ yes: true }, box.deps);
  assert.equal((await doctor({}, box.deps)).exitCode, 0);

  await uninstall({}, box.deps);
  const afterUninstall = await doctor({}, box.deps);
  assert.equal(afterUninstall.exitCode, 2);
  assert.equal(afterUninstall.data.ready, false);
  assert.match(afterUninstall.lines.join('\n'), new RegExp(`\\[fail\\] plugin registration: TokenWise is not registered.*Run \`${CMD} install\``, 's'));
  assert.match(afterUninstall.lines.join('\n'), /\[ok\] ChatGPT\/Codex/, 'quota is still reported');

  const unverifiable = await doctor({}, { ...box.deps, registration: {} });
  assert.equal(unverifiable.exitCode, 2);
  assert.match(unverifiable.lines.join('\n'), /\[fail\] plugin registration: cannot verify/);
});

test('quota that is discovered but not usable now is configurable yet never reported ready', async t => {
  const reset = NOW + 3_600_000;
  const cases = {
    'a zero-percent window even when another window is full': { '5h': window, weekly: { ...window, remainingPercent: 0, usedPercent: 100, resetAt: reset + 600_000 } },
    'a window below the 5% reserve': { '5h': { ...window, remainingPercent: 3, usedPercent: 97 } },
  };
  for (const [name, windows] of Object.entries(cases)) {
    const box = await sandbox(t, { records: { codex: quota('codex', windows) } });
    const result = await install({ yes: true }, box.deps);
    assert.deepEqual(result.data.subscriptions, ['openai'], `${name}: discovered quota can be configured for later`);
    assert.equal(result.data.providers[0].state, 'waiting', name);
    assert.ok(result.data.providers[0].retryAt > NOW, `${name}: reports when it can resume`);
    assert.equal(result.exitCode, 2, `${name}: not ready`);
    assert.equal(result.data.ready, false, name);
    assert.equal(result.data.quota, 'not-usable', name);
    assert.match(result.lines.join('\n'), /\[not usable right now\]/);
    assert.match(result.lines.join('\n'), /Warning:.*not ready/);

    box.state.registered = true;
    const report = await doctor({}, box.deps);
    assert.equal(report.exitCode, 2, name);
    assert.match(report.lines.join('\n'), /\[fail\] ChatGPT\/Codex.*exhausted or below the reserve/, name);
    assert.doesNotMatch(report.lines.join('\n'), /^Ready:/m);
  }

  // A tightened policy reserve is honoured.
  const reserve = await sandbox(t, { records: { codex: quota('codex', { '5h': { ...window, remainingPercent: 30, usedPercent: 70 } }) } });
  await writeConfigFile(reserve, { policy: { subscriptions: ['openai'], reservePercent: 40 } });
  assert.equal((await install({ yes: true }, reserve.deps)).data.providers[0].state, 'waiting');
});

test('reset-less, expired, or reset-unknown quota is never trusted, enabled, or reported ready', async t => {
  const variants = {
    'no reset time': { ...window, resetAt: null, resetAfterSeconds: undefined },
    'expired reset': { ...window, resetAt: NOW - 1_000, resetAfterSeconds: 0 },
  };
  for (const [name, bad] of Object.entries(variants)) {
    // Another full provider-level window must not mask the untrustworthy one.
    const windows = { '5h': window, weekly: bad };
    const fresh = await sandbox(t, { records: { codex: quota('codex', windows) } });
    const error = await failure(install({ yes: true }, fresh.deps));
    assert.equal(error.code, 'no_subscription', name);
    assert.match(error.hints.join('\n'), /missing or expired reset time/);
    await assert.rejects(access(fresh.configPath));

    const existing = await sandbox(t, { records: { codex: quota('codex', windows) } });
    await writeConfigFile(existing, SOLE_CONFIG);
    existing.state.registered = true;
    const rerun = await install({ yes: true }, existing.deps);
    assert.equal(rerun.exitCode, 2, name);
    assert.equal(rerun.data.providers[0].state, 'reset-unknown');
    const report = await doctor({}, existing.deps);
    assert.equal(report.exitCode, 2, name);
    assert.match(report.lines.join('\n'), /\[fail\] ChatGPT\/Codex.*missing or expired reset time/);
  }
});

test('--yes never widens an explicit subscription list; only --providers (or an interactive yes) adds', async t => {
  const records = { codex: quota('codex'), claude: quota('claude'), 'opencode-go': quota('opencode-go') };
  const box = await sandbox(t, { records });
  await writeConfigFile(box, SOLE_CONFIG);
  const before = await readFile(box.configPath, 'utf8');

  const automation = await install({ yes: true }, box.deps);
  assert.deepEqual(automation.data.subscriptions, ['openai']);
  assert.deepEqual(automation.data.deferred, ['claude-agent', 'opencode-go']);
  assert.equal(await readFile(box.configPath, 'utf8'), before, 'config is untouched');
  assert.match(automation.lines.join('\n'), /Not enabled:.*claude-agent.*--yes --providers claude-agent/);

  const named = await install({ yes: true, providers: ['claude-agent'] }, box.deps);
  assert.deepEqual(named.data.subscriptions, ['openai', 'claude-agent']);
  assert.deepEqual(named.data.deferred, ['opencode-go']);

  for (const bad of [['paygo'], []]) {
    assert.equal((await failure(install({ yes: true, providers: bad }, box.deps))).code, 'usage_error');
  }
  const absent = await sandbox(t, { records: { codex: quota('codex') } });
  assert.equal((await failure(install({ yes: true, providers: ['claude-agent'] }, absent.deps))).code, 'not_detected');

  const interactive = await sandbox(t, { records, confirm: true });
  await writeConfigFile(interactive, SOLE_CONFIG);
  const asked = await install({}, interactive.deps);
  assert.deepEqual(asked.data.subscriptions, ['openai', 'claude-agent', 'opencode-go']);
  assert.equal(interactive.confirmations.length, 1);
  assert.match(interactive.logs.join('\n'), /adds to your existing subscription list \(ChatGPT\/Codex \(openai\)\)/);

  const empty = await sandbox(t, { records });
  await writeConfigFile(empty, { policy: { subscriptions: [] } });
  const refused = await failure(install({ yes: true }, empty.deps));
  assert.equal(refused.code, 'no_subscription');
  assert.match(refused.hints.join('\n'), new RegExp(`${CMD} install --yes --providers`));
});

test('install guidance uses npx for installed packages and the checkout script otherwise', async t => {
  const ok = await sandbox(t, { records: { codex: quota('codex', { '5h': { ...window, remainingPercent: 0, usedPercent: 100 } }) } });
  const result = await install({ yes: true }, ok.deps);
  assert.match(result.lines.join('\n'), new RegExp(`${CMD} doctor`));
  const spaced = await sandbox(t);
  const quoted = await install({ yes: true }, { ...spaced.deps, packageDir: '/opt/token wise' });
  assert.match(quoted.lines.join('\n'), /node "\/opt\/token wise\/bin\/tokenwise\.js" doctor/);
  assert.match((await uninstall({}, spaced.deps)).lines.join('\n'), new RegExp(`${CMD} install`));

  const installed = await sandbox(t, { records: { codex: quota('codex', { '5h': { ...window, remainingPercent: 0, usedPercent: 100 } }) } });
  const installedDeps = { ...installed.deps, packageDir: '/usr/local/lib/node_modules/@cdemi/tokenwise' };
  const installedOutput = (await install({ yes: true }, installedDeps)).lines.join('\n');
  assert.match(installedOutput, /`npx @cdemi\/tokenwise doctor`/);
  assert.doesNotMatch(installedOutput, /node \/usr\/local\/lib\/node_modules/);
  assert.match((await uninstall({}, installedDeps)).lines.join('\n'), /npx @cdemi\/tokenwise install/);
});

test('doctor flags overage and mentions fresh providers that are not enabled', async t => {
  const box = await sandbox(t, {
    records: { codex: quota('codex'), claude: quota('claude', { '5h': window, extra_usage: { remainingPercent: null, resetAt: null, windowSeconds: null } }) },
  });
  await writeConfigFile(box, { policy: { subscriptions: ['claude-agent'] } });
  box.state.registered = true;
  const report = await doctor({}, box.deps);
  assert.equal(report.exitCode, 2);
  assert.match(report.lines.join('\n'), /\[fail\] Claude.*overage/);
  assert.match(report.lines.join('\n'), /\[warn\] ChatGPT\/Codex.*not enabled/);
});

test('a plain terminal requires explicit provider selection and one overage confirmation', async t => {
  const box = await sandbox(t, { env: {}, confirm: true });
  box.deps.chooseProviders = async () => ['claude-agent'];
  assert.equal((await failure(install({ yes: true }, box.deps))).code, 'providers_required');
  await assert.rejects(access(box.configPath));
  assert.deepEqual(box.registrations, []);
  const result = await install({}, box.deps);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.data.subscriptions, ['claude-agent']);
  assert.equal(result.data.ready, false);
  assert.equal(result.data.quota, 'pending');
  assert.match(result.lines.join('\n'), /pending until the first tokenwise: prompt in OpenChamber/);
  assert.equal(box.confirmations.length, 1);
  assert.match(box.confirmations[0], /overage.*OFF.*Claude/);
  assert.deepEqual(box.calls, []);
  const check = await doctor({}, box.deps);
  assert.equal(check.exitCode, 3);
  assert.deepEqual(check.data.verified, ['registration']);
  assert.match(check.lines.join('\n'), /OpenChamber Settings → General → Usage limits \(the agent usage tool\)/);
  const again = await install({ yes: true }, box.deps);
  assert.deepEqual(again.data.subscriptions, ['claude-agent']);
  assert.equal(again.data.configChanged, false);
  const added = await install({ yes: true, providers: ['opencode-go'] }, box.deps);
  assert.deepEqual(added.data.subscriptions, ['claude-agent', 'opencode-go']);
});

test('a disabled channel or absent subscription cannot be bypassed with explicit providers', async t => {
  const box = await sandbox(t, { records: {} });
  const requested = { yes: true, providers: ['openai'] };
  assert.equal((await failure(install(requested, box.deps))).code, 'not_detected');
  box.deps.fetchImpl = async () => Response.json({ ok: false, error: { message: 'The usage tool is turned off in OpenChamber settings' } });
  const disabled = await failure(install(requested, box.deps));
  assert.equal(disabled.code, 'usage_failed');
  assert.match(disabled.message, /disabled.*Usage limits \(the agent usage tool\)/);
  await assert.rejects(access(box.configPath));
  assert.deepEqual(box.registrations, []);
  await writeConfigFile(box, SOLE_CONFIG);
  box.state.registered = true;
  const check = await doctor({}, box.deps);
  assert.equal(check.exitCode, 2);
  assert.deepEqual(check.data.verified, ['registration']);
});

test('uninstall removes only the plugin registration and leaves config and state', async t => {
  const box = await sandbox(t);
  await install({ yes: true }, box.deps);
  const before = await readFile(box.configPath, 'utf8');
  const result = await uninstall({}, box.deps);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(box.registrations.at(-1), { unregister: { configHome: join(box.root, 'xdg') } });
  assert.equal(await readFile(box.configPath, 'utf8'), before);
  assert.match(result.lines.join('\n'), /Kept:.*config/);

  const idle = await sandbox(t, { registration: { unregisterPlugin: async () => ({ changed: false }) } });
  assert.match((await uninstall({}, idle.deps)).lines[0], /was not registered/);
});

// ---- CLI subprocess checks (loopback mock host, temporary roots, real registration module) ----

function runCli(args, env, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

// Minimal environment: ambient agent/OpenChamber variables must not leak into these runs.
function cliEnv(root, extra = {}) {
  return { PATH: process.env.PATH, XDG_CONFIG_HOME: join(root, 'xdg'), XDG_STATE_HOME: join(root, 'state'), HOME: join(root, 'home'), ...extra };
}

test('CLI help lists the setup commands and setup-only flags are rejected elsewhere', async t => {
  const root = await tempDir(t);
  const help = await runCli(['--help'], cliEnv(root));
  assert.equal(help.code, 0);
  assert.match(help.stdout, /tokenwise install/);
  assert.match(help.stdout, /tokenwise doctor/);
  assert.match(help.stdout, /tokenwise uninstall/);
  const installHelp = await runCli(['help', 'install'], cliEnv(root));
  assert.match(installHelp.stdout, /--providers/);
  assert.match(installHelp.stdout, /--no-enrichment/);

  const misuse = await runCli(['route', '--yes'], cliEnv(root), '');
  assert.equal(misuse.code, 1);
  assert.equal(JSON.parse(misuse.stderr).error.code, 'usage_error');
  const doctorYes = await runCli(['doctor', '--yes'], cliEnv(root));
  assert.equal(doctorYes.code, 1);
  assert.match(doctorYes.stderr, /only supported by install/);
});

test('CLI install without a terminal and without --yes refuses before writing anything', async t => {
  const root = await tempDir(t);
  const result = await runCli(['install', '--providers', 'openai'], cliEnv(root), 'y\n');
  assert.equal(result.code, 1, result.stderr);
  assert.equal(result.stdout.includes('TokenWise is set up'), false);
  assert.match(result.stderr, /Error: Confirmation required/);
  assert.match(result.stderr, /--yes/);
  await assert.rejects(access(join(root, 'xdg')));
});

test('CLI doctor without a config exits 2 and does not create anything', async t => {
  const root = await tempDir(t);
  const result = await runCli(['doctor'], cliEnv(root));
  assert.equal(result.code, 2);
  assert.match(result.stdout, /\[fail\] config/);
  assert.match(result.stdout, /Not ready/);
  assert.equal(JSON.parse((await runCli(['doctor', '--json'], cliEnv(root))).stdout).ready, false);
  await assert.rejects(access(join(root, 'xdg')));
  await assert.rejects(access(join(root, 'home')));
});

test('CLI full install, rerun, doctor, uninstall with the agent usage tool and real registration', async t => {
  const root = await tempDir(t);
  const server = createServer((request, response) => {
    const now = Date.now();
    const record = quota('codex', { '5h': { ...window, resetAt: now + 3_600_000 } }, { fetchedAt: now });
    response.end(JSON.stringify({ schemaVersion: 1, action: 'usage.read', ok: true, data: { providers: [record] } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const env = cliEnv(root, { ...channel, OPENCHAMBER_AGENT_TOOL_URL: `http://127.0.0.1:${server.address().port}/api/openchamber/agent-tool` });
  const first = await runCli(['install', '--yes', '--json'], env);
  assert.equal(first.code, 0, first.stderr);
  const data = JSON.parse(first.stdout);
  assert.deepEqual(data.subscriptions, ['openai']);
  assert.equal(data.quota, 'verified');
  const configPath = join(root, 'xdg', 'tokenwise', 'config.json');
  assert.deepEqual(await readJson(configPath), { policy: { subscriptions: ['openai'] }, enrichment: true });
  assert.ok(!JSON.stringify(first).includes(SECRET));
  const plugin = join(root, 'xdg', 'opencode', 'plugins', 'tokenwise');
  await access(join(plugin, 'package.json'));

  const again = await runCli(['install', '--json'], env);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(JSON.parse(again.stdout).status, 'unchanged');
  const check = await runCli(['doctor'], env);
  assert.equal(check.code, 0, check.stdout + check.stderr);
  assert.match(check.stdout, /\[ok\] plugin registration/);
  assert.match(check.stdout, /Not verified here/);

  const removed = await runCli(['uninstall'], env);
  assert.equal(removed.code, 0, removed.stderr);
  await assert.rejects(access(plugin), 'registration is removed');
  assert.ok((await readFile(configPath, 'utf8')).includes('openai'), 'config survives uninstall');
  const afterUninstall = await runCli(['doctor'], env);
  assert.equal(afterUninstall.code, 2, 'doctor is not ready after uninstall');
  assert.match(afterUninstall.stdout, /\[fail\] plugin registration/);
  assert.match(afterUninstall.stdout, /node .*bin\/tokenwise\.js install/);
});

test('CLI plain-shell setup needs explicit provider IDs for a new config', async t => {
  const root = await tempDir(t);
  const env = cliEnv(root);
  const refused = await runCli(['install', '--yes', '--json'], env);
  assert.equal(refused.code, 1);
  assert.equal(JSON.parse(refused.stderr).error.code, 'providers_required');
  await assert.rejects(access(join(root, 'xdg')));
  const result = await runCli(['install', '--yes', '--providers', 'openai,claude-agent', '--json'], env);
  assert.equal(result.code, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.equal(data.quota, 'pending');
  assert.equal(data.ready, false);
  assert.deepEqual(data.subscriptions, ['openai', 'claude-agent']);
  const configText = await readFile(join(root, 'xdg', 'tokenwise', 'config.json'), 'utf8');
  assert.deepEqual(JSON.parse(configText), { policy: { subscriptions: ['openai', 'claude-agent'] }, enrichment: true });

  const human = await runCli(['install', '--yes'], env);
  assert.equal(human.code, 0, human.stderr);
  assert.match(human.stdout, /pending until the first tokenwise: prompt/);
});
