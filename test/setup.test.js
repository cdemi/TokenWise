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
const SECRET = 'secret-client-token-value-123';

async function tempDir(t) {
  const directory = await mkdtemp(join(tmpdir(), 'tokenwise-setup-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

const window = { usedPercent: 20, remainingPercent: 80, windowSeconds: 18_000, resetAt: NOW + 3_600_000, resetAfterSeconds: 3_600 };
const quota = (providerId, windows = { '5h': window }, extra = {}) =>
  ({ providerId, ok: true, configured: true, fetchedAt: NOW, usage: { windows }, ...extra });

/** Mock OpenChamber quota host: `records` maps quota provider id -> body. */
function hostFetch(records, calls = []) {
  return async (url, init) => {
    const { pathname } = new URL(url);
    calls.push({ pathname, headers: init?.headers });
    const respond = body => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
    if (pathname === '/api/quota/providers') return respond({ providers: Object.keys(records) });
    const id = decodeURIComponent(pathname.replace('/api/quota/', ''));
    return records[id] ? respond(records[id]) : { ok: false, status: 404, text: async () => '{}' };
  };
}

const downFetch = async () => { throw new Error('connect ECONNREFUSED'); };

/** Managed channel stand-in: `records` = injected channel, otherwise unavailable like a plain shell. */
const managedChannel = records => ({
  async readManagedUsage() {
    if (!records) throw new Error('no managed usage channel in this shell');
    return records;
  },
});

async function sandbox(t, { records = { codex: quota('codex') }, env = {}, registration, confirm, managed } = {}) {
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
    fetchImpl: hostFetch(records, calls),
    packageDir: '/opt/tokenwise',
    log: line => logs.push(line),
    managed: managedChannel(managed),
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
    baseUrl: 'http://127.0.0.1:3000',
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

test('host and provider problems give actionable errors and write nothing', async t => {
  const down = await sandbox(t);
  down.deps.fetchImpl = downFetch;
  const missingHost = await failure(install({ yes: true }, down.deps));
  assert.equal(missingHost.code, 'host_unreachable');
  assert.match(missingHost.hints.join('\n'), /--base-url/);
  assert.match(missingHost.hints.join('\n'), /TOKENWISE_CLIENT_TOKEN|TOKENWISE_COOKIE/);

  const none = await sandbox(t, { records: {} });
  const noProviders = await failure(install({ yes: true }, none.deps));
  assert.equal(noProviders.code, 'no_subscription');
  assert.match(noProviders.hints.join('\n'), /not connected/);

  for (const bad of ['http://example.com', 'http://127.0.0.1:3000/api', 'http://user:pw@127.0.0.1:3000', 'ftp://127.0.0.1', 'not a url']) {
    const box = await sandbox(t);
    const error = await failure(install({ yes: true, baseUrl: bad }, box.deps));
    assert.equal(error.code, 'invalid_base_url', bad);
    assert.equal(box.calls.length, 0, 'no request for an invalid or non-loopback base URL');
    assert.ok(!error.message.includes('pw'), 'credentials are not echoed');
  }
});

test('base URL precedence is flag, env, existing config, then default; loopback IPv6 and localhost are accepted', async t => {
  const pick = async (options, env, config) => {
    const box = await sandbox(t, { env });
    if (config) {
      await mkdir(join(box.root, 'xdg', 'tokenwise'), { recursive: true });
      await writeFile(box.configPath, JSON.stringify(config), { mode: 0o600 });
    }
    await install({ yes: true, ...options }, box.deps);
    assert.equal(new URL(box.calls[0].pathname, 'http://x').pathname, '/api/quota/providers');
    return (await readJson(box.configPath)).baseUrl;
  };
  assert.equal(await pick({}, {}), 'http://127.0.0.1:3000');
  assert.equal(await pick({}, {}, { baseUrl: 'http://localhost:4100' }), 'http://localhost:4100');
  assert.equal(await pick({}, { TOKENWISE_BASE_URL: 'http://127.0.0.1:4200/' }, { baseUrl: 'http://localhost:4100' }), 'http://127.0.0.1:4200');
  assert.equal(await pick({ baseUrl: 'http://[::1]:4300' }, { TOKENWISE_BASE_URL: 'http://127.0.0.1:4200' }), 'http://[::1]:4300');
});

test('existing config is preserved, only new subscriptions are added, and enrichment choices stand', async t => {
  const box = await sandbox(t, { records: { codex: quota('codex'), 'opencode-go': quota('opencode-go') }, confirm: true });
  await mkdir(join(box.root, 'xdg', 'tokenwise'), { recursive: true });
  const original = { stateDir: join(box.root, 'state'), policy: { subscriptions: ['openai'], reserve: 1 }, baseUrl: 'http://127.0.0.1:3000/' };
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
  await writeFile(stale.configPath, JSON.stringify({ policy: { subscriptions: ['openai'] }, baseUrl: 'http://127.0.0.1:3000' }), { mode: 0o600 });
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
      return hostFetch({ codex: quota('codex') })(...args);
    },
  };
  assert.equal((await failure(install({ yes: true }, racing))).code, 'config_changed');
  assert.equal(await readFile(box.configPath, 'utf8'), '{"policy":{"subscriptions":[]}}');
});

test('snapshotFile configs are supported without any live request or added baseUrl', async t => {
  const box = await sandbox(t);
  const snapshotPath = join(box.root, 'usage.json');
  await writeFile(snapshotPath, JSON.stringify({ providers: [quota('codex'), quota('claude')] }), { mode: 0o600 });
  await mkdir(join(box.root, 'xdg', 'tokenwise'), { recursive: true });
  await writeFile(box.configPath, JSON.stringify({ snapshotFile: snapshotPath, enrichment: false }), { mode: 0o600 });

  const result = await install({ yes: true }, box.deps);
  assert.equal(box.calls.length, 0);
  assert.deepEqual(result.data.subscriptions, ['openai', 'claude-agent']);
  assert.deepEqual(await readJson(box.configPath), {
    snapshotFile: snapshotPath, enrichment: false, policy: { subscriptions: ['openai', 'claude-agent'] },
  });
  assert.equal(result.data.baseUrl, null);

  const conflict = await failure(install({ yes: true, baseUrl: 'http://127.0.0.1:3000' }, box.deps));
  assert.equal(conflict.code, 'config_conflict');

  await rm(snapshotPath);
  assert.equal((await failure(install({ yes: true }, box.deps))).code, 'snapshot_unreadable');
});

test('auth from the environment is sent to the host but never printed, logged, or stored', async t => {
  const box = await sandbox(t, { env: { TOKENWISE_CLIENT_TOKEN: SECRET }, confirm: true });
  const result = await install({}, box.deps);
  assert.ok(box.calls.length > 0);
  assert.ok(box.calls.every(call => call.headers.Authorization === `Bearer ${SECRET}`));
  const everything = JSON.stringify([result, box.logs, await readFile(box.configPath, 'utf8'), box.confirmations]);
  assert.ok(!everything.includes(SECRET));
  assert.match(result.lines.join('\n'), /TOKENWISE_CLIENT_TOKEN.*server process/);

  const cookie = await sandbox(t, { env: { TOKENWISE_COOKIE: 'session=abc123' } });
  await install({ yes: true }, cookie.deps);
  assert.equal(cookie.calls[0].headers.Cookie, 'session=abc123');

  const both = await sandbox(t, { env: { TOKENWISE_COOKIE: 'a=b', TOKENWISE_CLIENT_TOKEN: SECRET } });
  const error = await failure(install({ yes: true }, both.deps));
  assert.equal(error.code, 'config_error');
  assert.ok(!error.message.includes(SECRET));
  assert.equal(both.calls.length, 0);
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
const SOLE_CONFIG = { policy: { subscriptions: ['openai'] }, baseUrl: 'http://127.0.0.1:3000' };

test('doctor is read-only and reports readiness, missing config, stale quota, and unconfigured sources', async t => {
  const box = await sandbox(t, {
    records: { codex: quota('codex'), claude: { ...quota('claude'), fetchedAt: NOW - 900_000 } },
    env: { TOKENWISE_CLIENT_TOKEN: SECRET },
  });
  const missing = await doctor({}, box.deps);
  assert.equal(missing.exitCode, 2);
  assert.match(missing.lines.join('\n'), /\[fail\] config.*does not exist.*node \/opt\/tokenwise\/bin\/tokenwise\.js install/s,
    'guidance works without tokenwise on PATH');
  await assert.rejects(access(join(box.root, 'xdg')), 'doctor never creates anything');

  await writeConfigFile(box, { policy: { subscriptions: ['openai', 'claude-agent'] }, baseUrl: 'http://127.0.0.1:3000' });
  box.state.registered = true;
  const before = await readFile(box.configPath, 'utf8');
  const loadOptions = async () => ({ ...(await readJson(box.configPath)), headers: { Authorization: `Bearer ${SECRET}` } });
  const ready = await doctor({}, { ...box.deps, loadOptions });
  assert.equal(ready.exitCode, 0);
  assert.match(ready.lines.join('\n'), /\[ok\] plugin registration: registered/);
  assert.match(ready.lines.join('\n'), /\[ok\] ChatGPT\/Codex \(openai\)/);
  assert.match(ready.lines.join('\n'), /\[warn\] Claude \(claude-agent\).*older than 5 minutes/);
  assert.match(ready.lines.at(-1), /Not verified here: .*model catalog.*provider permissions/s, 'no claim that routing is fully verified');
  assert.deepEqual(ready.data.verified, ['registration', 'quota']);
  assert.ok(ready.data.unverified.includes('model catalog'));
  assert.ok(box.calls.every(call => call.headers.Authorization === `Bearer ${SECRET}`));
  assert.ok(!JSON.stringify(ready).includes(SECRET));
  assert.equal(await readFile(box.configPath, 'utf8'), before);

  const allStale = await doctor({}, { ...box.deps, loadOptions, fetchImpl: hostFetch({ codex: { ...quota('codex'), fetchedAt: NOW - 900_000 } }) });
  assert.equal(allStale.exitCode, 2);
  assert.match(allStale.lines.join('\n'), /\[fail\] ChatGPT\/Codex/);

  const hostDown = await doctor({}, { ...box.deps, loadOptions, fetchImpl: downFetch });
  assert.equal(hostDown.exitCode, 2);
  assert.match(hostDown.lines.join('\n'), /\[fail\] quota source: Cannot read quota.*--base-url/s);

  const emptyPolicy = await sandbox(t);
  await writeConfigFile(emptyPolicy, { policy: { subscriptions: [] }, baseUrl: 'http://127.0.0.1:3000' });
  const empty = await doctor({}, { ...emptyPolicy.deps, loadOptions: async () => ({ policy: { subscriptions: [] }, baseUrl: 'http://127.0.0.1:3000' }) });
  assert.equal(empty.exitCode, 2);
  assert.match(empty.lines.join('\n'), /policy\.subscriptions is empty/);

  const noSource = await doctor({}, { ...emptyPolicy.deps, loadOptions: async () => ({ policy: { subscriptions: ['openai'] } }) });
  assert.equal(noSource.exitCode, 2);
  assert.match(noSource.lines.join('\n'), /Neither baseUrl, a snapshot, nor quotaSource "managed"/);
});

test('doctor is not ready after uninstall or when registration cannot be verified, even with perfect quota', async t => {
  const box = await sandbox(t);
  await install({ yes: true }, box.deps);
  const loadOptions = async () => readJson(box.configPath);
  assert.equal((await doctor({}, { ...box.deps, loadOptions })).exitCode, 0);

  await uninstall({}, box.deps);
  const afterUninstall = await doctor({}, { ...box.deps, loadOptions });
  assert.equal(afterUninstall.exitCode, 2);
  assert.equal(afterUninstall.data.ready, false);
  assert.match(afterUninstall.lines.join('\n'), new RegExp(`\\[fail\\] plugin registration: TokenWise is not registered.*Run \`${CMD} install\``, 's'));
  assert.match(afterUninstall.lines.join('\n'), /\[ok\] ChatGPT\/Codex/, 'quota is still reported');

  const unverifiable = await doctor({}, { ...box.deps, loadOptions, registration: {} });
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
    const report = await doctor({}, { ...box.deps, loadOptions: async () => readJson(box.configPath) });
    assert.equal(report.exitCode, 2, name);
    assert.match(report.lines.join('\n'), /\[fail\] ChatGPT\/Codex.*exhausted or below the reserve/, name);
    assert.doesNotMatch(report.lines.join('\n'), /^Ready:/m);
  }

  // A tightened policy reserve is honoured.
  const reserve = await sandbox(t, { records: { codex: quota('codex', { '5h': { ...window, remainingPercent: 30, usedPercent: 70 } }) } });
  await writeConfigFile(reserve, { policy: { subscriptions: ['openai'], reservePercent: 40 }, baseUrl: 'http://127.0.0.1:3000' });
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
    const report = await doctor({}, { ...existing.deps, loadOptions: async () => readJson(existing.configPath) });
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
  await writeConfigFile(empty, { policy: { subscriptions: [] }, baseUrl: 'http://127.0.0.1:3000' });
  const refused = await failure(install({ yes: true }, empty.deps));
  assert.equal(refused.code, 'no_subscription');
  assert.match(refused.hints.join('\n'), new RegExp(`${CMD} install --yes --providers`));
});

test('install guidance names a command that works without tokenwise on PATH', async t => {
  const box = await sandbox(t);
  box.deps.fetchImpl = downFetch;
  const error = await failure(install({ yes: true }, box.deps));
  assert.match(error.hints.join('\n'), new RegExp(`${CMD} install --base-url`));
  assert.match(error.hints.join('\n'), new RegExp(`${CMD} install --managed --yes`));

  const ok = await sandbox(t, { records: { codex: quota('codex', { '5h': { ...window, remainingPercent: 0, usedPercent: 100 } }) } });
  const result = await install({ yes: true }, ok.deps);
  assert.match(result.lines.join('\n'), new RegExp(`${CMD} doctor`));
  const spaced = await sandbox(t);
  const quoted = await install({ yes: true }, { ...spaced.deps, packageDir: '/opt/token wise' });
  assert.match(quoted.lines.join('\n'), /node "\/opt\/token wise\/bin\/tokenwise\.js" doctor/);
  assert.match((await uninstall({}, spaced.deps)).lines.join('\n'), new RegExp(`${CMD} install`));
});

test('doctor flags overage and mentions fresh providers that are not enabled', async t => {
  const box = await sandbox(t, {
    records: { codex: quota('codex'), claude: quota('claude', { '5h': window, extra_usage: { remainingPercent: null, resetAt: null, windowSeconds: null } }) },
  });
  await writeConfigFile(box, { policy: { subscriptions: ['claude-agent'] }, baseUrl: 'http://127.0.0.1:3000' });
  box.state.registered = true;
  const report = await doctor({}, { ...box.deps, loadOptions: async () => ({ policy: { subscriptions: ['claude-agent'] }, baseUrl: 'http://127.0.0.1:3000' }) });
  assert.equal(report.exitCode, 2);
  assert.match(report.lines.join('\n'), /\[fail\] Claude.*overage/);
  assert.match(report.lines.join('\n'), /\[warn\] ChatGPT\/Codex.*not enabled/);
});

// ---- managed OpenChamber usage channel ----

const MANAGED_RECORDS = [quota('codex'), quota('claude')];

test('explicit --managed in a plain shell installs a pending, secret-free managed config for all three providers', async t => {
  const box = await sandbox(t, { env: { TOKENWISE_CLIENT_TOKEN: SECRET } });
  const result = await install({ managed: true, yes: true }, box.deps);
  assert.deepEqual(await readJson(box.configPath), {
    quotaSource: 'managed',
    policy: { subscriptions: ['openai', 'claude-agent', 'opencode-go'] },
    enrichment: true,
  });
  assert.equal(box.calls.length, 0, 'no live host is contacted in managed mode');
  assert.equal(result.exitCode, 0);
  assert.equal(result.data.status, 'installed');
  assert.equal(result.data.quota, 'pending');
  assert.equal(result.data.ready, false, 'never claims verified quota from a plain shell');
  const text = result.lines.join('\n');
  assert.match(text, /installed, but quota is NOT verified yet/);
  assert.match(text, /Agent usage tool \(usage\.read\)/);
  assert.match(text, /\[quota unverified\]/);
  assert.match(text, /first routed prompt/);
  assert.ok(!(await readFile(box.configPath, 'utf8')).includes(SECRET));
  assert.ok(!JSON.stringify([result, box.logs]).includes(SECRET));
  assert.equal(box.confirmations.length, 0, '--yes asserts the overage confirmation in managed mode');

  const rerun = await install({ managed: true }, { ...box.deps, confirm: async () => assert.fail('no question on idempotent rerun') });
  assert.equal(rerun.data.configChanged, false);
  assert.equal(rerun.data.quota, 'pending');
});

test('--providers narrows managed installs; managed without --yes needs one explicit confirmation', async t => {
  const narrow = await sandbox(t);
  const result = await install({ managed: true, yes: true, providers: ['openai', 'claude-agent'] }, narrow.deps);
  assert.deepEqual(result.data.subscriptions, ['openai', 'claude-agent']);
  assert.deepEqual((await readJson(narrow.configPath)).policy, { subscriptions: ['openai', 'claude-agent'] });

  const refused = await sandbox(t);
  assert.equal((await failure(install({ managed: true }, refused.deps))).code, 'confirmation_required');
  await assert.rejects(access(refused.configPath));

  const asked = await sandbox(t, { confirm: true });
  await install({ managed: true, providers: ['opencode-go'] }, asked.deps);
  assert.equal(asked.confirmations.length, 1);
  assert.match(asked.confirmations[0], /OFF for OpenCode Go\?$/);

  const declined = await sandbox(t, { confirm: false });
  assert.equal((await failure(install({ managed: true }, declined.deps))).code, 'declined');
  await assert.rejects(access(declined.configPath));
  assert.equal(declined.registrations.length, 0);
});

test('with an injected managed channel and no explicit source, install detects through it and is verified', async t => {
  const box = await sandbox(t, { managed: MANAGED_RECORDS, records: {} });
  box.deps.fetchImpl = downFetch;
  const result = await install({ yes: true }, box.deps);
  assert.deepEqual(await readJson(box.configPath), {
    quotaSource: 'managed', policy: { subscriptions: ['openai', 'claude-agent'] }, enrichment: true,
  }, 'only detected providers, no baseUrl, no secrets');
  assert.equal(result.data.quota, 'verified');
  assert.equal(result.exitCode, 0);
  assert.equal(result.data.ready, true);

  const exhausted = await sandbox(t, { managed: [quota('codex', { '5h': { ...window, remainingPercent: 0, usedPercent: 100 } })] });
  assert.equal((await install({ yes: true }, exhausted.deps)).exitCode, 2, 'exhausted managed quota is not ready');

  const none = await sandbox(t, { managed: [] });
  assert.equal((await failure(install({ yes: true }, none.deps))).code, 'no_subscription');

  // Explicit sources win: credentials or a base URL mean the live host, not the managed channel.
  const creds = await sandbox(t, { managed: MANAGED_RECORDS, env: { TOKENWISE_CLIENT_TOKEN: SECRET } });
  await install({ yes: true }, creds.deps);
  assert.ok(creds.calls.length > 0);
  assert.equal((await readJson(creds.configPath)).quotaSource, undefined);
  const url = await sandbox(t, { managed: MANAGED_RECORDS });
  await install({ yes: true, baseUrl: 'http://127.0.0.1:4000' }, url.deps);
  assert.equal((await readJson(url.configPath)).baseUrl, 'http://127.0.0.1:4000');
});

test('an unreachable default host offers managed setup interactively and otherwise explains --managed', async t => {
  const offer = await sandbox(t, { confirm: true });
  offer.deps.fetchImpl = downFetch;
  const result = await install({}, offer.deps);
  assert.equal(result.data.quota, 'pending');
  assert.equal(offer.confirmations.length, 1, 'one combined question');
  assert.match(offer.confirmations[0], /managed usage channel.*verified inside OpenChamber.*OFF for ChatGPT\/Codex, Claude and OpenCode Go\?/);
  assert.equal((await readJson(offer.configPath)).quotaSource, 'managed');

  const declined = await sandbox(t, { confirm: false });
  declined.deps.fetchImpl = downFetch;
  assert.equal((await failure(install({}, declined.deps))).code, 'declined');
  await assert.rejects(access(declined.configPath));

  const automation = await sandbox(t);
  automation.deps.fetchImpl = downFetch;
  const error = await failure(install({ yes: true }, automation.deps));
  assert.equal(error.code, 'host_unreachable', 'noninteractive --yes without --managed still requires detection');
  assert.match(error.hints.join('\n'), /--managed --yes/);
  assert.match(error.hints.join('\n'), /Agent usage tool/);
  await assert.rejects(access(automation.configPath));

  const explicit = await sandbox(t, { confirm: true });
  explicit.deps.fetchImpl = downFetch;
  assert.equal((await failure(install({ baseUrl: 'http://127.0.0.1:4100' }, explicit.deps))).code, 'host_unreachable',
    'an explicit host is never silently replaced by managed mode');
  assert.equal(explicit.confirmations.length, 0);
});

test('managed mode respects existing config choices and never widens a restricted list under --yes', async t => {
  const conflict = await sandbox(t);
  await writeConfigFile(conflict, SOLE_CONFIG);
  assert.equal((await failure(install({ managed: true, yes: true }, conflict.deps))).code, 'config_conflict');
  assert.deepEqual(await readJson(conflict.configPath), SOLE_CONFIG);
  assert.equal((await failure(install({ managed: true, baseUrl: 'http://127.0.0.1:3000' }, conflict.deps))).code, 'usage_error');

  const reverse = await sandbox(t);
  await writeConfigFile(reverse, { quotaSource: 'managed', policy: { subscriptions: ['openai'] } });
  assert.equal((await failure(install({ baseUrl: 'http://127.0.0.1:3000', yes: true }, reverse.deps))).code, 'config_conflict');

  const mixed = await sandbox(t);
  await writeConfigFile(mixed, { quotaSource: 'managed', baseUrl: 'http://127.0.0.1:3000' });
  assert.equal((await failure(install({ yes: true }, mixed.deps))).code, 'config_invalid');

  const restricted = await sandbox(t);
  await writeConfigFile(restricted, { quotaSource: 'managed', policy: { subscriptions: ['openai'] }, enrichment: false });
  const before = await readFile(restricted.configPath, 'utf8');
  const kept = await install({ managed: true, yes: true }, restricted.deps);
  assert.deepEqual(kept.data.subscriptions, ['openai']);
  assert.deepEqual(kept.data.deferred, ['claude-agent', 'opencode-go']);
  assert.equal(await readFile(restricted.configPath, 'utf8'), before);
  const widened = await install({ managed: true, yes: true, providers: ['claude-agent'] }, restricted.deps);
  assert.deepEqual(widened.data.subscriptions, ['openai', 'claude-agent']);
  assert.deepEqual(await readJson(restricted.configPath), { quotaSource: 'managed', policy: { subscriptions: ['openai', 'claude-agent'] }, enrichment: false });
});

test('doctor guides outside a managed process and verifies through the channel when it is available', async t => {
  const box = await sandbox(t);
  await install({ managed: true, yes: true, providers: ['openai'] }, box.deps);
  const loadOptions = async () => readJson(box.configPath);

  const outside = await doctor({}, { ...box.deps, loadOptions });
  assert.equal(outside.exitCode, 3);
  assert.equal(outside.data.ready, false);
  assert.equal(outside.data.status, 'pending');
  assert.ok(outside.data.unverified.includes('quota'));
  const text = outside.lines.join('\n');
  assert.match(text, /\[ok\] plugin registration/);
  assert.match(text, /\[pending\] quota source: managed.*not reachable from this shell/);
  assert.match(text, /Agent usage tool \(usage\.read\)/);
  assert.match(text, /explain <sessionID>/);
  assert.doesNotMatch(text, /^Ready:/m);
  assert.equal(box.calls.length, 0);

  const inside = await doctor({}, { ...box.deps, loadOptions, managed: managedChannel(MANAGED_RECORDS) });
  assert.equal(inside.exitCode, 0);
  assert.match(inside.lines.join('\n'), /\[ok\] quota source: managed usage channel/);
  assert.match(inside.lines.join('\n'), /\[ok\] ChatGPT\/Codex/);

  const unregistered = await doctor({}, { ...box.deps, loadOptions, managed: managedChannel(MANAGED_RECORDS), registration: { pluginStatus: async () => ({ installed: false }) } });
  assert.equal(unregistered.exitCode, 2, 'a failure outranks pending');

  const exhausted = await doctor({}, { ...box.deps, loadOptions, managed: managedChannel([quota('codex', { '5h': { ...window, remainingPercent: 0, usedPercent: 100 } })]) });
  assert.equal(exhausted.exitCode, 2);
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

async function mockHost(t, records) {
  const server = createServer((request, response) => {
    const body = request.url === '/api/quota/providers' ? { providers: Object.keys(records) }
      : records[request.url.replace('/api/quota/', '')];
    response.writeHead(body ? 200 : 404, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body ?? {}));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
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
  assert.match(installHelp.stdout, /--base-url/);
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
  const baseUrl = await mockHost(t, { codex: quota('codex', { '5h': { ...window, resetAt: Date.now() + 3_600_000, resetAfterSeconds: 3_600 } }, { fetchedAt: Date.now() }) });
  const result = await runCli(['install', '--base-url', baseUrl], cliEnv(root), 'y\n');
  assert.equal(result.code, 1, result.stderr);
  assert.equal(result.stdout.includes('TokenWise is set up'), false);
  assert.match(result.stderr, /Error: Confirmation required/);
  assert.match(result.stderr, /--yes/);
  await assert.rejects(access(join(root, 'xdg')));
});

test('CLI install reports an unreachable host with guidance and JSON errors on request', async t => {
  const root = await tempDir(t);
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const freePort = server.address().port;
  await new Promise(resolve => server.close(resolve));
  const unreachable = await runCli(['install', '--yes', `--base-url=http://127.0.0.1:${freePort}`], cliEnv(root, { TOKENWISE_CLIENT_TOKEN: SECRET }));
  assert.equal(unreachable.code, 1);
  assert.match(unreachable.stderr, /Cannot read quota/);
  assert.ok(!unreachable.stderr.includes(SECRET));
  const json = await runCli(['install', '--yes', '--json', `--base-url=http://127.0.0.1:${freePort}`], cliEnv(root));
  assert.equal(JSON.parse(json.stderr).error.code, 'host_unreachable');
  assert.equal(json.stdout, '');
  const external = await runCli(['install', '--yes', '--base-url', 'http://example.com'], cliEnv(root));
  assert.equal(external.code, 1);
  assert.match(external.stderr, /loopback/);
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

test('CLI full install, rerun, doctor, uninstall against a loopback host with the real registration module', async t => {
  const root = await tempDir(t);
  const baseUrl = await mockHost(t, { codex: quota('codex', { '5h': { ...window, resetAt: Date.now() + 3_600_000, resetAfterSeconds: 3_600 } }, { fetchedAt: Date.now() }) });
  const env = cliEnv(root);
  const first = await runCli(['install', '--yes', '--base-url', baseUrl, '--json'], env);
  assert.equal(first.code, 0, first.stderr);
  const data = JSON.parse(first.stdout);
  assert.deepEqual(data.subscriptions, ['openai']);
  assert.equal(data.quota, 'verified');
  const configPath = join(root, 'xdg', 'tokenwise', 'config.json');
  assert.deepEqual(await readJson(configPath), { policy: { subscriptions: ['openai'] }, baseUrl, enrichment: true });
  const plugin = join(root, 'xdg', 'opencode', 'plugins', 'tokenwise');
  await access(join(plugin, 'package.json'));

  const again = await runCli(['install', '--base-url', baseUrl, '--json'], env);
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

test('CLI install --managed --yes writes a pending managed config without contacting any host', async t => {
  const root = await tempDir(t);
  const env = cliEnv(root, { TOKENWISE_CLIENT_TOKEN: SECRET });
  const result = await runCli(['install', '--managed', '--yes', '--providers', 'openai,claude-agent', '--json'], env);
  assert.equal(result.code, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.equal(data.quota, 'pending');
  assert.equal(data.ready, false);
  assert.deepEqual(data.subscriptions, ['openai', 'claude-agent']);
  const configText = await readFile(join(root, 'xdg', 'tokenwise', 'config.json'), 'utf8');
  assert.deepEqual(JSON.parse(configText), { quotaSource: 'managed', policy: { subscriptions: ['openai', 'claude-agent'] }, enrichment: true });
  assert.ok(!configText.includes(SECRET) && !result.stdout.includes(SECRET));

  const human = await runCli(['install', '--managed', '--yes'], env);
  assert.equal(human.code, 0, human.stderr);
  assert.match(human.stdout, /installed, but quota is NOT verified|already set up/);
  const conflicting = await runCli(['install', '--managed', '--base-url', 'http://127.0.0.1:3000'], env);
  assert.equal(conflicting.code, 1);
  assert.match(conflicting.stderr, /mutually exclusive/);
  const stray = await runCli(['doctor', '--managed'], env);
  assert.equal(stray.code, 1);
  assert.match(stray.stderr, /only supported by install/);
});
