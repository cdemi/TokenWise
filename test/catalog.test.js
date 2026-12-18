import test from 'node:test';
import assert from 'node:assert/strict';
import { catalog, normalizeCatalog } from '../src/catalog.js';

const T0 = Date.UTC(2026, 0, 15);
const LOCATION = { directory: '/work/tokenwise' };
const BASE_KEYS = [
  'available',
  'context',
  'id',
  'image',
  'name',
  'provider',
  'reasoning',
  'released',
  'tools',
  'variants',
];

function rawOpenAi(overrides = {}) {
  return {
    id: 'gpt-6.1-sol',
    modelID: 'gpt-6.1-sol',
    providerID: 'openai',
    name: 'GPT-6.1 Sol',
    type: 'chat',
    package: '@opencode/ai/providers/openai',
    capabilities: { tools: true, input: ['text', 'image'], output: ['text'] },
    variants: [
      { id: 'low', settings: { reasoningEffort: 'low' } },
      { id: 'high', settings: { reasoningEffort: 'high' } },
    ],
    time: { released: T0 },
    cost: [],
    status: 'active',
    enabled: true,
    limit: { context: 1_050_000, input: 922_000, output: 128_000 },
    ...overrides,
  };
}

function rawClaude(overrides = {}) {
  return {
    id: 'claude-sonnet-5-5',
    modelID: 'claude-sonnet-5-5',
    providerID: 'claude-agent',
    name: 'Claude Sonnet 5.5',
    type: 'chat',
    package: 'aisdk:@opencode/claude-agent',
    capabilities: { tools: true, input: ['text', 'image', 'pdf'], output: ['text'] },
    variants: [{ id: 'low' }, { id: 'high' }],
    time: { released: T0 + 1 },
    cost: [],
    status: 'active',
    enabled: true,
    limit: { context: 200_000, output: 0 },
    ...overrides,
  };
}

function rawGo(overrides = {}) {
  return {
    id: 'deepseek-v4.1-flash',
    modelID: 'deepseek-v4.1-flash',
    providerID: 'opencode-go',
    name: 'DeepSeek V4.1 Flash',
    type: 'chat',
    package: '@opencode/ai/providers/openai-compatible',
    capabilities: { tools: true, input: ['text'], output: ['text'] },
    variants: [{ id: 'none' }, { id: 'high' }],
    time: { released: T0 + 2 },
    cost: [{ input: 0.1, output: 0.3, cache: { read: 0.01, write: 0 } }],
    status: 'active',
    enabled: true,
    limit: { context: 128_000, output: 16_000 },
    ...overrides,
  };
}

function provider(id, extra = {}) {
  return {
    id,
    name: id,
    activation: 'auto',
    package: {
      openai: '@opencode/ai/providers/openai/responses',
      'claude-agent': 'aisdk:@opencode/claude-agent',
      'opencode-go': '@opencode/ai/providers/openai-compatible',
    }[id],
    ...(id === 'opencode-go' ? { settings: { baseURL: 'https://opencode.ai/inference/go/openai/v1' } } : {}),
    ...extra,
  };
}

function integration(id, connections = [], extra = {}) {
  return { id, name: id, methods: [], connections, ...extra };
}

function oauthConnection(extra = {}) {
  return { type: 'credential', id: 'cred_oauth', label: 'ChatGPT account', method: 'oauth', ...extra };
}

function makeContext({
  models = [rawOpenAi()],
  providers = [provider('openai')],
  integrations = [integration('openai', [oauthConnection()])],
  integrationList,
  includeApi = true,
  options,
} = {}) {
  const calls = [];
  const ctx = {
    location: { directory: LOCATION.directory },
    model: {
      list: async (...args) => {
        calls.push(['model.list', args]);
        return { location: LOCATION, data: models };
      },
      transform: async () => {
        calls.push(['model.transform']);
        throw new Error('catalog must not transform models');
      },
    },
    provider: {
      list: async (...args) => {
        calls.push(['provider.list', args]);
        return { location: LOCATION, data: providers };
      },
      transform: async () => {
        calls.push(['provider.transform']);
        throw new Error('catalog must not transform providers');
      },
    },
    integration: {
      list: async (...args) => {
        calls.push(['integration.list', args]);
        if (integrationList) return await integrationList(...args);
        return { location: LOCATION, data: integrations };
      },
      connection: {
        resolve: async () => {
          calls.push(['integration.connection.resolve']);
          throw new Error('catalog must not resolve credentials');
        },
      },
    },
    credential: {
      list: async () => {
        calls.push(['credential.list']);
        throw new Error('catalog must not list credentials');
      },
    },
  };
  if (options !== undefined) ctx.options = options;
  if (!includeApi) {
    delete ctx.integration;
    delete ctx.credential;
  }
  return { ctx, calls };
}

