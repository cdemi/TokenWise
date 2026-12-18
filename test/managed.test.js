import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readManagedUsage } from '../src/managed.js';
import { createRouter, loadOptions } from '../src/router.js';

const NOW = 1_760_000_000_000;
const RESET = NOW + 3_600_000;
const ENDPOINT = 'http://127.0.0.1:4317/api/openchamber/agent-tool';
const TOKEN = 'dummy-managed-token-value';

const env = (overrides = {}) => ({
  OPENCHAMBER_AGENT_TOOL_URL: ENDPOINT,
  OPENCHAMBER_AGENT_TOOL_TOKEN: TOKEN,
  ...overrides,
});

async function temporary(t) {
  const directory = await mkdtemp(join(tmpdir(), 'tokenwise-managed-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function response(body, { status = 200, prefix = '', suffix = '' } = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return new Response(`${prefix}${text}${suffix}`, {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

const envelope = (providers, extra = {}) => ({
  schemaVersion: 1,
  ok: true,
  action: 'usage.read',
  data: { providers },
  ...extra,
});

const codexRaw = (overrides = {}) => ({
  providerId: 'codex',
  providerName: 'Codex',
  ok: true,
  configured: true,
  fetchedAt: NOW - 1_000,
  planLabel: 'plus',
  accountLabel: 'private account label',
  usage: {
    windows: {
      '5h': {
        usedPercent: 25,
        remainingPercent: 75,
        resetAt: RESET,
        resetAfterSeconds: 3_600,
        windowSeconds: 18_000,
      },
      credits_balance: {
        usedPercent: null,
        remainingPercent: null,
        resetAt: null,
        windowSeconds: null,
        valueLabel: '12',
      },
    },
  },
  ...overrides,
});

const claudeRaw = (overrides = {}) => ({
  providerId: 'claude',
  providerName: 'Claude',
  ok: true,
  configured: true,
  fetchedAt: NOW - 2_000,
  accountLabel: 'other private label',
  usage: {
    windows: {
      '7d': {
        usedPercent: 40,
        remainingPercent: 60,
        resetAt: RESET + 1_000,
        windowSeconds: 604_800,
      },
    },
  },
  ...overrides,
});

const codexExpected = {
  providerId: 'codex',
  ok: true,
  configured: true,
  fetchedAt: NOW - 1_000,
  usage: {
    windows: {
      '5h': { remainingPercent: 75, resetAt: RESET, windowSeconds: 18_000 },
      credits_balance: { remainingPercent: null, resetAt: null, windowSeconds: null },
    },
  },
};

const claudeExpected = {
  providerId: 'claude',
  ok: true,
  configured: true,
  fetchedAt: NOW - 2_000,
  usage: {
    windows: {
      '7d': { remainingPercent: 60, resetAt: RESET + 1_000, windowSeconds: 604_800 },
    },
  },
};

async function rejectsStatic(promise, pattern) {
  await assert.rejects(promise, error => {
    assert.equal(typeof error.message, 'string');
    assert.match(error.message, pattern);
    assert.ok(!error.message.includes(TOKEN), 'error must not include the token');
    assert.ok(!error.message.includes(ENDPOINT), 'error must not include the endpoint');
    return true;
  });
}

test('managed usage calls only the injected loopback agent-tool endpoint and normalizes the response', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return response(envelope([codexRaw(), claudeRaw(), {
      providerId: 'openrouter', ok: true, configured: true, fetchedAt: NOW,
      usage: { windows: { credits_balance: { remainingPercent: 100 } } },
    }]), { prefix: '   ', suffix: '\n' });
  };

  const records = await readManagedUsage({ env: env(), fetchImpl, now: () => NOW });

  assert.deepEqual(records, [codexExpected, claudeExpected]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, ENDPOINT);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.redirect, 'error');
  assert.equal(calls[0].init.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(calls[0].init.headers['content-type'], 'application/json');
  assert.ok(calls[0].init.signal instanceof AbortSignal);
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    tool: 'openchamber_usage',
    input: { action: 'usage.read' },
  });
  assert.ok(!JSON.stringify(records).includes(TOKEN));
  assert.ok(!JSON.stringify(records).includes('private account label'));
});

