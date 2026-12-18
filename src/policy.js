import { clamp, effortOf, inferTask, scoreRoute, supportsReasoning } from './scoring.js';
import { isBillingWindow, MAX_USAGE_AGE_MS } from './usage.js';

const usageProvider = new Map([
  ['openai', 'codex'],
  ['claude-agent', 'claude'],
  ['opencode-go', 'opencode-go'],
]);

const minute = 60_000;
const day = 24 * 60 * minute;
const dateLimit = 8.64e15;

// subscriptions is mandatory and lists user-confirmed catalog provider IDs.
// Window/observation ages and the burn horizon are in milliseconds. The
// history age limits burn estimates, not knowledge of a still-active window.
// reservePercent is the universal floor. A lead/final review can spend below
// the routine/child or complex floors, down to its own leadReservePercent.
// The unknown price is a score prior in USD per million tokens, never billing.
// maxAlternatives limits eligible alternatives (one per model), not rejections.
const policyDefaults = {
  maxUsageAgeMs: MAX_USAGE_AGE_MS,
  reservePercent: 5,
  routineReservePercent: 20,
  complexReservePercent: 15,
  leadReservePercent: 5,
  historyMaxAgeMs: 7 * day,
  observationMaxAgeMs: 7 * day,
  burnHorizonMs: 60 * minute,
  unknownPriceUsdPerMillion: 12,
  maxAlternatives: 3,
};

const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const list = (value) => Array.isArray(value) ? value : [];
const identifier = (value) => typeof value === 'string' && value.length > 0 && !/[/\s]/.test(value);
const variantName = (value) => typeof value === 'string' && value.length > 0 && value === value.trim();
const timestamp = (value) => Number.isFinite(value) && value >= 0 && value <= dateLimit;
const routeKey = ({ providerID, id }) => `${providerID}/${id}`;
const reason = (message, retryAt) => ({ message, retryAt });

function optionsFor(policy) {
  const options = {};
  for (const [key, fallback] of Object.entries(policyDefaults)) {
    const value = policy[key];
    options[key] = Number.isFinite(value) && value >= 0 ? value : fallback;
  }
  for (const key of ['reservePercent', 'routineReservePercent', 'complexReservePercent', 'leadReservePercent']) {
    options[key] = clamp(options[key], 0, 100);
  }
  // The usage reader enforces a hard 5-minute cap; a policy can only tighten it.
  options.maxUsageAgeMs = Math.min(options.maxUsageAgeMs, MAX_USAGE_AGE_MS);
  // An unknown price must never be treated as free, even under a custom policy.
  if (options.unknownPriceUsdPerMillion === 0) options.unknownPriceUsdPerMillion = policyDefaults.unknownPriceUsdPerMillion;
  return options;
}

function quotaWindows(providerId, windows, scope, result) {
  for (const [key, window] of Object.entries(windows ?? {})) {
    if (!isBillingWindow(providerId, key, window)) result.set(`${scope} ${key}`, window);
  }
}

function claudeQuotaName(value) {
  return typeof value === 'string' ? value.toLowerCase().trim()
    .replace(/\s*(?:\[1m\]|\(1m(?: context)?\))$/, '')
    .replace(/^claude[\s-]+/, '').replace(/[^a-z0-9]+/g, '-') : '';
}

function matchesModelWindow(providerId, key, model) {
  if (key === model.id) return true;
  // OpenChamber's Claude adapter keys weekly_scoped limits by display_name,
  // while Claude Code supplies independent aliases as model IDs.
  if (providerId !== 'claude') return false;
  const scoped = claudeQuotaName(key);
  if (!scoped) return false;
  return [model.name, model.id].map(claudeQuotaName).some(name =>
    name === scoped || (/^(?:opus|sonnet|haiku|fable)$/.test(scoped) && name.startsWith(`${scoped}-`)));
}

