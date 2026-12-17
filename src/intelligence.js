import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const CACHE_VERSION = 1;
const FETCH_TIMEOUT_MS = 5000;
const DEFAULT_REFRESH_MS = 86_400_000;
const MAX_STALE_MS = 7 * 86_400_000;
const AA_SOURCE = 'Artificial Analysis (https://artificialanalysis.ai)';
const CLAUDE_PROVIDERS = new Set(['claude-agent', 'claude', 'anthropic']);
const DAY_INDEX = Object.freeze({ sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 });

const SOURCES = Object.freeze({
  modelsDev: Object.freeze({
    key: 'modelsDev',
    url: 'https://models.dev/api.json',
    file: 'models-dev.json',
    maxBytes: 12 * 1024 * 1024,
  }),
  goModels: Object.freeze({
    key: 'goModels',
    url: 'https://opencode.ai/inference/go/v1/models',
    file: 'opencode-go-models.json',
    maxBytes: 2 * 1024 * 1024,
  }),
  aaFree: Object.freeze({
    key: 'aaFree',
    url: 'https://artificialanalysis.ai/api/v2/language/models/free',
    file: 'artificial-analysis-free.json',
    maxBytes: 4 * 1024 * 1024,
  }),
});

const AMBIGUOUS = Symbol('ambiguous');

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function finiteNonNegative(value) {
  return isFiniteNumber(value) && value >= 0 ? value : undefined;
}

function normalizeKey(value) {
  if (typeof value !== 'string') return '';
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
}

function stripTrailingParens(value) {
  return typeof value === 'string' ? value.replace(/\s*\([^()]*\)\s*$/u, '') : '';
}

function providerKey(provider) {
  const key = String(provider ?? '').trim().toLowerCase();
  if (CLAUDE_PROVIDERS.has(key)) return 'anthropic';
  if (key === 'chatgpt' || key === 'codex') return 'openai';
  return key;
}

function isGoProvider(provider) {
  return String(provider ?? '').trim().toLowerCase() === 'opencode-go';
}

function isClaudeProvider(provider) {
  return CLAUDE_PROVIDERS.has(String(provider ?? '').trim().toLowerCase());
}

function validatePayload(key, data) {
  if (key === 'modelsDev') {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
    return Object.values(data).some(
      (provider) =>
        provider &&
        typeof provider === 'object' &&
        provider.models &&
        typeof provider.models === 'object' &&
        !Array.isArray(provider.models),
    );
  }
  if (key === 'goModels' || key === 'aaFree') {
    return Boolean(data && typeof data === 'object' && Array.isArray(data.data));
  }
  return false;
}

function headerValue(response, name) {
  try {
    if (response.headers && typeof response.headers.get === 'function') {
      return response.headers.get(name);
    }
    if (response.headers && typeof response.headers === 'object') {
      const found = Object.keys(response.headers).find((key) => key.toLowerCase() === name);
      return found === undefined ? null : response.headers[found];
    }
  } catch {
    // Ignore malformed headers; streamed byte limits still apply.
  }
  return null;
}

async function readResponseText(response, maxBytes) {
  const declaredLength = Number.parseInt(String(headerValue(response, 'content-length') ?? ''), 10);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new Error('response too large');
  }

  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const bytes =
          value instanceof Uint8Array
            ? value
            : typeof value === 'string'
              ? encoder.encode(value)
              : new Uint8Array(value);
        total += bytes.byteLength;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // Best effort.
          }
          throw new Error('response too large');
        }
        chunks.push(bytes);
      }
    } finally {
      try {
        reader.releaseLock?.();
      } catch {
        // Ignore.
      }
    }
    if (chunks.length === 0) return '';
    if (chunks.length === 1) return decoder.decode(chunks[0]);
    const combined = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return decoder.decode(combined);
  }

  if (typeof response.text === 'function') {
    const text = await response.text();
    if (encoder.encode(text).byteLength > maxBytes) throw new Error('response too large');
    return text;
  }
  if (typeof response.arrayBuffer === 'function') {
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > maxBytes) throw new Error('response too large');
    return decoder.decode(buffer);
  }
  throw new Error('response body unavailable');
}

async function fetchJson(source, fetchImpl, headers) {
  if (typeof fetchImpl !== 'function') throw new Error('fetch unavailable');
  if (new URL(source.url).protocol !== 'https:') throw new Error('https required');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  timer.unref?.();
  try {
    const response = await fetchImpl(source.url, {
      method: 'GET',
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      headers: { accept: 'application/json', ...headers },
      signal: controller.signal,
    });
    if (!response || typeof response !== 'object') throw new Error('invalid response');
    if (response.redirected === true) throw new Error('redirect rejected');
    const status = Number(response.status);
    if (!Number.isInteger(status) || status < 200 || status >= 300) {
      throw new Error(`http ${String(response.status)}`);
    }
    if (typeof response.url === 'string' && response.url && response.url !== source.url) {
      throw new Error('unexpected response url');
    }
    const data = JSON.parse(await readResponseText(response, source.maxBytes));
    if (!validatePayload(source.key, data)) throw new Error('invalid payload shape');
    return data;
  } finally {
    clearTimeout(timer);
  }
}

