import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { enrich as enrichCatalog } from './intelligence.js';
import { readManagedUsage } from './managed.js';
import { decide as decideRoute } from './policy.js';
import { effortOf } from './scoring.js';
import { createState, readLocalJson } from './state.js';
import { isBillingWindow, MAX_USAGE_AGE_MS, readUsage as readProviderUsage } from './usage.js';

const SUBSCRIPTIONS = new Set(['openai', 'claude-agent', 'opencode-go']);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const USAGE_CACHE_MS = 5_000;
const USAGE_REUSE_MAX_MS = 60_000;
const USAGE_PROVIDERS = new Map([['openai', 'codex'], ['claude-agent', 'claude'], ['opencode-go', 'opencode-go']]);
const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;
const IDENTIFIER = /^[a-z0-9][a-z0-9_.:/@+-]{0,159}$/i;
const COMPLEXITIES = new Set(['routine', 'standard', 'complex']);
const SAFE_REASONS = new Set([
  'Confirm subscription provider IDs in policy.subscriptions before routing.',
  'Decision time is invalid.',
  'Override must name an exact catalog provider/model and optional variant.',
  'Override model was not found in the trusted catalog.',
  'No eligible subscription route is available.',
  'Selected the explicit override after checking subscription, capabilities, and quota.',
  'No user-confirmed subscription for this catalog provider.',
  'Subscription usage is unavailable or unconfigured.',
  'The latest subscription usage read failed; refresh usage.',
  'Subscription usage is stale or has an invalid timestamp; refresh usage.',
  'Subscription quota windows are unknown; refresh usage.',
  'No subscription quota windows were reported; credit balances do not qualify.',
  'The catalog marks this as a paid route.',
  'OpenCode Go subscription allows only deepseek-v4.1-flash.',
  'Conflicting records exist for this model in the trusted catalog.',
  'Claude reports that extra usage is enabled; disable it before routing.',
  'Model is excluded by this request.',
  'Model is unavailable in the trusted catalog.',
  'Required image input support is not confirmed.',
  'Required tool support is not confirmed.',
  'Required reasoning support is not confirmed.',
  'This variant disables required reasoning.',
  'Requested variant is not advertised by this model.',
]);
const REASON_SUMMARIES = [
  [/^A context capacity of at least \d+ tokens is not confirmed\.$/, 'Required context capacity is not confirmed.'],
  [/^(provider|model) .* quota is missing, invalid, or past its reset; refresh usage\.$/, 'A quota window needs a fresh reading.'],
  [/^(provider|model) .* quota is exhausted\.$/, 'A quota window is exhausted.'],
  [/^(provider|model) .* quota has .* below the .* reserve\.$/, 'A quota window is below the required reserve.'],
  [/^Observed route cooldown is active until /, 'An observed cooldown is active.'],
  [/^Same-window usage history projects /, 'The estimate uses prior readings from the same quota window.'],
  [/^Benchmark evidence: /, 'Model benchmark data informed the ranking.'],
  [/^Recent observations inform reliability /, 'Observed outcomes informed the ranking.'],
  [/^Routing a routine /, 'For routine work, lower effort, latency, and quota use carry more weight.'],
  [/^Routing a standard /, 'For standard work, the ranking balances quality, latency, and quota use.'],
  [/^Routing a complex /, 'For complex work, quality and reasoning effort carry more weight.'],
  [/^Using catalog list price as a comparison signal/, 'Catalog list price informed the ranking of subscription models.'],
  [/^List price is unreported;/, 'The ranking used a conservative cost estimate because list price was unavailable.'],
];

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPath(value) {
  return typeof value === 'string' && !value.includes('\0') && isAbsolute(value);
}

function xdgPath(variable, fallback) {
  const directory = process.env[variable];
  return join(isPath(directory) ? directory : join(homedir(), fallback), 'tokenwise');
}

function isSnapshot(value) {
  return Array.isArray(value) || (isObject(value) && (
    Array.isArray(value.providers) || (value.schemaVersion === 1 && value.ok === true &&
      value.action === 'usage.read' && isObject(value.data) && Array.isArray(value.data.providers))
  ));
}

function isLoopbackUrl(value) {
  if (typeof value !== 'string' || value !== value.trim()) return false;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && LOOPBACK_HOSTS.has(url.hostname) &&
      url.pathname === '/' && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}

function isPolicy(value) {
  return isObject(value) && (!Object.hasOwn(value, 'subscriptions') ||
    (Array.isArray(value.subscriptions) && value.subscriptions.every(item => SUBSCRIPTIONS.has(item))));
}

