const PROVIDER_IDS = Object.freeze(['codex', 'claude', 'opencode-go']);
const PROVIDER_ID_SET = new Set(PROVIDER_IDS);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const REQUEST_TIMEOUT_MS = 5_000;

/**
 * Maximum age of a reading (live or snapshot) before it is treated as stale.
 */
export const MAX_USAGE_AGE_MS = 5 * 60_000;

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const finiteNumber = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

function clockNow(now) {
  try {
    const value = typeof now === 'function' ? now() : now;
    return finiteNumber(value) ?? Date.now();
  }
  catch {
    return Date.now();
  }
}

function requestHeaders(headers) {
  const result = {};
  if (headers !== undefined && headers !== null) {
    let entries;
    if (Array.isArray(headers)) entries = headers;
    else if (typeof headers.entries === 'function') entries = [...headers.entries()];
    else if (isRecord(headers)) entries = Object.entries(headers);
    else throw new TypeError('headers must be an object, Headers instance, or entry pairs');
    for (const entry of entries) {
      if (!Array.isArray(entry) || entry.length < 2) {
        throw new TypeError('headers entries must be [name, value] pairs');
      }
      const name = String(entry[0]);
      if (!Object.keys(result).some((key) => key.toLowerCase() === name.toLowerCase())) {
        result[name] = String(entry[1]);
      }
    }
  }
  if (!Object.keys(result).some((key) => key.toLowerCase() === 'accept')) {
    result.accept = 'application/json';
  }
  return result;
}

function loopbackBaseUrl(baseUrl) {
  if (typeof baseUrl !== 'string' || baseUrl.trim() === '') {
    throw new TypeError('baseUrl is required');
  }
  let url;
  try {
    url = new URL(baseUrl.trim());
  }
  catch {
    throw new TypeError('baseUrl must be a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new RangeError('baseUrl must use http or https');
  }
  if (url.username !== '' || url.password !== '') {
    throw new RangeError('baseUrl must not contain credentials');
  }
  if (!LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) {
    throw new RangeError('baseUrl must point to a loopback OpenChamber host');
  }
  if (url.search !== '' || url.hash !== '' || (url.pathname !== '/' && url.pathname !== '')) {
    throw new RangeError('baseUrl must be an origin without a path, query, or fragment');
  }
  return url;
}

async function fetchJson(url, headers, fetchImpl) {
  try {
    const options = { method: 'GET', headers, redirect: 'manual' };
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      options.signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    }
    const response = await fetchImpl(url.toString(), options);
    if (!response || typeof response !== 'object') return null;
    const status = finiteNumber(response.status);
    if (response.type === 'opaqueredirect' || response.ok !== true) return null;
    if (status !== null && (status < 200 || status >= 300)) return null;
    if (typeof response.text === 'function') {
      const text = await response.text();
      if (typeof text !== 'string' || text.trim() === '') return null;
      const parsed = JSON.parse(text);
      return isRecord(parsed) || Array.isArray(parsed) ? parsed : null;
    }
    if (typeof response.json === 'function') {
      const parsed = await response.json();
      return isRecord(parsed) || Array.isArray(parsed) ? parsed : null;
    }
  }
  catch {
    return null;
  }
  return null;
}

function validPercent(value) {
  const number = finiteNumber(value);
  return number !== null && number >= 0 && number <= 100 ? number : null;
}

export function isBillingWindow(providerId, key, window) {
  const billing = /billing|credit|balance|overage|extra.?usage|pay.?as.?you.?go/i;
  // OpenChamber calls a Codex USD spend-control window "usage".
  return (providerId === 'codex' && key === 'usage') || billing.test(key)
    || (typeof window?.kind === 'string' && billing.test(window.kind));
}

