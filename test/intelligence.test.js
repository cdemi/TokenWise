import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { enrich } from '../src/intelligence.js';

const MD = 'https://models.dev/api.json';
const GO = 'https://opencode.ai/inference/go/v1/models';
const AA = 'https://artificialanalysis.ai/api/v2/language/models/free';
const AA_SOURCE = 'Artificial Analysis (https://artificialanalysis.ai)';
const DAY = 86_400_000;
const PEAK_MULTIPLIERS = [
  {
    when: {
      utc_days: { in: ['mon', 'tue', 'wed', 'thu', 'fri'] },
      any: [
        { all: [{ utc_hours: { gte: '01:00' } }, { utc_hours: { lt: '04:00' } }] },
        { all: [{ utc_hours: { gte: '06:00' } }, { utc_hours: { lt: '10:00' } }] },
      ],
    },
    factor: 2,
  },
];

function json(body, init = {}) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
    ...init,
  });
}

function fetchWith(routes, calls = []) {
  return async (url, init) => {
    calls.push({ url, init });
    const route = routes[url];
    if (!route) throw new Error(`unexpected URL: ${url}`);
    return route(url, init);
  };
}

function mdPayload({
  openai = { input: 2, output: 10 },
  go = { input: 9, output: 9 },
} = {}) {
  return {
    openai: {
      id: 'openai',
      models: { 'gpt-6-sol': { id: 'gpt-6-sol', name: 'GPT-6 Sol', cost: openai } },
    },
    anthropic: {
      id: 'anthropic',
      models: {
        'claude-opus-5-5': {
          id: 'claude-opus-5-5',
          name: 'Claude Opus 5.5',
          cost: { input: 4, output: 20 },
        },
        'claude-sonnet-5-5': {
          id: 'claude-sonnet-5-5',
          name: 'Claude Sonnet 5.5',
          cost: { input: 2, output: 10 },
        },
        'claude-haiku-5-5': {
          id: 'claude-haiku-5-5',
          name: 'Claude Haiku 5.5',
          cost: { input: 0.1, output: 0.5 },
        },
        'claude-opus-4-5': {
          id: 'claude-opus-4-5',
          name: 'Claude Opus 4.5 (latest)',
          cost: { input: 5, output: 25 },
        },
        'claude-opus-4-5-20251101': {
          id: 'claude-opus-4-5-20251101',
          name: 'Claude Opus 4.5',
          cost: { input: 5, output: 25 },
        },
      },
    },
    'opencode-go': {
      id: 'opencode-go',
      models: {
        'deepseek-v4.1-flash': { id: 'deepseek-v4.1-flash', cost: go },
        'stale-removed': { id: 'stale-removed', cost: { input: 1, output: 1 } },
      },
    },
  };
}

function goPayload(multipliers = PEAK_MULTIPLIERS) {
  return {
    object: 'list',
    data: [
      {
        id: 'deepseek-v4.1-flash',
        object: 'model',
        name: 'DeepSeek V4.1 Flash 1214',
        cost: {
          text: {
            input: { price: 0.15, cache: { read: 0.003 } },
            output: { price: 0.6 },
          },
          ...(multipliers ? { multipliers } : {}),
        },
        go: { monthly_usage: { go: 100, 'go-plus': 200, 'go-teams': 105 } },
      },
    ],
  };
}

function aaItem({
  id = 'aa-gpt',
  slug = 'gpt-6-sol',
  name = 'GPT-6 Sol (max)',
  creator = 'OpenAI',
  index = 57,
  coding = null,
  tps = 56,
  ttft = 0.5,
} = {}) {
  return {
    id,
    name,
    slug,
    release_date: '2026-01-01',
    model_creator: { name: creator },
    evaluations: {
      artificial_analysis_intelligence_index: index,
      artificial_analysis_coding_index: coding,
      artificial_analysis_agentic_index: null,
      artificial_analysis_engineering_index: 80,
    },
    pricing: { price_1m_input_tokens: 2, price_1m_output_tokens: 10 },
    performance_v3: {
      mean_output_tokens_per_second: tps,
      mean_time_to_first_token_seconds: ttft,
      mean_time_to_first_answer_token_seconds: 4.2,
    },
  };
}

