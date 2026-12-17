import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';

const RETENTION = { decisions: 256, observations: 512, history: 256 };
const READ_CONCURRENCY = 8;
const GLOBAL_READ_CONCURRENCY = 16;
const MAX_RECORD_BYTES = 64 * 1024;
const OLD_TEMP_MS = 60 * 60 * 1000;
const RECORD_NAME = /^[a-f0-9-]+\.json$/;
const TEMP_NAME = /^\.write-[a-f0-9-]+$/;

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isNonNegative = value => Number.isFinite(value) && value >= 0;
const isText = value => typeof value === 'string' && value.length > 0;

/** Route decisions fail closed when saved quota history or outcomes are corrupt.
 * The message is safe to show in a CLI; it names only the bucket and repair step. */
export class TokenWiseStateError extends Error {
  constructor(bucket) {
    super(`TokenWise saved ${bucket} state needs repair: an entry is corrupt or unreadable. Remove or repair the invalid file in the TokenWise ${bucket} state folder, then retry.`);
    this.name = 'TokenWiseStateError';
    this.code = 'TOKENWISE_STATE_REPAIR';
    this.bucket = bucket;
  }
}

function isOwner(stat) {
  return typeof process.getuid !== 'function' || stat.uid === process.getuid();
}

function validWindows(windows) {
  return isRecord(windows) && Object.values(windows).every(window => isRecord(window) &&
    Number.isFinite(window.remainingPercent) && window.remainingPercent >= 0 && window.remainingPercent <= 100 &&
    (window.resetAt === null || isNonNegative(window.resetAt)) &&
    (window.windowSeconds === null || isNonNegative(window.windowSeconds)));
}

function validHistory(record) {
  return isRecord(record) && isText(record.providerId) && typeof record.ok === 'boolean' &&
    typeof record.configured === 'boolean' && isNonNegative(record.fetchedAt) && isRecord(record.usage) &&
    validWindows(record.usage.windows) && (record.usage.models === undefined ||
      (isRecord(record.usage.models) && Object.values(record.usage.models).every(model =>
        isRecord(model) && validWindows(model.windows))));
}

function validObservation(record) {
  return isRecord(record) && isText(record.providerID) && isText(record.id) &&
    typeof record.ok === 'boolean' && isNonNegative(record.at) &&
    (record.variant === undefined || isText(record.variant)) &&
    (record.latencyMs === undefined || isNonNegative(record.latencyMs)) &&
    (record.quality === undefined || (isNonNegative(record.quality) && record.quality <= 1)) &&
    (record.cooldownUntil === undefined || isNonNegative(record.cooldownUntil)) &&
    (record.kind === undefined || isText(record.kind));
}

function validExplanation(record) {
  return isRecord(record) && isNonNegative(record.at) &&
    (record.status === 'route' || record.status === 'blocked') &&
    Array.isArray(record.reasons) && record.reasons.every(reason => typeof reason === 'string') &&
    (record.model === undefined || isRecord(record.model)) &&
    (record.retryAt === undefined || isNonNegative(record.retryAt));
}

function mapLimit(items, limit, mapper) {
  let cursor = 0;
  let stopped = false;
  const results = new Array(items.length);
  async function worker() {
    while (!stopped) {
      const index = cursor++;
      if (index >= items.length) return;
      try {
        results[index] = await mapper(items[index], index);
      } catch (error) {
        stopped = true;
        throw error;
      }
    }
  }
  return Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker)).then(() => results);
}

// Per-bucket workers limit one read; this process-wide gate also caps file
// descriptors when many sessions read their buckets at the same time.
let activeReads = 0;
const readWaiters = [];
function releaseRead() {
  activeReads--;
  readWaiters.shift()?.();
}
function withReadSlot(task) {
  return new Promise((resolve, reject) => {
    const run = () => {
      activeReads++;
      Promise.resolve().then(task).then(value => {
        releaseRead();
        resolve(value);
      }, error => {
        releaseRead();
        reject(error);
      });
    };
    if (activeReads < GLOBAL_READ_CONCURRENCY) run();
    else readWaiters.push(run);
  });
}

export async function readLocalJson(path, { limit = MAX_RECORD_BYTES, mode = 'regular' } = {}) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    const forbiddenBits = mode === 'private' ? 0o077 : 0o022;
    if (!stat.isFile() || (mode !== 'regular' && (!isOwner(stat) || (stat.mode & forbiddenBits)))) {
      throw new Error('Expected a regular file with safe permissions');
    }
    if (stat.size > limit) throw new Error('Local JSON file exceeds the size limit');

    const buffer = Buffer.alloc(Math.min(limit + 1, stat.size + 1));
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > stat.size) throw new Error('Local JSON file changed while being read');
    return JSON.parse(buffer.toString('utf8', 0, length));
  } finally {
    await file.close();
  }
}