function ambiguousClaudeScope(key, model) {
  const identity = claudeQuotaName(model.name) || claudeQuotaName(model.id);
  const familyAndVersion = /^(opus|sonnet|haiku|fable)(?:-(\d+-\d+))?(?:-|$)/;
  const scope = familyAndVersion.exec(claudeQuotaName(key));
  const candidate = familyAndVersion.exec(identity);
  // An alias (such as `default`) or an unrecognized scope name cannot be shown
  // to be unrelated, so the scoped limit may apply and the route fails closed.
  if (!scope || !candidate) return true;
  if (scope[1] !== candidate[1]) return false;
  return !scope[2] || !candidate[2] || scope[2] === candidate[2];
}

function extractWindows(providerId, usage, model) {
  if (!record(usage) || !record(usage.windows) || (usage.models !== undefined && !record(usage.models))) return null;
  const result = new Map();
  quotaWindows(providerId, usage.windows, 'provider', result);
  for (const [key, scope] of Object.entries(usage.models ?? {})) {
    if (!matchesModelWindow(providerId, key, model)) {
      if (providerId === 'claude' && ambiguousClaudeScope(key, model)) return null;
      continue;
    }
    if (!record(scope?.windows)) return null;
    quotaWindows(providerId, scope.windows, key === model.id ? 'model' : `model ${key}`, result);
  }
  return result;
}

function usableWindow(window) {
  return record(window) && Number.isFinite(window.remainingPercent) && window.remainingPercent >= 0
    && window.remainingPercent <= 100 && timestamp(window.resetAt)
    && (window.windowSeconds == null || (Number.isFinite(window.windowSeconds) && window.windowSeconds > 0));
}

function previousWindows(history, providerId, model, current, options) {
  const previous = new Map();
  for (const sample of history) {
    if (sample?.providerId !== providerId || sample.ok !== true || sample.configured !== true || !timestamp(sample.fetchedAt)) continue;
    const age = current.fetchedAt - sample.fetchedAt;
    if (age <= 0) continue;
    const windows = extractWindows(providerId, sample.usage, model);
    if (windows === null) continue;
    for (const [label, window] of windows) {
      if (!usableWindow(window) || sample.fetchedAt >= window.resetAt) continue;
      if (!previous.has(label)) previous.set(label, { last: null, samples: [] });
      const entry = previous.get(label);
      if (!entry.last || sample.fetchedAt > entry.last.fetchedAt
        || (sample.fetchedAt === entry.last.fetchedAt && window.resetAt > entry.last.window.resetAt)) {
        entry.last = { window, fetchedAt: sample.fetchedAt };
      }
      if (age <= options.historyMaxAgeMs) entry.samples.push({ window, fetchedAt: sample.fetchedAt });
    }
  }
  return previous;
}

function windowPressure(window, samples, snapshotAt, now, options) {
  let last;
  for (const sample of samples) {
    if (snapshotAt - sample.fetchedAt < minute || sample.window.resetAt !== window.resetAt) continue;
    const previousDuration = sample.window.windowSeconds;
    if (previousDuration != null && window.windowSeconds != null && previousDuration !== window.windowSeconds) continue;
    if (!last || sample.fetchedAt > last.fetchedAt) last = sample;
  }
  const burn = last
    ? Math.max(0, (last.window.remainingPercent - window.remainingPercent) / (snapshotAt - last.fetchedAt))
    : 0;
  const timeToReset = window.resetAt - now;
  const forecast = Math.min(window.resetAt - snapshotAt, now - snapshotAt + options.burnHorizonMs);
  const projectedRemaining = Math.max(0, window.remainingPercent - burn * forecast);
  // The reset is authoritative for forecast and retry. Without a duration,
  // grant no scoring bonus for being near the end of the window.
  const timeRemaining = window.windowSeconds == null ? 1 : clamp(timeToReset / (window.windowSeconds * 1_000));
  const health = clamp((0.65 * window.remainingPercent + 0.35 * projectedRemaining) / 100
    - 0.10 * timeRemaining * (1 - window.remainingPercent / 100));
  return { burn, projectedRemaining, health };
}