test('managed usage sends providerId for a single only provider and filters multi-provider reads', async () => {
  const bodies = [];
  const fetchImpl = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return response(envelope([codexRaw(), claudeRaw()]), { prefix: ' ' });
  };

  const one = await readManagedUsage({ env: env(), fetchImpl, now: () => NOW, only: ['codex'] });
  assert.deepEqual(one, [codexExpected]);
  assert.deepEqual(bodies[0], {
    tool: 'openchamber_usage',
    input: { action: 'usage.read', providerId: 'codex' },
  });

  const many = await readManagedUsage({ env: env(), fetchImpl, now: () => NOW, only: ['claude', 'codex'] });
  assert.deepEqual(many, [codexExpected, claudeExpected]);
  assert.deepEqual(bodies[1], {
    tool: 'openchamber_usage',
    input: { action: 'usage.read' },
  });

  let fetched = false;
  const empty = await readManagedUsage({
    env: env(),
    fetchImpl: async () => { fetched = true; throw new Error('must not fetch'); },
    now: () => NOW,
    only: [],
  });
  assert.deepEqual(empty, []);
  assert.equal(fetched, false);
});

test('managed usage fails closed for missing environment and invalid hosts without fetching', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return response(envelope([]));
  };

  for (const invalidEnv of [
    {},
    { OPENCHAMBER_AGENT_TOOL_URL: ENDPOINT },
    { OPENCHAMBER_AGENT_TOOL_TOKEN: TOKEN },
    env({ OPENCHAMBER_AGENT_TOOL_TOKEN: '' }),
    env({ OPENCHAMBER_AGENT_TOOL_TOKEN: 'token with spaces' }),
  ]) {
    await rejectsStatic(readManagedUsage({ env: invalidEnv, fetchImpl, now: () => NOW }), /connection is missing/);
  }

  for (const url of [
    'http://example.test:4317/api/openchamber/agent-tool',
    'http://127.0.0.1.evil.test/api/openchamber/agent-tool',
    'http://127.0.0.1:4317/api/quota/providers',
    'http://127.0.0.1:4317/api/openchamber/agent-tool/',
    'http://127.0.0.1:4317/api/openchamber/agent-tool?x=1',
    'http://127.0.0.1:4317/api/openchamber/agent-tool#fragment',
    'http://user:password@127.0.0.1:4317/api/openchamber/agent-tool',
    'ftp://127.0.0.1:4317/api/openchamber/agent-tool',
    ` ${ENDPOINT} `,
  ]) {
    await rejectsStatic(
      readManagedUsage({ env: env({ OPENCHAMBER_AGENT_TOOL_URL: url }), fetchImpl, now: () => NOW }),
      /not a loopback agent-tool endpoint/,
    );
  }

  assert.equal(calls, 0);
});

test('managed usage fails closed for disabled tools, bad responses, redirects, failures, and unsafe input', async () => {
  let calls = 0;
  const fetchFor = handler => async (url, init) => {
    calls++;
    return handler(url, init);
  };

  const disabled = envelope([], {
    ok: false,
    data: undefined,
    error: { message: 'The usage tool is turned off in OpenChamber settings', kind: 'usage' },
  });
  await rejectsStatic(
    readManagedUsage({ env: env(), fetchImpl: fetchFor(() => response(disabled, { prefix: ' ' })), now: () => NOW }),
    /disabled.*Agent usage tool/i,
  );

  await rejectsStatic(
    readManagedUsage({
      env: env(),
      fetchImpl: fetchFor(() => response(envelope([], {
        ok: false, error: { message: `server failure ${TOKEN} at ${ENDPOINT}`, kind: 'runtime' },
      }))),
      now: () => NOW,
    }),
    /invalid usage response/,
  );

  for (const bad of [
    () => response('{not json'),
    () => response(envelope([]), { status: 401 }),
    () => response({ schemaVersion: 2, ok: true, action: 'usage.read', data: { providers: [] } }),
    () => response({ schemaVersion: 1, ok: true, action: 'usage.read', data: {} }),
    () => response('   '),
    () => ({ ok: true, status: 200, type: 'opaqueredirect', text: async () => '' }),
    () => ({
      ok: true,
      status: 200,
      redirected: true,
      type: 'basic',
      text: async () => JSON.stringify(envelope([])),
    }),
  ]) {
    const result = readManagedUsage({ env: env(), fetchImpl: fetchFor(bad), now: () => NOW });
    await assert.rejects(result, error => {
      assert.ok(!error.message.includes(TOKEN));
      assert.ok(!error.message.includes(ENDPOINT));
      return /invalid usage response|managed tool request failed/.test(error.message);
    });
  }

  await rejectsStatic(
    readManagedUsage({
      env: env(),
      fetchImpl: fetchFor(() => { throw new Error(`network error with ${TOKEN} and ${ENDPOINT}`); }),
      now: () => NOW,
    }),
    /managed tool request failed/,
  );

  const before = calls;
  await rejectsStatic(
    readManagedUsage({ env: env(), fetchImpl: fetchFor(() => response(envelope([]))), now: () => NOW, only: 'codex' }),
    /request is invalid/,
  );
  assert.equal(calls, before);

  assert.ok(calls >= 1);
});