const CONFIG_VALIDATORS = new Map([
  ['stateDir', isPath],
  ['policy', isPolicy],
  ['baseUrl', isLoopbackUrl],
  ['snapshot', isSnapshot],
  ['snapshotFile', isPath],
  ['quotaSource', value => value === 'managed'],
  ['enrichment', value => typeof value === 'boolean'],
]);

function usesManagedSource(options) {
  return options.quotaSource === 'managed';
}

function assertQuotaSource(options) {
  if (options.quotaSource !== undefined && options.quotaSource !== 'managed') {
    throw new TypeError('Invalid TokenWise quotaSource option');
  }
  if (usesManagedSource(options) && ['baseUrl', 'snapshot', 'snapshotFile'].some(key => options[key] !== undefined)) {
    throw new TypeError('quotaSource "managed" cannot be combined with baseUrl, snapshot, or snapshotFile');
  }
}

/** Read the explicitly named or XDG user config. Headers are not accepted in
 * JSON; an environment bearer token or cookie requires a configured loopback URL. */
export async function loadOptions() {
  const cookie = process.env.TOKENWISE_COOKIE;
  const clientToken = process.env.TOKENWISE_CLIENT_TOKEN;
  if (cookie && clientToken) throw new TypeError('Set only one of TOKENWISE_COOKIE and TOKENWISE_CLIENT_TOKEN');
  const explicit = process.env.TOKENWISE_CONFIG;
  const path = explicit ?? join(xdgPath('XDG_CONFIG_HOME', '.config'), 'config.json');
  if (!isPath(path)) throw new TypeError('TOKENWISE_CONFIG must be an absolute path');

  let config;
  try {
    config = await readLocalJson(path, { mode: 'owned' });
  } catch (error) {
    if (error.code === 'ENOENT' && explicit === undefined) return {};
    throw new Error('Unable to read the TokenWise user config');
  }
  if (!isObject(config)) throw new TypeError('TokenWise config must be a JSON object');
  for (const [key, value] of Object.entries(config)) {
    const validate = CONFIG_VALIDATORS.get(key);
    if (!validate) throw new TypeError('TokenWise config contains an unsupported option');
    if (!validate(value)) throw new TypeError(`Invalid TokenWise config option: ${key}`);
  }
  if (usesManagedSource(config) && ['baseUrl', 'snapshot', 'snapshotFile'].some(key => Object.hasOwn(config, key))) {
    throw new TypeError('quotaSource "managed" cannot be combined with baseUrl, snapshot, or snapshotFile');
  }
  if (config.enrichment && process.env.TOKENWISE_AA_KEY) config.aaKey = process.env.TOKENWISE_AA_KEY;
  if (config.baseUrl && clientToken) {
    if (!/^[a-z0-9._~+/-]+=*$/i.test(clientToken)) throw new TypeError('Invalid TOKENWISE_CLIENT_TOKEN');
    config.headers = { Authorization: `Bearer ${clientToken}` };
  }
  if (config.baseUrl && cookie) {
    if (/[\u0000-\u001f\u007f]/.test(cookie)) throw new TypeError('Invalid TOKENWISE_COOKIE');
    config.headers = { Cookie: cookie };
  }
  return config;
}

function isIdentifier(value) {
  return typeof value === 'string' && IDENTIFIER.test(value);
}

function isNonNegative(value) {
  return Number.isFinite(value) && value >= 0;
}

function quotaWindows(providerId, windows) {
  if (!isObject(windows)) return {};
  return Object.fromEntries(Object.entries(windows).filter(([key, window]) =>
    !isBillingWindow(providerId, key, window) && isIdentifier(key)
      && isNonNegative(window?.remainingPercent) && window.remainingPercent <= 100,
  ).slice(0, 32).map(([key, { remainingPercent, resetAt, windowSeconds }]) => [key, {
    remainingPercent,
    resetAt: isNonNegative(resetAt) ? resetAt : null,
    windowSeconds: isNonNegative(windowSeconds) ? windowSeconds : null,
  }]));
}

function usageForHistory(provider) {
  const { providerId, fetchedAt, configured, usage } = provider;
  if (provider.ok !== true || !isIdentifier(providerId) || !isNonNegative(fetchedAt) || !isObject(usage)) return null;
  const models = Object.fromEntries(Object.entries(usage.models ?? {}).filter(([id]) =>
    isIdentifier(id) || (providerId === 'claude' && /^[a-z0-9][a-z0-9 ._\-()[\]]{0,159}$/i.test(id)),
  ).slice(0, 128).map(([id, model]) => [id, { windows: quotaWindows(providerId, model?.windows) }]));
  return {
    providerId,
    ok: true,
    configured: configured === true,
    fetchedAt,
    usage: { windows: quotaWindows(providerId, usage.windows), models },
  };
}