function latestUsage(providers, providerId) {
  let current;
  for (const snapshot of providers) {
    if (snapshot?.providerId !== providerId) continue;
    if (!timestamp(snapshot.fetchedAt)) return snapshot;
    if (!current || snapshot.fetchedAt > current.fetchedAt) {
      current = snapshot;
    } else if (snapshot.fetchedAt === current.fetchedAt) {
      // The normalized source has one record per provider. Two equally new
      // records have no defined precedence; either may hide a tighter window.
      current = { ...current, ok: false };
    }
  }
  return current;
}

function requiredReserve(task, options) {
  let taskFloor = 0;
  if (task.role === 'lead' || task.finalReview) {
    taskFloor = options.leadReservePercent;
  } else if (task.complexity === 'routine' || task.role === 'child') {
    taskFloor = options.routineReservePercent;
  } else if (task.complexity === 'complex') {
    taskFloor = options.complexReservePercent;
  }
  return Math.max(options.reservePercent, taskFloor);
}

function quotaFor(model, current, history, task, options, now) {
  if (!current || current.configured !== true) return { failures: [reason('Subscription usage is unavailable or unconfigured.')] };
  if (current.ok !== true) return { failures: [reason('The latest subscription usage read failed; refresh usage.')] };
  if (!timestamp(current.fetchedAt) || current.fetchedAt > now || now - current.fetchedAt > options.maxUsageAgeMs) {
    return { failures: [reason('Subscription usage is stale or has an invalid timestamp; refresh usage.')] };
  }

  if (current.providerId === 'claude' && Object.hasOwn(current.usage?.windows ?? {}, 'extra_usage')) {
    return { failures: [reason('Claude reports that extra usage is enabled; disable it before routing.')] };
  }
  const windows = extractWindows(current.providerId, current.usage, model);
  if (windows === null) return { failures: [reason('Subscription quota windows are unknown; refresh usage.')] };
  const previous = previousWindows(history, current.providerId, model, current, options);
  const labels = new Set(windows.keys());
  for (const [label, { last }] of previous) {
    if (last.window.resetAt > now) labels.add(label);
  }
  if (labels.size === 0) return { failures: [reason('No subscription quota windows were reported; credit balances do not qualify.')] };

  const reserve = requiredReserve(task, options);
  const failures = [];
  let lowest;
  let tightest;

  for (const label of labels) {
    const window = windows.get(label);
    if (!usableWindow(window) || window.resetAt <= now) {
      failures.push(reason(`${label} quota is missing, invalid, or past its reset; refresh usage.`));
      continue;
    }
    if (window.remainingPercent === 0) {
      failures.push(reason(`${label} quota is exhausted.`, window.resetAt));
      continue;
    }
    if (window.remainingPercent < reserve) {
      failures.push(reason(`${label} quota has ${window.remainingPercent}% left, below the ${reserve}% reserve.`, window.resetAt));
      continue;
    }
    if (!lowest || window.remainingPercent < lowest.remainingPercent) lowest = { ...window, label };
    const pressure = windowPressure(window, previous.get(label)?.samples ?? [], current.fetchedAt, now, options);
    if (!tightest || pressure.health < tightest.health) tightest = { ...pressure, label };
  }

  return failures.length ? { failures } : {
    reserve,
    lowest,
    health: tightest.health,
    burn: tightest.burn,
    projectedRemaining: tightest.projectedRemaining,
    projectedLabel: tightest.label,
  };
}

