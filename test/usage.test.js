import test from 'node:test';
import assert from 'node:assert/strict';
import { readUsage, MAX_USAGE_AGE_MS } from '../src/usage.js';

const NOW = 1_700_000_000_000;
const FIVE_HOURS = 5 * 60 * 60;
const WEEK = 7 * 24 * 60 * 60;
const clock = () => NOW;

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' },
});

const codexRecord = (overrides = {}) => ({
  providerId: 'codex',
  providerName: 'Codex',
  ok: true,
  configured: true,
  fetchedAt: NOW - 30_000,
  planLabel: 'plus',
  accountLabel: 'private-account-label',
  usage: {
    windows: {
      weekly: {
        usedPercent: 25,
        remainingPercent: 75,
        windowSeconds: WEEK,
        resetAt: NOW + 60 * 60_000,
        resetAfterSeconds: 3600,
        resetAtFormatted: 'later',
        resetAfterFormatted: 'later',
      },
      '5h': {
        usedPercent: 40,
        remainingPercent: 60,
        windowSeconds: FIVE_HOURS,
        resetAt: NOW + 15 * 60_000,
      },
      credits_balance: {
        usedPercent: null,
        remainingPercent: null,
        windowSeconds: null,
        resetAt: null,
        valueLabel: '12',
      },
    },
  },
  ...overrides,
});

const claudeRecord = (overrides = {}) => ({
  providerId: 'claude',
  providerName: 'Claude',
  ok: true,
  configured: true,
  fetchedAt: NOW - 10_000,
  usage: {
    windows: {
      '5h': {
        usedPercent: 10,
        remainingPercent: 90,
        windowSeconds: FIVE_HOURS,
        resetAt: NOW + FIVE_HOURS * 1000,
      },
      '7d': {
        usedPercent: 55,
        remainingPercent: 45,
        windowSeconds: WEEK,
        resetAt: NOW + WEEK * 1000,
      },
      extra_usage: {
        usedPercent: null,
        remainingPercent: null,
        windowSeconds: null,
        resetAt: null,
        valueLabel: '$1.00 / $10.00',
      },
    },
    models: {
      'Claude Opus': {
        windows: {
          '7d': {
            usedPercent: 70,
            remainingPercent: 30,
            windowSeconds: WEEK,
            resetAt: NOW + WEEK * 1000,
          },
        },
      },
    },
  },
  ...overrides,
});

const goRecord = (overrides = {}) => ({
  providerId: 'opencode-go',
  providerName: 'OpenCode Go',
  ok: true,
  configured: true,
  fetchedAt: NOW - 5_000,
  usage: {
    windows: {
      '5h': {
        usedPercent: 35,
        remainingPercent: 65,
        windowSeconds: null,
        resetAt: NOW + 20 * 60_000,
      },
      weekly: {
        usedPercent: 15,
        remainingPercent: 85,
        windowSeconds: null,
        resetAt: NOW + 3 * 24 * 60 * 60_000,
      },
    },
  },
  ...overrides,
});

const expectedCodex = {
  providerId: 'codex',
  ok: true,
  configured: true,
  fetchedAt: NOW - 30_000,
  usage: {
    windows: {
      weekly: { remainingPercent: 75, resetAt: NOW + 60 * 60_000, windowSeconds: WEEK },
      '5h': { remainingPercent: 60, resetAt: NOW + 15 * 60_000, windowSeconds: FIVE_HOURS },
      credits_balance: { remainingPercent: null, resetAt: null, windowSeconds: null },
    },
  },
};

const expectedClaude = {
  providerId: 'claude',
  ok: true,
  configured: true,
  fetchedAt: NOW - 10_000,
  usage: {
    windows: {
      '5h': { remainingPercent: 90, resetAt: NOW + FIVE_HOURS * 1000, windowSeconds: FIVE_HOURS },
      '7d': { remainingPercent: 45, resetAt: NOW + WEEK * 1000, windowSeconds: WEEK },
      extra_usage: { remainingPercent: null, resetAt: null, windowSeconds: null },
    },
    models: {
      'Claude Opus': {
        windows: {
          '7d': { remainingPercent: 30, resetAt: NOW + WEEK * 1000, windowSeconds: WEEK },
        },
      },
    },
  },
};

const expectedGo = {
  providerId: 'opencode-go',
  ok: true,
  configured: true,
  fetchedAt: NOW - 5_000,
  usage: {
    windows: {
      '5h': { remainingPercent: 65, resetAt: NOW + 20 * 60_000, windowSeconds: null },
      weekly: { remainingPercent: 85, resetAt: NOW + 3 * 24 * 60 * 60_000, windowSeconds: null },
    },
  },
};

