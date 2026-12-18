import assert from 'node:assert/strict';
import test from 'node:test';
import { decide } from '../src/policy.js';

const now = Date.UTC(2026, 11, 17, 12);
const minute = 60_000;
const hour = 60 * minute;
const subscriptions = ['openai', 'claude-agent', 'opencode-go'];
const sol = { providerID: 'openai', id: 'gpt-6.2-sol' };
const astra = { providerID: 'openai', id: 'gpt-6.3-astra' };
const sonnet = { providerID: 'claude-agent', id: 'sonnet' };
const opus = { providerID: 'claude-agent', id: 'opus' };
const haiku = { providerID: 'claude-agent', id: 'haiku' };
const flash = { providerID: 'opencode-go', id: 'deepseek-v4.1-flash' };

function model({ providerID, id }, values = {}) {
  return { provider: providerID, id, name: id, variants: [], available: true, ...values };
}

function window(remainingPercent, resetAt = now + hour, windowSeconds = 5 * 3600) {
  return { remainingPercent, resetAt, windowSeconds };
}

function usage(providerId, windows = { session: window(80) }, values = {}) {
  return { providerId, ok: true, configured: true, fetchedAt: now, ...values, usage: { windows, models: values.models } };
}

function route(values = {}) {
  return decide({
    now,
    policy: { subscriptions },
    providers: [usage('codex'), usage('claude'), usage('opencode-go')],
    ...values,
  });
}

test('requires a valid, explicit subscription allowlist even for an override', () => {
  for (const policy of [{}, { subscriptions: 'openai' }, { subscriptions: [] }, { subscriptions: ['openai', 'openrouter'] }]) {
    const result = route({ models: [model(sol)], policy, override: sol });
    assert.equal(result.status, 'blocked');
    assert.match(result.reasons[0], /confirm subscription/i);
  }
  const result = route({ models: [model(sol)], policy: { subscriptions: ['claude-agent'] }, override: sol });
  assert.equal(result.status, 'blocked');
  assert.match(result.rejections[0].reasons[0], /no user-confirmed subscription/i);
});

test('enforces exact Go model and excludes paid catalog routes', () => {
  const inventedGo = { ...flash, id: 'deepseek-v4.1-flash-fast' };
  const paidGo = { ...flash, id: 'other-flash' };
  const paidAPI = { ...sol, providerID: 'openai-api' };
  const catalog = [
    model(inventedGo, { price: { input: 0, output: 0 } }),
    model(paidGo, { paid: true }),
    model(paidAPI),
    model(sol, { subscriptionIncluded: false }),
    model(flash, { price: { input: 0.19, output: 0.52 }, multiplier: 2 }),
  ];
  assert.deepEqual(route({ models: catalog }).model, flash);
  for (const override of [inventedGo, paidGo, paidAPI, sol]) {
    assert.equal(route({ models: catalog, override }).status, 'blocked');
  }
});

test('requires exact catalog id, availability, and advertised effort for overrides', () => {
  const catalog = [model(sol, { variants: ['low', 'high'] }), model(astra, { available: false })];
  assert.deepEqual(route({ models: catalog, override: { ...sol, variant: 'high' } }).model, { ...sol, variant: 'high' });
  assert.deepEqual(route({ models: catalog, override: { ...sol, variant: 'default' } }).model, sol);
  assert.match(route({ models: catalog, override: { ...sol, variant: 'max' } }).reasons.join(' '), /not advertised/);
  assert.match(route({ models: catalog, override: { ...sol, id: 'unlisted' } }).reasons[0], /not found/);
  assert.match(route({ models: catalog, override: astra }).reasons.join(' '), /unavailable/);
  assert.match(route({ models: catalog, override: sol, exclude: ['openai/gpt-6.2-sol'] }).reasons.join(' '), /excluded/);
  assert.match(route({ models: [...catalog, model(sol, { available: false })], override: sol }).reasons.join(' '), /conflicting/i);
});