test('normalizeCatalog accepts an OpenCode v2 /api/model response and filters the allowlist', () => {
  const raw = {
    location: LOCATION,
    data: [
      rawOpenAi(),
      rawOpenAi({ id: 'gpt-image-1', type: 'image', capabilities: { tools: false, input: ['text'], output: ['image'] } }),
      rawOpenAi({ id: 'gpt-disabled', enabled: false }),
      rawOpenAi({ id: 'gpt-deprecated', status: 'deprecated' }),
      rawOpenAi({ id: 'gpt-unavailable', available: false }),
      rawOpenAi({ id: 'gpt-no-text', capabilities: { tools: true, input: ['text'], output: ['image'] } }),
      rawClaude(),
      rawGo(),
      rawGo({ id: 'glm-5', name: 'GLM 5' }),
      rawClaude({ id: 'anthropic/claude-sonnet-5-5' }),
      rawClaude({ providerID: 'anthropic', id: 'claude-opus-5-5', package: '@opencode/ai/providers/anthropic' }),
    ],
  };

  assert.deepEqual(normalizeCatalog(raw), [
    {
      provider: 'openai',
      id: 'gpt-6.1-sol',
      name: 'GPT-6.1 Sol',
      variants: ['low', 'high'],
      context: 1_050_000,
      tools: true,
      image: true,
      reasoning: true,
      available: true,
      released: T0,
    },
    {
      provider: 'claude-agent',
      id: 'claude-sonnet-5-5',
      name: 'Claude Sonnet 5.5',
      variants: ['low', 'high'],
      context: 200_000,
      tools: true,
      image: true,
      reasoning: true,
      available: true,
      released: T0 + 1,
    },
    {
      provider: 'opencode-go',
      id: 'deepseek-v4.1-flash',
      name: 'DeepSeek V4.1 Flash',
      variants: ['none', 'high'],
      price: { input: 0.1, output: 0.3 },
      context: 128_000,
      tools: true,
      image: false,
      reasoning: true,
      available: true,
      released: T0 + 2,
    },
  ]);
});

test('normalizeCatalog rejects Go aliases whose catalog id or backing modelID differs from the approved model', () => {
  const models = normalizeCatalog([
    rawGo(),
    rawGo({ id: 'deepseek-v4.1-flash', modelID: 'deepseek-v4-pro', name: 'Aliased Pro' }),
    rawGo({ id: 'deepseek-v4.1-flash', modelID: 'deepseek-v4.1-flash-fast', name: 'Fast backing' }),
    rawGo({ id: 'deepseek-v4-pro', modelID: 'deepseek-v4.1-flash', name: 'Wrong catalog id' }),
    rawGo({ id: 'deepseek-v4-pro', modelID: 'deepseek-v4-pro', name: 'Other model' }),
  ]);
  assert.deepEqual(models.map((model) => `${model.provider}/${model.id}`), ['opencode-go/deepseek-v4.1-flash']);
  assert.equal(models[0].name, 'DeepSeek V4.1 Flash');
});

test('normalizeCatalog reads base-tier pricing, aliases, context, and booleans', () => {
  const models = normalizeCatalog([
    rawOpenAi({
      id: 'gpt-5.6-sol',
      name: '',
      cost: [
        { input: 1.25, output: 10, cache: { read: 0.125, write: 0 } },
        { tier: { type: 'context', size: 272_000 }, input: 2.5, output: 15, cache: { read: 0.25, write: 0 } },
      ],
      capabilities: { tools: false, input: ['text'], output: ['text'] },
      variants: [{ id: 'high' }, { id: 'high' }, { id: '' }, { nope: true }],
      limit: { context: 400_000, output: 32_000 },
      time: { released: 0 },
    }),
    rawOpenAi({
      id: 'gpt-flex',
      cost: [{ input: 0.5, output: 2, cache: { read: 0, write: 0 } }],
      time: undefined,
      releaseDate: '2026-02-03',
    }),
  ]);

  assert.equal(models.length, 2);
  assert.equal(models[0].id, 'gpt-5.6-sol');
  assert.equal(models[0].name, 'gpt-5.6-sol');
  assert.deepEqual(models[0].variants, ['high']);
  assert.deepEqual(models[0].price, { input: 1.25, output: 10 });
  assert.equal(models[0].context, 400_000);
  assert.equal(models[0].tools, false);
  assert.equal(models[0].image, false);
  assert.equal(models[0].available, true);
  assert.equal(models[0].released, 0);
  assert.deepEqual(models[1].price, { input: 0.5, output: 2 });
  assert.equal(models[1].released, Date.parse('2026-02-03'));
});

