import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readLocalJson } from './state.js';
import { isBillingWindow, readUsage } from './usage.js';

export const DEFAULT_BASE_URL = 'http://127.0.0.1:3000';

const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;
const CONFIG_KEYS = new Set(['stateDir', 'policy', 'baseUrl', 'snapshot', 'snapshotFile', 'quotaSource', 'enrichment']);
// OpenChamber quota id -> TokenWise subscription id. Go's exact-model limit is enforced downstream.
const SPECS = Object.freeze([
  { usage: 'codex', id: 'openai', label: 'ChatGPT/Codex' },
  { usage: 'claude', id: 'claude-agent', label: 'Claude' },
  { usage: 'opencode-go', id: 'opencode-go', label: 'OpenCode Go' },
]);
const OVERAGE_KEY = /overage|extra.?usage/i;
const DEFAULT_RESERVE_PERCENT = 5;
// "discovered" quota (usable or waiting) may be configured; only "usable" can route right now.
const DISCOVERED = new Set(['usable', 'waiting']);
const STATE_TEXT = Object.freeze({
  usable: 'fresh quota readable with room left',
  waiting: 'quota discovered but exhausted or below the reserve; usable again after its reset',
  'reset-unknown': 'quota has a missing or expired reset time, so it cannot be trusted; refresh it in OpenChamber',
  pending: 'not checked from this shell (managed mode); TokenWise verifies it inside OpenChamber',
  absent: 'not connected in OpenChamber (or not in the snapshot)',
  unavailable: 'connected, but quota is unreadable or older than 5 minutes; check its login in OpenChamber',
  overage: 'extra usage/overage is enabled; turn it off in the provider account first',
  'no-quota': 'reports no subscription quota windows (credit balances do not qualify)',
});

function stateText(provider) {
  const base = STATE_TEXT[provider.state] ?? provider.state;
  return provider.retryAt ? `${base} (${new Date(provider.retryAt).toISOString()})` : base;
}

/** Copy-paste command that works even when `tokenwise` is not on PATH. */
function commandOf(name, deps = {}) {
  const script = join(deps.packageDir ?? packageDirOf(), 'bin', 'tokenwise.js');
  const quoted = /^[\w@%+=:,./-]+$/.test(script) ? script : `"${script.replace(/(["\\$`])/g, '\\$1')}"`;
  return `node ${quoted} ${name}`;
}

export class SetupError extends Error {
  constructor(code, message, hints = []) {
    super(message);
    this.name = 'SetupError';
    this.code = code;
    this.hints = hints;
  }
}

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isAbsolutePath = value => typeof value === 'string' && !value.includes('\0') && isAbsolute(value);
const labelOf = id => SPECS.find(spec => spec.id === id)?.label ?? id;
const describe = id => `${labelOf(id)} (${id})`;
const joinNames = names => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

// ---------- paths, config, auth -------------------------------------------------

export function configHomeOf(env = process.env, home = homedir()) {
  return isAbsolutePath(env.XDG_CONFIG_HOME) ? resolve(env.XDG_CONFIG_HOME) : join(home, '.config');
}

export function configPathOf(env = process.env, home = homedir()) {
  const explicit = env.TOKENWISE_CONFIG;
  if (explicit === undefined || explicit === '') return join(configHomeOf(env, home), 'tokenwise', 'config.json');
  if (!isAbsolutePath(explicit)) throw new SetupError('config_error', 'TOKENWISE_CONFIG/--config must be an absolute file path.');
  return explicit;
}

function packageDirOf() {
  return resolve(fileURLToPath(new URL('..', import.meta.url)));
}