test('selects economical effort for routine work and stronger advertised effort for complex work without prices', () => {
  const models = [
    model(sol, { variants: ['low', 'medium', 'high'], reasoning: true, released: now - 20 * hour }),
    model(astra, { variants: ['medium', 'high', 'xhigh'], reasoning: true, released: now - 2 * hour }),
    model(haiku, { variants: ['low'] }),
    model(sonnet, { variants: ['medium', 'high'], reasoning: true }),
    model(opus, { variants: ['high', 'xhigh'], reasoning: true, released: now - 3 * hour }),
  ];
  const routine = route({ prompt: 'Rename the helper.', models });
  assert.equal(routine.task.complexity, 'routine');
  assert.deepEqual(routine.model, { ...haiku, variant: 'low' });
  assert.match(routine.reasons.join(' '), /list price is unreported/i);
  assert.equal(routine.alternatives.length, 3);
  assert.equal(new Set(routine.alternatives.map(({ model }) => model.id)).size, 3);
  const advanced = route({ prompt: 'Diagnose the root cause of a race condition in the code.', models });
  assert.equal(advanced.task.complexity, 'complex');
  assert.deepEqual(advanced.model, { ...astra, variant: 'xhigh' });
  assert.deepEqual(route({ prompt: 'Diagnose the race condition.', models: [...models].reverse() }).model, advanced.model);
  const standard = route({ prompt: 'Explain how the code works.', models, override: sol });
  assert.deepEqual(standard.model, { ...sol, variant: 'medium' });
});

test('uses task hints and inferred capability requirements for automatic and explicit routes', () => {
  const models = [
    model(sol, { tools: true, image: true, reasoning: true, context: 128_000, variants: ['none', 'high'] }),
    model(astra, { tools: true, image: false, reasoning: true, context: 250_000 }),
    model(flash, { tools: true, image: true, reasoning: true }),
  ];
  const task = { complexity: 'routine', role: 'child', context: 80_000, reasoning: true };
  const prompt = 'Inspect the attached screenshot and run the test suite.';
  const result = route({ prompt, task, models });
  assert.deepEqual(result.model, { ...sol, variant: 'high' });
  assert.deepEqual(result.task, { ...task, domain: 'coding', image: true, tools: true });
  assert.match(result.rejections.find(({ model }) => model.id === astra.id).reasons.join(' '), /image/);
  assert.match(result.rejections.find(({ model }) => model.id === flash.id).reasons.join(' '), /context/);
  const override = { ...sol, variant: 'none' };
  assert.match(route({ task, prompt, models, override }).reasons.join(' '), /disables required reasoning/);
  const longPrompt = `Read this text:\n${'x'.repeat(12_000)}`;
  assert.match(route({ prompt: longPrompt, models, override: flash }).reasons.join(' '), /context/);
});

test('fails closed on absent, failed, stale, future, or partial usage', () => {
  const good = usage('codex');
  const reading = [
    { providers: [], why: /unavailable/ },
    { providers: [good, usage('codex', {}, { ok: false, fetchedAt: now - 1 })], why: null },
    { providers: [good, usage('codex', {}, { ok: false })], why: /read failed/ },
    { providers: [good, usage('codex', { session: window(0) })], why: /read failed/ },
    { providers: [usage('codex', {}, { configured: false })], why: /unconfigured/ },
    { providers: [usage('codex', { session: window(90) }, { fetchedAt: now - 5 * minute - 1 })], why: /stale/ },
    { providers: [usage('codex', { session: window(90) }, { fetchedAt: now + 1 })], why: /timestamp/ },
    { providers: [usage('codex', { session: { ...window(90), resetAt: null } })], why: /invalid/ },
    { providers: [usage('codex', { session: window(90, now + hour, 0) })], why: /invalid/ },
    { providers: [usage('codex', { session: window(90, now) })], why: /past its reset/ },
  ];
  for (const { providers, why } of reading) {
    const result = route({ models: [model(sol)], providers, history: [good], override: sol });
    if (why === null) {
      assert.deepEqual(result.model, sol);
    } else {
      assert.equal(result.status, 'blocked');
      assert.match(result.reasons.join(' '), why);
      assert.equal(result.retryAt, undefined);
    }
  }
});