function firstReset(provider) {
  const { windows = {}, models = {} } = provider.usage ?? {};
  const groups = [windows, ...Object.values(models).map(model => model.windows ?? {})];
  return groups.flatMap(group => Object.values(group)).reduce((first, window) =>
    isNonNegative(window?.resetAt) ? Math.min(first, window.resetAt) : first, Infinity);
}

function isFresh(provider, now) {
  return provider.ok === true && isNonNegative(provider.fetchedAt) &&
    provider.fetchedAt <= now && now - provider.fetchedAt <= MAX_USAGE_AGE_MS;
}

function isCacheable(records, now) {
  return records.length > 0 && records.every(record => isFresh(record, now) && now < firstReset(record));
}

export function safeReasons(decision) {
  const messages = decision.status === 'route'
    ? decision.reasons ?? []
    : [...(decision.reasons ?? []), ...(decision.rejections ?? []).flatMap(rejection => rejection.reasons)];
  const reasons = messages.flatMap(message => {
    if (typeof message !== 'string') return [];
    if (SAFE_REASONS.has(message)) return [message];
    const summary = REASON_SUMMARIES.find(([pattern]) => pattern.test(message));
    return summary ? [summary[1]] : [];
  });
  return [...new Set(reasons)].slice(0, 12);
}

function finiteFields(fields) {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => isNonNegative(value)));
}

function percentage(value) {
  return isNonNegative(value) && value <= 100 ? value : undefined;
}

function ratioPercent(value) {
  return isNonNegative(value) && value <= 1 ? value * 100 : undefined;
}

// The policy's selected reasons expose quota/scoring values in a human-readable
// format. Extract the numeric evidence without storing labels or benchmark sources.
function selectedFactors(decision, candidate) {
  const messages = (decision.reasons ?? []).filter(message => typeof message === 'string');
  const quota = messages.map(message =>
    /^Lowest current quota is ([\d.e+-]+)% \([^\r\n]*\); required reserve is ([\d.e+-]+)%, reset is ([+\dT:.Z-]+)\.$/i.exec(message),
  ).find(Boolean);
  const forecast = messages.map(message => /^Same-window usage history projects (\d+)% /.exec(message)).find(Boolean);
  const observed = messages.find(message => message.startsWith('Recent observations inform reliability '));
  const observedQuality = observed && /(?:^|, )quality \((\d+)% estimate\)/.exec(observed);
  const observedReliability = observed && /reliability \(smoothed (\d+)%\)/.exec(observed);
  const { price, multiplier, benchmark } = candidate ?? {};
  const hasPrice = isNonNegative(price?.input) && isNonNegative(price?.output);
  const hasBenchmark = typeof benchmark?.source === 'string' && benchmark.source.trim() !== '';
  const codingBenchmark = hasBenchmark ? ratioPercent(benchmark.coding) : undefined;
  const reasoningBenchmark = hasBenchmark ? ratioPercent(benchmark.reasoning) : undefined;
  const effort = effortOf(decision.model?.variant);
  return {
    ...finiteFields({ score: decision.score }),
    ...(COMPLEXITIES.has(decision.task?.complexity) ? { complexity: decision.task.complexity } : {}),
    cost: {
      basis: hasPrice ? 'catalog-list-price' : 'conservative-estimate',
      ...(hasPrice ? { inputUsdPerMillion: price.input, outputUsdPerMillion: price.output } : {}),
      ...finiteFields({ peakMultiplier: multiplier > 0 ? multiplier : undefined }),
    },
    quality: {
      basis: observedQuality ? 'observations' :
        codingBenchmark !== undefined || reasoningBenchmark !== undefined ? 'benchmarks' : 'prior',
      ...finiteFields({
        observedEstimatePercent: percentage(Number(observedQuality?.[1])),
        observedReliabilityPercent: percentage(Number(observedReliability?.[1])),
        codingBenchmarkPercent: codingBenchmark,
        reasoningBenchmarkPercent: reasoningBenchmark,
      }),
    },
    effort: effort === undefined ? { basis: 'neutral' } : { basis: 'advertised-variant', normalizedLevel: effort },
    quota: finiteFields({
      remainingPercent: percentage(Number(quota?.[1])),
      reservePercent: percentage(Number(quota?.[2])),
      resetAt: quota ? Date.parse(quota[3]) : undefined,
      projectedRemainingPercent: percentage(Number(forecast?.[1])),
    }),
  };
}