function signature(stat) {
  return `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
}

/** Returns {value, signature, mode} for an existing safe config, or null when absent. */
async function readConfig(path) {
  let stat;
  try {
    stat = await lstat(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new SetupError('config_unreadable', `Cannot access ${path}.`);
  }
  let value;
  try {
    value = await readLocalJson(path, { mode: 'owned' });
  } catch (error) {
    const reason = error instanceof SyntaxError ? 'it is not valid JSON'
      : stat.isSymbolicLink() ? 'it is a symbolic link'
        : 'it is not a regular file you own without group/world write access';
    throw new SetupError('config_unsafe', `Existing TokenWise config ${path} was left untouched because ${reason}.`,
      ['Fix it (for example `chmod 600`), or move it aside, then rerun. TokenWise never overwrites an unreadable config.']);
  }
  if (!isRecord(value)) throw new SetupError('config_invalid', `${path} must contain a JSON object.`);
  const unsupported = Object.keys(value).filter(key => !CONFIG_KEYS.has(key));
  if (unsupported.length > 0) {
    throw new SetupError('config_invalid', `${path} has unsupported option(s): ${unsupported.join(', ')}. TokenWise supports only ${[...CONFIG_KEYS].join(', ')}.`);
  }
  const subs = value.policy?.subscriptions;
  if (value.policy !== undefined && (!isRecord(value.policy)
    || (subs !== undefined && (!Array.isArray(subs) || !subs.every(id => SPECS.some(spec => spec.id === id)))))) {
    throw new SetupError('config_invalid', `${path}: policy.subscriptions may only list ${SPECS.map(spec => spec.id).join(', ')}.`);
  }
  if (value.enrichment !== undefined && typeof value.enrichment !== 'boolean') {
    throw new SetupError('config_invalid', `${path}: enrichment must be true or false.`);
  }
  if (value.baseUrl !== undefined && typeof value.baseUrl !== 'string') {
    throw new SetupError('config_invalid', `${path}: baseUrl must be a string.`);
  }
  if (value.quotaSource !== undefined) {
    if (value.quotaSource !== 'managed') throw new SetupError('config_invalid', `${path}: quotaSource may only be "managed".`);
    if (['baseUrl', 'snapshot', 'snapshotFile'].some(key => value[key] !== undefined)) {
      throw new SetupError('config_invalid', `${path}: quotaSource "managed" cannot be combined with baseUrl, snapshot or snapshotFile.`);
    }
  }
  return { value, signature: signature(stat), mode: stat.mode & 0o777 };
}

/** Atomic, no-clobber write: create via hard link, replace via rename after an unchanged check. */
async function writeConfig(path, value, existing) {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `.tokenwise-${randomUUID()}.tmp`);
  const file = await open(temporary, 'wx', 0o600);
  try {
    try {
      await file.writeFile(`${JSON.stringify(value, null, 2)}\n`);
      if (existing) await file.chmod(existing.mode);
      await file.sync();
    } finally {
      await file.close();
    }
    if (!existing) {
      await link(temporary, path).catch(error => {
        if (error.code === 'EEXIST') throw new SetupError('config_changed', `${path} appeared while installing; nothing was overwritten. Rerun install.`);
        throw error;
      });
    } else {
      const current = await lstat(path).catch(() => null);
      if (!current || signature(current) !== existing.signature) {
        throw new SetupError('config_changed', `${path} changed while installing; nothing was overwritten. Rerun install.`);
      }
      await rename(temporary, path);
    }
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

function authOf(env) {
  const cookie = env.TOKENWISE_COOKIE;
  const token = env.TOKENWISE_CLIENT_TOKEN;
  if (cookie && token) throw new SetupError('config_error', 'Set only one of TOKENWISE_COOKIE and TOKENWISE_CLIENT_TOKEN.');
  if (token) {
    if (!/^[a-z0-9._~+/-]+=*$/i.test(token)) throw new SetupError('config_error', 'TOKENWISE_CLIENT_TOKEN has an invalid format.');
    return { kind: 'TOKENWISE_CLIENT_TOKEN', headers: { Authorization: `Bearer ${token}` } };
  }
  if (cookie) {
    if (/[\u0000-\u001f\u007f]/.test(cookie)) throw new SetupError('config_error', 'TOKENWISE_COOKIE has an invalid format.');
    return { kind: 'TOKENWISE_COOKIE', headers: { Cookie: cookie } };
  }
  return { kind: null, headers: undefined };
}

// ---------- usage inspection ----------------------------------------------------

const reserveOf = policy => (Number.isFinite(policy?.reservePercent) && policy.reservePercent >= 0
  ? Math.min(policy.reservePercent, 100) : DEFAULT_RESERVE_PERCENT);

/** Mirror of the policy's per-window gate: future reset, then above zero and the reserve. */
function judge(window, nowMs, reserve) {
  if (!Number.isFinite(window.resetAt) || window.resetAt <= nowMs) return 'invalid';
  return window.remainingPercent <= 0 || window.remainingPercent < reserve ? 'blocked' : 'ok';
}

/**
 * usable: every provider-level window passes. waiting: windows are valid but at
 * least one is exhausted/below reserve (retryAt = when all have reset).
 * reset-unknown: a window lacks a future reset. Model-scoped windows only count
 * when there are no provider-level windows; otherwise they are counted as limits.
 */
function classify(spec, record, nowMs, reserve) {
  if (!record?.configured) return { state: 'absent' };
  if (!record.ok) return { state: 'unavailable' };
  const windowsOf = windows => Object.entries(windows ?? {})
    .filter(([key, window]) => !isBillingWindow(spec.usage, key, window) && typeof window?.remainingPercent === 'number')
    .map(([, window]) => window);
  const scopes = [record.usage?.windows, ...Object.values(record.usage?.models ?? {}).map(model => model?.windows)];
  if (scopes.some(windows => Object.keys(windows ?? {}).some(key => OVERAGE_KEY.test(key)))) return { state: 'overage' };
  const provider = windowsOf(record.usage?.windows);
  const scoped = Object.values(record.usage?.models ?? {}).flatMap(model => windowsOf(model?.windows));
  if (provider.length + scoped.length === 0) return { state: 'no-quota' };

  const verdicts = (provider.length > 0 ? provider : scoped).map(window => ({ window, verdict: judge(window, nowMs, reserve) }));
  const limitedModels = provider.length > 0 ? scoped.filter(window => judge(window, nowMs, reserve) !== 'ok').length : 0;
  const passing = provider.length > 0 ? verdicts.every(entry => entry.verdict === 'ok') : verdicts.some(entry => entry.verdict === 'ok');
  if (passing) return { state: 'usable', ...(limitedModels ? { limitedModels } : {}) };
  if (verdicts.some(entry => entry.verdict === 'invalid') && (provider.length > 0 || verdicts.every(entry => entry.verdict === 'invalid'))) {
    return { state: 'reset-unknown' };
  }
  const blocked = verdicts.filter(entry => entry.verdict === 'blocked').map(entry => entry.window.resetAt);
  return { state: 'waiting', retryAt: provider.length > 0 ? Math.max(...blocked) : Math.min(...blocked) };
}

function hostHints(baseUrl, auth, deps) {
  return [
    `Start OpenChamber, or point TokenWise at it with ${commandOf('install', deps)} --base-url http://127.0.0.1:PORT (or TOKENWISE_BASE_URL). Tried ${baseUrl}.`,
    auth.kind
      ? `${auth.kind} is set but was not accepted or the host is down; check its value.`
      : 'If OpenChamber asks for login, set TOKENWISE_CLIENT_TOKEN or TOKENWISE_COOKIE in this shell (never stored by TokenWise).',
    'No host? Use a usage.read snapshot instead: set "snapshotFile" in your TokenWise config (see README).',
  ];
}

