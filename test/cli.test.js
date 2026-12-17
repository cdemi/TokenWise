import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI = join(ROOT, 'bin', 'tokenwise.js');

const ROUTER_STUB = `import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

async function log(name, value) {
  const directory = process.env.TW_STUB_LOG_DIR;
  if (!directory) return;
  await writeFile(join(directory, name + '.json'), JSON.stringify(value));
}

export async function loadOptions() {
  await log('loadOptions', { config: process.env.TOKENWISE_CONFIG ?? null });
  if (process.env.TW_STUB_OPTIONS_ERROR) throw new Error(process.env.TW_STUB_OPTIONS_ERROR);
  return JSON.parse(process.env.TW_STUB_OPTIONS ?? '{}');
}

export async function createRouter(options) {
  await log('options', options);
  return {
    async route(args) {
      await log('route', args);
      if (process.env.TW_STUB_ROUTE === 'throw') throw new Error(process.env.TW_STUB_ROUTE_ERROR);
      if (process.env.TW_STUB_ROUTE === 'blocked') return JSON.parse(process.env.TW_STUB_ROUTE_JSON);
      return JSON.parse(process.env.TW_STUB_ROUTE_JSON ?? '{"status":"route","model":{"providerID":"openai","id":"gpt-test"},"reasons":["stub route"]}');
    },
    async observe(args) {
      await log('observe', args);
      if (process.env.TW_STUB_OBSERVE_RESULT) return JSON.parse(process.env.TW_STUB_OBSERVE_RESULT);
    },
    async explain(sessionID) {
      await log('explain', sessionID);
      return process.env.TW_STUB_EXPLAIN_RESULT ? JSON.parse(process.env.TW_STUB_EXPLAIN_RESULT) : null;
    },
  };
}
`;

const CATALOG_STUB = `import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const ALLOWED = new Set(['openai', 'claude-agent', 'opencode-go']);

function priceOf(model) {
  if (model.price && Number.isFinite(model.price.input) && Number.isFinite(model.price.output)) {
    return { input: model.price.input, output: model.price.output };
  }
  if (!Array.isArray(model.cost)) return undefined;
  const entries = model.cost.filter(entry => entry && Number.isFinite(entry.input) && Number.isFinite(entry.output));
  const chosen = entries.find(entry => entry.tier === undefined) ?? entries[0];
  return chosen ? { input: chosen.input, output: chosen.output } : undefined;
}

export async function normalizeCatalog(raw) {
  const directory = process.env.TW_STUB_LOG_DIR;
  if (directory) await writeFile(join(directory, 'catalog.json'), JSON.stringify(raw));
  if (process.env.TW_STUB_CATALOG_ERROR) throw new Error(process.env.TW_STUB_CATALOG_ERROR);
  if (!Array.isArray(raw)) throw new TypeError('expected an array');
  return raw.flatMap((model) => {
    if (!model || typeof model !== 'object') throw new TypeError('expected a model object');
    if (model.paid === true || model.subscriptionIncluded === false || model.disabled === true
      || model.enabled === false || model.available === false || model.status === 'deprecated') return [];
    if (!ALLOWED.has(model.provider) || (model.provider === 'opencode-go' && model.id !== 'deepseek-v4.1-flash')) return [];
    const variants = Array.isArray(model.variants) ? model.variants : [];
    const normalized = {
      provider: model.provider,
      id: model.id,
      name: model.name ?? model.id,
      variants,
      available: true,
    };
    const price = priceOf(model);
    if (price) normalized.price = price;
    const context = model.context ?? model.limit?.context;
    if (Number.isFinite(context)) normalized.context = context;
    const tools = typeof model.tools === 'boolean' ? model.tools : model.capabilities?.tools;
    if (typeof tools === 'boolean') normalized.tools = tools;
    const input = model.capabilities?.input;
    const image = typeof model.image === 'boolean' ? model.image
      : Array.isArray(input) ? input.includes('image') : undefined;
    if (typeof image === 'boolean') normalized.image = image;
    const reasoning = typeof model.reasoning === 'boolean' ? model.reasoning : variants.length > 0 ? true : undefined;
    if (typeof reasoning === 'boolean') normalized.reasoning = reasoning;
    const released = model.released ?? model.time?.released;
    if (Number.isFinite(released)) normalized.released = released;
    return [normalized];
  });
}
`;
async function tempDir(t, prefix = 'tokenwise-cli-') {
  await mkdir('/tmp/opencode', { recursive: true });
  const directory = await mkdtemp(join('/tmp/opencode', prefix));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function sandbox(t) {
  const root = await tempDir(t);
  const bin = join(root, 'bin', 'tokenwise.js');
  const logDir = join(root, 'logs');
  await mkdir(join(root, 'bin'), { recursive: true });
  await mkdir(join(root, 'src'), { recursive: true });
  await mkdir(logDir, { recursive: true });
  await copyFile(CLI, bin);
  await chmod(bin, 0o755);
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'tokenwise-sandbox', version: '0.1.0', type: 'module' }));
  await writeFile(join(root, 'src', 'router.js'), ROUTER_STUB);
  await writeFile(join(root, 'src', 'catalog.js'), CATALOG_STUB);
  return { root, bin, logDir };
}