async function readCache(cacheDir, source) {
  if (typeof cacheDir !== 'string' || cacheDir.length === 0) return null;
  try {
    const path = join(cacheDir, source.file);
    const info = await lstat(path);
    if (!info.isFile() || info.size > source.maxBytes + 128 * 1024) return null;
    const envelope = JSON.parse(await readFile(path, 'utf8'));
    if (
      !envelope ||
      typeof envelope !== 'object' ||
      envelope.version !== CACHE_VERSION ||
      envelope.url !== source.url ||
      !isFiniteNumber(envelope.fetchedAt) ||
      !validatePayload(source.key, envelope.data)
    ) {
      return null;
    }
    return envelope;
  } catch {
    return null;
  }
}

async function writeCache(cacheDir, source, data, fetchedAt) {
  if (typeof cacheDir !== 'string' || cacheDir.length === 0) return;
  let tempPath = null;
  try {
    await mkdir(cacheDir, { recursive: true });
    tempPath = join(cacheDir, `.${source.file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
    const envelope = JSON.stringify({ version: CACHE_VERSION, url: source.url, fetchedAt, data });
    await writeFile(tempPath, envelope, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await rename(tempPath, join(cacheDir, source.file));
    tempPath = null;
  } catch {
    if (tempPath) {
      try {
        await unlink(tempPath);
      } catch {
        // Best effort.
      }
    }
  }
}

function cacheAge(fetchedAt, now) {
  if (!isFiniteNumber(fetchedAt) || now < fetchedAt) return null;
  const age = now - fetchedAt;
  return age <= MAX_STALE_MS ? age : null;
}

function isFresh(fetchedAt, now, refreshMs) {
  const age = cacheAge(fetchedAt, now);
  return age !== null && age < refreshMs;
}

async function loadSource(sourceKey, { cacheDir, now, fetchImpl, refreshMs, headers }) {
  const source = SOURCES[sourceKey];
  const cached = await readCache(cacheDir, source);
  const usable = cached && cacheAge(cached.fetchedAt, now) !== null ? cached : null;
  if (usable && isFresh(usable.fetchedAt, now, refreshMs)) return usable.data;
  try {
    const data = await fetchJson(source, fetchImpl, headers);
    await writeCache(cacheDir, source, data, now);
    return data;
  } catch {
    return usable ? usable.data : null;
  }
}

function nameCandidates(model) {
  const base = normalizeKey(stripTrailingParens(model.name));
  if (!base) return [];
  if (!isClaudeProvider(model.provider) || base.startsWith('claude-')) return [base];
  return [base, `claude-${base}`];
}

function entryNameKeys(key, entry) {
  const keys = new Set();
  if (typeof key === 'string') keys.add(normalizeKey(key));
  if (typeof entry.id === 'string') keys.add(normalizeKey(entry.id));
  if (typeof entry.name === 'string') {
    keys.add(normalizeKey(entry.name));
    keys.add(normalizeKey(stripTrailingParens(entry.name)));
  }
  keys.delete('');
  return keys;
}

function findUniqueNameEntry(catalog, model) {
  const candidates = nameCandidates(model);
  if (candidates.length === 0) return null;
  const matches = [];
  for (const [key, entry] of Object.entries(catalog)) {
    if (!entry || typeof entry !== 'object') continue;
    const keys = entryNameKeys(key, entry);
    if (candidates.some((candidate) => keys.has(candidate))) matches.push(entry);
  }
  return matches.length === 1 ? matches[0] : null;
}

function modelsDevPrice(modelsDevData, model) {
  if (!modelsDevData || typeof modelsDevData !== 'object') return null;
  const provider = modelsDevData[providerKey(model.provider)];
  const catalog = provider && typeof provider === 'object' ? provider.models : null;
  if (!catalog || typeof catalog !== 'object') return null;

  let entry = typeof model.id === 'string' ? catalog[model.id] : undefined;
  if (!entry || typeof entry !== 'object') {
    entry = Object.values(catalog).find(
      (candidate) =>
        candidate && typeof candidate === 'object' && model.id === candidate.id,
    );
  }
  if (!entry || typeof entry !== 'object') entry = findUniqueNameEntry(catalog, model);
  const cost = entry && typeof entry === 'object' ? entry.cost : null;
  if (!cost || typeof cost !== 'object') return null;
  const input = finiteNonNegative(cost.input);
  const output = finiteNonNegative(cost.output);
  return input === undefined || output === undefined ? null : { input, output };
}

function parseClock(value) {
  if (typeof value !== 'string') return null;
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = match[3] === undefined ? 0 : Number(match[3]);
  if (hours > 24 || minutes > 59 || seconds > 59) return null;
  if (hours === 24 && (minutes !== 0 || seconds !== 0)) return null;
  return hours * 3600 + minutes * 60 + seconds;
}

function compare(op, left, right) {
  if (op === 'gte') return left >= right;
  if (op === 'gt') return left > right;
  if (op === 'lte') return left <= right;
  if (op === 'lt') return left < right;
  if (op === 'eq') return left === right;
  return null;
}

function evaluateHours(spec, secondsOfDay) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return null;
  const ops = Object.keys(spec);
  if (ops.length === 0) return null;
  let result = true;
  for (const op of ops) {
    const bound = parseClock(spec[op]);
    const ok = bound === null ? null : compare(op, secondsOfDay, bound);
    if (ok === null) return null;
    result = result && ok;
  }
  return result;
}

// Returns true/false when the schedule is understood, or null when unknown.
function evaluateWhen(when, date) {
  if (when === undefined || when === null) return true;
  if (!date || Number.isNaN(date.getTime())) return null;
  if (typeof when !== 'object' || Array.isArray(when)) return null;
  const keys = Object.keys(when);
  if (keys.length === 0) return null;

  let result = true;
  for (const key of keys) {
    let part;
    if (key === 'all' || key === 'any') {
      const list = when[key];
      if (!Array.isArray(list) || list.length === 0) return null;
      part = key === 'all' ? true : false;
      for (const item of list) {
        const sub = evaluateWhen(item, date);
        if (sub === null) return null;
        part = key === 'all' ? part && sub : part || sub;
      }
    } else if (key === 'utc_days') {
      const spec = when[key];
      if (
        !spec ||
        typeof spec !== 'object' ||
        Array.isArray(spec) ||
        !Array.isArray(spec.in) ||
        spec.in.length === 0 ||
        Object.keys(spec).some((name) => name !== 'in')
      ) {
        return null;
      }
      const days = spec.in.map((day) => DAY_INDEX[String(day).toLowerCase()]);
      if (days.some((day) => day === undefined)) return null;
      part = days.includes(date.getUTCDay());
    } else if (key === 'utc_hours') {
      const secondsOfDay =
        date.getUTCHours() * 3600 +
        date.getUTCMinutes() * 60 +
        date.getUTCSeconds() +
        date.getUTCMilliseconds() / 1000;
      part = evaluateHours(when[key], secondsOfDay);
    } else {
      return null;
    }
    if (part === null) return null;
    result = result && part;
  }
  return result;
}

function goMultiplier(item, date) {
  const entries = Array.isArray(item?.cost?.multipliers) ? item.cost.multipliers : [];
  const parsed = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    if (!isFiniteNumber(entry.factor) || entry.factor <= 0) continue;
    parsed.push({ factor: entry.factor, when: entry.when });
  }
  if (parsed.length === 0) return undefined;

  const evaluated = parsed.map((entry) => ({ factor: entry.factor, state: evaluateWhen(entry.when, date) }));
  if (evaluated.some((entry) => entry.state === null)) {
    return Math.max(...evaluated.map((entry) => entry.factor));
  }
  let active = 1;
  for (const entry of evaluated) {
    if (entry.state === true) active *= entry.factor;
  }
  return active;
}

function goMetadata(goData, id, date) {
  if (!goData || !Array.isArray(goData.data) || typeof id !== 'string') return null;
  const item = goData.data.find(
    (candidate) => candidate && typeof candidate === 'object' && candidate.id === id,
  );
  if (!item) return null;

  const result = {};
  const text = item.cost && typeof item.cost === 'object' ? item.cost.text : null;
  const input = finiteNonNegative(text?.input?.price);
  const output = finiteNonNegative(text?.output?.price);
  if (input !== undefined && output !== undefined) result.price = { input, output };
  const multiplier = goMultiplier(item, date);
  if (multiplier !== undefined) result.multiplier = multiplier;
  return result.price || result.multiplier !== undefined ? result : null;
}

function addCandidate(map, key, entry) {
  if (!key) return;
  const current = map.get(key);
  if (current === undefined) map.set(key, entry);
  else if (current !== entry) map.set(key, AMBIGUOUS);
}

function buildAaIndex(aaData) {
  const entries = Array.isArray(aaData?.data)
    ? aaData.data.filter((entry) => entry && typeof entry === 'object')
    : [];
  const byKey = new Map();
  const claudeByBaseName = new Map();
  for (const entry of entries) {
    addCandidate(byKey, normalizeKey(entry.slug), entry);
    addCandidate(byKey, normalizeKey(entry.id), entry);
    addCandidate(byKey, normalizeKey(entry.name), entry);
    addCandidate(claudeByBaseName, normalizeKey(stripTrailingParens(entry.name)), entry);
  }
  return { byKey, claudeByBaseName };
}

function matchAaEntry(model, aaIndex) {
  if (!aaIndex) return null;
  const byId = aaIndex.byKey.get(normalizeKey(model.id));
  if (byId && byId !== AMBIGUOUS) return byId;
  const byName = aaIndex.byKey.get(normalizeKey(model.name));
  if (byName && byName !== AMBIGUOUS) return byName;
  if (isClaudeProvider(model.provider)) {
    for (const candidate of nameCandidates(model)) {
      const hit = aaIndex.claudeByBaseName.get(candidate);
      if (hit && hit !== AMBIGUOUS) return hit;
    }
  }
  return null;
}

function benchmarkFromEntry(entry) {
  const evaluations = entry.evaluations && typeof entry.evaluations === 'object'
    ? entry.evaluations
    : {};
  const performance = entry.performance_v3 && typeof entry.performance_v3 === 'object'
    ? entry.performance_v3
    : {};
  const score = (value) => {
    const n = finiteNonNegative(value);
    return n !== undefined && n <= 100 ? n / 100 : undefined;
  };
  const reasoning = score(evaluations.artificial_analysis_intelligence_index);
  const coding = score(evaluations.artificial_analysis_coding_index);
  const ttft = finiteNonNegative(performance.mean_time_to_first_token_seconds);
  const tps = finiteNonNegative(performance.mean_output_tokens_per_second);

  const benchmark = {};
  if (reasoning !== undefined) benchmark.reasoning = reasoning;
  if (coding !== undefined) benchmark.coding = coding;
  if (ttft !== undefined) benchmark.latencyMs = ttft * 1000;
  if (tps !== undefined && tps > 0) benchmark.tokensPerSecond = tps;
  if (Object.keys(benchmark).length === 0) return null;
  benchmark.source = AA_SOURCE;
  return benchmark;
}

export async function enrich(
  models,
  { cacheDir, now = Date.now(), fetchImpl = globalThis.fetch, aaKey, refreshMs = DEFAULT_REFRESH_MS } = {},
) {
  if (!Array.isArray(models) || models.length === 0) return Array.isArray(models) ? [] : [];

  const currentTime = isFiniteNumber(now) ? now : Date.now();
  const date = new Date(currentTime);
  const maxAge = isFiniteNumber(refreshMs) && refreshMs >= 0 ? refreshMs : DEFAULT_REFRESH_MS;
  const key = typeof aaKey === 'string' && aaKey.trim().length > 0 ? aaKey.trim() : null;
  const hasGo = models.some((model) => model && typeof model === 'object' && isGoProvider(model.provider));
  const hasNonGo = models.some((model) => model && typeof model === 'object' && !isGoProvider(model.provider));

  const goPromise = hasGo
    ? loadSource('goModels', { cacheDir, now: currentTime, fetchImpl, refreshMs: maxAge })
    : Promise.resolve(null);
  const modelsDevPromise = hasNonGo
    ? loadSource('modelsDev', { cacheDir, now: currentTime, fetchImpl, refreshMs: maxAge })
    : null;
  const aaPromise = key
    ? loadSource('aaFree', {
        cacheDir,
        now: currentTime,
        fetchImpl,
        refreshMs: maxAge,
        headers: { 'x-api-key': key },
      })
    : Promise.resolve(null);

  const [goData, aaData] = await Promise.all([goPromise, aaPromise]);
  let modelsDevData = modelsDevPromise ? await modelsDevPromise : null;
  if (hasGo && !goData && !modelsDevPromise) {
    modelsDevData = await loadSource('modelsDev', {
      cacheDir,
      now: currentTime,
      fetchImpl,
      refreshMs: maxAge,
    });
  }

  const aaIndex = aaData ? buildAaIndex(aaData) : null;
  return models.map((model) => {
    if (!model || typeof model !== 'object') return model;
    const copy = { ...model };

    if (isGoProvider(copy.provider)) {
      if (goData) {
        const official = goMetadata(goData, copy.id, date);
        if (official?.price) copy.price = { ...official.price };
        if (official?.multiplier !== undefined) copy.multiplier = official.multiplier;
      } else {
        const fallback = modelsDevPrice(modelsDevData, copy);
        if (fallback) copy.price = { ...fallback };
      }
    } else {
      const price = modelsDevPrice(modelsDevData, copy);
      if (price) copy.price = { ...price };
    }

    if (aaIndex) {
      const entry = matchAaEntry(copy, aaIndex);
      const benchmark = entry ? benchmarkFromEntry(entry) : null;
      if (benchmark) copy.benchmark = benchmark;
    }
    return copy;
  });
}