test('normalizeCatalog preserves offline normalized benchmark, multiplier, and paid exclusions', () => {
  const benchmark = { coding: 0.8, reasoning: 0.7, latencyMs: 1200, tokensPerSecond: 60, source: 'offline fixture' };
  const models = normalizeCatalog([
    {
      provider: 'openai',
      id: 'openai/gpt-6.1-sol',
      name: 'GPT-6.1 Sol',
      variants: ['high', 'high', 'low'],
      price: { input: 1.25, output: 10 },
      context: 1_000_000,
      tools: true,
      image: true,
      reasoning: false,
      available: true,
      released: T0,
      benchmark,
      multiplier: 1.5,
    },
    { provider: 'openai', id: 'gpt-paid', name: 'Paid', variants: [], available: true, paid: true, multiplier: 2 },
    { provider: 'openai', id: 'gpt-not-included', name: 'No', variants: [], available: true, subscriptionIncluded: false },
    { provider: 'openai', id: 'gpt-off', name: 'Off', variants: [], available: false, multiplier: 2 },
    { provider: 'claude-agent', id: 'sonnet', name: 'Sonnet', variants: [], available: true },
  ]);

  assert.equal(models.length, 2);
  assert.deepEqual(models[0], {
    provider: 'openai',
    id: 'gpt-6.1-sol',
    name: 'GPT-6.1 Sol',
    variants: ['high', 'low'],
    price: { input: 1.25, output: 10 },
    context: 1_000_000,
    tools: true,
    image: true,
    reasoning: false,
    available: true,
    released: T0,
    benchmark,
    multiplier: 1.5,
  });
  assert.deepEqual(models[1], {
    provider: 'claude-agent',
    id: 'sonnet',
    name: 'Sonnet',
    variants: [],
    available: true,
  });
});

test('normalizeCatalog accepts bare arrays and ignores malformed entries', () => {
  assert.deepEqual(normalizeCatalog([rawGo()]).map((model) => model.id), ['deepseek-v4.1-flash']);
  assert.deepEqual(normalizeCatalog(null), []);
  assert.deepEqual(normalizeCatalog({ location: LOCATION }), []);
  assert.deepEqual(normalizeCatalog([null, {}, { provider: 'openai', id: '', variants: [] }]), []);
  assert.deepEqual(
    normalizeCatalog([rawOpenAi({ id: 'gpt-x', variants: 'bad', cost: 'bad', limit: null })]).map((model) => ({
      variants: model.variants,
      price: model.price,
      context: model.context,
    })),
    [{ variants: [], price: undefined, context: undefined }],
  );
});

test('catalog ignores ctx.options and returns all active, connected allowed providers', async () => {
  const models = [rawOpenAi(), rawClaude(), rawGo(), rawGo({ id: 'glm-5' })];
  const providers = [provider('openai'), provider('claude-agent'), provider('opencode-go')];
  const integrations = [
    integration('openai', [oauthConnection()]),
    integration('claude-agent', [{ type: 'credential', id: 'cred_claude', label: 'Claude Code', method: 'external' }]),
    integration('opencode-go', [{ type: 'credential', id: 'cred_open', label: 'OpenCode', method: 'oauth' }]),
  ];

  for (const options of [undefined, {}, { policy: { subscriptions: [] } }, { policy: { subscriptions: ['openai'] } }]) {
    const { ctx, calls } = makeContext({ models, providers, integrations, options });
    const result = await catalog(ctx);
    assert.deepEqual(result.map((model) => `${model.provider}/${model.id}`), [
      'openai/gpt-6.1-sol',
      'claude-agent/claude-sonnet-5-5',
      'opencode-go/deepseek-v4.1-flash',
    ]);
    assert.equal(result.every((model) => model.available === true), true);
    assert.deepEqual(calls.filter(([name]) => name.endsWith('.list')), [
      ['model.list', []],
      ['provider.list', []],
      ['integration.list', []],
    ]);
    assert.equal(calls.some(([name]) => /transform|resolve|credential/.test(name)), false);
  }
});