function normalizeWindow(providerId, key, raw) {
  if (!isRecord(raw)) return null;
  const has = (name) => Object.prototype.hasOwnProperty.call(raw, name);
  if (!['remainingPercent', 'usedPercent', 'resetAt', 'windowSeconds'].some(has)) return null;

  let remainingPercent = null;
  let usedPercent = null;
  if (has('remainingPercent') && raw.remainingPercent !== null && raw.remainingPercent !== undefined) {
    remainingPercent = validPercent(raw.remainingPercent);
    if (remainingPercent === null) return null;
  }
  if (has('usedPercent') && raw.usedPercent !== null && raw.usedPercent !== undefined) {
    usedPercent = validPercent(raw.usedPercent);
    if (usedPercent === null) return null;
  }
  if (remainingPercent === null && usedPercent !== null) remainingPercent = 100 - usedPercent;
  if (remainingPercent === null && !isBillingWindow(providerId, key, raw)) return null;
  if (remainingPercent !== null && usedPercent !== null) {
    remainingPercent = Math.min(remainingPercent, 100 - usedPercent);
  }

  let resetAt = null;
  if (has('resetAt') && raw.resetAt !== null && raw.resetAt !== undefined && raw.resetAt !== 0) {
    resetAt = finiteNumber(raw.resetAt);
    if (resetAt === null || resetAt <= 0) return null;
  }
  let windowSeconds = null;
  if (has('windowSeconds') && raw.windowSeconds !== null && raw.windowSeconds !== undefined) {
    windowSeconds = finiteNumber(raw.windowSeconds);
    if (windowSeconds === null || windowSeconds < 0) return null;
  }
  // Keep the billing classification even when only the source kind identified it.
  return { remainingPercent, resetAt, windowSeconds,
    ...(isBillingWindow(providerId, key, raw) && !isBillingWindow(providerId, key) ? { kind: 'billing' } : {}) };
}

function normalizeWindows(providerId, raw, allowEmpty = false) {
  if (!isRecord(raw)) return null;
  const entries = [];
  for (const [key, value] of Object.entries(raw)) {
    if (key === '') return null;
    const window = normalizeWindow(providerId, key, value);
    if (window === null) return null;
    entries.push([key, window]);
  }
  if (!allowEmpty && entries.length === 0) return null;
  return Object.fromEntries(entries);
}

function normalizeUsage(providerId, raw) {
  if (!isRecord(raw)) return null;
  // Provider-wide windows may be explicitly empty for a model-only quota.
  const windows = normalizeWindows(providerId, raw.windows, true);
  if (windows === null) return null;
  let models = null;
  if (raw.models !== undefined) {
    if (!isRecord(raw.models)) return null;
    const entries = [];
    for (const [modelId, entry] of Object.entries(raw.models)) {
      if (modelId === '' || !isRecord(entry)) return null;
      const modelWindows = normalizeWindows(providerId, entry.windows);
      if (modelWindows === null) return null;
      entries.push([modelId, { windows: modelWindows }]);
    }
    if (entries.length > 0) models = Object.fromEntries(entries);
  }
  if (Object.keys(windows).length === 0 && models === null) return null;
  const usage = { windows };
  if (models !== null) usage.models = models;
  return usage;
}

function isFresh(fetchedAt, nowMs) {
  return fetchedAt !== null && fetchedAt > 0 && fetchedAt <= nowMs && nowMs - fetchedAt <= MAX_USAGE_AGE_MS;
}

function sampleTimestamp(raw, providerId, fetchedAt) {
  if (fetchedAt === null || providerId !== 'claude') return fetchedAt;
  // OpenChamber 2.10.2 gives Claude's cached quota a new fetchedAt during
  // provider cooldown but reuses the countdown calculated with the sample.
  const groups = [raw.usage?.windows, ...Object.values(raw.usage?.models ?? {}).map(model => model?.windows)];
  return groups.flatMap(windows => Object.values(windows ?? {})).reduce((earliest, window) => {
    const resetAt = finiteNumber(window?.resetAt);
    const countdown = window?.resetAfterSeconds;
    return resetAt === null || !Number.isSafeInteger(countdown) || countdown < 0
      ? earliest : Math.min(earliest, resetAt - countdown * 1_000);
  }, fetchedAt);
}

function normalizeRecord(raw, nowMs, expectedProviderId) {
  if (!isRecord(raw)) return null;
  const providerId = raw.providerId === undefined ? expectedProviderId : raw.providerId;
  if (typeof providerId !== 'string' || !PROVIDER_ID_SET.has(providerId)) return null;
  if (expectedProviderId !== undefined && providerId !== expectedProviderId) return null;

  const configured = raw.configured === true;
  const rawFetchedAt = finiteNumber(raw.fetchedAt);
  const validFetchedAt = rawFetchedAt !== null && rawFetchedAt > 0
    ? (rawFetchedAt <= nowMs ? sampleTimestamp(raw, providerId, rawFetchedAt) : rawFetchedAt) : null;
  const fetchedAt = validFetchedAt ?? nowMs;
  const mismatchedAccount = (providerId === 'codex' && raw.accountSource === 'codex-cli')
    || (providerId === 'claude' && (raw.accountSource === 'claude-env'
      || (/^[a-f0-9]{16}$/.test(raw.selection ?? '') && raw.accountSource !== 'claude-code')));
  let ok = raw.ok === true && configured && !mismatchedAccount;
  let usage = null;
  if (ok) {
    if (!isFresh(validFetchedAt, nowMs)) ok = false;
    else {
      usage = normalizeUsage(providerId, raw.usage);
      if (usage === null) ok = false;
    }
  }
  return { providerId, ok, configured, fetchedAt, usage };
}