test('ignores credit balances and requires each known provider and applicable model quota window', () => {
  const providers = [
    usage('codex', { session: window(95), weekly: window(99), credits_balance: window(0) }, {
      models: { [sol.id]: { windows: { weekly: window(0, now + 5 * hour) } } },
    }),
    usage('opencode-go', { credits: window(100) }),
    usage('claude', { weekly: window(70) }),
  ];
  const models = [model(sol), model(astra), model(flash), model(sonnet)];
  assert.deepEqual(route({ providers, models }).model, astra);
  assert.deepEqual(route({ providers, models, override: sonnet }).model, sonnet);
  assert.equal(route({ providers: [usage('claude', { extra_usage: window(100) })], models, override: sonnet }).status, 'blocked');
  const blocked = route({ providers, models, override: sol });
  assert.equal(blocked.retryAt, now + 5 * hour);
  assert.match(blocked.reasons.join(' '), /model weekly quota is exhausted/);
  assert.match(route({ providers, models, override: flash }).reasons.join(' '), /credit balances do not qualify/);

  const partial = usage('codex', { session: window(95) });
  const history = [{ ...providers[0], fetchedAt: now - minute }];
  const missing = route({ providers: [partial], history, models, override: sol });
  assert.equal(missing.status, 'blocked');
  assert.match(missing.reasons.join(' '), /provider weekly quota is missing/);
  assert.match(missing.reasons.join(' '), /model weekly quota is missing/);
  assert.equal(missing.retryAt, undefined);

  const modelOnly = usage('opencode-go', {}, { models: { [flash.id]: { windows: { session: window(70) } } } });
  assert.deepEqual(route({ providers: [modelOnly], models, override: flash }).model, flash);
  const modelUnknown = usage('codex', { session: window(95) }, { models: { [sol.id]: { windows: null } } });
  assert.match(route({ providers: [modelUnknown], models, override: sol }).reasons.join(' '), /quota windows are unknown/);
});

test('native Claude quota names match catalog display names and family aliases, including in history', () => {
  const models = [
    model(opus, { name: 'Opus 5.5 (1M context)' }),
    model(sonnet, { name: 'Claude Sonnet 5.5' }),
  ];
  const reading = scoped => usage('claude', { '5h': window(90), '7d': window(95) }, {
    models: { [scoped]: { windows: { '7d': window(0) } } },
  });
  for (const scoped of ['Claude Opus 5.5', 'Opus']) {
    const sample = reading(scoped);
    assert.deepEqual(route({ models, providers: [sample] }).model, sonnet);
    const blocked = route({ models, providers: [sample], override: opus });
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.retryAt, now + hour);
    assert.equal(route({
      models, override: opus, providers: [usage('claude', sample.usage.windows)],
      history: [{ ...sample, fetchedAt: now - minute }],
    }).status, 'blocked');
  }
});

test('uncertain Claude model scope blocks candidates it could cover', () => {
  const models = [
    model(opus, { name: 'Opus 5.5' }),
    model(sonnet, { name: 'Sonnet 5.5' }),
  ];
  const providers = scoped => [usage('claude', { '7d': window(95) }, {
    models: { [scoped]: { windows: { '7d': window(95) } } },
  })];
  assert.equal(route({ models, providers: providers('Premium'), override: opus }).status, 'blocked');
  assert.equal(route({ models, providers: providers('Opus 5.5 Fast'), override: opus }).status, 'blocked');
  assert.equal(route({ models, providers: providers('Opus 5.5 Fast'), override: sonnet }).status, 'route');
  assert.equal(route({ models, providers: providers('Opus 4.7'), override: opus }).status, 'route');
});

test('Codex spend-control windows never qualify and enabled Claude extra usage blocks the route', () => {
  const spendControl = { remainingPercent: 70, resetAt: null, windowSeconds: null };
  assert.equal(route({
    models: [model(sol)], providers: [usage('codex', { session: window(90), usage: spendControl })],
  }).status, 'route');
  assert.equal(route({
    models: [model(sol)], providers: [usage('codex', { usage: window(95) })],
  }).status, 'blocked');
  const claude = route({
    models: [model(sonnet)], providers: [usage('claude', { '7d': window(95), extra_usage: spendControl })],
  });
  assert.equal(claude.status, 'blocked');
  assert.match(claude.reasons.join(' '), /Claude reports that extra usage is enabled/);
});

test('a provider cooldown applies to all of its models and advertises when routing can recover', () => {
  const retryAt = now + minute;
  const models = [model(sol), model(astra)];
  const providerCooldowns = { openai: retryAt };
  const blocked = route({ models, providerCooldowns });
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.retryAt, retryAt);
  assert.match(blocked.reasons.join(' '), /Observed route cooldown/);
  assert.equal(route({ models, providerCooldowns, now: retryAt }).status, 'route');
});