function redactDecision(decision, models, at) {
  const { status, model, retryAt } = decision;
  const catalogSelection = status === 'route' && models.find(candidate =>
    candidate.provider === model?.providerID && candidate.id === model?.id,
  );
  const explanation = {
    at,
    status,
    // Keep only curated reason text. Policy reasons can embed catalog or usage labels.
    reasons: safeReasons(decision),
  };
  if (!explanation.reasons.length) {
    explanation.reasons = [status === 'route' ? 'Policy selected an eligible model' : 'Policy did not select a model'];
  }
  if (catalogSelection && isIdentifier(model.providerID) && isIdentifier(model.id)) {
    explanation.model = { providerID: model.providerID, id: model.id };
    if (isIdentifier(model.variant) && catalogSelection.variants?.includes(model.variant)) {
      explanation.model.variant = model.variant;
    }
    explanation.factors = selectedFactors(decision, catalogSelection);
  }
  if (status === 'blocked' && isNonNegative(retryAt)) explanation.retryAt = retryAt;
  return explanation;
}

function sessionKey(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 1024) {
    throw new TypeError('sessionID must be a non-empty string of at most 1024 characters');
  }
  return value;
}

/**
 * Route with a normalized catalog and optional quota source. snapshotFile is
 * reloaded on each acquisition, and enrichment is explicitly opt-in. The
 * injected readUsage, enrich and decide functions use the production signatures.
 * The policy recommendation is returned as-is; call observe after dispatch and
 * explain(sessionID) for the latest saved, sanitized decision (or null).
 */