/**
 * Read quota from a live loopback host or snapshot and classify each supported
 * provider. Throws SetupError when a live host cannot be read at all.
 */
async function inspectUsage({ baseUrl, headers, snapshot, fetchImpl, now, auth, reserve = DEFAULT_RESERVE_PERCENT, deps }) {
  let records;
  try {
    records = await readUsage({ baseUrl, headers, snapshot, fetchImpl, now });
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) {
      throw new SetupError(snapshot === undefined ? 'invalid_base_url' : 'snapshot_invalid',
        snapshot === undefined ? `Invalid base URL: ${error.message}.` : `Usage snapshot rejected: ${error.message}.`,
        snapshot === undefined ? ['Use a bare loopback origin such as http://127.0.0.1:3000.'] : []);
    }
    throw new SetupError('usage_failed', 'Quota could not be read.');
  }
  if (snapshot === undefined && records.length === SPECS.length && records.every(record => !record.configured && !record.ok)) {
    throw new SetupError('host_unreachable', `Cannot read quota from ${baseUrl}.`, hostHints(baseUrl, auth, deps));
  }
  return classifyAll(records, now, reserve);
}

function classifyAll(records, now, reserve = DEFAULT_RESERVE_PERCENT) {
  const nowMs = typeof now === 'function' ? now() : now;
  return SPECS.map(spec => ({ ...spec, ...classify(spec, records.find(record => record?.providerId === spec.usage), nowMs, reserve) }));
}

/**
 * Try OpenChamber's managed agent usage channel from this shell. It exists only inside
 * a managed OpenChamber process, so "unavailable" is expected in a plain terminal.
 */
async function probeManaged(env, deps) {
  let module;
  try {
    module = deps.managed ?? await import('./managed.js');
  } catch {
    return { available: false, message: 'managed usage support is not installed' };
  }
  try {
    const result = await module.readManagedUsage({ env, fetchImpl: deps.fetchImpl ?? globalThis.fetch, now: deps.now ?? Date.now });
    const records = Array.isArray(result) ? result : Array.isArray(result?.records) ? result.records : null;
    if (records === null) return { available: false, message: 'no managed usage channel in this shell' };
    return { available: true, records };
  } catch (error) {
    return { available: false, message: String(error?.message ?? 'unavailable').replace(/\s+/g, ' ').slice(0, 200) };
  }
}

const MANAGED_PREREQUISITE = 'Prerequisite: in OpenChamber, enable the Agent usage tool (usage.read); without it TokenWise stays blocked.';