test('enriches models.dev price and AA benchmark, including claude-agent name/version aliases', async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'tokenwise-intel-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  const models = [
    {
      provider: 'openai',
      id: 'gpt-6-sol',
      name: 'GPT-6 Sol',
      variants: ['low', 'max'],
      price: { input: 1.5, output: 3 },
      availability: 'chatgpt',
      entitlement: { plan: 'pro' },
      capabilities: { reasoning: true },
    },
    { provider: 'claude-agent', id: 'opus', name: 'Opus 5.5', variants: [] },
    { provider: 'claude-agent', id: 'sonnet', name: 'Sonnet 5.5', variants: [] },
    { provider: 'claude-agent', id: 'haiku', name: 'Haiku 5.5', variants: [] },
    { provider: 'claude-agent', id: 'opus', name: 'Opus 4.5', variants: [] },
  ];
  const before = structuredClone(models);
  const aa = {
    tier: 'free',
    data: [
      aaItem(),
      aaItem({ id: 'aa-opus', slug: 'claude-opus-5-5', name: 'Claude Opus 5.5 (max)', creator: 'Anthropic', index: 59, tps: 114.47, ttft: 0.75 }),
      aaItem({ id: 'aa-sonnet', slug: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5 (max)', creator: 'Anthropic', index: 55, tps: 120, ttft: 0.6 }),
      aaItem({ id: 'aa-haiku', slug: 'claude-haiku-5-5', name: 'Claude Haiku 5.5 (max)', creator: 'Anthropic', index: 42, tps: 200, ttft: 0.3 }),
    ],
  };
  const calls = [];
  const aaKey = 'aa_test_secret_key_123';
  const out = await enrich(models, {
    cacheDir,
    now: 1_000_000,
    fetchImpl: fetchWith(
      {
        [MD]: () => json(mdPayload()),
        [AA]: () => json(aa),
      },
      calls,
    ),
    aaKey,
  });

  assert.equal(out.length, models.length);
  assert.deepEqual(out[0].price, { input: 2, output: 10 });
  assert.deepEqual(out[0].benchmark, {
    reasoning: 0.57,
    latencyMs: 500,
    tokensPerSecond: 56,
    source: AA_SOURCE,
  });
  assert.strictEqual(out[0].variants, models[0].variants);
  assert.strictEqual(out[0].entitlement, models[0].entitlement);
  assert.strictEqual(out[0].capabilities, models[0].capabilities);
  assert.equal(out[0].availability, 'chatgpt');
  assert.deepEqual(out[1].price, { input: 4, output: 20 });
  assert.equal(out[1].benchmark.reasoning, 0.59);
  assert.equal(out[1].benchmark.latencyMs, 750);
  assert.deepEqual(out[2].price, { input: 2, output: 10 });
  assert.equal(out[2].benchmark.reasoning, 0.55);
  assert.deepEqual(out[3].price, { input: 0.1, output: 0.5 });
  assert.equal(out[3].benchmark.reasoning, 0.42);
  assert.equal('price' in out[4], false);
  assert.equal('benchmark' in out[4], false);
  assert.deepEqual(models, before);
  assert.deepEqual(calls.map((call) => call.url).sort(), [AA, MD].sort());
  const byUrl = new Map(calls.map((call) => [call.url, call]));
  assert.equal(byUrl.get(AA).init.headers['x-api-key'], aaKey);
  assert.equal('x-api-key' in byUrl.get(MD).init.headers, false);
  for (const call of calls) {
    assert.equal(new URL(call.url).protocol, 'https:');
    assert.equal(call.init.method, 'GET');
    assert.equal(call.init.redirect, 'error');
    assert.equal(call.init.credentials, 'omit');
    assert.equal(call.init.referrerPolicy, 'no-referrer');
    assert.equal(call.init.cache, 'no-store');
    assert.equal(call.init.body, undefined);
    assert.ok(call.init.signal instanceof AbortSignal);
  }
});