test('reserves headroom from routine and child tasks that leads and final reviews can spend', () => {
  const models = [model(sol)];
  const atFloor = (remaining, task, policy = { subscriptions }, prompt) =>
    route({ models, task, policy, prompt, providers: [usage('codex', { session: window(remaining) })] });
  assert.equal(atFloor(20, { complexity: 'routine' }).status, 'route');
  assert.equal(atFloor(19.99, { complexity: 'routine' }).status, 'blocked');
  assert.equal(atFloor(10, { role: 'child' }).status, 'blocked');
  assert.equal(atFloor(14, { complexity: 'complex' }).status, 'blocked');
  assert.equal(atFloor(15, { complexity: 'complex' }).status, 'route');
  assert.equal(atFloor(5, { complexity: 'complex', role: 'lead' }).status, 'route');
  assert.equal(atFloor(4.99, { role: 'lead' }).status, 'blocked');
  assert.equal(atFloor(10, {}, { subscriptions }, 'Do a final code review of the patch.').status, 'route');
  assert.equal(atFloor(10, { role: 'child' }, { subscriptions }, 'Do a final code review of the patch.').status, 'blocked');
  assert.equal(atFloor(10, { finalReview: true }).status, 'route');
  assert.equal(atFloor(10, { role: 'lead' }, { subscriptions, reservePercent: 12 }).status, 'blocked');
  assert.equal(atFloor(25, { role: 'lead' }, { subscriptions, leadReservePercent: 30 }).status, 'blocked');
  const exhausted = atFloor(0, { complexity: 'routine' }, { subscriptions, reservePercent: 0, routineReservePercent: 0 });
  assert.equal(exhausted.status, 'blocked');
  assert.equal(exhausted.retryAt, now + hour);
});

test('routes on fresh Go quota with null durations and requires a newly observed window until reset', () => {
  const models = [model(flash, { variants: ['low', 'high', 'max'] })];
  const weeklyAndMonthly = {
    weekly: window(94.21, now + 100 * hour, null),
    monthly: window(63.42, now + 500 * hour, null),
  };
  const prompt = 'Summarize these notes.';
  const providers = [usage('opencode-go', weeklyAndMonthly)];
  const cold = route({ models, providers, prompt });
  assert.deepEqual(cold.model, { ...flash, variant: 'low' });
  assert.match(cold.reasons[1], /63\.42% \(provider monthly\)/);

  const reset = now + minute;
  const history = [
    usage('opencode-go', { ...weeklyAndMonthly, '5h': window(92.1, reset, null) }, { fetchedAt: now - 2 * minute }),
  ];
  assert.equal(route({ models, providers: history, prompt }).status, 'route');
  const missingActive = route({ models, providers, history, prompt, policy: { subscriptions, historyMaxAgeMs: 0 } });
  assert.equal(missingActive.status, 'blocked');
  assert.match(missingActive.reasons.join(' '), /provider 5h quota is missing/);
  assert.equal(route({
    models, providers: [usage('opencode-go', weeklyAndMonthly, { fetchedAt: reset })], history, prompt, now: reset,
  }).status, 'route');
  const staleReported = route({
    models, providers: [usage('opencode-go', history[0].usage.windows, { fetchedAt: reset })], history, prompt, now: reset,
  });
  assert.match(staleReported.reasons.join(' '), /provider 5h quota is missing, invalid, or past its reset/);
});

test('estimates burn from observations that agree on reset when duration is unknown', () => {
  const models = [model(flash)];
  const providers = [usage('opencode-go', { weekly: window(60.5, now + hour, null) })];
  const history = [usage('opencode-go', { weekly: window(95, now + hour, null) }, { fetchedAt: now - 10 * minute })];
  const result = route({ models, providers, history });
  assert.equal(result.status, 'route');
  assert.match(result.reasons.join(' '), /Same-window usage history projects 0%/);
});