async function loadSnapshotFile(path) {
  try {
    const value = await readLocalJson(path, { limit: MAX_SNAPSHOT_BYTES });
    if (value === null || typeof value !== 'object') throw new TypeError('not a usage snapshot');
    return value;
  } catch {
    throw new SetupError('snapshot_unreadable', `Cannot read snapshotFile ${path}.`,
      ['Re-export usage.read JSON to that absolute path (max 2 MiB, readable by you), or remove snapshotFile and use a live host.']);
  }
}

// ---------- install -------------------------------------------------------------

function enrichmentDisclosure() {
  return 'Public pricing enrichment (on by default): anonymous GET requests to models.dev and opencode.ai fetch public model prices; '
    + 'nothing about you or your prompts is sent, it works offline, and you can opt out with --no-enrichment. '
    + 'Artificial Analysis is used only if you set TOKENWISE_AA_KEY.';
}

async function loadRegistration(deps) {
  if (deps.registration) return deps.registration;
  try {
    return await import('./registration.js');
  } catch {
    throw new SetupError('registration_unavailable', 'The OpenCode plugin registration module is unavailable; reinstall TokenWise.');
  }
}

async function callRegistration(action, args, deps) {
  const registration = await loadRegistration(deps);
  const method = registration[action];
  if (typeof method !== 'function') throw new SetupError('registration_unavailable', `Plugin registration does not provide ${action}().`);
  try {
    const result = await method(args);
    const path = typeof result?.path === 'string' ? result.path : undefined;
    return action === 'pluginStatus' ? { path, installed: result?.installed === true } : { path, changed: result?.changed === true };
  } catch (error) {
    const reason = typeof error?.message === 'string' && error.message.trim() ? error.message.trim() : 'unknown error';
    const what = { registerPlugin: 'registration', unregisterPlugin: 'removal', pluginStatus: 'status check' }[action];
    throw new SetupError('registration_failed', `OpenCode plugin ${what} failed: ${reason}`);
  }
}

function originOf(value) {
  try {
    return new URL(String(value).trim()).origin;
  } catch {
    return undefined;
  }
}

function nextConfig(existing, { subscriptions, baseUrl, liveSource, managed, enrichment, created }) {
  const next = { ...(existing ?? {}) };
  if (subscriptions.length > (existing?.policy?.subscriptions ?? []).length) {
    next.policy = { ...(existing?.policy ?? {}), subscriptions };
  }
  if (liveSource && originOf(existing?.baseUrl) !== baseUrl) next.baseUrl = baseUrl;
  if (managed) next.quotaSource = 'managed';
  if (enrichment === false) next.enrichment = false;
  else if (created && next.enrichment === undefined) next.enrichment = true;
  return next;
}

/**
 * One-command setup. Detects usable subscriptions, asks one overage confirmation
 * only when new subscriptions would be enabled, writes the user config, and
 * registers the plugin. Never reads or stores credentials.
 */