test('applies Go multiplier by UTC schedule with exact boundaries', async () => {
  const model = [{ provider: 'opencode-go', id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash 1214', variants: [] }];
  const fetchImpl = fetchWith({ [GO]: () => json(goPayload()) });
  const cases = [
    ['Mon before window', Date.UTC(2026, 11, 14, 0, 59, 59, 999), 1],
    ['Mon first window start', Date.UTC(2026, 11, 14, 1, 0, 0, 0), 2],
    ['Mon first window end', Date.UTC(2026, 11, 14, 3, 59, 59, 999), 2],
    ['Mon first window exclusive end', Date.UTC(2026, 11, 14, 4, 0, 0, 0), 1],
    ['Mon gap end', Date.UTC(2026, 11, 14, 5, 59, 59, 999), 1],
    ['Mon second window start', Date.UTC(2026, 11, 14, 6, 0, 0, 0), 2],
    ['Mon second window end', Date.UTC(2026, 11, 14, 9, 59, 59, 999), 2],
    ['Mon second window exclusive end', Date.UTC(2026, 11, 14, 10, 0, 0, 0), 1],
    ['Fri second window end', Date.UTC(2026, 11, 18, 9, 59, 59, 999), 2],
    ['Sat excluded', Date.UTC(2026, 11, 19, 2, 0, 0, 0), 1],
    ['Sun excluded', Date.UTC(2026, 11, 20, 2, 0, 0, 0), 1],
  ];
  for (const [label, now, expected] of cases) {
    const out = await enrich(model, { now, fetchImpl });
    assert.deepEqual(out[0].price, { input: 0.15, output: 0.6 }, label);
    assert.equal(out[0].multiplier, expected, label);
  }

  const offPeak = Date.UTC(2026, 11, 19, 2, 0, 0, 0);
  const unknownOnly = [{ when: { local_hours: { gte: '09:00' } }, factor: 3 }];
  const unknownOut = await enrich(model, {
    now: offPeak,
    fetchImpl: fetchWith({ [GO]: () => json(goPayload(unknownOnly)) }),
  });
  assert.equal(unknownOut[0].multiplier, 3);

  const mixed = [
    ...PEAK_MULTIPLIERS,
    { when: { utc_days: { in: ['mon'] }, utc_hours: { between: '01:00-04:00' } }, factor: 4 },
  ];
  const mixedOut = await enrich(model, {
    now: offPeak,
    fetchImpl: fetchWith({ [GO]: () => json(goPayload(mixed)) }),
  });
  assert.equal(mixedOut[0].multiplier, 4);
});

test('prefers authoritative Go catalog and falls back to models.dev when Go is unavailable', async (t) => {
  const dirA = await mkdtemp(join(tmpdir(), 'tokenwise-intel-go-'));
  const dirB = await mkdtemp(join(tmpdir(), 'tokenwise-intel-gofb-'));
  t.after(() => Promise.all([dirA, dirB].map((dir) => rm(dir, { recursive: true, force: true }))));
  const peak = Date.UTC(2026, 11, 14, 2, 0, 0, 0);
  const models = [
    { provider: 'opencode-go', id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash 1214', variants: [] },
    { provider: 'opencode-go', id: 'stale-removed', name: 'Stale Removed Model', variants: [] },
    { provider: 'openai', id: 'gpt-6-sol', name: 'GPT-6 Sol', variants: [] },
  ];
  const calls = [];
  const out = await enrich(models, {
    cacheDir: dirA,
    now: peak,
    fetchImpl: fetchWith({ [MD]: () => json(mdPayload()), [GO]: () => json(goPayload()) }, calls),
  });
  assert.deepEqual(calls.map((call) => call.url).sort(), [GO, MD].sort());
  assert.deepEqual(out[0].price, { input: 0.15, output: 0.6 });
  assert.equal(out[0].multiplier, 2);
  assert.equal('price' in out[1], false);
  assert.deepEqual(out[2].price, { input: 2, output: 10 });

  const fallbackCalls = [];
  const fallback = await enrich([models[0]], {
    cacheDir: dirB,
    now: peak,
    fetchImpl: fetchWith(
      {
        [GO]: () => {
          throw new Error('offline');
        },
        [MD]: () => json(mdPayload()),
      },
      fallbackCalls,
    ),
  });
  assert.deepEqual(fallback[0].price, { input: 9, output: 9 });
  assert.equal('multiplier' in fallback[0], false);
});

test('uses fresh cache, allows stale fallback up to 7 days, then drops stale evidence', async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'tokenwise-intel-cache-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  const start = Date.UTC(2026, 11, 14, 2, 0, 0, 0);
  const model = [{ provider: 'openai', id: 'gpt-6-sol', name: 'GPT-6 Sol', variants: [] }];
  const aaKey = 'aa_cache_secret_key';
  const firstCalls = [];
  const first = await enrich(model, {
    cacheDir,
    now: start,
    refreshMs: 100,
    fetchImpl: fetchWith(
      {
        [MD]: () => json(mdPayload()),
        [AA]: () => json({ tier: 'free', data: [aaItem()] }),
      },
      firstCalls,
    ),
    aaKey,
  });
  assert.equal(firstCalls.length, 2);
  assert.deepEqual(first[0].price, { input: 2, output: 10 });
  assert.equal(first[0].benchmark.reasoning, 0.57);
  for (const file of await readdir(cacheDir)) {
    assert.equal(file.includes('.tmp'), false);
    const text = await readFile(join(cacheDir, file), 'utf8');
    assert.equal(text.includes(aaKey), false);
    assert.doesNotThrow(() => JSON.parse(text));
  }

  const freshCalls = [];
  const fresh = await enrich(model, {
    cacheDir,
    now: start + 50,
    refreshMs: 100,
    fetchImpl: fetchWith({}, freshCalls),
    aaKey,
  });
  assert.equal(freshCalls.length, 0);
  assert.equal(fresh[0].benchmark.reasoning, 0.57);

  const staleRoutes = {
    [MD]: () => {
      throw new Error('md offline');
    },
    [AA]: () => {
      throw new Error('aa offline');
    },
  };
  const staleCalls = [];
  const stale = await enrich(model, {
    cacheDir,
    now: start + 100,
    refreshMs: 100,
    fetchImpl: fetchWith(staleRoutes, staleCalls),
    aaKey,
  });
  assert.equal(staleCalls.length, 2);
  assert.deepEqual(stale[0].price, { input: 2, output: 10 });

  const boundaryCalls = [];
  const boundary = await enrich(model, {
    cacheDir,
    now: start + 7 * DAY,
    refreshMs: 100,
    fetchImpl: fetchWith(staleRoutes, boundaryCalls),
    aaKey,
  });
  assert.equal(boundaryCalls.length, 2);
  assert.deepEqual(boundary[0].price, { input: 2, output: 10 });
  assert.equal(boundary[0].benchmark.reasoning, 0.57);

  const expiredCalls = [];
  const expired = await enrich(model, {
    cacheDir,
    now: start + 7 * DAY + 1,
    refreshMs: 100,
    fetchImpl: fetchWith(staleRoutes, expiredCalls),
    aaKey,
  });
  assert.equal(expiredCalls.length, 2);
  assert.deepEqual(expired, model);

  // A large configured refresh interval does not revive evidence older than 7 days.
  const hardCapCalls = [];
  const hardCap = await enrich(model, {
    cacheDir,
    now: start + 7 * DAY + 1,
    refreshMs: 30 * DAY,
    fetchImpl: fetchWith(staleRoutes, hardCapCalls),
    aaKey,
  });
  assert.equal(hardCapCalls.length, 2);
  assert.deepEqual(hardCap, model);
});

test('recovers corrupt cache, writes atomically under concurrency, and tolerates write failure', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'tokenwise-intel-atomic-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const cacheDir = join(base, 'nested', 'cache');
  const model = [{ provider: 'openai', id: 'gpt-6-sol', name: 'GPT-6 Sol', variants: [] }];
  await enrich(model, {
    cacheDir,
    now: 6_000_000,
    fetchImpl: fetchWith({ [MD]: () => json(mdPayload()) }),
  });
  const files = await readdir(cacheDir);
  assert.equal(files.length, 1);
  if (process.platform !== 'win32') {
    assert.equal((await stat(join(cacheDir, files[0]))).mode & 0o777, 0o600);
  }
  await writeFile(join(cacheDir, files[0]), '{broken', 'utf8');
  const recoverCalls = [];
  const recovered = await enrich(model, {
    cacheDir,
    now: 6_000_000,
    fetchImpl: fetchWith(
      { [MD]: () => json(mdPayload({ openai: { input: 4, output: 14 } })) },
      recoverCalls,
    ),
  });
  assert.equal(recoverCalls.length, 1);
  assert.deepEqual(recovered[0].price, { input: 4, output: 14 });
  for (const file of await readdir(cacheDir)) {
    assert.equal(file.includes('.tmp'), false);
    const text = await readFile(join(cacheDir, file), 'utf8');
    assert.doesNotThrow(() => JSON.parse(text));
  }

  const concurrentDir = join(base, 'concurrent');
  const concurrentCalls = [];
  const run = () =>
    enrich(model, {
      cacheDir: concurrentDir,
      now: 6_000_000,
      fetchImpl: fetchWith({ [MD]: () => json(mdPayload()) }, concurrentCalls),
    });
  const [a, b] = await Promise.all([run(), run()]);
  assert.deepEqual(a[0].price, { input: 2, output: 10 });
  assert.deepEqual(b[0].price, { input: 2, output: 10 });
  for (const file of await readdir(concurrentDir)) {
    assert.equal(file.includes('.tmp'), false);
    const text = await readFile(join(concurrentDir, file), 'utf8');
    assert.doesNotThrow(() => JSON.parse(text));
  }

  const blocked = join(base, 'blocked');
  await writeFile(blocked, 'not a directory', 'utf8');
  const writeFail = await enrich(model, {
    cacheDir: blocked,
    now: 6_000_000,
    fetchImpl: fetchWith({ [MD]: () => json(mdPayload()) }),
  });
  assert.deepEqual(writeFail[0].price, { input: 2, output: 10 });
});

test('skips AA without a key and handles invalid or ambiguous AA data conservatively', async (t) => {
  const dirA = await mkdtemp(join(tmpdir(), 'tokenwise-intel-aa-'));
  const dirB = await mkdtemp(join(tmpdir(), 'tokenwise-intel-aa2-'));
  t.after(() => Promise.all([dirA, dirB].map((dir) => rm(dir, { recursive: true, force: true }))));
  const callsA = [];
  const noKey = await enrich([{ provider: 'openai', id: 'gpt-6-sol', name: 'GPT-6 Sol', variants: [] }], {
    cacheDir: dirA,
    fetchImpl: fetchWith({ [MD]: () => json(mdPayload()) }, callsA),
  });
  assert.deepEqual(callsA.map((call) => call.url), [MD]);
  assert.equal('benchmark' in noKey[0], false);

  const blankCalls = [];
  await enrich([{ provider: 'openai', id: 'gpt-6-sol', name: 'GPT-6 Sol', variants: [] }], {
    cacheDir: dirA,
    fetchImpl: fetchWith({ [MD]: () => json(mdPayload()) }, blankCalls),
    aaKey: '   ',
  });
  assert.deepEqual(blankCalls, []);

  const aa = {
    tier: 'free',
    data: [
      aaItem({ id: 'bad', slug: 'bad-model', name: 'Bad Model', index: 150, coding: -5, tps: 0, ttft: null }),
      aaItem({ id: 'str', slug: 'string-model', name: 'String Model', index: '55', coding: null, tps: '10', ttft: '0.5' }),
      aaItem({ id: 'd1', slug: 'claude-opus-5-5', name: 'Claude Opus 5.5 (Max)', index: 50 }),
      aaItem({ id: 'd2', slug: 'claude-opus-5-5', name: 'Claude Opus 5.5 (High)', index: 48 }),
      aaItem({ id: 'code', slug: 'coding-model', name: 'Coding Model', index: 80, coding: 60, tps: null, ttft: null }),
    ],
  };
  const callsB = [];
  const out = await enrich(
    [
      { provider: 'openai', id: 'bad-model', name: 'Bad Model', variants: [] },
      { provider: 'openai', id: 'string-model', name: 'String Model', variants: [] },
      { provider: 'claude-agent', id: 'opus', name: 'Opus 5.5', variants: [] },
      { provider: 'claude-agent', id: 'opus', name: 'Claude Opus 5.5 (Max)', variants: [] },
      { provider: 'anthropic', id: 'coding-model', name: 'Coding Model', variants: [] },
    ],
    {
      cacheDir: dirB,
      fetchImpl: fetchWith({ [MD]: () => json(mdPayload()), [AA]: () => json(aa) }, callsB),
      aaKey: 'aa_invalid_test',
    },
  );
  assert.equal(callsB.length, 2);
  assert.equal('benchmark' in out[0], false);
  assert.equal('benchmark' in out[1], false);
  assert.equal('benchmark' in out[2], false);
  assert.equal(out[3].benchmark.reasoning, 0.5);
  assert.deepEqual(out[4].benchmark, { reasoning: 0.8, coding: 0.6, source: AA_SOURCE });
  assert.equal('latencyMs' in out[4].benchmark, false);
  assert.equal('tokensPerSecond' in out[4].benchmark, false);
});

test('degrades gracefully on failures/oversize payloads and keeps requests/cache secret-free', async (t) => {
  const dirA = await mkdtemp(join(tmpdir(), 'tokenwise-intel-fail-'));
  const dirB = await mkdtemp(join(tmpdir(), 'tokenwise-intel-hygiene-'));
  t.after(() => Promise.all([dirA, dirB].map((dir) => rm(dir, { recursive: true, force: true }))));
  const original = {
    provider: 'openai',
    id: 'gpt-6-sol',
    name: 'GPT-6 Sol',
    variants: ['max'],
    price: { input: 1.25, output: 2.5 },
    benchmark: { reasoning: 0.25, source: 'existing' },
  };
  const goModel = {
    provider: 'opencode-go',
    id: 'deepseek-v4.1-flash',
    name: 'DeepSeek V4.1 Flash 1214',
    variants: [],
    price: { input: 0.15, output: 0.6 },
    multiplier: 1,
  };
  const before = structuredClone([original, goModel]);
  const failCalls = [];
  const failed = await enrich([original, goModel], {
    cacheDir: dirA,
    now: 7_000_000,
    fetchImpl: fetchWith(
      {
        [MD]: () => new Response('', { status: 302, headers: { location: 'https://example.invalid/x' } }),
        [GO]: () => ({
          status: 200,
          redirected: true,
          url: GO,
          headers: new Headers(),
          body: null,
          text: async () => JSON.stringify(goPayload()),
        }),
        [AA]: () => json({ tier: 'free', data: [] }, { status: 500 }),
      },
      failCalls,
    ),
    aaKey: 'aa_failure_key',
  });
  assert.equal(failCalls.length, 3);
  assert.deepEqual(failed, [original, goModel]);
  assert.deepEqual(await readdir(dirA), []);

  const bigCalls = [];
  const big = await enrich([original], {
    cacheDir: dirA,
    now: 7_000_000,
    fetchImpl: fetchWith(
      {
        [MD]: () => ({
          status: 200,
          redirected: false,
          url: MD,
          headers: new Headers({ 'content-length': String(13 * 1024 * 1024) }),
          body: null,
          text: async () => JSON.stringify(mdPayload()),
        }),
        [AA]: () => new Response('x'.repeat(4 * 1024 * 1024 + 1), { status: 200 }),
      },
      bigCalls,
    ),
    aaKey: 'aa_big_key',
  });
  assert.equal(bigCalls.length, 2);
  assert.deepEqual(big[0], original);
  assert.deepEqual(await readdir(dirA), []);

  const badJson = await enrich([original], {
    cacheDir: dirA,
    now: 7_000_000,
    fetchImpl: fetchWith({ [MD]: () => new Response('{not json', { status: 200 }) }),
  });
  assert.deepEqual(badJson[0], original);
  assert.deepEqual(await readdir(dirA), []);
  assert.deepEqual([original, goModel], before);

  const sentinelId = 'PRIVATE_MODEL_ID_9f3c';
  const sentinelName = 'PRIVATE_MODEL_NAME_9f3c';
  const aaKey = 'aa_super_secret_key_9f3c';
  const hygieneCalls = [];
  const hygiene = await enrich(
    [
      { provider: 'openai', id: sentinelId, name: sentinelName, variants: ['PRIVATE_VARIANT_9f3c'] },
      { provider: 'opencode-go', id: 'deepseek-v4.1-flash', name: sentinelName, variants: [] },
    ],
    {
      cacheDir: dirB,
      now: Date.UTC(2026, 11, 14, 2, 0, 0, 0),
      fetchImpl: fetchWith(
        {
          [MD]: () => json({ openai: { id: 'openai', models: {} } }),
          [GO]: () => json({ object: 'list', data: [] }),
          [AA]: () => json({ tier: 'free', data: [] }),
        },
        hygieneCalls,
      ),
      aaKey,
    },
  );
  assert.equal(hygiene.length, 2);
  assert.deepEqual(hygieneCalls.map((call) => call.url).sort(), [AA, GO, MD].sort());
  for (const call of hygieneCalls) {
    const parsed = new URL(call.url);
    assert.equal(parsed.protocol, 'https:');
    assert.equal(parsed.search, '');
    assert.equal(parsed.hash, '');
    assert.equal(call.init.method, 'GET');
    assert.equal(call.init.body, undefined);
    assert.equal(call.init.redirect, 'error');
    assert.equal(call.init.credentials, 'omit');
    assert.equal(call.init.referrerPolicy, 'no-referrer');
    assert.equal(call.init.cache, 'no-store');
    assert.ok(call.init.signal instanceof AbortSignal);
    const initText = JSON.stringify(call.init);
    assert.equal(initText.includes(sentinelId), false);
    assert.equal(initText.includes(sentinelName), false);
    assert.equal(initText.includes('PRIVATE_VARIANT_9f3c'), false);
    if (call.url === AA) assert.equal(call.init.headers['x-api-key'], aaKey);
    else {
      assert.equal('x-api-key' in call.init.headers, false);
      assert.equal(initText.includes(aaKey), false);
    }
  }
  for (const file of await readdir(dirB)) {
    const text = await readFile(join(dirB, file), 'utf8');
    assert.equal(text.includes(aaKey), false);
    assert.equal(text.includes(sentinelId), false);
    assert.equal(text.includes(sentinelName), false);
  }
});

test(
  'smoke: public models.dev and OpenCode Go endpoints without a key (opt-in)',
  {
    timeout: 30000,
    skip: process.env.TOKENWISE_LIVE !== '1' ? 'set TOKENWISE_LIVE=1 to run live smoke' : false,
  },
  async (t) => {
    const cacheDir = await mkdtemp(join(tmpdir(), 'tokenwise-intel-smoke-'));
    t.after(() => rm(cacheDir, { recursive: true, force: true }));
    const live = new Set();
    const failed = new Set();
    const fetchSpy = async (url, init) => {
      try {
        const response = await globalThis.fetch(url, init);
        if (response.ok) live.add(url);
        else failed.add(url);
        return response;
      } catch (error) {
        failed.add(url);
        throw error;
      }
    };
    const out = await enrich(
      [
        { provider: 'opencode-go', id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash 1214', variants: [] },
        { provider: 'openai', id: 'gpt-6-sol', name: 'GPT-6 Sol', variants: [] },
      ],
      { cacheDir, now: Date.now(), fetchImpl: fetchSpy },
    );
    if (live.size === 0 || !live.has(GO) || !live.has(MD)) {
      t.skip(`public endpoint unavailable: ${[...failed].join(', ') || 'network'}`);
      return;
    }
    assert.equal(failed.size, 0);
    assert.equal(live.has(AA), false);
    assert.equal('benchmark' in out[0], false);
    assert.equal('benchmark' in out[1], false);
    assert.equal(typeof out[0].price.input, 'number');
    assert.equal(typeof out[0].price.output, 'number');
    assert.ok(out[0].price.input >= 0 && out[0].price.output >= 0);
    assert.ok(typeof out[0].multiplier === 'number' && out[0].multiplier >= 1);
    assert.equal(typeof out[1].price.input, 'number');
    assert.equal(typeof out[1].price.output, 'number');
  },
);