test('uses real cold-start quota and effort metadata without preferring unpriced speed aliases', () => {
  const solFast = { ...sol, id: `${sol.id}-fast` };
  const astraUltraFast = { ...astra, id: `${astra.id}-ultrafast` };
  const variants = ['low', 'medium', 'high', 'xhigh', 'max'];
  const models = [
    model(astra, { variants, released: now - 2 * hour }),
    model(astraUltraFast, { variants, released: now - hour, multiplier: 1 }),
    model(sol, { variants, released: now - 3 * hour }),
    model(solFast, { variants, released: now - hour }),
    ...[opus, sonnet, haiku].map((ref) => model(ref, { variants })),
    model(flash, { variants: ['low', 'high', 'max'], price: { input: 0.15, output: 0.60 } }),
  ];
  const providers = [
    usage('opencode-go', { weekly: window(94, now + 100 * hour, null), monthly: window(63, now + 500 * hour, null) }),
    usage('codex', { '5h': window(85), weekly: window(98, now + 100 * hour) }),
    usage('claude', { '5h': window(35), weekly: window(39, now + 100 * hour) }),
  ];
  const routine = route({ prompt: 'Reformat this paragraph.', models, providers });
  assert.deepEqual(routine.model, { ...flash, variant: 'low' });
  const prompt = 'Diagnose the root cause of a race condition in the code.';
  const complex = route({ prompt, models, providers });
  assert.deepEqual(complex.model, { ...astra, variant: 'xhigh' });
  assert.match(complex.alternatives.find(({ model }) => model.id === astraUltraFast.id).reasons.join(' '), /speed alias/);
  assert.deepEqual(route({
    prompt, models: [model(astraUltraFast, { variants }), model(astra, { variants })], providers,
  }).model, { ...astra, variant: 'xhigh' });
  assert.deepEqual(route({ prompt, models, providers, override: astraUltraFast }).model, { ...astraUltraFast, variant: 'xhigh' });
  const parity = route({
    prompt,
    models: [model(astra, { variants }), model(flash, { variants: ['low', 'high', 'max'], price: { input: 0.15, output: 0.60 } })],
    providers: [usage('codex'), usage('opencode-go')],
  });
  assert.deepEqual(parity.model, { ...astra, variant: 'xhigh' });
});

test('uses same-window burn to switch providers and returns after fresh recovery', () => {
  const models = [model(sol), model(sonnet)];
  const current = [usage('codex', { session: window(70) }), usage('claude', { session: window(60) })];
  const history = [usage('codex', { session: window(90) }, { fetchedAt: now - 10 * minute })];
  const prompt = 'Summarize these notes.';
  assert.deepEqual(route({ models, prompt, providers: current }).model, sol);
  const switched = route({ models, prompt, providers: current, history });
  assert.deepEqual(switched.model, sonnet);
  assert.match(switched.alternatives[0].reasons.join(' '), /same-window usage history projects 0%/i);
  assert.deepEqual(route({
    models, prompt, history,
    now: now + hour,
    providers: [
      usage('codex', { session: window(100, now + 6 * hour) }, { fetchedAt: now + hour }),
      usage('claude', { session: window(55, now + 3 * hour) }, { fetchedAt: now + hour }),
    ],
  }).model, sol);
});

test('combines retry blockers within a route and chooses the earliest viable route reset', () => {
  const models = [model(sol), model(opus)];
  const providers = [
    usage('codex', { session: window(0, now + hour), weekly: window(0, now + 4 * hour) }),
    usage('claude', { session: window(0, now + 2 * hour) }),
  ];
  const observations = [{ ...opus, at: now - minute, ok: false, cooldownUntil: now + 3 * hour }];
  const result = route({ models, providers, observations });
  assert.equal(result.status, 'blocked');
  assert.equal(result.retryAt, now + 3 * hour);
  assert.equal(result.rejections.find(({ model }) => model.id === sol.id).retryAt, now + 4 * hour);
  assert.match(result.rejections.find(({ model }) => model.id === opus.id).reasons.join(' '), /cooldown/);
});

test('blocks a cooled-down variant but can select another advertised effort or retry at expiry', () => {
  const models = [model(sol, { variants: ['low', 'medium'] })];
  const low = { ...sol, variant: 'low' };
  const observations = [{ ...low, at: now - minute, ok: false, cooldownUntil: now + minute }];
  const prompt = 'Rename the helper.';
  assert.deepEqual(route({ models, observations, prompt }).model, { ...sol, variant: 'medium' });
  assert.equal(route({ models, observations, override: low }).retryAt, now + minute);
  const providers = [usage('codex', { session: window(80) }, { fetchedAt: now + minute })];
  assert.deepEqual(route({ models, observations, providers, override: low, now: now + minute }).model, low);
  const modelCooldown = [{ ...sol, at: now - minute, ok: false, cooldownUntil: now + minute }];
  assert.equal(route({ models, observations: modelCooldown, prompt }).status, 'blocked');
});