test('snapshot accepts the usage.read envelope and keeps only relevant providers', async () => {
  const snapshot = {
    schemaVersion: 1,
    ok: true,
    action: 'usage.read',
    data: {
      providers: [
        { providerId: 'openrouter', ok: true, configured: true, fetchedAt: NOW, usage: { windows: { credits_balance: { remainingPercent: 100 } } } },
        claudeRecord(),
        codexRecord(),
        goRecord(),
      ],
      notConfigured: ['openrouter'],
    },
  };
  const fetchImpl = async () => {
    throw new Error('snapshot mode must not fetch');
  };

  const result = await readUsage({ snapshot, fetchImpl, now: clock });

  assert.deepEqual(result, [expectedCodex, expectedClaude, expectedGo]);
  assert.deepEqual(Object.keys(result[0].usage.windows.credits_balance), ['remainingPercent', 'resetAt', 'windowSeconds']);
  assert.deepEqual(Object.keys(result[0]), ['providerId', 'ok', 'configured', 'fetchedAt', 'usage']);
  assert.deepEqual(Object.keys(result[0].usage.windows.weekly), ['remainingPercent', 'resetAt', 'windowSeconds']);
  assert.equal('models' in result[0].usage, false);
  assert.equal('planLabel' in result[0], false);
  assert.equal('accountLabel' in result[0], false);
});

test('snapshot accepts a provider array and derives remaining percent when only used percent is present', async () => {
  const result = await readUsage({
    snapshot: [
      codexRecord({
        usage: {
          windows: {
            '5h': { usedPercent: 12.5, windowSeconds: FIVE_HOURS, resetAt: NOW + 1000 },
            weekly: { remainingPercent: 80, resetAt: null, windowSeconds: WEEK },
          },
        },
      }),
    ],
    now: clock,
  });

  assert.deepEqual(result, [{
    providerId: 'codex',
    ok: true,
    configured: true,
    fetchedAt: NOW - 30_000,
    usage: {
      windows: {
        '5h': { remainingPercent: 87.5, resetAt: NOW + 1000, windowSeconds: FIVE_HOURS },
        weekly: { remainingPercent: 80, resetAt: null, windowSeconds: WEEK },
      },
    },
  }]);
});

test('snapshot rejects stale, future, missing, and malformed readings instead of passing them as valid', async () => {
  const result = await readUsage({
    snapshot: {
      providers: [
        codexRecord({ fetchedAt: NOW - MAX_USAGE_AGE_MS - 1 }),
        claudeRecord({ fetchedAt: NOW + 1 }),
        goRecord({ fetchedAt: undefined }),
        {
          providerId: 'openrouter',
          ok: true,
          configured: true,
          fetchedAt: NOW,
          usage: { windows: { '5h': { remainingPercent: 100 } } },
        },
      ],
    },
    now: clock,
  });

  assert.deepEqual(result, [
    {
      providerId: 'codex',
      ok: false,
      configured: true,
      fetchedAt: NOW - MAX_USAGE_AGE_MS - 1,
      usage: null,
    },
    {
      providerId: 'claude',
      ok: false,
      configured: true,
      fetchedAt: NOW + 1,
      usage: null,
    },
    {
      providerId: 'opencode-go',
      ok: false,
      configured: true,
      fetchedAt: NOW,
      usage: null,
    },
  ]);
});

test('snapshot treats ok readings with unknown or empty usage as invalid', async () => {
  const result = await readUsage({
    snapshot: [
      codexRecord({ usage: null }),
      claudeRecord({ usage: { windows: {} } }),
      goRecord({ usage: { windows: { '5h': { remainingPercent: '65', resetAt: 'soon', windowSeconds: '3600' } } } }),
    ],
    now: clock,
  });

  assert.deepEqual(result.map((record) => [record.providerId, record.ok, record.usage]), [
    ['codex', false, null],
    ['claude', false, null],
    ['opencode-go', false, null],
  ]);
});