function failureRecord(providerId, configured, fetchedAt) {
  return { providerId, ok: false, configured, fetchedAt, usage: null };
}

function snapshotProviders(snapshot) {
  if (typeof snapshot === 'string') {
    throw new TypeError('snapshot must be in-memory JSON, not a filename');
  }
  if (Array.isArray(snapshot)) return snapshot;
  const envelopeLike = isRecord(snapshot) && (
    snapshot.action === 'usage.read'
    || 'schemaVersion' in snapshot
    || ('data' in snapshot && ('ok' in snapshot || (isRecord(snapshot.data) && 'providers' in snapshot.data)))
  );
  if (envelopeLike) {
    if (snapshot.ok !== true) throw new Error('usage.read snapshot is not ok');
    if (snapshot.schemaVersion !== 1 || snapshot.action !== 'usage.read') {
      throw new TypeError('snapshot must be a usage.read v1 response');
    }
    if (!isRecord(snapshot.data) || !Array.isArray(snapshot.data.providers)) {
      throw new TypeError('usage.read snapshot data must contain a providers array');
    }
    return snapshot.data.providers;
  }
  if (isRecord(snapshot) && Array.isArray(snapshot.providers)) {
    if (snapshot.ok === false) throw new Error('usage.read snapshot is not ok');
    return snapshot.providers;
  }
  throw new TypeError('snapshot must be a usage.read response or an array of provider records');
}

function readSnapshot(snapshot, nowMs) {
  const records = snapshotProviders(snapshot);
  const byId = new Map();
  for (const record of records) {
    if (!isRecord(record) || typeof record.providerId !== 'string' || !PROVIDER_ID_SET.has(record.providerId)) continue;
    const normalized = normalizeRecord(record, nowMs, record.providerId);
    if (normalized === null) continue;
    const list = byId.get(record.providerId) ?? [];
    list.push(normalized);
    byId.set(record.providerId, list);
  }
  return PROVIDER_IDS
    .filter((providerId) => byId.has(providerId))
    .map((providerId) => {
      const list = byId.get(providerId);
      if (list.length > 1) {
        const first = JSON.stringify(list[0]);
        if (!list.every((record) => JSON.stringify(record) === first)) {
          return failureRecord(providerId, list.some((record) => record.configured), nowMs);
        }
      }
      return list[0];
    });
}

async function readLiveUsage({ baseUrl, headers, fetchImpl, now, only }) {
  const base = loopbackBaseUrl(baseUrl);
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
  const requestHeadersValue = requestHeaders(headers);
  const listBody = await fetchJson(new URL('/api/quota/providers', base), requestHeadersValue, fetchImpl);
  const configured = isRecord(listBody) && Array.isArray(listBody.providers)
    ? new Set(listBody.providers.filter((providerId) => typeof providerId === 'string'))
    : null;
  if (configured === null) {
    const failedAt = clockNow(now);
    return PROVIDER_IDS.map((providerId) => failureRecord(providerId, false, failedAt));
  }

  // The configured list is always re-read; `only` limits upstream meter reads.
  const relevant = PROVIDER_IDS.filter((providerId) => configured.has(providerId)
    && (!Array.isArray(only) || only.includes(providerId)));
  return Promise.all(relevant.map(async (providerId) => {
    const body = await fetchJson(new URL(`/api/quota/${encodeURIComponent(providerId)}`, base), requestHeadersValue, fetchImpl);
    const nowMs = clockNow(now);
    if (body === null) return failureRecord(providerId, true, nowMs);
    return normalizeRecord(body, nowMs, providerId) ?? failureRecord(providerId, true, nowMs);
  }));
}

export async function readUsage({
  baseUrl,
  headers = {},
  fetchImpl = globalThis.fetch,
  now = Date.now,
  snapshot,
  only,
} = {}) {
  if (snapshot !== undefined && snapshot !== null) {
    return readSnapshot(snapshot, clockNow(now));
  }
  return readLiveUsage({ baseUrl, headers, fetchImpl, now, only });
}