export function createRouter(options = {}) {
  assertQuotaSource(options);
  const now = options.now ?? Date.now;
  const stateDir = resolve(options.stateDir ?? xdgPath('XDG_STATE_HOME', '.local/state'));
  const state = createState(stateDir);
  // Fresh successful readings are reused for a bounded time (at most
  // USAGE_REUSE_MAX_MS) and never past their earliest reset or the freshness
  // cap. Failed, stale and snapshot-file readings are never reused.
  let cachedUsage;
  const cachedProviders = new Map();
  const pendingUsage = new Map();
  // Each read speaks for the providers it covers (one for a targeted read,
  // all for a full read). The newest completed read wins in both directions:
  // a newer failure or omission removes older cached readings, and a slower
  // older read can neither repopulate the cache nor override newer results.
  let readSequence = 0;
  let newestRead = 0;
  const latestReading = new Map();

  function reconcile(sequence, records, only, completedAt) {
    const result = new Map(records.filter(record => isObject(record)).map(record => [record.providerId, record]));
    const newest = sequence > newestRead;
    newestRead = Math.max(newestRead, sequence);
    for (const providerId of only ? [only] : USAGE_PROVIDERS.values()) {
      const latest = latestReading.get(providerId);
      if (latest && latest.sequence > sequence) {
        if (latest.record) result.set(providerId, latest.record);
        else result.delete(providerId);
        continue;
      }
      const record = result.get(providerId);
      latestReading.set(providerId, { sequence, record });
      if (record && isCacheable([record], completedAt)) cachedProviders.set(providerId, { records: [record], completedAt });
      else cachedProviders.delete(providerId);
    }
    const reconciled = [...result.values()];
    if (only) cachedUsage = undefined;
    else if (newest) cachedUsage = isCacheable(reconciled, completedAt) ? { records: reconciled, completedAt } : undefined;
    return reconciled;
  }

  async function acquireUsage(startedAt, only) {
    const managed = usesManagedSource(options);
    if (!managed && !options.readUsage && options.snapshot === undefined && !options.snapshotFile && !options.baseUrl) return [];
    const sequence = ++readSequence;
    let records = [];
    if (managed) {
      try {
        const readUsage = options.readManagedUsage ?? readManagedUsage;
        const read = await readUsage({
          env: options.env ?? process.env,
          fetchImpl: options.fetchImpl ?? globalThis.fetch,
          now,
          ...(only ? { only: [only] } : {}),
        });
        if (Array.isArray(read)) records = read;
      } catch {
        records = [];
      }
      return reconcile(sequence, records, only, now());
    }
    const { baseUrl, headers, snapshotFile } = options;
    try {
      const snapshot = snapshotFile
        ? await readLocalJson(snapshotFile, { limit: MAX_SNAPSHOT_BYTES })
        : options.snapshot;
      if (snapshot === undefined || isSnapshot(snapshot)) {
        const readUsage = options.readUsage ?? readProviderUsage;
        // The live reader checks source timestamps after the network round trip.
        const clock = options.readUsage || snapshot !== undefined ? startedAt : now;
        const read = await readUsage({ baseUrl, headers, snapshot, now: clock, ...(only ? { only: [only] } : {}) });
        if (Array.isArray(read)) records = read;
      }
    } catch {
      records = [];
    }
    // Snapshot files are reread on every acquisition and never cached.
    return snapshotFile ? records : reconcile(sequence, records, only, now());
  }

  function reusable(entry, at, reuseMs) {
    return Boolean(entry) && at >= entry.completedAt && at - entry.completedAt < reuseMs && isCacheable(entry.records, at);
  }

  // `only` names the single usage provider an exact override needs.
  function getUsage(at, only, reuseMs = USAGE_CACHE_MS) {
    const reuse = Math.min(Math.max(0, Number.isFinite(reuseMs) ? reuseMs : USAGE_CACHE_MS), USAGE_REUSE_MAX_MS);
    const cached = only ? cachedProviders.get(only) : cachedUsage;
    if (reusable(cached, at, reuse)) return Promise.resolve(cached.records);
    const pendingKey = only ?? '*';
    if (!pendingUsage.has(pendingKey)) {
      pendingUsage.set(pendingKey, acquireUsage(at, only).finally(() => pendingUsage.delete(pendingKey)));
    }
    return pendingUsage.get(pendingKey);
  }

  async function getModels(models, at) {
    if (options.enrichment !== true) return models;
    try {
      const enrich = options.enrich ?? enrichCatalog;
      return await enrich(models, { cacheDir: await state.cacheDirectory(), now: at, aaKey: options.aaKey });
    } catch {
      return models;
    }
  }

  return {
    async route({
      prompt = '', models = [], task = {}, override, exclude = [], providerCooldowns, sessionID, checkOnly = false, usageReuseMs,
    } = {}) {
      const key = sessionID === undefined ? undefined : sessionKey(sessionID);
      const startedAt = now();
      const only = isObject(override) ? USAGE_PROVIDERS.get(override.providerID) : undefined;
      const [records, enriched, history, observations] = await Promise.all([
        getUsage(startedAt, only, usageReuseMs),
        getModels(models, startedAt),
        state.history(),
        state.observations(),
      ]);
      const decide = options.decide ?? decideRoute;
      const at = now();
      const latest = new Map();
      for (const { providerId, fetchedAt } of history) {
        latest.set(providerId, Math.max(latest.get(providerId) ?? 0, fetchedAt));
      }
      const providers = records.map(record => record.ok !== true ||
        (isFresh(record, at) && record.fetchedAt >= (latest.get(record.providerId) ?? 0))
        ? record
        : { ...record, ok: false, usage: { windows: {} } });
      const timestamps = new Map(providers.map(record => [record.providerId, record.fetchedAt]));
      const priorHistory = history.filter(record =>
        record.fetchedAt <= at && record.fetchedAt < (timestamps.get(record.providerId) ?? Infinity),
      );
      const decision = decide({
        prompt, models: enriched, task, override, exclude, providers, history: priorHistory,
        observations, policy: options.policy ?? {}, now: at,
        ...(providerCooldowns ? { providerCooldowns } : {}),
      });

      const samples = providers.map(usageForHistory).filter(Boolean);
      await Promise.all([
        ...samples.map(sample => state.addHistory(sample)),
        key === undefined || (checkOnly && decision.status === 'route')
          ? undefined : state.saveExplanation(key, redactDecision(decision, enriched, at)),
      ]);
      return decision;
    },

    async observe({ providerID, id, variant, at = now(), ok, latencyMs, quality, cooldownUntil, kind } = {}) {
      if (!isIdentifier(providerID) || !isIdentifier(id) || typeof ok !== 'boolean' || !isNonNegative(at)) {
        throw new TypeError('Observation requires a providerID, model id, timestamp, and boolean ok');
      }
      const observation = { providerID, id, at, ok };
      if (isIdentifier(variant)) observation.variant = variant;
      if (isNonNegative(latencyMs)) observation.latencyMs = latencyMs;
      if (isNonNegative(quality) && quality <= 1) observation.quality = quality;
      if (isNonNegative(cooldownUntil)) observation.cooldownUntil = cooldownUntil;
      if (isIdentifier(kind)) observation.kind = kind;
      await state.addObservation(observation);
    },

    async explain(sessionID) {
      return state.explain(sessionKey(sessionID));
    },
  };
}