test('snapshot failure records stay failed and keep configured status', async () => {
  const result = await readUsage({
    snapshot: [
      codexRecord({ ok: false, configured: true, error: 'API error: 429', usage: { windows: { weekly: { remainingPercent: 75, resetAt: NOW + 1, windowSeconds: WEEK } } } }),
      claudeRecord({ ok: false, configured: false, error: 'Not configured' }),
    ],
    now: clock,
  });

  assert.deepEqual(result, [
    { providerId: 'codex', ok: false, configured: true, fetchedAt: NOW - 30_000, usage: null },
    { providerId: 'claude', ok: false, configured: false, fetchedAt: NOW - 10_000, usage: null },
  ]);
});

test('a restamped native Claude cooldown response still ages from the quota sample', async () => {
  const raw = {
    providerId: 'claude', configured: true, ok: true, fetchedAt: NOW,
    accountSource: 'claude-code',
    usage: { windows: {
      '5h': { usedPercent: 10, resetAt: NOW + 60_000, resetAfterSeconds: 421, windowSeconds: FIVE_HOURS },
    } },
  };
  for (const selection of [undefined, '1a2b3c4d5e6f7890']) {
    const [expired] = await readUsage({ snapshot: [{ ...raw, selection }], now: NOW });
    assert.equal(expired.ok, false);
  }
  raw.usage.windows['5h'].resetAfterSeconds = 61;
  const [fresh] = await readUsage({ snapshot: [raw], now: NOW });
  assert.equal(fresh.ok, true);
  assert.equal(fresh.fetchedAt, NOW - 1_000);
});

test('known account-switching quota fallbacks cannot authorize the active subscription', async () => {
  for (const [providerId, accountSource] of [['codex', 'codex-cli'], ['claude', 'claude-env']]) {
    const [report] = await readUsage({ now: NOW, snapshot: [{
      providerId, accountSource, ok: true, configured: true, fetchedAt: NOW,
      usage: { windows: { '5h': { remainingPercent: 90, resetAt: NOW + 60_000 } } },
    }] });
    assert.equal(report.ok, false);
  }
});

test('snapshot rejects filenames and malformed snapshot containers without fetching', async () => {
  let fetched = 0;
  const fetchImpl = async () => {
    fetched += 1;
    return json({ providers: [] });
  };

  await assert.rejects(
    readUsage({ snapshot: '/tmp/usage.json', fetchImpl, now: clock }),
    /in-memory JSON, not a filename/,
  );
  await assert.rejects(
    readUsage({ snapshot: { data: [] }, fetchImpl, now: clock }),
    /usage\.read response or an array/,
  );
  await assert.rejects(
    readUsage({ snapshot: { providers: 'codex' }, fetchImpl, now: clock }),
    /usage\.read response or an array/,
  );
  assert.equal(fetched, 0);
});

test('snapshot rejects a failed usage.read envelope even when data contains providers', async () => {
  const data = { providers: [codexRecord()] };
  await assert.rejects(
    readUsage({ snapshot: { schemaVersion: 1, ok: false, action: 'usage.read', data }, now: clock }),
    /not ok/,
  );
  await assert.rejects(
    readUsage({ snapshot: { schemaVersion: 1, ok: false, providers: [codexRecord()] }, now: clock }),
    /not ok/,
  );
  await assert.rejects(
    readUsage({ snapshot: { schemaVersion: 2, ok: true, action: 'usage.read', data }, now: clock }),
    /usage\.read v1/,
  );
  await assert.rejects(
    readUsage({ snapshot: { schemaVersion: 1, ok: true, action: 'other.read', data }, now: clock }),
    /usage\.read v1/,
  );
  await assert.rejects(
    readUsage({ snapshot: { schemaVersion: 1, ok: true, action: 'usage.read', data: [] }, now: clock }),
    /must contain a providers array/,
  );
});

test('invalid remaining or used percent invalidates the whole provider even with another usable window', async () => {
  const invalidRemainingLow = codexRecord({
    usage: {
      windows: {
        '5h': { remainingPercent: 80, resetAt: NOW + 1000, windowSeconds: FIVE_HOURS },
        weekly: { remainingPercent: -2, resetAt: NOW + 1000, windowSeconds: WEEK },
      },
    },
  });
  const invalidRemainingHigh = codexRecord({
    usage: {
      windows: {
        '5h': { remainingPercent: 80, resetAt: NOW + 1000, windowSeconds: FIVE_HOURS },
        weekly: { remainingPercent: 150, resetAt: NOW + 1000, windowSeconds: WEEK },
      },
    },
  });
  const invalidUsed = claudeRecord({
    usage: {
      windows: { '5h': { remainingPercent: 80, resetAt: NOW + 1000, windowSeconds: FIVE_HOURS } },
      models: {
        'Claude Opus': {
          windows: {
            '7d': { remainingPercent: 50, usedPercent: 150, resetAt: NOW + WEEK * 1000, windowSeconds: WEEK },
          },
        },
      },
    },
  });
  const invalidUsedLow = goRecord({
    usage: {
      windows: {
        weekly: { remainingPercent: 70, usedPercent: -2, resetAt: NOW + WEEK * 1000, windowSeconds: null },
      },
    },
  });

  const result = await readUsage({
    snapshot: [invalidRemainingLow, invalidRemainingHigh, invalidUsed, invalidUsedLow],
    now: clock,
  });

  assert.deepEqual(result.map((record) => [record.providerId, record.ok, record.usage]), [
    ['codex', false, null],
    ['claude', false, null],
    ['opencode-go', false, null],
  ]);
});