export async function install(options = {}, deps = {}) {
  const env = deps.env ?? process.env;
  const log = deps.log ?? (() => {});
  const home = deps.homeDir ?? homedir();
  const now = deps.now ?? Date.now;
  const configPath = configPathOf(env, home);
  const auth = authOf(env);
  const existing = await readConfig(configPath);
  const config = existing?.value ?? {};
  const hasSnapshot = config.snapshotFile !== undefined || config.snapshot !== undefined;

  const configManaged = config.quotaSource === 'managed';
  const sourceFlags = options.managed === true || configManaged;
  if (options.managed === true && options.baseUrl !== undefined) {
    throw new SetupError('usage_error', '--managed and --base-url are mutually exclusive.');
  }
  if (options.baseUrl !== undefined && configManaged) {
    throw new SetupError('config_conflict', `${configPath} uses quotaSource "managed", which cannot be combined with a live host.`,
      ['Remove quotaSource from the config to use --base-url, or omit --base-url.']);
  }
  if (options.managed === true && (config.baseUrl !== undefined || hasSnapshot)) {
    throw new SetupError('config_conflict', `${configPath} already sets a quota source (baseUrl/snapshot) that cannot be combined with quotaSource "managed"; TokenWise will not change it for you.`,
      ['Remove baseUrl/snapshot/snapshotFile from that file yourself if you want managed mode, then rerun.']);
  }
  if (options.baseUrl !== undefined && hasSnapshot) {
    throw new SetupError('config_conflict', `${configPath} already uses a snapshot, which takes priority over a live host.`,
      ['Remove snapshotFile/snapshot from the config to use a live host, or omit --base-url.']);
  }
  // Explicit source = anything the user chose: --base-url, TOKENWISE_BASE_URL, credentials, or existing config.
  const explicitSource = options.baseUrl !== undefined || Boolean(env.TOKENWISE_BASE_URL) || auth.kind !== null
    || config.baseUrl !== undefined || hasSnapshot;
  const reserve = reserveOf(config.policy);
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const interactive = options.yes !== true && typeof deps.confirm === 'function';

  let mode = hasSnapshot ? 'snapshot' : 'live';
  let providers;
  let pending = false; // managed install whose quota cannot be read from this shell
  let offeredManaged = false;
  let managedProbe;
  if (sourceFlags || (!explicitSource)) {
    managedProbe = await probeManaged(env, deps);
    if (managedProbe.available) mode = 'managed';
    else if (sourceFlags) mode = 'managed';
  }
  // Requested and available channel: detect from it. Requested but absent here: pending (no detection).
  if (mode === 'managed' && managedProbe?.available) {
    providers = classifyAll(managedProbe.records, now, reserve);
  } else if (mode === 'managed') {
    pending = true;
    providers = SPECS.map(spec => ({ ...spec, state: 'pending' }));
  }

  const requestedUrl = String(options.baseUrl ?? (env.TOKENWISE_BASE_URL || undefined) ?? config.baseUrl ?? DEFAULT_BASE_URL).trim();
  let snapshot;
  if (mode === 'snapshot') {
    if (config.snapshotFile !== undefined) snapshot = await loadSnapshotFile(config.snapshotFile);
    else snapshot = config.snapshot;
  }
  if (providers === undefined) {
    try {
      providers = await inspectUsage({
        baseUrl: mode === 'live' ? requestedUrl : undefined, headers: auth.headers, snapshot, fetchImpl, now, auth, reserve, deps,
      });
    } catch (error) {
      if (!(error instanceof SetupError) || error.code !== 'host_unreachable' || explicitSource) throw error;
      // The default loopback host is not reachable from this shell and there is no managed channel here.
      if (!interactive) {
        throw new SetupError(error.code, error.message, [
          ...error.hints,
          `Installing for OpenChamber's managed usage channel instead? Run: ${commandOf('install', deps)} --managed --yes [--providers openai,claude-agent,opencode-go]`,
          MANAGED_PREREQUISITE,
        ]);
      }
      mode = 'managed';
      pending = true;
      offeredManaged = true;
      providers = SPECS.map(spec => ({ ...spec, state: 'pending' }));
    }
  }
  const live = mode === 'live';
  const baseUrl = live ? originOf(requestedUrl) : undefined;
  const currentSubs = config.policy?.subscriptions ?? [];
  const requestedIds = options.providers;
  if (requestedIds !== undefined) {
    const unknown = requestedIds.filter(id => !SPECS.some(spec => spec.id === id));
    if (unknown.length > 0 || requestedIds.length === 0) {
      throw new SetupError('usage_error', `--providers accepts only ${SPECS.map(spec => spec.id).join(', ')} (comma-separated).`);
    }
  }
  const candidates = providers
    .filter(provider => (DISCOVERED.has(provider.state) || provider.state === 'pending') && !currentSubs.includes(provider.id))
    .map(provider => provider.id);

  // An existing subscription list is a user restriction: automation (--yes) never widens it
  // unless the exact providers are named with --providers. Interactive runs ask explicitly.
  const restricted = Array.isArray(config.policy?.subscriptions);
  let added = candidates;
  if (requestedIds !== undefined) {
    const missing = requestedIds.filter(id => !currentSubs.includes(id) && !candidates.includes(id));
    if (missing.length > 0) {
      throw new SetupError('not_detected', `Cannot enable ${missing.map(describe).join(', ')}: no discovered quota.`,
        missing.map(id => `${describe(id)}: ${stateText(providers.find(provider => provider.id === id))}.`));
    }
    added = candidates.filter(id => requestedIds.includes(id));
  } else if (restricted && options.yes === true) {
    added = [];
  }
  const deferred = candidates.filter(id => !added.includes(id));
  const subscriptions = [...currentSubs, ...added];

  if (subscriptions.length === 0) {
    throw new SetupError('no_subscription', deferred.length > 0
      ? 'Nothing was enabled: policy.subscriptions in your config is explicit, and --yes alone never widens it.'
      : 'No supported subscription with discovered quota was found, so nothing was installed.',
    [
      ...providers.map(provider => `${describe(provider.id)}: ${stateText(provider)}.`),
      ...(deferred.length > 0 ? [`Enable them with: ${commandOf('install', deps)} --yes --providers ${deferred.join(',')}`] : []),
      ...(mode === 'managed' ? [MANAGED_PREREQUISITE] : []),
    ]);
  }

  const enrichment = options.enrichment === false ? false : undefined;
  const next = nextConfig(existing?.value, { subscriptions, baseUrl, liveSource: live, managed: mode === 'managed', enrichment, created: existing === null });
  const configChanged = existing === null || JSON.stringify(next) !== JSON.stringify(existing.value);

  if (added.length > 0) {
    const byId = id => providers.find(provider => provider.id === id);
    if (pending) {
      log(`Managed mode: quota cannot be read from this shell, so nothing is verified now. TokenWise will check quota inside OpenChamber on the first routed prompt.`);
      log(MANAGED_PREREQUISITE);
      log(`Providers to enable (no detection was possible): ${added.map(describe).join(', ')}.`);
    } else {
      log(`Quota discovered: ${added.map(id => `${describe(id)}${byId(id).state === 'waiting' ? ` - exhausted, usable again after ${new Date(byId(id).retryAt).toISOString()}` : ''}`).join(', ')}.`);
    }
    if (currentSubs.length > 0) log(`This adds to your existing subscription list (${currentSubs.map(describe).join(', ')}).`);
    log(`TokenWise will route only through: ${subscriptions.map(describe).join(', ')}. It never falls back to paid use, but it cannot see or change your billing settings.`);
    if (next.enrichment === true) log(enrichmentDisclosure());
    if (options.yes !== true) {
      if (typeof deps.confirm !== 'function') {
        throw new SetupError('confirmation_required', 'Confirmation required, and no interactive terminal is available.',
          [`Rerun with --yes to assert that paid overage, extra usage and credits are OFF for: ${added.map(describe).join(', ')}.`]);
      }
      const overage = `paid overage / extra usage / pay-as-you-go credits are turned OFF for ${joinNames(added.map(labelOf))}`;
      const confirmed = await deps.confirm(offeredManaged
        ? `No OpenChamber host is reachable from this shell. Set up for OpenChamber's managed usage channel (verified inside OpenChamber) and confirm that ${overage}?`
        : `Confirm that ${overage}?`);
      if (confirmed !== true) throw new SetupError('declined', 'Not confirmed; nothing was changed.');
    }
  }

  if (configChanged) await writeConfig(configPath, next, existing ?? undefined);
  const registration = await callRegistration('registerPlugin',
    { configHome: configHomeOf(env, home), packageDir: deps.packageDir ?? packageDirOf() }, deps);

  const notes = [];
  if (auth.kind) notes.push(`Make ${auth.kind} available to the OpenCode/OpenChamber server process too; TokenWise did not store it.`);
  if (env.TOKENWISE_CONFIG) notes.push('TOKENWISE_CONFIG is set; the OpenCode/OpenChamber server needs the same variable.');
  if (next.enrichment !== true) notes.push('Public pricing enrichment is off; set "enrichment": true in the config to enable it.');
  const skipped = providers.filter(provider => !subscriptions.includes(provider.id) && !deferred.includes(provider.id));
  const usableNow = providers.some(provider => provider.state === 'usable' && subscriptions.includes(provider.id));
  // Installed but unverifiable here (managed mode in a plain shell) is neither ready nor failed.
  const quota = pending ? 'pending' : usableNow ? 'verified' : 'not-usable';
  const data = {
    status: configChanged || registration.changed ? 'installed' : 'unchanged',
    ready: usableNow,
    quota,
    quotaSource: live ? baseUrl : mode,
    configPath,
    configChanged,
    baseUrl: live ? baseUrl : null,
    subscriptions,
    added,
    deferred,
    enrichment: next.enrichment === true,
    registration,
    providers: providers.map(({ id, state, retryAt }) => ({ id, state, ...(retryAt ? { retryAt } : {}) })),
  };
  const doctorCommand = commandOf('doctor', deps);
  const sourceLine = live ? baseUrl : mode === 'managed' ? 'OpenChamber managed usage channel (quotaSource "managed")' : 'usage snapshot from your config';
  const lines = [
    pending ? 'TokenWise is installed, but quota is NOT verified yet.'
      : data.status === 'unchanged' ? 'TokenWise is already set up; nothing changed.' : 'TokenWise is set up.',
    `  Config:        ${configPath}${configChanged ? '' : ' (unchanged)'}`,
    `  Quota source:  ${sourceLine}`,
    `  Routes through: ${subscriptions.map(id => `${describe(id)}${pending ? ' [quota unverified]' : providers.find(provider => provider.id === id)?.state === 'usable' ? '' : ' [not usable right now]'}`).join(', ')}`,
    ...(registration.path ? [`  OpenCode plugin: ${registration.path}${registration.changed ? '' : ' (already registered)'}`] : []),
    ...deferred.map(id => `  Not enabled:   ${describe(id)} is outside your explicit subscription list; add it with --yes --providers ${id}`),
    ...(pending ? [] : skipped.map(provider => `  Skipped:       ${describe(provider.id)} - ${stateText(provider)}`)),
    ...(pending ? [`  Pending:       quota is checked inside OpenChamber on the first routed prompt, not from this shell. ${MANAGED_PREREQUISITE}`]
      : usableNow ? [] : [`  Warning:       not ready: none of your enabled subscriptions has usable quota right now; routing blocks until one does (run \`${doctorCommand}\`).`]),
    ...notes.map(note => `  Note:          ${note}`),
    `Next: reload OpenCode (/reload) or restart the OpenChamber managed instance, select the \`tokenwise\` agent, ${pending ? 'send a `tokenwise:` prompt (if it is blocked, run `explain <sessionID>` for the reason), and' : 'then'} run \`${doctorCommand}\` to check registration${pending ? ' (quota stays unverifiable from a plain shell)' : ' and quota'}.`,
    'Keep paid overage, extra usage and credits OFF and leave OpenChamber fallback/Auto routing unset for TokenWise sessions.',
  ];
  return { ok: true, exitCode: pending || usableNow ? 0 : 2, data, lines };
}