test('prioritizes task-relevant benchmark quality for difficult work and cost for routine work', () => {
  const models = [
    model(astra, { price: { input: 10, output: 25 }, benchmark: { coding: 0.93, reasoning: 0.63, source: 'fixture' } }),
    model(sonnet, { price: { input: 0.18, output: 0.40 }, benchmark: { coding: 0.55, reasoning: 0.95, source: 'fixture' } }),
  ];
  assert.deepEqual(route({ models, prompt: 'Diagnose the root cause of a bug in the JavaScript code.' }).model, astra);
  assert.deepEqual(route({ models, task: { complexity: 'complex' }, prompt: 'Compare the competing arguments.' }).model, sonnet);
  assert.deepEqual(route({ models, prompt: 'Format this source code.' }).model, sonnet);
  const unknownPrice = [
    model(flash, { price: { input: 0.20, output: 0.55 } }),
    model(haiku),
  ];
  assert.deepEqual(route({ models: unknownPrice, prompt: 'Format this text.' }).model, flash);
  const costlyPeak = [model(flash, { price: { input: 0.20, output: 0.55 }, multiplier: 8 }), model(haiku)];
  assert.deepEqual(route({ models: costlyPeak, prompt: 'Format this text.' }).model, haiku);
});

test('observed success and latency can outweigh cold-start ties without assuming every sample is equivalent', () => {
  const models = [model(sol), model(haiku)];
  const prompt = 'Reformat this paragraph.';
  const observations = Array.from({ length: 5 }, (_, i) => [
    { ...sol, at: now - (i + 1) * minute, ok: true, quality: 0.86, latencyMs: 200 },
    { ...haiku, at: now - (i + 1) * minute, ok: false, latencyMs: 10 },
  ]).flat();
  assert.deepEqual(route({ models, prompt }).model, haiku);
  const learned = route({ models, prompt, observations });
  assert.deepEqual(learned.model, sol);
  assert.match(learned.reasons.join(' '), /recent observations inform reliability/i);
  assert.deepEqual(route({
    models, prompt,
    policy: { subscriptions, observationMaxAgeMs: 30_000 },
    observations,
  }).model, haiku);
  const slow = Array.from({ length: 5 }, (_, i) => ({ ...sol, at: now - i * minute, ok: true, latencyMs: 80_000 }));
  assert.deepEqual(route({ models, prompt, observations: slow }).model, haiku);
});

test('a policy can tighten but never extend the 5-minute usage freshness cap', () => {
  const now = 1_800_000_000_000;
  const models = [{ provider: 'openai', id: 'gpt-test', variants: [], available: true }];
  const reading = fetchedAt => [{ providerId: 'codex', ok: true, configured: true, fetchedAt,
    usage: { windows: { '5h': { remainingPercent: 80, resetAt: now + 3_600_000, windowSeconds: 18_000 } } } }];
  const route = (fetchedAt, maxUsageAgeMs) => decide({
    prompt: 'explain', models, providers: reading(fetchedAt), now,
    policy: { subscriptions: ['openai'], maxUsageAgeMs },
  });
  assert.equal(route(now - 6 * 60_000, 10 * 60_000).status, 'blocked');
  assert.equal(route(now - 4 * 60_000, 10 * 60_000).status, 'route');
  assert.equal(route(now - 2 * 60_000, 60_000).status, 'blocked');
});

test('unmatched Claude scoped limits skip provably unrelated models and block aliases and unknown scopes', () => {
  const now = 1_800_000_000_000;
  const window = remainingPercent => ({ remainingPercent, resetAt: now + 3_600_000, windowSeconds: 604_800 });
  const claude = scoped => [{ providerId: 'claude', ok: true, configured: true, fetchedAt: now,
    usage: { windows: { '5h': window(90) }, models: Object.fromEntries(Object.entries(scoped).map(([name, rem]) => [name, { windows: { '7d': window(rem) } }])) } }];
  const models = [
    { provider: 'claude-agent', id: 'claude-opus-5-5', name: 'Claude Opus 5.5', variants: [], available: true },
    { provider: 'claude-agent', id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', variants: [], available: true },
    { provider: 'claude-agent', id: 'default', name: 'Default (recommended)', variants: [], available: true },
  ];
  const eligible = scoped => {
    const decision = decide({ prompt: 'explain', models, providers: claude(scoped), now, policy: { subscriptions: ['claude-agent'] } });
    return [decision.model, ...(decision.alternatives ?? []).map(alternative => alternative.model)]
      .filter(Boolean).map(model => model.id).sort();
  };
  assert.deepEqual(eligible({ 'Claude Design': 0 }), []);
  assert.deepEqual(eligible({ 'Opus 4.x and later': 0 }), ['claude-sonnet-5-5']);
  assert.deepEqual(eligible({ 'Claude Sonnet 4.1': 0 }), ['claude-opus-5-5', 'claude-sonnet-5-5']);
});