test('malformed provider, window, and per-model entries fail closed instead of being dropped', async () => {
  const malformedWindow = codexRecord({
    usage: {
      windows: {
        '5h': { remainingPercent: 80, resetAt: NOW + 1000, windowSeconds: FIVE_HOURS },
        weekly: null,
      },
    },
  });
  const unknownWindowOnly = claudeRecord({
    usage: {
      windows: { '5h': { remainingPercent: 80, resetAt: NOW + 1000, windowSeconds: FIVE_HOURS } },
      models: { 'Claude Opus': { windows: { '7d': { valueLabel: 'unknown quota' } } } },
    },
  });
  const emptyModelWindows = goRecord({
    usage: {
      windows: { weekly: { remainingPercent: 70, resetAt: NOW + WEEK * 1000, windowSeconds: null } },
      models: { 'deepseek-test': { windows: {} } },
    },
  });
  const badModelsShape = goRecord({
    usage: {
      windows: { weekly: { remainingPercent: 70, resetAt: NOW + WEEK * 1000, windowSeconds: null } },
      models: [],
    },
  });

  const result = await readUsage({
    snapshot: [malformedWindow, unknownWindowOnly, emptyModelWindows, badModelsShape],
    now: clock,
  });

  assert.deepEqual(result.map((record) => [record.providerId, record.ok, record.usage]), [
    ['codex', false, null],
    ['claude', false, null],
    ['opencode-go', false, null],
  ]);
});

test('explicitly empty provider windows are accepted only when valid per-model quotas exist', async () => {
  const modelOnly = claudeRecord({
    usage: {
      windows: {},
      models: {
        'Claude Opus': {
          windows: {
            '7d': { remainingPercent: 30, resetAt: NOW + WEEK * 1000, windowSeconds: WEEK },
          },
        },
      },
    },
  });
  const emptyEverything = codexRecord({
    usage: { windows: {}, models: {} },
  });

  const result = await readUsage({ snapshot: [modelOnly, emptyEverything], now: clock });

  assert.deepEqual(result, [
    {
      providerId: 'codex',
      ok: false,
      configured: true,
      fetchedAt: NOW - 30_000,
      usage: null,
    },
    {
      providerId: 'claude',
      ok: true,
      configured: true,
      fetchedAt: NOW - 10_000,
      usage: {
        windows: {},
        models: {
          'Claude Opus': {
            windows: {
              '7d': { remainingPercent: 30, resetAt: NOW + WEEK * 1000, windowSeconds: WEEK },
            },
          },
        },
      },
    },
  ]);
});

test('Go quotas with null window durations and no 5h window remain valid', async () => {
  const result = await readUsage({
    snapshot: [
      goRecord({
        usage: {
          windows: {
            weekly: { usedPercent: 20, remainingPercent: 80, windowSeconds: null, resetAt: NOW + WEEK * 1000 },
            monthly: { usedPercent: 35, remainingPercent: 65, windowSeconds: null, resetAt: NOW + 30 * 24 * 60 * 60_000 },
          },
        },
      }),
    ],
    now: clock,
  });

  assert.deepEqual(result, [{
    providerId: 'opencode-go',
    ok: true,
    configured: true,
    fetchedAt: NOW - 5_000,
    usage: {
      windows: {
        weekly: { remainingPercent: 80, resetAt: NOW + WEEK * 1000, windowSeconds: null },
        monthly: { remainingPercent: 65, resetAt: NOW + 30 * 24 * 60 * 60_000, windowSeconds: null },
      },
    },
  }]);
  assert.equal('5h' in result[0].usage.windows, false);
});