test('active catalog excludes subscriptions without matching connection metadata', async () => {
  const { ctx } = makeContext({
    models: [rawClaude(), rawGo()],
    providers: [provider('claude-agent'), provider('opencode-go')],
    integrations: [],
  });
  assert.deepEqual(await catalog(ctx), []);

  // A configured provider may have an integration record without an active connection.
  const configured = makeContext({
    models: [rawClaude(), rawGo()],
    providers: [provider('claude-agent'), provider('opencode-go')],
    integrations: [integration('claude-agent', []), integration('opencode-go', [])],
  });
  assert.deepEqual(await catalog(configured.ctx), []);
});

test('subscription identity cannot authorize a different backend, key or account override', async () => {
  const claude = integration('claude-agent', [{ type: 'credential', method: 'external' }]);
  const go = integration('opencode-go', [{ type: 'credential', method: 'key' }]);
  const openai = integration('openai', [oauthConnection()]);
  const cases = [
    { models: [rawClaude()], providers: [provider('claude-agent', { settings: { apiKey: 'fixture' } })], integrations: [claude] },
    { models: [rawClaude()], providers: [provider('claude-agent', { settings: { configDir: ['/one', '/two'] } })], integrations: [claude] },
    { models: [rawClaude({ package: '@opencode/ai/providers/anthropic' })], providers: [provider('claude-agent')], integrations: [claude] },
    { models: [rawOpenAi()], providers: [provider('openai', { experimental: { identity: 'other' } })], integrations: [openai] },
    { models: [rawOpenAi()], providers: [provider('openai', { integrationID: 'other' })], integrations: [openai] },
    { models: [rawOpenAi({ settings: { baseURL: 'https://gateway.invalid/v1' } })], providers: [provider('openai')], integrations: [openai] },
    { models: [rawGo()], providers: [provider('opencode-go', { settings: { baseURL: 'https://opencode.ai/zen/v1' } })], integrations: [go] },
    { models: [rawGo()], providers: [provider('opencode-go')], integrations: [
      integration('opencode-go', [{ type: 'env', name: 'OPENCODE_API_KEY' }]),
    ] },
  ];
  for (const sample of cases) assert.deepEqual(await catalog(makeContext(sample).ctx), []);
  const model = rawOpenAi({ variants: [
    { id: 'low' }, { id: 'high', headers: { Authorization: 'Bearer fixture' } },
  ] });
  const result = await catalog(makeContext({ models: [model] }).ctx);
  assert.deepEqual(result[0].variants, ['low']);
});

test('catalog drops models whose provider is not in the active provider list', async () => {
  const { ctx } = makeContext({
    models: [rawOpenAi(), rawClaude(), rawGo()],
    providers: [provider('openai'), provider('claude-agent')],
    integrations: [
      integration('openai', [oauthConnection()]),
      integration('claude-agent', [{ type: 'credential', id: 'cred_claude', label: 'Claude Code', method: 'external' }]),
    ],
  });
  assert.deepEqual((await catalog(ctx)).map((model) => model.provider), ['openai', 'claude-agent']);
});

test('live OpenAI requires affirmative active OAuth and rejects key, env, external, or missing metadata', async () => {
  const models = [rawOpenAi(), rawClaude()];
  const providers = [provider('openai'), provider('claude-agent')];
  const claude = integration('claude-agent', [{ type: 'credential', id: 'cred_claude', label: 'Claude Code', method: 'external' }]);
  const cases = [
    ['API-key credential', [integration('openai', [{ type: 'credential', id: 'cred_key', label: 'OpenAI', method: 'key' }])], 0],
    ['environment API key', [integration('openai', [{ type: 'env', name: 'OPENAI_API_KEY' }])], 0],
    ['external credential', [integration('openai', [{ type: 'credential', id: 'cred_x', label: 'X', method: 'external' }])], 0],
    ['OAuth needing auth', [integration('openai', [oauthConnection({ status: { status: 'needs_auth', message: 'Sign in again' } })])], 0],
    ['no OpenAI connection', [integration('openai', [])], 0],
    ['no OpenAI integration record', [], 0],
    ['active OAuth after inactive API key', [
      integration('openai', [
        oauthConnection(),
        { type: 'credential', id: 'cred_key', label: 'OpenAI API key', method: 'key' },
        { type: 'env', name: 'OPENAI_API_KEY' },
      ]),
    ], 1],
    ['healthy ChatGPT token-sharing OAuth', [integration('openai', [oauthConnection({ label: 'ChatGPT' })])], 1],
  ];

  for (const [name, openaiIntegrations, expectedOpenAi] of cases) {
    const { ctx } = makeContext({ models, providers, integrations: [...openaiIntegrations, claude] });
    const result = await catalog(ctx);
    assert.equal(result.filter((model) => model.provider === 'openai').length, expectedOpenAi, name);
    assert.equal(result.filter((model) => model.provider === 'claude-agent').length, 1, `${name}: claude unaffected`);
  }
});