test('loadOptions accepts explicit quotaSource managed and rejects invalid or conflicting sources', async t => {
  const root = await temporary(t);
  const configPath = join(root, 'config.json');
  const previous = {};
  for (const key of ['TOKENWISE_CONFIG', 'XDG_CONFIG_HOME', 'TOKENWISE_COOKIE', 'TOKENWISE_CLIENT_TOKEN', 'TOKENWISE_AA_KEY']) {
    previous[key] = process.env[key];
    t.after(() => {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    });
  }
  process.env.TOKENWISE_CONFIG = configPath;
  delete process.env.TOKENWISE_COOKIE;
  delete process.env.TOKENWISE_CLIENT_TOKEN;
  delete process.env.TOKENWISE_AA_KEY;

  const desired = { quotaSource: 'managed', policy: { subscriptions: ['openai'] } };
  await writeFile(configPath, JSON.stringify(desired), { mode: 0o600 });
  assert.deepEqual(await loadOptions(), desired);

  for (const [invalid, message] of [
    [{ quotaSource: 'live' }, /quotaSource/],
    [{ quotaSource: 'managed', baseUrl: 'http://127.0.0.1:3000' }, /cannot be combined/],
    [{ quotaSource: 'managed', snapshot: [] }, /cannot be combined/],
    [{ quotaSource: 'managed', snapshotFile: join(root, 'usage.json') }, /cannot be combined/],
  ]) {
    await writeFile(configPath, JSON.stringify(invalid), { mode: 0o600 });
    await assert.rejects(loadOptions(), message);
  }

  assert.throws(() => createRouter({ quotaSource: 'live' }), /quotaSource/);
  assert.throws(() => createRouter({ quotaSource: 'managed', baseUrl: 'http://127.0.0.1:3000' }), /cannot be combined/);
});

test('router uses managed acquisition and cache only when explicitly requested and never falls back', async t => {
  const stateDir = await temporary(t);
  let time = NOW;
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return response(envelope([codexRaw(), claudeRaw()]), { prefix: ' ' });
  };
  const selected = { status: 'route', model: { providerID: 'openai', id: 'gpt-test' }, reasons: ['test'] };
  const catalog = [{ provider: 'openai', id: 'gpt-test', name: 'Test', available: true }];
  const managed = createRouter({
    stateDir,
    quotaSource: 'managed',
    env: env(),
    fetchImpl,
    now: () => time,
    policy: { subscriptions: ['openai'] },
    decide: input => ({ ...selected, providers: input.providers }),
  });

  const first = await managed.route({ models: catalog });
  assert.deepEqual(first.providers, [codexExpected, claudeExpected]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, ENDPOINT);

  time += 1_000;
  await managed.route({ models: catalog });
  assert.equal(calls.length, 1, 'fresh managed readings are cached like live readings');

  await managed.route({
    models: catalog,
    override: { providerID: 'openai', id: 'gpt-test' },
    usageReuseMs: 0,
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].body, {
    tool: 'openchamber_usage',
    input: { action: 'usage.read', providerId: 'codex' },
  });

  const neverCalls = [];
  const unmanaged = createRouter({
    stateDir,
    env: env(),
    fetchImpl: async (url, init) => {
      neverCalls.push({ url, init });
      throw new Error('must not call managed channel without quotaSource');
    },
    now: () => time,
    decide: input => input.providers,
  });
  assert.deepEqual(await unmanaged.route({ models: catalog }), []);
  assert.equal(neverCalls.length, 0, 'managed env must not activate the source unless requested');

  const failingFetch = async () => { throw new Error('must not contact anything'); };
  const missing = createRouter({
    stateDir,
    quotaSource: 'managed',
    env: {},
    fetchImpl: failingFetch,
    now: () => time,
    policy: { subscriptions: ['openai'] },
  });
  const blocked = await missing.route({ models: catalog });
  assert.equal(blocked.status, 'blocked');
  assert.equal(calls.length, 2);
});