test('conflicting duplicate provider records fail closed while identical duplicates are allowed', async () => {
  const conflicting = await readUsage({
    snapshot: [
      codexRecord(),
      codexRecord({ usage: { windows: { weekly: { remainingPercent: 10, resetAt: NOW + 1000, windowSeconds: WEEK } } } }),
      claudeRecord(),
    ],
    now: clock,
  });

  assert.deepEqual(conflicting, [
    { providerId: 'codex', ok: false, configured: true, fetchedAt: NOW, usage: null },
    expectedClaude,
  ]);

  const identical = await readUsage({
    snapshot: [codexRecord(), codexRecord()],
    now: clock,
  });
  assert.deepEqual(identical, [expectedCodex]);
});

test('live mode lists configured providers, filters relevant IDs, and normalizes responses', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    const path = new URL(url).pathname;
    if (path === '/api/quota/providers') {
      return json({ providers: ['openrouter', 'claude', 'codex', 'opencode-go'] });
    }
    if (path === '/api/quota/codex') return json(codexRecord());
    if (path === '/api/quota/claude') return json(claudeRecord());
    if (path === '/api/quota/opencode-go') return json(goRecord());
    throw new Error(`unexpected route ${path}`);
  };
  const callerHeaders = { Authorization: 'Bearer explicit-test-token', 'X-Trace': 'abc' };

  const result = await readUsage({
    baseUrl: 'http://127.0.0.1:3000/',
    headers: callerHeaders,
    fetchImpl,
    now: clock,
  });

  assert.deepEqual(result, [expectedCodex, expectedClaude, expectedGo]);
  assert.deepEqual(calls.map((call) => new URL(call.url).pathname), [
    '/api/quota/providers',
    '/api/quota/codex',
    '/api/quota/claude',
    '/api/quota/opencode-go',
  ]);
  assert.equal(calls.some((call) => call.url.includes('openrouter')), false);
  for (const call of calls) {
    assert.equal(call.options.method, 'GET');
    assert.equal(call.options.redirect, 'manual');
    assert.equal(call.options.headers.Authorization, 'Bearer explicit-test-token');
    assert.equal(call.options.headers['X-Trace'], 'abc');
    assert.equal(call.options.headers.accept, 'application/json');
  }
  assert.deepEqual(callerHeaders, { Authorization: 'Bearer explicit-test-token', 'X-Trace': 'abc' });
});

test('live mode forwards Headers objects without adding credentials of its own', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return json({ providers: [] });
  };

  const result = await readUsage({
    baseUrl: 'http://localhost:3000',
    headers: new Headers({ Authorization: 'Bearer supplied' }),
    fetchImpl,
    now: clock,
  });

  assert.deepEqual(result, []);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.headers.authorization, 'Bearer supplied');
  assert.equal(calls[0].options.headers.accept, 'application/json');
  assert.equal(Object.keys(calls[0].options.headers).some((name) => /cookie|secret|password/i.test(name)), false);
});

test('live mode returns failed records when the host rejects the provider list', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return json({ error: 'UI session authentication required' }, 401);
  };

  const result = await readUsage({
    baseUrl: 'http://127.0.0.1:3000',
    fetchImpl,
    now: clock,
  });

  assert.deepEqual(result, [
    { providerId: 'codex', ok: false, configured: false, fetchedAt: NOW, usage: null },
    { providerId: 'claude', ok: false, configured: false, fetchedAt: NOW, usage: null },
    { providerId: 'opencode-go', ok: false, configured: false, fetchedAt: NOW, usage: null },
  ]);
  assert.equal(calls, 1);
});

test('live mode keeps one provider failure from hiding another provider success', async () => {
  const fetchImpl = async (url) => {
    const path = new URL(url).pathname;
    if (path === '/api/quota/providers') return json({ providers: ['codex', 'claude'] });
    if (path === '/api/quota/codex') return json({ error: 'Failed to fetch quota' }, 500);
    if (path === '/api/quota/claude') return json(claudeRecord());
    throw new Error(`unexpected route ${path}`);
  };

  const result = await readUsage({
    baseUrl: 'http://127.0.0.1:3000',
    fetchImpl,
    now: clock,
  });

  assert.deepEqual(result, [
    { providerId: 'codex', ok: false, configured: true, fetchedAt: NOW, usage: null },
    expectedClaude,
  ]);
});