test('live OpenAI excludes explicit paid flags and does not fall back when integration metadata is unavailable', async () => {
  const healthy = makeContext({
    models: [rawOpenAi({ paid: true }), rawOpenAi({ id: 'gpt-explicit-no', subscriptionIncluded: false })],
    providers: [provider('openai')],
    integrations: [integration('openai', [oauthConnection()])],
  });
  assert.deepEqual(await catalog(healthy.ctx), []);

  const noApi = makeContext({
    models: [rawOpenAi(), rawClaude(), rawGo()],
    providers: [provider('openai'), provider('claude-agent'), provider('opencode-go')],
    integrations: [],
    includeApi: false,
  });
  assert.deepEqual(await catalog(noApi.ctx), []);

  const failedMetadata = makeContext({
    models: [rawOpenAi(), rawClaude()],
    providers: [provider('openai'), provider('claude-agent')],
    integrations: [integration('claude-agent', [])],
    integrationList: async () => { throw new Error('metadata unavailable'); },
  });
  assert.deepEqual(await catalog(failedMetadata.ctx), []);
});

test('catalog rejects connected records requiring reauthentication', async () => {
  const { ctx } = makeContext({
    models: [rawClaude()],
    providers: [provider('claude-agent')],
    integrations: [
      integration('claude-agent', [{
        type: 'credential',
        id: 'cred_claude',
        label: 'Claude Code',
        method: 'external',
        status: { status: 'needs_auth', message: 'Run claude auth login' },
      }]),
    ],
  });
  assert.deepEqual(await catalog(ctx), []);
});

test('catalog supports integration.get when integration.list is unavailable', async () => {
  const getCalls = [];
  const { ctx } = makeContext({
    models: [rawOpenAi()],
    providers: [provider('openai')],
  });
  delete ctx.integration.list;
  ctx.integration.get = async (input) => {
    getCalls.push(input);
    return { location: LOCATION, data: integration('openai', [oauthConnection()]) };
  };

  const models = await catalog(ctx);
  assert.deepEqual(models.map((model) => model.id), ['gpt-6.1-sol']);
  assert.deepEqual(getCalls, [{ integrationID: 'openai' }]);
});

test('catalog accepts the native Console integration for Go and fails closed on discovery errors', async () => {
  const { ctx } = makeContext({
    models: [rawGo()],
    providers: [provider('opencode-go', { integrationID: 'opencode' })],
    integrations: [integration('opencode', [oauthConnection()])],
  });
  assert.deepEqual((await catalog(ctx)).map((model) => model.id), ['deepseek-v4.1-flash']);

  const modelError = makeContext({ models: [rawOpenAi()], providers: [provider('openai')] });
  modelError.ctx.model.list = async () => { throw new Error('model service down'); };
  assert.deepEqual(await catalog(modelError.ctx), []);

  const providerError = makeContext({ models: [rawOpenAi()], providers: [provider('openai')] });
  providerError.ctx.provider.list = async () => ({ location: LOCATION });
  assert.deepEqual(await catalog(providerError.ctx), []);

  const missingApi = makeContext({ models: [rawOpenAi()], providers: [provider('openai')] });
  delete missingApi.ctx.model;
  assert.deepEqual(await catalog(missingApi.ctx), []);
  assert.deepEqual(await catalog(null), []);
});

test('catalog does not mutate inputs or invent fields', async () => {
  const raw = [rawOpenAi(), rawClaude(), rawGo()];
  const providers = [provider('openai'), provider('claude-agent'), provider('opencode-go')];
  const integrations = [
    integration('openai', [oauthConnection()]),
    integration('claude-agent', [{ type: 'credential', id: 'cred_claude', label: 'Claude Code', method: 'external' }]),
    integration('opencode-go', [{ type: 'credential', id: 'cred_open', label: 'OpenCode', method: 'oauth' }]),
  ];
  const before = JSON.stringify({ raw, providers, integrations });
  const { ctx } = makeContext({ models: raw, providers, integrations, options: { policy: { subscriptions: [] } } });
  const models = await catalog(ctx);
  assert.equal(models.length, 3);
  assert.equal(JSON.stringify({ raw, providers, integrations }), before);
  assert.deepEqual(Object.keys(models[0]).sort(), BASE_KEYS);
});