function modelFailures(model, ref, task, subscriptions, excluded, variants, reasoningCapable, now) {
  const failures = [];
  if (!subscriptions.includes(ref.providerID)) failures.push(reason('No user-confirmed subscription for this catalog provider.'));
  if (ref.providerID === 'opencode-go' && ref.id !== 'deepseek-v4.1-flash') {
    failures.push(reason('OpenCode Go subscription allows only deepseek-v4.1-flash.'));
  }
  if (model.paid === true || model.subscriptionIncluded === false) failures.push(reason('The catalog marks this as a paid route.'));
  if (excluded.has(routeKey(ref))) failures.push(reason('Model is excluded by this request.'));
  if (model.available !== true || (timestamp(model.released) && model.released > now)) {
    failures.push(reason('Model is unavailable in the trusted catalog.'));
  }
  if (task.image && model.image !== true) failures.push(reason('Required image input support is not confirmed.'));
  if (task.tools && model.tools !== true) failures.push(reason('Required tool support is not confirmed.'));
  if (task.context && (!Number.isFinite(model.context) || model.context < task.context)) {
    failures.push(reason(`A context capacity of at least ${task.context} tokens is not confirmed.`));
  }
  if (task.reasoning && !reasoningCapable) failures.push(reason('Required reasoning support is not confirmed.'));
  if (ref.variant !== undefined && ref.variant !== 'default' && !variants.includes(ref.variant)) {
    failures.push(reason('Requested variant is not advertised by this model.'));
  }
  return failures;
}

function rejection(model, failures) {
  const result = { model, reasons: failures.map(({ message }) => message) };
  // A single route can recover only after all of its timed blockers clear.
  if (failures.every(({ retryAt }) => Number.isFinite(retryAt))) {
    result.retryAt = Math.max(...failures.map(({ retryAt }) => retryAt));
  }
  return result;
}

function activeCooldown(observations, variant, now) {
  let until;
  for (const observation of observations) {
    if (observation.variant != null && observation.variant !== variant) continue;
    if (!timestamp(observation.at) || observation.at > now || !timestamp(observation.cooldownUntil)) continue;
    if (observation.cooldownUntil > (until ?? now)) until = observation.cooldownUntil;
  }
  return until;
}

function compareRoutes(left, right, task) {
  if (left.score !== right.score) return right.score - left.score;
  if (task.complexity === 'complex' && left.released !== right.released) return right.released - left.released;
  const leftKey = `${routeKey(left.model)}:${left.model.variant ?? ''}`;
  const rightKey = `${routeKey(right.model)}:${right.model.variant ?? ''}`;
  if (leftKey === rightKey) return 0;
  return leftKey < rightKey ? -1 : 1;
}

function block(message, task, rejections = []) {
  const result = { status: 'blocked', task, reasons: [message], rejections };
  for (const { model, reasons } of rejections) {
    const label = model.variant === undefined ? routeKey(model) : `${routeKey(model)} (${model.variant})`;
    result.reasons.push(`${label}: ${reasons.join(' ')}`);
  }
  const retryTimes = rejections.map(({ retryAt }) => retryAt).filter(Number.isFinite);
  // Among candidates that can recover on a timer, report the earliest.
  if (retryTimes.length) result.retryAt = Math.min(...retryTimes);
  return result;
}

/**
 * Selects an eligible catalog route without I/O or modifying inputs. `history`
 * is quota history; a failed current read never falls back to history.
 * The caller must refresh usage at or after retryAt before trying again.
 */
