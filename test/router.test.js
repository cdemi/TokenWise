import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRouter, loadOptions } from '../src/router.js';
import { createState, readLocalJson, TokenWiseStateError } from '../src/state.js';

const START = 1_800_000_000_000;
const catalog = [{ provider: 'openai', id: 'gpt-test', name: 'Test', variants: ['fast'], available: true }];
const selected = { status: 'route', model: { providerID: 'openai', id: 'gpt-test', variant: 'fast' }, reasons: ['eligible'] };

async function temporary(t) {
  const directory = await mkdtemp(join(tmpdir(), 'tokenwise-router-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function provider(fetchedAt, resetAt, remainingPercent = 80) {
  return {
    providerId: 'openai',
    configured: true,
    ok: true,
    fetchedAt,
    usage: { windows: { primary: { remainingPercent, resetAt, windowSeconds: 300 } } },
  };
}

test('route passes catalog and request data to policy and returns the original decision', async t => {
  const stateDir = await temporary(t);
  const policy = { subscriptions: ['openai'] };
  const task = { complexity: 'complex', role: 'lead' };
  const override = { providerID: 'openai', id: 'gpt-test', variant: 'fast' };
  let input;
  const router = createRouter({
    stateDir, policy, now: () => START,
    decide(args) {
      input = args;
      return selected;
    },
  });
  assert.equal(await router.route({ prompt: 'example', models: catalog, task, override, exclude: ['other/one'] }), selected);
  assert.deepEqual(input, {
    prompt: 'example', models: catalog, task, override, exclude: ['other/one'],
    providers: [], history: [], observations: [], policy, now: START,
  });
});

test('rapid routes share fresh usage and record distinct prior samples without reusing the cache after reset', async t => {
  const stateDir = await temporary(t);
  let at = START;
  let reads = 0;
  const reset = START + 2_000;
  const timeSource = () => at;
  const readUsage = async ({ now }) => {
    reads++;
    // At reset the source still reports an old window for the policy to reject.
    return [provider(now, reset, reads === 1 ? 80 : 70)];
  };
  const makeRouter = () => createRouter({
    stateDir, now: timeSource, readUsage, decide: input => input,
  });
  const router = makeRouter();

  const first = await Promise.all([router.route(), router.route(), router.route()]);
  assert.equal(reads, 1);
  for (const result of first) {
    assert.equal(result.providers[0].usage.windows.primary.remainingPercent, 80);
    assert.deepEqual(result.history, []);
  }
  at++;
  assert.equal((await router.route()).providers[0].ok, true);
  assert.equal(reads, 1);

  // A new instance has no in-memory cache but still sees the earlier sample.
  const second = await makeRouter().route();
  assert.equal(reads, 2);
  assert.deepEqual(second.history, [{ ...provider(START, reset), usage: { ...provider(START, reset).usage, models: {} } }]);
  assert.equal(second.providers[0].usage.windows.primary.remainingPercent, 70);

  at = reset;
  const expired = await router.route();
  assert.equal(reads, 3);
  assert.equal(expired.providers[0].usage.windows.primary.resetAt, at);
});

test('model reset and usage staleness expire cached quota without a fallback on failure', async t => {
  const stateDir = await temporary(t);
  let at = START;
  let reads = 0;
  const router = createRouter({
    stateDir, now: () => at, decide: input => input.providers,
    async readUsage({ now }) {
      reads++;
      if (reads === 2) throw new Error('test usage unavailable');
      const sample = provider(now - (reads === 3 ? 300_001 : 0), START + 10_000);
      sample.usage.models = { 'gpt-test': { windows: { daily: { remainingPercent: 90, resetAt: START + 1_000 } } } };
      return [sample];
    },
  });
  assert.equal((await router.route())[0].ok, true);
  at = START + 1_000;
  assert.deepEqual(await router.route(), []);
  assert.equal(reads, 2);
  assert.equal((await router.route())[0].ok, false);
  assert.equal(reads, 3);
});

test('snapshot files are reread even inside the live cache period and malformed replacements fail closed', async t => {
  const stateDir = await temporary(t);
  const snapshotFile = join(stateDir, 'snapshot.json');
  const raw = [provider(START, START + 60_000)];
  let at = START;
  await writeFile(snapshotFile, JSON.stringify(raw));
  const router = createRouter({
    stateDir, snapshotFile, now: () => at,
    readUsage: ({ snapshot }) => Array.isArray(snapshot) ? snapshot : snapshot.data.providers,
    decide: ({ providers }) => providers,
  });
  assert.deepEqual(await router.route(), raw);
  at++;
  const replacement = [provider(at, START + 60_000, 30)];
  await writeFile(snapshotFile, JSON.stringify({
    schemaVersion: 1, ok: true, action: 'usage.read', data: { providers: replacement },
  }));
  assert.deepEqual(await router.route(), replacement);
  await writeFile(snapshotFile, JSON.stringify(raw));
  assert.equal((await router.route())[0].ok, false);
  await writeFile(snapshotFile, '{');
  assert.deepEqual(await router.route(), []);
});

test('production policy uses persisted burn history and cooldowns and rejects quota past reset', async t => {
  const stateDir = await temporary(t);
  const snapshotFile = join(stateDir, 'snapshot.json');
  const reset = START + 300_000;
  const models = [{
    ...catalog[0], price: { input: 2, output: 4 }, variants: ['low'],
    benchmark: { source: 'a private source label', coding: 0.75, reasoning: 0.5 },
  }];
  let at = START;
  const options = { stateDir, snapshotFile, now: () => at, policy: { subscriptions: ['openai'] } };
  const updateSnapshot = remainingPercent => writeFile(snapshotFile, JSON.stringify({
    schemaVersion: 1,
    ok: true,
    action: 'usage.read',
    data: { providers: [{ ...provider(at, reset, remainingPercent), providerId: 'codex' }] },
  }));
  await updateSnapshot(90);
  assert.equal((await createRouter(options).route({ models })).status, 'route');

  at += 60_000;
  await updateSnapshot(50);
  const router = createRouter(options);
  const route = await router.route({ models, sessionID: 'burn' });
  assert.equal(route.status, 'route');
  assert.ok(route.reasons.some(reason => reason.startsWith('Same-window usage history projects 0%')));
  const explanation = await router.explain('burn');
  assert.ok(explanation.reasons.includes('The estimate uses prior readings from the same quota window.'));
  assert.deepEqual(explanation.factors, {
    score: route.score,
    complexity: 'standard',
    cost: { basis: 'catalog-list-price', inputUsdPerMillion: 2, outputUsdPerMillion: 4 },
    quality: { basis: 'benchmarks', codingBenchmarkPercent: 75, reasoningBenchmarkPercent: 50 },
    effort: { basis: 'advertised-variant', normalizedLevel: 0.3 },
    quota: { remainingPercent: 50, reservePercent: 5, resetAt: reset, projectedRemainingPercent: 0 },
  });
  assert.doesNotMatch(JSON.stringify(explanation), /private source/);

  await router.observe({ ...route.model, ok: false, cooldownUntil: at + 5_000 });
  const cooling = await createRouter(options).route({ models, sessionID: 'cooldown' });
  assert.equal(cooling.status, 'blocked');
  assert.equal(cooling.retryAt, at + 5_000);
  assert.ok((await router.explain('cooldown')).reasons.includes('An observed cooldown is active.'));

  at = reset;
  const expired = await router.route({ models });
  assert.equal(expired.status, 'blocked');
  assert.ok(expired.reasons.some(reason => reason.includes('past its reset')));
});

test('enrichment is opt-in and enrichment failure leaves the catalog usable', async t => {
  const stateDir = await temporary(t);
  const enriched = [{ ...catalog[0], price: { input: 1, output: 2 } }];
  const aaKey = 'test-key';
  let calls = 0;
  const options = {
    stateDir, aaKey, now: () => START, decide: ({ models }) => models,
    async enrich(models, args) {
      assert.equal(models, catalog);
      assert.deepEqual(args, { cacheDir: join(stateDir, 'intelligence'), now: START, aaKey });
      assert.equal((await stat(args.cacheDir)).mode & 0o777, 0o700);
      calls++;
      return enriched;
    },
  };
  assert.equal(await createRouter(options).route({ models: catalog }), catalog);
  assert.equal(calls, 0);
  assert.equal(await createRouter({ ...options, enrichment: true }).route({ models: catalog }), enriched);
  assert.equal(calls, 1);
  const unavailable = createRouter({ ...options, enrichment: true, enrich: () => { throw new Error('unavailable'); } });
  assert.equal(await unavailable.route({ models: catalog }), catalog);
});

test('concurrent outcomes and the latest session explanation survive a new router instance with private state', async t => {
  const root = await temporary(t);
  const stateDir = join(root, 'state');
  const privateText = 'private text from this request';
  const sessionID = '../arbitrary/session-id';
  const decision = { ...selected, reasons: [privateText], token: 'private value' };
  const makeRouter = decide => createRouter({ stateDir, now: () => START, decide });
  await Promise.all(Array.from({ length: 20 }, (_, latencyMs) => makeRouter(() => selected).observe({
    providerID: 'openai', id: 'gpt-test', variant: 'fast', ok: false, latencyMs, quality: 0,
    cooldownUntil: START + 1_000, kind: 'rate_limit', prompt: privateText,
  })));
  const router = makeRouter(input => {
    assert.deepEqual(input.observations.map(row => row.latencyMs).sort((a, b) => a - b),
      Array.from({ length: 20 }, (_, index) => index));
    assert.deepEqual(input.observations.find(row => row.latencyMs === 0), {
      providerID: 'openai', id: 'gpt-test', variant: 'fast', at: START, ok: false,
      latencyMs: 0, quality: 0, cooldownUntil: START + 1_000, kind: 'rate_limit',
    });
    return decision;
  });
  assert.equal(await router.route({ models: catalog, prompt: privateText, sessionID }), decision);
  const other = makeRouter(() => ({ status: 'blocked', reasons: [privateText], retryAt: START + 500 }));
  assert.deepEqual(await other.explain(sessionID), {
    at: START, status: 'route', model: selected.model, reasons: ['Policy selected an eligible model'],
    factors: { cost: { basis: 'conservative-estimate' }, quality: { basis: 'prior' }, effort: { basis: 'neutral' }, quota: {} },
  });
  await other.route({ sessionID });
  assert.deepEqual(await router.explain(sessionID), {
    at: START, status: 'blocked', reasons: ['Policy did not select a model'], retryAt: START + 500,
  });
  assert.equal(await other.explain('different-session'), null);
  assert.equal((await stat(stateDir)).mode & 0o777, 0o700);
  for (const bucket of ['decisions', 'observations']) {
    const directory = join(stateDir, bucket);
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    for (const name of await readdir(directory)) {
      const file = join(directory, name);
      assert.equal((await stat(file)).mode & 0o777, 0o600);
      const saved = await readFile(file, 'utf8');
      assert.doesNotMatch(saved, /private|arbitrary\/session/);
    }
  }
});

test('state rejects a shared or symlinked destination', async t => {
  const root = await temporary(t);
  const shared = join(root, 'shared');
  await mkdir(shared, { mode: 0o755 });
  const linked = join(root, 'linked');
  await symlink(root, linked);
  for (const stateDir of [shared, linked]) {
    const router = createRouter({ stateDir, decide: () => selected });
    await assert.rejects(router.explain('session'), /private, user-owned directory/);
  }
});

test('corrupt saved history or observations fails closed with a safe bucket repair error', async t => {
  const sensitive = 'sensitive saved content';
  for (const bucket of ['history', 'observations']) {
    const stateDir = await temporary(t);
    const setup = createRouter({
      stateDir, now: () => START, policy: { subscriptions: ['openai'] },
      readUsage: async ({ now }) => [provider(now, START + 60_000)],
      decide: () => selected,
    });
    if (bucket === 'history') await setup.route({ models: catalog });
    else await setup.observe({ providerID: 'openai', id: 'gpt-test', at: START, ok: true });
    const directory = join(stateDir, bucket);
    const [name] = await readdir(directory);
    const file = join(directory, name);
    for (const invalid of [`{"marker":"${sensitive}"`, 'null']) {
      await writeFile(file, invalid);
      let decisions = 0;
      const router = createRouter({
        stateDir, now: () => START, policy: { subscriptions: ['openai'] },
        readUsage: async ({ now }) => [provider(now, START + 60_000)],
        decide: () => { decisions++; return selected; },
      });
      await assert.rejects(router.route({ models: catalog }), error => {
        assert.ok(error instanceof TokenWiseStateError);
        assert.equal(error.code, 'TOKENWISE_STATE_REPAIR');
        assert.equal(error.bucket, bucket);
        assert.match(error.message, new RegExp(`saved ${bucket} state needs repair`));
        assert.match(error.message, /Remove or repair/);
        assert.match(error.message, /then retry/);
        assert.doesNotMatch(error.message, /sensitive|marker|\/|\\/);
        assert.equal(error.cause, undefined);
        return true;
      });
      assert.equal(decisions, 0);
    }
  }
});

test('concurrent prune absence is skipped without masking corrupt records', async t => {
  const stateDir = await temporary(t);
  const writer = createState(stateDir);
  const observation = { providerID: 'openai', id: 'gpt-test', at: START, ok: true };
  await writer.addObservation(observation);
  await writer.addObservation({ ...observation, at: START + 1 });
  const names = await readdir(join(stateDir, 'observations'));
  const pruned = names[0];
  const state = createState(stateDir, {
    readJson: async (path, options) => {
      if (path.endsWith(pruned)) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      return readLocalJson(path, options);
    },
  });
  assert.equal((await state.observations()).length, 1);
  const corrupt = createState(stateDir, {
    readJson: async () => { throw new SyntaxError('invalid JSON with private content'); },
  });
  await assert.rejects(corrupt.observations(), error =>
    error instanceof TokenWiseStateError && error.bucket === 'observations' &&
    !error.message.includes('private content'));
});

test('a corrupt newer explanation does not hide an older valid explanation', async t => {
  const stateDir = await temporary(t);
  const router = createRouter({ stateDir, now: () => START, decide: () => selected });
  await router.route({ models: catalog, sessionID: 'session' });
  const directory = join(stateDir, 'decisions');
  const [validName] = await readdir(directory);
  const corruptPath = join(directory, `${validName.slice(0, 64)}-ffffffffffffffff-00000000-0000-4000-8000-000000000000.json`);
  const future = new Date(START + 60_000);
  for (const invalid of ['{"secret":"private explanation"', '{}', 'null']) {
    await writeFile(corruptPath, invalid, { mode: 0o600 });
    await utimes(corruptPath, future, future);
    const explanation = await router.explain('session');
    assert.equal(explanation.at, START);
    assert.equal(explanation.status, 'route');
    assert.doesNotMatch(JSON.stringify(explanation), /private explanation/);
  }

  await writeFile(join(directory, validName), '{');
  assert.equal(await router.explain('session'), null);
});

test('state record reads use bounded concurrency for a large retained bucket', async t => {
  const stateDir = await temporary(t);
  const directory = join(stateDir, 'observations');
  await mkdir(directory, { mode: 0o700 });
  const count = 128;
  for (let index = 0; index < count; index++) {
    const record = { providerID: 'openai', id: 'gpt-test', at: START + index, ok: index % 2 === 0 };
    await writeFile(join(directory, `${index.toString(16).padStart(64, '0')}.json`), JSON.stringify(record),
      { mode: 0o600, flag: 'wx' });
  }
  let active = 0;
  let maximum = 0;
  const readJson = async (path, options) => {
    active++;
    maximum = Math.max(maximum, active);
    try {
      await new Promise(resolve => setImmediate(resolve));
      return await readLocalJson(path, options);
    } finally {
      active--;
    }
  };
  const state = createState(stateDir, { readJson });
  assert.equal((await state.observations()).length, count);
  assert.ok(maximum >= 2, `expected parallel reads, observed ${maximum}`);
  assert.ok(maximum <= 8, `expected at most 8 concurrent reads, observed ${maximum}`);

  active = 0;
  maximum = 0;
  const simultaneous = Array.from({ length: 3 }, () => createState(stateDir, { readJson }));
  const loaded = await Promise.all(simultaneous.map(reader => reader.observations()));
  assert.ok(loaded.every(records => records.length === count));
  assert.ok(maximum >= 2, `expected parallel reads, observed ${maximum}`);
  assert.ok(maximum <= 16, `expected at most 16 concurrent reads across agents, observed ${maximum}`);
});

test('decision retention evicts old records while keeping the newest explanation', async t => {
  const stateDir = await temporary(t);
  let at = START;
  const router = createRouter({ stateDir, now: () => at, decide: () => selected });
  for (let index = 0; index < 260; index++) {
    at++;
    await router.route({ models: catalog, sessionID: `session-${index}` });
  }
  assert.equal((await readdir(join(stateDir, 'decisions'))).length, 256);
  assert.equal(await router.explain('session-0'), null);
  assert.equal((await router.explain('session-259')).at, START + 260);
});

test('options use the explicit or XDG config and only attach one environment credential to loopback', async t => {
  const root = await temporary(t);
  const path = join(root, 'explicit.json');
  const defaultDir = join(root, 'tokenwise');
  await mkdir(defaultDir);
  for (const key of ['TOKENWISE_CONFIG', 'XDG_CONFIG_HOME', 'TOKENWISE_COOKIE', 'TOKENWISE_CLIENT_TOKEN', 'TOKENWISE_AA_KEY']) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  process.env.XDG_CONFIG_HOME = root;
  process.env.TOKENWISE_COOKIE = 'token=test-cookie';
  process.env.TOKENWISE_AA_KEY = 'test-enrichment-key';
  delete process.env.TOKENWISE_CLIENT_TOKEN;
  delete process.env.TOKENWISE_CONFIG;
  assert.deepEqual(await loadOptions(), {});
  await writeFile(join(defaultDir, 'config.json'), JSON.stringify({ enrichment: false }), { mode: 0o600 });
  assert.deepEqual(await loadOptions(), { enrichment: false });

  process.env.TOKENWISE_CONFIG = path;
  const desired = { baseUrl: 'http://127.0.0.1:8080', enrichment: true, policy: { subscriptions: ['openai'] } };
  await writeFile(path, JSON.stringify(desired), { mode: 0o600 });
  assert.deepEqual(await loadOptions(), {
    ...desired, aaKey: 'test-enrichment-key', headers: { Cookie: 'token=test-cookie' },
  });
  process.env.TOKENWISE_CLIENT_TOKEN = 'test-bearer';
  await assert.rejects(loadOptions(), /only one/);
  delete process.env.TOKENWISE_COOKIE;
  assert.deepEqual(await loadOptions(), {
    ...desired, aaKey: 'test-enrichment-key', headers: { Authorization: 'Bearer test-bearer' },
  });

  for (const [invalid, message] of [
    [{ headers: {} }, /unsupported option/],
    [{ aaKey: 'test-key' }, /unsupported option/],
    [{ enrichment: 'true' }, /enrichment/],
    [{ policy: { subscriptions: ['arbitrary-provider'] } }, /policy/],
    [{ baseUrl: 'https://127.example.test' }, /baseUrl/],
    [{ baseUrl: 'http://name:password@localhost' }, /baseUrl/],
    [{ snapshotFile: './repository-snapshot.json' }, /snapshotFile/],
  ]) {
    await writeFile(path, JSON.stringify(invalid));
    await assert.rejects(loadOptions(), message);
  }
  process.env.TOKENWISE_CONFIG = './config.json';
  await assert.rejects(loadOptions(), /absolute path/);
});

test('exact-route checks reuse only fresh successful readings, at most 60 seconds and never past reset', async t => {
  const stateDir = await temporary(t);
  let time = START;
  let failing = false;
  const reads = [];
  const reset = START + 200_000;
  const readUsage = async ({ now, only }) => {
    reads.push(only);
    const record = { ...provider(now, reset), providerId: 'codex' };
    return [failing ? { ...record, ok: false, usage: null } : record];
  };
  const router = createRouter({ stateDir, now: () => time, readUsage, policy: { subscriptions: ['openai'] }, decide: () => selected });
  const override = { providerID: 'openai', id: 'gpt-test', variant: 'fast' };
  const check = (usageReuseMs = 600_000) => router.route({ models: catalog, override, usageReuseMs });

  await check();
  time += 59_000;
  await check();
  assert.deepEqual(reads, [['codex']], 'one upstream read within the 60-second cap');
  time += 2_000;
  await check();
  assert.equal(reads.length, 2, 'reuse is capped at 60 seconds even when more is requested');
  await router.route({ models: catalog });
  assert.equal(reads.length, 3, 'a full routing read does not reuse a single-provider entry');
  assert.equal(reads[2], undefined);

  time = reset - 1_000;
  await check();
  time = reset + 1;
  await check();
  assert.equal(reads.length, 5, 'a reading is not reused past its reset');

  failing = true;
  await check();
  await check();
  assert.equal(reads.length, 7, 'failed readings are never reused');
});

test('a newer failure or omission invalidates every older cached reading, including slow stale completions', async t => {
  const stateDir = await temporary(t);
  const time = START;
  const reset = START + 3_600_000;
  const ok = providerId => ({ ...provider(time, reset), providerId });
  const failed = providerId => ({ ...ok(providerId), ok: false, usage: null });
  const reads = [];
  let next = () => [ok('codex'), ok('claude')];
  const readUsage = async ({ only }) => { reads.push(only); return next(only); };
  const decisions = [];
  const router = createRouter({
    stateDir, now: () => time, readUsage, policy: { subscriptions: ['openai', 'claude-agent'] },
    decide: input => { decisions.push(input.providers); return selected; },
  });
  const openai = { providerID: 'openai', id: 'gpt-test' };
  const claude = { providerID: 'claude-agent', id: 'claude-test' };
  const latest = providerId => decisions.at(-1).find(record => record.providerId === providerId);

  // A targeted failure supersedes the full (aggregate) reading.
  await router.route({ models: catalog, usageReuseMs: 60_000 });
  next = () => [failed('codex')];
  await router.route({ models: catalog, override: openai, usageReuseMs: 0 });
  next = () => [ok('codex'), ok('claude')];
  await router.route({ models: catalog, usageReuseMs: 60_000 });
  assert.equal(reads.length, 3, 'the aggregate entry was dropped after the targeted failure');

  // A full read that omits a provider drops its targeted entry.
  await router.route({ models: catalog, override: claude, usageReuseMs: 60_000 });
  assert.equal(reads.length, 3, 'the full read populated the claude entry');
  next = () => [ok('codex')];
  await router.route({ models: catalog, usageReuseMs: 0 });
  next = () => [ok('codex'), ok('claude')];
  await router.route({ models: catalog, override: claude, usageReuseMs: 60_000 });
  assert.deepEqual(reads.slice(3), [undefined, ['claude']], 'the omitted provider was re-read');

  // A slower, older full read completes after a newer targeted failure.
  const slow = Promise.withResolvers();
  next = () => slow.promise;
  const stale = router.route({ models: catalog, usageReuseMs: 0 });
  next = () => [failed('codex')];
  await router.route({ models: catalog, override: openai, usageReuseMs: 0 });
  slow.resolve([ok('codex'), ok('claude')]);
  await stale;
  assert.equal(latest('codex').ok, false, 'the stale completion cannot override the newer failure');
  next = () => [ok('codex'), ok('claude')];
  const before = reads.length;
  await router.route({ models: catalog, override: openai, usageReuseMs: 60_000 });
  await router.route({ models: catalog, usageReuseMs: 60_000 });
  assert.equal(reads.length, before + 2, 'neither cache was repopulated by the stale completion');
});