// ---------- doctor --------------------------------------------------------------

async function defaultLoadOptions() {
  return (await import('./router.js')).loadOptions();
}

/** Nonmutating readiness check of user config and quota. Never prints credentials. */
export async function doctor(options = {}, deps = {}) {
  const env = deps.env ?? process.env;
  const checks = [];
  const add = (status, name, detail, hints = []) => checks.push({ status, name, detail, ...(hints.length ? { hints } : {}) });
  const installCommand = commandOf('install', deps);
  const finish = () => {
    const failed = checks.some(check => check.status === 'fail');
    const pendingQuota = !failed && checks.some(check => check.status === 'pending');
    const ready = !failed && !pendingQuota;
    const lines = checks.flatMap(check => [`[${check.status}] ${check.name}: ${check.detail}`, ...(check.hints ?? []).map(hint => `       -> ${hint}`)]);
    lines.push(ready
      ? 'Ready: the plugin is registered and an enabled subscription has usable quota. Not verified here: the host\'s model catalog, provider permissions, and per-model limits; if a prompt is blocked, run `explain <sessionID>` for the reason.'
      : pendingQuota
        ? 'Pending: registration and config look right, but quota can only be verified inside OpenChamber (managed mode), so TokenWise is NOT confirmed ready. Send a `tokenwise:` prompt there; if it is blocked, run `explain <sessionID>`.'
        : `Not ready: fix the [fail] items above, then rerun \`${commandOf('doctor', deps)}\`.`);
    return {
      ok: true,
      exitCode: ready ? 0 : failed ? 2 : 3,
      data: {
        ready,
        status: ready ? 'ready' : failed ? 'not-ready' : 'pending',
        checks,
        verified: ['registration', ...(pendingQuota ? [] : ['quota'])],
        unverified: [...(pendingQuota ? ['quota'] : []), 'model catalog', 'provider permissions', 'per-model limits'],
      },
      lines,
    };
  };

  const major = Number((deps.nodeVersion ?? process.versions.node).split('.')[0]);
  add(major >= 22 ? 'ok' : 'fail', 'node', `v${deps.nodeVersion ?? process.versions.node}`, major >= 22 ? [] : ['TokenWise needs Node.js 22 or newer.']);

  const home = deps.homeDir ?? homedir();
  try {
    const status = await callRegistration('pluginStatus', { configHome: configHomeOf(env, home) }, deps);
    add(status.installed ? 'ok' : 'fail', 'plugin registration',
      status.installed ? `registered${status.path ? ` in ${status.path}` : ''}` : `TokenWise is not registered in OpenCode${status.path ? ` (${status.path})` : ''}.`,
      status.installed ? [] : [`Run \`${installCommand}\`.`]);
  } catch (error) {
    if (!(error instanceof SetupError)) throw error;
    add('fail', 'plugin registration', `cannot verify: ${error.message}`, [`Run \`${installCommand}\` or reinstall TokenWise.`]);
  }

  const configPath = configPathOf(env, home);
  let loaded;
  try {
    loaded = await readConfig(configPath);
  } catch (error) {
    if (!(error instanceof SetupError)) throw error;
    add('fail', 'config', error.message, error.hints);
    return finish();
  }
  if (loaded === null) {
    add('fail', 'config', `${configPath} does not exist.`, [`Run \`${installCommand}\`.`]);
    return finish();
  }
  let loadedOptions;
  try {
    loadedOptions = await (deps.loadOptions ?? defaultLoadOptions)();
  } catch (error) {
    add('fail', 'config', `${configPath} is not accepted by the TokenWise loader: ${error?.message ?? 'invalid'}.`);
    return finish();
  }
  add('ok', 'config', configPath);

  const subscriptions = loadedOptions.policy?.subscriptions ?? [];
  if (subscriptions.length === 0) {
    add('fail', 'subscriptions', 'policy.subscriptions is empty, so routing is blocked by design.', [`Run \`${installCommand}\` to detect and confirm subscriptions.`]);
    return finish();
  }
  const auth = authOf(env);
  let snapshot;
  let source;
  let providers;
  if (loaded.value.quotaSource === 'managed') {
    const probe = await probeManaged(env, deps);
    if (!probe.available) {
      add('pending', 'quota source', 'managed (OpenChamber agent usage channel): not reachable from this shell, so quota is unverified.', [
        'This is expected outside an OpenChamber managed process; TokenWise checks quota inside OpenChamber.',
        MANAGED_PREREQUISITE,
        'Verify inside OpenChamber: send a `tokenwise:` prompt; if blocked, run `explain <sessionID>`.',
      ]);
      for (const id of subscriptions) add('pending', describe(id), 'enabled; quota not checked from this shell');
      return finish();
    }
    providers = classifyAll(probe.records, deps.now ?? Date.now, reserveOf(loadedOptions.policy));
    source = 'managed usage channel';
  } else if (loadedOptions.snapshotFile) {
    snapshot = await loadSnapshotFile(loadedOptions.snapshotFile).catch(error => error);
    source = 'snapshotFile';
  } else if (loadedOptions.snapshot !== undefined) {
    snapshot = loadedOptions.snapshot;
    source = 'snapshot';
  } else if (loadedOptions.baseUrl) {
    source = loadedOptions.baseUrl;
  }
  if (!source) {
    add('fail', 'quota source', 'Neither baseUrl, a snapshot, nor quotaSource "managed" is configured, so no quota can be read.', [`Run \`${installCommand} --base-url http://127.0.0.1:PORT\` (or add --managed).`]);
    return finish();
  }
  if (snapshot instanceof SetupError) {
    add('fail', 'quota source', snapshot.message, snapshot.hints);
    return finish();
  }
  try {
    providers ??= await inspectUsage({
      baseUrl: snapshot === undefined ? loadedOptions.baseUrl : undefined,
      headers: loadedOptions.headers,
      snapshot,
      fetchImpl: deps.fetchImpl ?? globalThis.fetch,
      now: deps.now ?? Date.now,
      auth,
      reserve: reserveOf(loadedOptions.policy),
      deps,
    });
  } catch (error) {
    if (!(error instanceof SetupError)) throw error;
    add('fail', 'quota source', error.message, error.hints);
    return finish();
  }
  add('ok', 'quota source', source);
  const anyUsable = subscriptions.some(id => providers.find(provider => provider.id === id)?.state === 'usable');
  for (const id of subscriptions) {
    const provider = providers.find(entry => entry.id === id) ?? { state: 'absent' };
    const detail = stateText(provider) + (provider.limitedModels ? `; ${provider.limitedModels} model-specific limit(s) are exhausted or untrusted` : '');
    add(provider.state === 'usable' ? 'ok' : anyUsable ? 'warn' : 'fail', describe(id), detail);
  }
  for (const provider of providers) {
    if (DISCOVERED.has(provider.state) && !subscriptions.includes(provider.id)) {
      add('warn', describe(provider.id), `quota discovered (${provider.state}) but not enabled`, [`Run \`${installCommand}\` to review and enable it.`]);
    }
  }
  if (auth.kind) add('ok', 'auth', `${auth.kind} is set in this shell; the OpenCode/OpenChamber server process needs it too.`);
  return finish();
}

// ---------- uninstall -----------------------------------------------------------

/** Remove only the managed OpenCode plugin registration; config and state stay. */
export async function uninstall(options = {}, deps = {}) {
  const env = deps.env ?? process.env;
  const home = deps.homeDir ?? homedir();
  const registration = await callRegistration('unregisterPlugin', { configHome: configHomeOf(env, home) }, deps);
  const configPath = configPathOf(env, home);
  const data = { status: registration.changed ? 'uninstalled' : 'unchanged', registration, configPath };
  const lines = [
    registration.changed ? 'TokenWise plugin removed from OpenCode.' : 'TokenWise plugin was not registered; nothing changed.',
    ...(registration.path ? [`  OpenCode config: ${registration.path}`] : []),
    `  Kept: your TokenWise config (${configPath}) and state; delete them yourself if you no longer want them.`,
    'Reload OpenCode or restart the OpenChamber managed instance to finish.',
    `To enable it again: ${commandOf('install', deps)}`,
  ];
  return { ok: true, exitCode: 0, data, lines };
}