export function decide({
  prompt = '',
  task = {},
  models = [],
  providers = [],
  history = [],
  observations = [],
  policy = {},
  override,
  exclude = [],
  providerCooldowns = {},
  now = Date.now(),
} = {}) {
  const requirements = inferTask(prompt, task ?? {});
  const subscriptions = policy?.subscriptions;
  if (!Array.isArray(subscriptions) || subscriptions.length === 0
    || !Array.from(subscriptions).every((id) => usageProvider.has(id))) {
    return block('Confirm subscription provider IDs in policy.subscriptions before routing.', requirements);
  }
  if (!timestamp(now)) return block('Decision time is invalid.', requirements);
  if (override != null && (!record(override) || !identifier(override.providerID) || !identifier(override.id)
    || (override.variant !== undefined && !variantName(override.variant)))) {
    return block('Override must name an exact catalog provider/model and optional variant.', requirements);
  }

  const options = optionsFor(policy);
  const excluded = new Set(list(exclude));
  const catalog = new Map();
  const duplicates = new Set();
  for (const model of list(models)) {
    if (!identifier(model?.provider) || !identifier(model.id)) continue;
    const key = routeKey({ providerID: model.provider, id: model.id });
    if (catalog.has(key)) duplicates.add(key);
    else catalog.set(key, model);
  }
  if (override != null && !catalog.has(routeKey(override))) {
    return block('Override model was not found in the trusted catalog.', requirements);
  }

  const currentUsage = new Map(subscriptions.map((id) => [id, latestUsage(list(providers), usageProvider.get(id))]));
  const rejections = [];
  const routes = [];
  for (const [key, model] of catalog) {
    if (override != null && key !== routeKey(override)) continue;
    const ref = { providerID: model.provider, id: model.id };
    if (override?.variant !== undefined) ref.variant = override.variant;
    const variants = [...new Set(list(model.variants).filter(variant => variantName(variant) && variant !== 'default'))];
    const reasoningCapable = supportsReasoning(model, variants);
    const failures = modelFailures(model, ref, requirements, subscriptions, excluded, variants, reasoningCapable, now);
    if (duplicates.has(key)) failures.push(reason('Conflicting records exist for this model in the trusted catalog.'));
    if (failures.length) {
      rejections.push(rejection(ref, failures));
      continue;
    }

    const quota = quotaFor(model, currentUsage.get(model.provider), list(history), requirements, options, now);
    const related = list(observations).filter((entry) => entry?.providerID === model.provider && entry.id === model.id);
    const baseId = model.id.replace(/-(?:ultra-?)?fast$/i, '');
    const speedAlias = baseId !== model.id && catalog.has(routeKey({ ...ref, id: baseId }));
    // Unknown or unnamed variants never become an invented route. With no
    // advertised variants the caller uses the provider's default behavior.
    const efforts = ref.variant === 'default' ? [undefined]
      : ref.variant !== undefined ? [ref.variant] : variants.length ? variants : [undefined];
    for (const variant of efforts) {
      const candidate = variant === undefined ? { providerID: ref.providerID, id: ref.id } : { ...ref, variant };
      const blockers = [...(quota.failures ?? [])];
      if (requirements.reasoning && effortOf(variant) === 0) {
        blockers.push(reason('This variant disables required reasoning.'));
      }
      const providerCooldown = providerCooldowns?.[model.provider];
      const cooldownUntil = Math.max(activeCooldown(related, variant, now) ?? 0,
        timestamp(providerCooldown) ? providerCooldown : 0);
      if (cooldownUntil > now) {
        blockers.push(reason(`Observed route cooldown is active until ${new Date(cooldownUntil).toISOString()}.`, cooldownUntil));
      }
      if (blockers.length) {
        rejections.push(rejection(candidate, blockers));
        continue;
      }
      const scored = scoreRoute(model, variant, requirements, quota, related, options, now, { reasoningCapable, speedAlias });
      if (override != null) scored.reasons.unshift('Selected the explicit override after checking subscription, capabilities, and quota.');
      routes.push({ model: candidate, ...scored, released: timestamp(model.released) ? model.released : 0 });
    }
  }
  if (routes.length === 0) return block('No eligible subscription route is available.', requirements, rejections);

  routes.sort((left, right) => compareRoutes(left, right, requirements));
  const [chosen] = routes;
  const seen = new Set([routeKey(chosen.model)]);
  const alternatives = [];
  for (const { model, score, reasons } of routes.slice(1)) {
    if (alternatives.length >= Math.floor(options.maxAlternatives)) break;
    const key = routeKey(model);
    if (seen.has(key)) continue;
    seen.add(key);
    alternatives.push({ model, score, reasons });
  }
  return {
    status: 'route',
    model: chosen.model,
    task: requirements,
    score: chosen.score,
    reasons: chosen.reasons,
    alternatives,
    rejections,
  };
}