function cleanEnv(root, extra = {}) {
  const env = { ...process.env };
  for (const key of ['TOKENWISE_CONFIG', 'TOKENWISE_COOKIE', 'TOKENWISE_AA_KEY', 'TW_STUB_OPTIONS_ERROR',
    'TW_STUB_ROUTE', 'TW_STUB_ROUTE_JSON', 'TW_STUB_ROUTE_ERROR', 'TW_STUB_OBSERVE_RESULT',
    'TW_STUB_EXPLAIN_RESULT', 'TW_STUB_CATALOG_ERROR']) {
    delete env[key];
  }
  return {
    ...env,
    XDG_CONFIG_HOME: join(root, 'xdg-config'),
    XDG_STATE_HOME: join(root, 'xdg-state'),
    TW_STUB_LOG_DIR: join(root, 'logs'),
    TW_STUB_OPTIONS: '{}',
    ...extra,
  };
}

function runCli(bin, args, { input, env, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

function runExecutable(bin, args, { env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

async function readLog(sandboxState, name) {
  try {
    return JSON.parse(await readFile(join(sandboxState.logDir, `${name}.json`), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

const MODEL = {
  provider: 'openai',
  id: 'gpt-test',
  name: 'GPT Test',
  variants: ['fast', 'low'],
  price: { input: 1, output: 4 },
  context: 200000,
  tools: true,
  image: true,
  reasoning: true,
  available: true,
  released: 1_760_000_000_000,
};

const USAGE_READ = {
  schemaVersion: 1,
  ok: true,
  action: 'usage.read',
  data: {
    providers: [
      {
        providerId: 'codex',
        providerName: 'Codex',
        ok: true,
        configured: true,
        fetchedAt: 1_760_000_000_000,
        usage: {
          windows: {
            '5h': { usedPercent: 30, remainingPercent: 70, windowSeconds: 18000, resetAt: 1_760_000_900_000 },
          },
        },
      },
      {
        providerId: 'opencode-go',
        providerName: 'OpenCode Go',
        ok: true,
        configured: true,
        fetchedAt: 1_760_000_000_000,
        usage: {
          windows: {
            '5h': { usedPercent: 45, remainingPercent: 55, windowSeconds: null, resetAt: 1_760_000_900_000 },
          },
        },
      },
    ],
  },
};

test('help works without runtime modules and CLI file is executable with a shebang', async t => {
  const root = await tempDir(t);
  const bin = join(root, 'bin', 'tokenwise.js');
  await mkdir(join(root, 'bin'), { recursive: true });
  await copyFile(CLI, bin);
  await chmod(bin, 0o755);
  const mode = (await stat(bin)).mode & 0o777;
  assert.ok(mode & 0o100, 'bin/tokenwise.js must be executable');
  const source = await readFile(CLI, 'utf8');
  assert.equal(source.split('\n')[0], '#!/usr/bin/env node');

  const env = cleanEnv(root);
  const direct = await runExecutable(bin, ['--help'], { env });
  assert.equal(direct.code, 0);
  assert.equal(direct.stderr, '');
  assert.match(direct.stdout, /Usage:/);
  assert.match(direct.stdout, /tokenwise route/);
  assert.match(direct.stdout, /tokenwise explain/);
  assert.match(direct.stdout, /tokenwise feedback/);

  const routeHelp = await runCli(bin, ['help', 'route'], { env });
  assert.equal(routeHelp.code, 0);
  assert.match(routeHelp.stdout, /tokenwise route/);
  assert.match(routeHelp.stdout, /--demo/);

  const commandHelp = await runCli(bin, ['route', '--help'], { env });
  assert.equal(commandHelp.code, 0);
  assert.match(commandHelp.stdout, /Reads one JSON request from stdin/);

  const fallbackVersion = await runCli(bin, ['--version'], { env });
  assert.equal(fallbackVersion.code, 0);
  assert.equal(fallbackVersion.stdout.trim(), '0.0.0', 'missing package.json falls back safely');
  const versionSandbox = await sandbox(t);
  const versionOk = await runCli(versionSandbox.bin, ['--version'], { env: cleanEnv(versionSandbox.root) });
  assert.equal(versionOk.code, 0);
  assert.equal(versionOk.stdout.trim(), '0.1.0');
});

test('route dry run forwards normalized models, task, override, exclude, sessionID and snapshot', async t => {
  const box = await sandbox(t);
  const configPath = join(box.root, 'config.json');
  const stateDir = join(box.root, 'custom-state');
  const baseState = join(box.root, 'base-state');
  const request = {
    prompt: 'Design a migration plan for the router',
    task: { complexity: 'complex', role: 'lead', tools: true, context: 120000, reasoning: true },
    override: 'openai/gpt-test#fast',
    exclude: ['other/model'],
    sessionID: 'ses_example',
    models: [MODEL],
    usageRead: USAGE_READ,
  };
  const result = await runCli(box.bin, ['route', '--config', configPath, '--state-dir', stateDir, '--pretty'], {
    env: cleanEnv(box.root, {
      TW_STUB_OPTIONS: JSON.stringify({ stateDir: baseState, policy: { subscriptions: [] }, enrichment: false }),
    }),
    input: JSON.stringify(request),
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.ok(result.stdout.endsWith('\n'));
  assert.match(result.stdout, /\n  "status": "route"/);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(output, {
    status: 'route',
    model: { providerID: 'openai', id: 'gpt-test' },
    reasons: ['stub route'],
  });

  const loaded = await readLog(box, 'loadOptions');
  assert.deepEqual(loaded, { config: configPath });
  const options = await readLog(box, 'options');
  assert.equal(options.stateDir, stateDir);
  assert.deepEqual(options.policy, { subscriptions: [] });
  assert.deepEqual(options.snapshot, USAGE_READ);
  assert.equal(Object.hasOwn(options, 'snapshotFile'), false);
  assert.equal(options.enrichment, false);

  const catalogInput = await readLog(box, 'catalog');
  assert.deepEqual(catalogInput, [MODEL]);
  const routeArgs = await readLog(box, 'route');
  assert.deepEqual(routeArgs, {
    prompt: request.prompt,
    models: [MODEL],
    task: request.task,
    override: { providerID: 'openai', id: 'gpt-test', variant: 'fast' },
    exclude: ['other/model'],
    sessionID: 'ses_example',
  });
});

test('route bridges full OpenChamber models.search envelopes and preserves guardrails through normalizeCatalog', async t => {
  const box = await sandbox(t);
  const goActive = {
    id: 'opencode-go/deepseek-v4.1-flash',
    name: 'DeepSeek V4.1 Flash 1214',
    provider: 'OpenCode Go',
    variants: ['low', 'high', 'max'],
    cost: [{ input: 0.15, output: 0.6, cache: { read: 0.003, write: 0 } }],
    status: 'active',
  };
  const search = {
    schemaVersion: 1,
    ok: true,
    action: 'models.search',
    data: {
      models: [
        {
          id: 'openai/gpt-5-mini',
          name: 'GPT-5 mini',
          provider: 'OpenAI',
          preference: 'favorite',
          released: 1_760_000_000_000,
          variants: ['low', 'medium'],
          cost: [{ input: 0.25, output: 2, cache: { read: 0.025, write: 0 } }],
          status: 'active',
        },
        {
          id: 'claude-agent/claude-old',
          name: 'Claude Old',
          provider: 'Claude',
          released: 1_760_000_100_000,
          variants: ['high'],
          cost: [{ input: 1, output: 5 }],
          status: 'deprecated',
        },
        goActive,
        {
          id: 'openai/gpt-paid',
          name: 'Paid',
          provider: 'OpenAI',
          variants: ['low'],
          cost: [{ input: 1, output: 4 }],
          paid: true,
          status: 'active',
        },
        {
          id: 'openai/gpt-disabled',
          name: 'Disabled',
          provider: 'OpenAI',
          variants: ['low'],
          cost: [{ input: 1, output: 4 }],
          disabled: true,
          status: 'active',
        },
        {
          id: 'openai/gpt-unavailable',
          name: 'Unavailable',
          provider: 'OpenAI',
          variants: ['low'],
          cost: [{ input: 1, output: 4 }],
          available: false,
          status: 'active',
        },
      ],
      total: 6,
      next: null,
    },
  };
  const request = {
    prompt: 'Use the tools to inspect this image and summarize the release notes',
    modelsSearch: search,
    usageRead: USAGE_READ,
    override: { providerID: 'openai', id: 'gpt-5-mini', variant: 'low' },
  };
  const result = await runCli(box.bin, ['route'], {
    env: cleanEnv(box.root, {
      TW_STUB_OPTIONS: JSON.stringify({ policy: { subscriptions: ['openai'] }, snapshotFile: join(box.root, 'old.json') }),
    }),
    input: JSON.stringify(request),
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(JSON.parse(result.stdout).status, 'route');

  // The CLI adapts only provider/id and preserves cost arrays and guardrail flags for normalizeCatalog.
  const adapted = await readLog(box, 'catalog');
  assert.equal(adapted.length, 6);
  assert.equal(adapted[0].provider, 'openai');
  assert.equal(adapted[0].id, 'gpt-5-mini');
  assert.deepEqual(adapted[0].cost, search.data.models[0].cost);
  assert.equal(adapted[1].provider, 'claude-agent');
  assert.equal(adapted[1].id, 'claude-old');
  assert.equal(adapted[1].status, 'deprecated');
  assert.deepEqual(adapted[2], { ...goActive, provider: 'opencode-go', id: 'deepseek-v4.1-flash' });
  assert.equal(adapted[3].paid, true);
  assert.equal(adapted[4].disabled, true);
  assert.equal(adapted[5].available, false);

  const expectedModels = [
    {
      provider: 'openai',
      id: 'gpt-5-mini',
      name: 'GPT-5 mini',
      variants: ['low', 'medium'],
      available: true,
      price: { input: 0.25, output: 2 },
      reasoning: true,
      released: 1_760_000_000_000,
    },
    {
      provider: 'opencode-go',
      id: 'deepseek-v4.1-flash',
      name: 'DeepSeek V4.1 Flash 1214',
      variants: ['low', 'high', 'max'],
      available: true,
      price: { input: 0.15, output: 0.6 },
      reasoning: true,
    },
  ];
  const options = await readLog(box, 'options');
  assert.deepEqual(options.snapshot, USAGE_READ);
  assert.equal(Object.hasOwn(options, 'snapshotFile'), false);
  const routeArgs = await readLog(box, 'route');
  assert.deepEqual(routeArgs.models, expectedModels);
  assert.deepEqual(routeArgs.override, { providerID: 'openai', id: 'gpt-5-mini', variant: 'low' });

  // A raw models.search.models array passed as "models" is bridged as well.
  const rawArray = await runCli(box.bin, ['route'], {
    env: cleanEnv(box.root, { TW_STUB_OPTIONS: JSON.stringify({ policy: { subscriptions: ['openai'] } }) }),
    input: JSON.stringify({ prompt: 'Use the tools and summarize', models: search.data.models, usage: USAGE_READ }),
  });
  assert.equal(rawArray.code, 0, rawArray.stderr);
  assert.equal(JSON.parse(rawArray.stdout).status, 'route');
  assert.deepEqual((await readLog(box, 'route')).models, expectedModels);
  assert.ok(Array.isArray((await readLog(box, 'catalog'))[2].cost));
  assert.deepEqual((await readLog(box, 'options')).snapshot, USAGE_READ);

  // A full envelope placed directly under "models" also works.
  const wrappedModels = await runCli(box.bin, ['route'], {
    env: cleanEnv(box.root, { TW_STUB_OPTIONS: JSON.stringify({ policy: { subscriptions: ['opencode-go'] } }) }),
    input: JSON.stringify({ prompt: 'Use the tools and summarize', models: search, usageRead: USAGE_READ }),
  });
  assert.equal(wrappedModels.code, 0, wrappedModels.stderr);
  assert.equal(JSON.parse(wrappedModels.stdout).status, 'route');
  assert.deepEqual((await readLog(box, 'route')).models, expectedModels);
});

test('models.search and usage.read envelopes reject failures and conflicting model identity', async t => {
  const box = await sandbox(t);
  const failedSearch = {
    schemaVersion: 1,
    ok: false,
    action: 'models.search',
    error: { message: 'catalog unavailable', kind: 'runtime' },
  };
  for (const payload of [
    { prompt: 'Summarize', modelsSearch: failedSearch },
    { prompt: 'Summarize', models: failedSearch },
    { prompt: 'Summarize', modelsSearch: failedSearch, usageRead: USAGE_READ },
  ]) {
    const result = await runCli(box.bin, ['route'], {
      env: cleanEnv(box.root),
      input: JSON.stringify(payload),
    });
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
    const error = JSON.parse(result.stderr).error;
    assert.equal(error.code, 'input_error');
    assert.match(error.message, /models\.search reported failure \(ok:false\)/);
  }

  const failedUsage = {
    schemaVersion: 1,
    ok: false,
    action: 'usage.read',
    error: { message: 'provider read failed', kind: 'runtime' },
  };
  const usageFailure = await runCli(box.bin, ['route'], {
    env: cleanEnv(box.root),
    input: JSON.stringify({ prompt: 'Summarize', models: [MODEL], usageRead: failedUsage }),
  });
  assert.equal(usageFailure.code, 1);
  assert.equal(usageFailure.stdout, '');
  assert.equal(JSON.parse(usageFailure.stderr).error.code, 'input_error');
  assert.match(JSON.parse(usageFailure.stderr).error.message, /usage\.read reported failure \(ok:false\)/);
  assert.equal(await readLog(box, 'catalog'), undefined);
  assert.equal(await readLog(box, 'route'), undefined);

  const conflicting = [
    { id: 'opencode-go/deepseek-v4.1-flash', provider: 'OpenAI', variants: [] },
    { id: 'opencode-go/deepseek-v4.1-flash', providerID: 'openai', variants: [] },
    { id: 'opencode-go/deepseek-v4.1-flash', modelID: 'other-model', variants: [] },
    { id: 'opencode-go/deepseek-v4.1-flash', providerID: 'opencode-go', modelID: 'deepseek-v4.1-flash', provider: 'OpenAI' },
    { id: 'opencode-go/deepseek-v4.1-flash', modelID: 'openai/other' },
    { id: 'openai/gpt-5', providerID: 'opencode-go' },
    { id: 'gpt-5', modelID: 'gpt-other', providerID: 'openai' },
  ];
  for (const entry of conflicting) {
    const result = await runCli(box.bin, ['route'], {
      env: cleanEnv(box.root),
      input: JSON.stringify({ prompt: 'Summarize', modelsSearch: { schemaVersion: 1, ok: true, action: 'models.search', data: { models: [entry] } } }),
    });
    assert.equal(result.code, 1, JSON.stringify(entry));
    assert.equal(result.stdout, '');
    assert.equal(JSON.parse(result.stderr).error.code, 'input_error');
    assert.match(JSON.parse(result.stderr).error.message, /conflicting/);
  }
  assert.equal(await readLog(box, 'catalog'), undefined);

  const consistentGo = {
    schemaVersion: 1,
    ok: true,
    action: 'models.search',
    data: {
      models: [{
        id: 'opencode-go/deepseek-v4.1-flash',
        providerID: 'opencode-go',
        providerId: 'opencode-go',
        modelID: 'deepseek-v4.1-flash',
        name: 'DeepSeek V4.1 Flash 1214',
        provider: 'OpenCode Go',
        variants: ['low', 'high', 'max'],
        cost: [{ input: 0.15, output: 0.6, cache: { read: 0.003, write: 0 } }],
        status: 'active',
      }],
    },
  };
  const accepted = await runCli(box.bin, ['route'], {
    env: cleanEnv(box.root, { TW_STUB_OPTIONS: JSON.stringify({ policy: { subscriptions: ['opencode-go'] } }) }),
    input: JSON.stringify({ prompt: 'Summarize the notes', modelsSearch: consistentGo, usageRead: USAGE_READ }),
  });
  assert.equal(accepted.code, 0, accepted.stderr);
  const routeArgs = await readLog(box, 'route');
  assert.deepEqual(routeArgs.models.map(model => `${model.provider}/${model.id}`), ['opencode-go/deepseek-v4.1-flash']);
  assert.deepEqual(routeArgs.models[0].price, { input: 0.15, output: 0.6 });
});

test('blocked route exits 2 with stable JSON and preserves retryAt', async t => {
  const box = await sandbox(t);
  const blocked = {
    status: 'blocked',
    reasons: ['No eligible subscription route is available.'],
    retryAt: 1_760_000_900_000,
    rejections: [],
  };
  const withRetry = await runCli(box.bin, ['route'], {
    env: cleanEnv(box.root, {
      TW_STUB_ROUTE: 'blocked',
      TW_STUB_ROUTE_JSON: JSON.stringify(blocked),
    }),
    input: JSON.stringify({ prompt: 'Summarize the notes', models: [MODEL] }),
  });
  assert.equal(withRetry.code, 2);
  assert.equal(withRetry.stderr, '');
  assert.deepEqual(JSON.parse(withRetry.stdout), blocked);

  await rm(join(box.logDir, 'route.json'), { force: true });
  const withoutRetry = await runCli(box.bin, ['route'], {
    env: cleanEnv(box.root, {
      TW_STUB_ROUTE: 'blocked',
      TW_STUB_ROUTE_JSON: JSON.stringify({ status: 'blocked', reasons: ['Unauthenticated provider.'] }),
    }),
    input: JSON.stringify({ prompt: 'Summarize the notes', models: [MODEL] }),
  });
  assert.equal(withoutRetry.code, 2);
  assert.equal(withoutRetry.stderr, '');
  assert.deepEqual(JSON.parse(withoutRetry.stdout), { status: 'blocked', reasons: ['Unauthenticated provider.'] });
});

test('demo route uses synthetic time-relative quotas and temporary state with no persistence', async t => {
  const box = await sandbox(t);
  const realState = join(box.root, 'real-state');
  await mkdir(realState, { recursive: true });
  const before = Date.now();
  const result = await runCli(box.bin, ['route', '--demo'], {
    env: cleanEnv(box.root, {
      XDG_STATE_HOME: realState,
      TW_STUB_OPTIONS: JSON.stringify({ stateDir: realState, policy: { subscriptions: [] }, enrichment: true }),
    }),
    input: JSON.stringify({ prompt: 'Summarize the release notes' }),
  });
  const after = Date.now();
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  const output = JSON.parse(result.stdout);
  assert.equal(output.status, 'route');
  assert.equal(output.demo, true);

  const loaded = await readLog(box, 'loadOptions');
  assert.equal(loaded, undefined, 'demo mode must not load user configuration');
  const options = await readLog(box, 'options');
  assert.notEqual(options.stateDir, realState);
  await assert.rejects(stat(options.stateDir), { code: 'ENOENT' });
  assert.deepEqual(options.policy, { subscriptions: ['openai', 'opencode-go'] });
  assert.equal(options.enrichment, false);
  assert.equal(Object.hasOwn(options, 'baseUrl'), false);
  assert.equal(Object.hasOwn(options, 'snapshotFile'), false);
  assert.equal(Object.hasOwn(options, 'aaKey'), false);
  assert.equal(Object.hasOwn(options, 'headers'), false);

  const snapshot = options.snapshot;
  assert.ok(Array.isArray(snapshot.providers));
  assert.deepEqual(snapshot.providers.map(provider => provider.providerId), ['codex', 'claude', 'opencode-go']);
  for (const provider of snapshot.providers) {
    assert.equal(provider.ok, true);
    assert.equal(provider.configured, true);
    assert.ok(provider.fetchedAt >= before && provider.fetchedAt <= after);
    const windows = Object.values(provider.usage.windows);
    assert.ok(windows.length >= 1);
    for (const window of windows) {
      assert.ok(window.remainingPercent > 20);
      assert.ok(window.windowSeconds > 0);
      assert.ok(window.resetAt > provider.fetchedAt);
      assert.ok(window.resetAt - provider.fetchedAt <= 31 * 24 * 60 * 60 * 1000);
      assert.equal(window.resetAfterSeconds, Math.floor((window.resetAt - provider.fetchedAt) / 1000));
    }
  }

  const models = await readLog(box, 'catalog');
  assert.ok(models.some(model => model.provider === 'openai'));
  assert.ok(models.some(model => model.provider === 'opencode-go' && model.id === 'deepseek-v4.1-flash'));
  assert.ok(models.every(model => model.available === true));
  const routeArgs = await readLog(box, 'route');
  assert.equal(routeArgs.prompt, 'Summarize the release notes');
  assert.ok(routeArgs.models.length >= 2);
  assert.deepEqual(await readdir(realState), [], 'demo must not write into the configured state directory');

  const conflict = await runCli(box.bin, ['route', '--demo', '--state-dir', realState], {
    env: cleanEnv(box.root),
    input: JSON.stringify({ prompt: 'Summarize the release notes' }),
  });
  assert.equal(conflict.code, 1);
  assert.equal(conflict.stdout, '');
  assert.equal(JSON.parse(conflict.stderr).error.code, 'usage_error');
});

test('demo route respects explicitly provided models instead of substituting synthetic ones', async t => {
  const box = await sandbox(t);
  const custom = { provider: 'openai', id: 'gpt-custom-demo', name: 'Custom', variants: ['low'], available: true };
  const result = await runCli(box.bin, ['route', '--demo'], {
    env: cleanEnv(box.root),
    input: JSON.stringify({ prompt: 'Summarize this', models: [custom] }),
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).demo, true);
  const routeArgs = await readLog(box, 'route');
  assert.deepEqual(routeArgs.models, [{ ...custom, reasoning: true }]);
  const options = await readLog(box, 'options');
  assert.ok(Array.isArray(options.snapshot.providers));
});

test('explain calls runtime explain(sessionID) and prints the saved explanation or null', async t => {
  const box = await sandbox(t);
  const stateDir = join(box.root, 'explain-state');
  const saved = { at: 1_760_000_000_000, status: 'route', reasons: ['Policy selected an eligible model'] };
  const result = await runCli(box.bin, ['explain', 'ses_abc', '--state-dir', stateDir], {
    env: cleanEnv(box.root, { TW_STUB_EXPLAIN_RESULT: JSON.stringify(saved) }),
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), saved);
  assert.equal(await readLog(box, 'explain'), 'ses_abc');
  assert.equal((await readLog(box, 'options')).stateDir, stateDir);

  await rm(join(box.logDir, 'explain.json'), { force: true });
  const missing = await runCli(box.bin, ['explain', 'ses_missing'], {
    env: cleanEnv(box.root),
  });
  assert.equal(missing.code, 0);
  assert.equal(missing.stdout, 'null\n');

  const noId = await runCli(box.bin, ['explain'], { env: cleanEnv(box.root) });
  assert.equal(noId.code, 1);
  assert.equal(noId.stdout, '');
  assert.equal(JSON.parse(noId.stderr).error.code, 'usage_error');

  const demoExplain = await runCli(box.bin, ['explain', 'ses_abc', '--demo'], { env: cleanEnv(box.root) });
  assert.equal(demoExplain.code, 1);
  assert.equal(JSON.parse(demoExplain.stderr).error.code, 'usage_error');
});

test('feedback records explicit outcomes with quality and observe alias', async t => {
  const box = await sandbox(t);
  const observation = {
    providerID: 'openai',
    id: 'gpt-test',
    variant: 'low',
    at: 1_760_000_000_000,
    ok: true,
    latencyMs: 0,
    quality: 0,
    cooldownUntil: 1_760_000_060_000,
    kind: 'explicit',
  };
  const result = await runCli(box.bin, ['feedback', '--pretty'], {
    env: cleanEnv(box.root, { TW_STUB_OBSERVE_RESULT: '{"recorded":true}' }),
    input: JSON.stringify(observation),
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  const output = JSON.parse(result.stdout);
  assert.equal(output.status, 'observed');
  assert.deepEqual(output.observation, observation);
  assert.deepEqual(output.result, { recorded: true });
  assert.deepEqual(await readLog(box, 'observe'), observation);

  await rm(join(box.logDir, 'observe.json'), { force: true });
  const failed = await runCli(box.bin, ['observe'], {
    env: cleanEnv(box.root),
    input: JSON.stringify({ providerID: 'openai', id: 'gpt-test', ok: false, quality: 1 }),
  });
  assert.equal(failed.code, 0, failed.stderr);
  const failedOutput = JSON.parse(failed.stdout);
  assert.equal(failedOutput.status, 'observed');
  assert.deepEqual(await readLog(box, 'observe'), { providerID: 'openai', id: 'gpt-test', ok: false, quality: 1 });
});

test('feedback rejects missing or invalid explicit outcomes', async t => {
  const box = await sandbox(t);
  const cases = [
    { input: { providerID: 'openai', id: 'gpt-test' }, pattern: /ok must be an explicit boolean/ },
    { input: { providerID: 'openai', id: 'gpt-test', ok: true, quality: 1.5 }, pattern: /quality/ },
    { input: { providerID: 'openai', id: 'gpt-test', ok: true, latencyMs: -1 }, pattern: /latencyMs/ },
    { input: { providerID: 'openai', ok: true }, pattern: /id must be/ },
    { input: { id: 'gpt-test', ok: true }, pattern: /providerID/ },
  ];
  for (const testCase of cases) {
    const result = await runCli(box.bin, ['feedback'], {
      env: cleanEnv(box.root),
      input: JSON.stringify(testCase.input),
    });
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
    const error = JSON.parse(result.stderr).error;
    assert.equal(error.code, 'input_error');
    assert.match(error.message, testCase.pattern);
  }
  assert.equal(await readLog(box, 'observe'), undefined);
});

test('invalid JSON, invalid requests, and runtime errors are sanitized without raw secrets', async t => {
  const box = await sandbox(t);
  const secret = 'sk-supersecretvalue1234567890';
  const invalidJson = await runCli(box.bin, ['route'], {
    env: cleanEnv(box.root),
    input: `{"prompt":"${secret}","models":[`,
  });
  assert.equal(invalidJson.code, 1);
  assert.equal(invalidJson.stdout, '');
  assert.ok(!invalidJson.stderr.includes(secret));
  assert.equal(JSON.parse(invalidJson.stderr).error.code, 'input_error');

  const invalidCases = [
    { input: JSON.stringify({ models: [MODEL] }), pattern: /prompt/ },
    { input: JSON.stringify({ prompt: 'hello' }), pattern: /models is required/ },
    { input: JSON.stringify({ prompt: 'hello', models: [MODEL], task: { complexity: 'impossible' } }), pattern: /complexity/ },
    { input: JSON.stringify({ prompt: 'hello', models: [MODEL], override: 'not-a-ref' }), pattern: /override/ },
    { input: JSON.stringify({ prompt: 'hello', models: [MODEL], exclude: 'openai/gpt-test' }), pattern: /exclude/ },
    { input: JSON.stringify({ prompt: 'hello', models: [MODEL], sessionID: '' }), pattern: /sessionID/ },
    { input: JSON.stringify({ prompt: 'hello', models: [MODEL], usageRead: 'file.json' }), pattern: /usageRead/ },
  ];
  for (const testCase of invalidCases) {
    const result = await runCli(box.bin, ['route'], {
      env: cleanEnv(box.root),
      input: testCase.input,
    });
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
    const error = JSON.parse(result.stderr).error;
    assert.equal(error.code, 'input_error');
    assert.match(error.message, testCase.pattern);
    assert.ok(!result.stderr.includes(secret));
  }

  const envSecret = 'very-secret-token-value-123';
  const runtimeFailure = await runCli(box.bin, ['route'], {
    env: cleanEnv(box.root, {
      TW_SECRET_TOKEN: envSecret,
      TW_STUB_ROUTE: 'throw',
      TW_STUB_ROUTE_ERROR: `upstream failed with ${envSecret} and Bearer abcdefghijklmnop`,
    }),
    input: JSON.stringify({ prompt: 'hello', models: [MODEL] }),
  });
  assert.equal(runtimeFailure.code, 1);
  assert.equal(runtimeFailure.stdout, '');
  const runtimeError = JSON.parse(runtimeFailure.stderr).error;
  assert.equal(runtimeError.code, 'runtime_error');
  assert.ok(!runtimeFailure.stderr.includes(envSecret));
  assert.ok(!runtimeFailure.stderr.includes('abcdefghijklmnop'));
  assert.match(runtimeError.message, /\[redacted\]/);

  const configFailure = await runCli(box.bin, ['route'], {
    env: cleanEnv(box.root, {
      TW_SECRET_TOKEN: envSecret,
      TW_STUB_OPTIONS_ERROR: `bad config ${envSecret}`,
    }),
    input: JSON.stringify({ prompt: 'hello', models: [MODEL] }),
  });
  assert.equal(configFailure.code, 1);
  assert.equal(JSON.parse(configFailure.stderr).error.code, 'config_error');
  assert.ok(!configFailure.stderr.includes(envSecret));

  const unknownOption = await runCli(box.bin, ['route', '--token=supersecret'], { env: cleanEnv(box.root) });
  assert.equal(unknownOption.code, 1);
  assert.equal(unknownOption.stdout, '');
  assert.ok(!unknownOption.stderr.includes('supersecret'));
  assert.equal(JSON.parse(unknownOption.stderr).error.code, 'usage_error');

  const unknownCommand = await runCli(box.bin, ['frobnicate'], { env: cleanEnv(box.root) });
  assert.equal(unknownCommand.code, 1);
  assert.equal(JSON.parse(unknownCommand.stderr).error.code, 'usage_error');
});

test('CLI source does not execute shells, start daemons, or make network calls', async () => {
  const source = await readFile(CLI, 'utf8');
  for (const forbidden of ['child_process', 'node:http', 'node:https', 'node:net', 'node:dgram',
    'node:cluster', 'worker_threads', 'setInterval', 'globalThis.fetch', 'fetch(']) {
    assert.ok(!source.includes(forbidden), `CLI must not use ${forbidden}`);
  }
  assert.match(source, /from 'node:fs\/promises'/);
  assert.match(source, /from 'node:os'/);
  assert.match(source, /from 'node:path'/);
});