async function ensurePrivateDirectory(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const stat = await lstat(path);
  if (!stat.isDirectory() || !isOwner(stat) || (stat.mode & 0o077)) {
    throw new Error('TokenWise state requires a private, user-owned directory');
  }
}

function missing(error) {
  if (error.code !== 'ENOENT') throw error;
}

function hash(value) {
  return createHash('sha256').update(value).digest('hex');
}

// Each event is a complete JSON file. Publishing by hard link prevents readers
// from observing partial writes without requiring a lock shared by processes.
export function createState(stateDir, { readJson = readLocalJson, concurrency = READ_CONCURRENCY } = {}) {
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new TypeError('State read concurrency must be a positive integer');

  async function directory(bucket) {
    await ensurePrivateDirectory(stateDir);
    const path = join(stateDir, bucket);
    await ensurePrivateDirectory(path);
    return path;
  }

  async function records(path) {
    const entries = await readdir(path, { withFileTypes: true });
    // Keep matching non-regular entries too so symlinks or directories fail closed.
    return entries.filter(entry => RECORD_NAME.test(entry.name)).map(entry => entry.name);
  }

  async function newestFirst(path, names) {
    const tracked = await mapLimit(names, concurrency, async name => {
      try {
        const stat = await lstat(join(path, name));
        return { name, modified: stat.mtimeMs };
      } catch {
        // A concurrent prune may remove a file between readdir and lstat.
        return undefined;
      }
    });
    return tracked.filter(Boolean).sort((a, b) => b.modified - a.modified || b.name.localeCompare(a.name));
  }

  async function prune(path, bucket) {
    const entries = await readdir(path, { withFileTypes: true });
    const names = entries.filter(entry => entry.isFile()).map(entry => entry.name);
    const records = names.filter(name => RECORD_NAME.test(name));
    const temps = await newestFirst(path, names.filter(name => TEMP_NAME.test(name)));
    const cutoff = Date.now() - OLD_TEMP_MS;
    const oldTemps = temps.filter(file => file.modified < cutoff);
    const oldRecords = records.length > RETENTION[bucket]
      ? (await newestFirst(path, records)).slice(RETENTION[bucket])
      : [];
    await mapLimit([...oldRecords, ...oldTemps], concurrency,
      ({ name }) => unlink(join(path, name)).catch(missing));
  }

  async function write(bucket, key, value) {
    const json = JSON.stringify(value);
    if (Buffer.byteLength(json) > MAX_RECORD_BYTES) return;
    const path = await directory(bucket);
    const target = join(path, `${key}.json`);
    if (await lstat(target).catch(missing)) return;
    const temporary = join(path, `.write-${randomUUID()}`);
    const file = await open(temporary, 'wx', 0o600);
    try {
      try {
        await file.writeFile(json);
      } finally {
        await file.close();
      }
      await link(temporary, target).catch(error => {
        if (error.code !== 'EEXIST') throw error;
      });
    } finally {
      await unlink(temporary).catch(missing);
    }
    await prune(path, bucket);
  }

  async function list(bucket, validate) {
    const path = await directory(bucket);
    let names;
    try {
      names = await records(path);
    } catch {
      throw new TokenWiseStateError(bucket);
    }
    const values = await mapLimit(names, concurrency, async name => {
      let value;
      try {
        value = await withReadSlot(() => readJson(join(path, name), { mode: 'private' }));
      } catch (error) {
        // ENOENT means a concurrent prune removed an immutable event; skip it.
        if (error?.code === 'ENOENT') return undefined;
        throw new TokenWiseStateError(bucket);
      }
      if (!validate(value)) throw new TokenWiseStateError(bucket);
      return value;
    });
    return values.filter(value => value !== undefined);
  }

  return {
    cacheDirectory: () => directory('intelligence'),
    observations: () => list('observations', validObservation),
    history: () => list('history', validHistory),
    addObservation: observation => write('observations', randomUUID(), observation),
    addHistory: provider => write('history', hash(JSON.stringify(provider)), provider),
    saveExplanation: (sessionID, explanation) => {
      const timestamp = process.hrtime.bigint().toString(16).padStart(16, '0');
      return write('decisions', `${hash(sessionID)}-${timestamp}-${randomUUID()}`, explanation);
    },
    async explain(sessionID) {
      const path = await directory('decisions');
      const prefix = `${hash(sessionID)}-`;
      let names;
      try {
        names = (await records(path)).filter(name => name.startsWith(prefix));
      } catch {
        return null;
      }
      for (const { name } of await newestFirst(path, names)) {
        try {
          const explanation = await withReadSlot(() => readJson(join(path, name), { mode: 'private' }));
          if (validExplanation(explanation)) return explanation;
        } catch {
          // One corrupt newer explanation must not hide an older valid one.
        }
      }
      return null;
    },
  };
}