test('live mode rejects redirects and does not follow them', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(new URL(url).pathname);
    if (calls.length === 1) {
      return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:3000/elsewhere' } });
    }
    return json(claudeRecord());
  };

  const result = await readUsage({
    baseUrl: 'http://127.0.0.1:3000',
    fetchImpl,
    now: clock,
  });

  assert.equal(calls.length, 1);
  assert.deepEqual(result.map((record) => [record.providerId, record.ok, record.configured, record.usage]), [
    ['codex', false, false, null],
    ['claude', false, false, null],
    ['opencode-go', false, false, null],
  ]);
});

test('live mode rejects a redirected provider response as a failed provider record', async () => {
  const fetchImpl = async (url) => {
    const path = new URL(url).pathname;
    if (path === '/api/quota/providers') return json({ providers: ['codex'] });
    if (path === '/api/quota/codex') {
      return new Response(null, { status: 307, headers: { location: 'http://example.com/' } });
    }
    throw new Error(`unexpected route ${path}`);
  };

  const result = await readUsage({
    baseUrl: 'http://127.0.0.1:3000',
    fetchImpl,
    now: clock,
  });

  assert.deepEqual(result, [
    { providerId: 'codex', ok: false, configured: true, fetchedAt: NOW, usage: null },
  ]);
});

test('live mode treats stale or timestamp-less host readings as invalid', async () => {
  const fetchImpl = async (url) => {
    const path = new URL(url).pathname;
    if (path === '/api/quota/providers') return json({ providers: ['codex', 'claude', 'opencode-go'] });
    if (path === '/api/quota/codex') return json(codexRecord({ fetchedAt: NOW - MAX_USAGE_AGE_MS - 1 }));
    if (path === '/api/quota/claude') {
      const record = claudeRecord();
      delete record.fetchedAt;
      return json(record);
    }
    if (path === '/api/quota/opencode-go') return json(goRecord({ providerId: 'claude' }));
    throw new Error(`unexpected route ${path}`);
  };

  const result = await readUsage({
    baseUrl: 'http://127.0.0.1:3000',
    fetchImpl,
    now: clock,
  });

  assert.deepEqual(result, [
    { providerId: 'codex', ok: false, configured: true, fetchedAt: NOW - MAX_USAGE_AGE_MS - 1, usage: null },
    { providerId: 'claude', ok: false, configured: true, fetchedAt: NOW, usage: null },
    { providerId: 'opencode-go', ok: false, configured: true, fetchedAt: NOW, usage: null },
  ]);
});

test('live mode refuses non-loopback targets and URL credentials before calling fetch', async () => {
  let fetched = 0;
  const fetchImpl = async () => {
    fetched += 1;
    return json({ providers: [] });
  };
  const rejected = [
    'http://example.com:3000',
    'https://192.168.1.20:3000',
    'http://0.0.0.0:3000',
    'http://localhost.evil.example:3000',
    'http://user:password@127.0.0.1:3000',
    'http://127.0.0.1:3000/some/path',
    'http://127.0.0.1:3000/?token=x',
    'http://127.0.0.1:3000/#fragment',
    'file:///tmp/usage.json',
    'not a url',
    '',
    undefined,
  ];

  for (const baseUrl of rejected) {
    await assert.rejects(
      readUsage({ baseUrl, fetchImpl, now: clock }),
      (error) => error instanceof TypeError || error instanceof RangeError,
    );
  }
  assert.equal(fetched, 0);
});

test('live mode accepts localhost and IPv6 loopback hosts', async () => {
  for (const baseUrl of ['http://localhost:3000', 'http://[::1]:3000', 'https://127.0.0.1:3443']) {
    const result = await readUsage({
      baseUrl,
      fetchImpl: async () => json({ providers: [] }),
      now: clock,
    });
    assert.deepEqual(result, []);
  }
});

test('a live read limited to one provider still re-reads the configured list but only that meter', async () => {
  const urls = [];
  const now = Date.now();
  const fetchImpl = async url => {
    urls.push(new URL(url).pathname);
    const body = url.endsWith('/providers') ? { providers: ['codex', 'claude', 'opencode-go'] } : {
      providerId: 'claude', ok: true, configured: true, fetchedAt: now,
      usage: { windows: { '5h': { remainingPercent: 50, resetAt: now + 60_000, windowSeconds: 18_000 } } },
    };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const records = await readUsage({ baseUrl: 'http://127.0.0.1:3000', fetchImpl, now: () => now, only: ['claude'] });
  assert.deepEqual(urls, ['/api/quota/providers', '/api/quota/claude']);
  assert.deepEqual(records.map(record => [record.providerId, record.ok]), [['claude', true]]);
});
