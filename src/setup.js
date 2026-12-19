import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readLocalJson } from './state.js';
import { validateConfig } from './router.js';
import { readManagedUsage } from './managed.js';
import { isBillingWindow } from './usage.js';

const TOOL_HINT = 'Enable the agent usage tool: OpenChamber Settings → General → Usage limits (the agent usage tool).';
const PENDING = 'Quota verification is pending until the first tokenwise: prompt in OpenChamber.';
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
  pending: 'not checked from this shell',
  absent: 'not connected in OpenChamber',
  unavailable: 'connected, but quota is unreadable or older than 5 minutes; check its login in OpenChamber',
  overage: 'extra usage/overage is enabled; turn it off in the provider account first',
  'no-quota': 'reports no subscription quota windows (credit balances do not qualify)',
});

function stateText(provider) {
  const base = STATE_TEXT[provider.state] ?? provider.state;
  return provider.retryAt ? `${base} (${new Date(provider.retryAt).toISOString()})` : base;
}

/** Copy-paste command: npx for an installed package, the checkout script otherwise. */
function commandOf(name, deps = {}) {
  const directory = deps.packageDir ?? packageDirOf();
  if (/(?:^|[\\/])node_modules(?:[\\/]|$)/.test(directory)) return `npx @cdemi/tokenwise ${name}`;
  const script = join(directory, 'bin', 'tokenwise.js');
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

const isAbsolutePath = value => typeof value === 'string' && !value.includes('\0') && isAbsolute(value);
const labelOf = id => SPECS.find(spec => spec.id === id)?.label ?? id;
const describe = id => `${labelOf(id)} (${id})`;
const joinNames = names => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

// ---------- paths and config ----------------------------------------------------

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
  try {
    validateConfig(value);
  } catch (error) {
    throw new SetupError('config_invalid', `${path}: ${error.message}`);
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

async function inspectUsage(env, deps, policy) {
  // Only a shell with no injected connection is pending. A broken or disabled
  // channel is an error, never permission to bypass detection.
  if (!env.OPENCHAMBER_AGENT_TOOL_URL && !env.OPENCHAMBER_AGENT_TOOL_TOKEN) return null;
  const now = deps.now ?? Date.now;
  let records;
  try {
    records = await readManagedUsage({ env, fetchImpl: deps.fetchImpl, now });
  } catch (error) {
    throw new SetupError('usage_failed', error.message, [TOOL_HINT]);
  }
  const reserve = reserveOf(policy);
  const nowMs = typeof now === 'function' ? now() : now;
  return SPECS.map(spec => ({ ...spec, ...classify(spec, records.find(record => record?.providerId === spec.usage), nowMs, reserve) }));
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
    return action === 'pluginStatus'
      ? { path, installed: result?.installed === true, skillBundle: result?.skillBundle }
      : { path, changed: result?.changed === true };
  } catch (error) {
    const reason = typeof error?.message === 'string' && error.message.trim() ? error.message.trim() : 'unknown error';
    const what = { registerPlugin: 'registration', unregisterPlugin: 'removal', pluginStatus: 'status check' }[action];
    throw new SetupError('registration_failed', `OpenCode plugin ${what} failed: ${reason}`);
  }
}

/**
 * One-command setup. Detects usable subscriptions, asks one overage confirmation
 * only when new subscriptions would be enabled, writes the user config, and
 * registers the plugin. Never stores credentials.
 */
export async function install(options = {}, deps = {}) {
  const env = deps.env ?? process.env;
  const log = deps.log ?? (() => {});
  const home = deps.homeDir ?? homedir();
  const configPath = configPathOf(env, home);
  const existing = await readConfig(configPath);
  const config = existing?.value ?? {};
  const currentSubs = config.policy?.subscriptions ?? [];
  const detected = await inspectUsage(env, deps, config.policy);
  const pending = detected === null;
  const providers = detected ?? SPECS.map(spec => ({ ...spec, state: 'pending' }));
  let requestedIds = options.providers;
  if (pending && requestedIds === undefined && currentSubs.length === 0) {
    if (options.yes || !deps.chooseProviders) {
      throw new SetupError('providers_required', 'Cannot detect subscriptions from this shell. Choose your subscriptions with --providers.', [
        `Example for ChatGPT only: ${commandOf('install', deps)} --providers openai --yes (only if paid overage is OFF).`,
        `Supported IDs: ${SPECS.map(spec => spec.id).join(', ')}.`, TOOL_HINT,
      ]);
    }
    log('Cannot detect subscriptions from this shell. Choose only the subscriptions you have connected in OpenChamber:');
    for (const spec of SPECS) log(`  ${describe(spec.id)}`);
    requestedIds = await deps.chooseProviders();
  }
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
  } else if (pending || (restricted && options.yes === true)) {
    added = [];
  }
  const deferred = pending ? [] : candidates.filter(id => !added.includes(id));
  const subscriptions = [...currentSubs, ...added];

  if (subscriptions.length === 0) {
    throw new SetupError('no_subscription', deferred.length > 0
      ? 'Nothing was enabled: policy.subscriptions in your config is explicit, and --yes alone never widens it.'
      : 'No supported subscription with discovered quota was found, so nothing was installed.',
    [
      ...providers.map(provider => `${describe(provider.id)}: ${stateText(provider)}.`),
      ...(deferred.length > 0 ? [`Enable them with: ${commandOf('install', deps)} --yes --providers ${deferred.join(',')}`] : []),
      TOOL_HINT,
    ]);
  }

  const next = { ...config };
  if (added.length) next.policy = { ...config.policy, subscriptions };
  if (!existing || options.enrichment === false) next.enrichment = options.enrichment !== false;
  const configChanged = !existing || JSON.stringify(next) !== JSON.stringify(config);

  if (added.length > 0) {
    const byId = id => providers.find(provider => provider.id === id);
    if (pending) log('Quota cannot be verified from this shell.');
    else {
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
      const confirmed = await deps.confirm(`Confirm that ${overage}?`);
      if (confirmed !== true) throw new SetupError('declined', 'Not confirmed; nothing was changed.');
    }
  }

  if (configChanged) await writeConfig(configPath, next, existing ?? undefined);
  const registration = await callRegistration('registerPlugin',
    { configHome: configHomeOf(env, home), packageDir: deps.packageDir ?? packageDirOf() }, deps);

  const notes = [];
  if (env.TOKENWISE_CONFIG) notes.push('TOKENWISE_CONFIG is set; OpenChamber needs the same variable.');
  if (next.enrichment !== true) notes.push('Public pricing enrichment is off; set "enrichment": true in the config to enable it.');
  const skipped = providers.filter(provider => !subscriptions.includes(provider.id) && !deferred.includes(provider.id));
  const usableNow = providers.some(provider => provider.state === 'usable' && subscriptions.includes(provider.id));
  const quota = pending ? 'pending' : usableNow ? 'verified' : 'not-usable';
  const data = {
    status: configChanged || registration.changed ? 'installed' : 'unchanged',
    ready: usableNow,
    quota,
    configPath,
    configChanged,
    subscriptions,
    added,
    deferred,
    enrichment: next.enrichment === true,
    registration,
    providers: providers.map(({ id, state, retryAt }) => ({ id, state, ...(retryAt ? { retryAt } : {}) })),
  };
  const doctorCommand = commandOf('doctor', deps);
  const lines = [
    pending ? `TokenWise is installed. ${PENDING}`
      : data.status === 'unchanged' ? 'TokenWise is already set up; nothing changed.' : 'TokenWise is set up.',
    `  Config:        ${configPath}${configChanged ? '' : ' (unchanged)'}`,
    '  Quota source:  OpenChamber Settings → General → Usage limits (the agent usage tool)',
    `  Routes through: ${subscriptions.map(id => `${describe(id)}${pending ? ' [quota unverified]' : providers.find(provider => provider.id === id)?.state === 'usable' ? '' : ' [not usable right now]'}`).join(', ')}`,
    ...(registration.path ? [`  OpenCode plugin: ${registration.path}${registration.changed ? '' : ' (already registered)'}`] : []),
    ...deferred.map(id => `  Not enabled:   ${describe(id)} is outside your explicit subscription list; add it with --yes --providers ${id}`),
    ...(pending ? [] : skipped.map(provider => `  Skipped:       ${describe(provider.id)} - ${stateText(provider)}`)),
    ...(pending ? [`  Setup:         ${TOOL_HINT}`]
      : usableNow ? [] : [`  Warning:       not ready: none of your enabled subscriptions has usable quota right now; routing blocks until one does (run \`${doctorCommand}\`).`]),
    ...notes.map(note => `  Note:          ${note}`),
    `Next: restart the managed instance and send a \`tokenwise:\` prompt in OpenChamber. Check registration with \`${doctorCommand}\`.`,
    'Keep paid overage, extra usage and credits OFF and leave OpenChamber fallback/Auto routing unset for TokenWise sessions.',
  ];
  return { ok: true, exitCode: pending || usableNow ? 0 : 2, data, lines };
}

// ---------- doctor --------------------------------------------------------------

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
    const verified = ['registration', 'quota'].filter(item => checks.some(check =>
      check.name === (item === 'registration' ? 'plugin registration' : 'quota source') && check.status === 'ok'));
    const lines = checks.flatMap(check => [`[${check.status}] ${check.name}: ${check.detail}`, ...(check.hints ?? []).map(hint => `       -> ${hint}`)]);
    lines.push(ready
      ? 'Ready: the plugin is registered and an enabled subscription has usable quota. Not verified here: the host\'s model catalog, provider permissions, and per-model limits; if a prompt is blocked, run `explain <sessionID>` for the reason.'
      : pendingQuota
        ? 'Pending: registration and config look right. Send a `tokenwise:` prompt in OpenChamber to verify quota.'
        : `Not ready: fix the [fail] items above, then rerun \`${commandOf('doctor', deps)}\`.`);
    return {
      ok: true,
      exitCode: ready ? 0 : failed ? 2 : 3,
      data: {
        ready,
        status: ready ? 'ready' : failed ? 'not-ready' : 'pending',
        checks,
        verified,
        unverified: ['registration', 'quota', 'model catalog', 'provider permissions', 'per-model limits', 'skill visibility']
          .filter(item => !verified.includes(item)),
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
    const updateHint = [`Run \`${installCommand}\` from the current package, then reload OpenChamber's managed instance.`];
    if (status.skillBundle === 'verified') {
      add('ok', 'skill bundle', 'tokenwise-routing matches the installed registration. Runtime visibility is not checked here.');
    } else if (status.skillBundle === 'legacy') {
      add('warn', 'skill bundle', 'This older registration does not bundle tokenwise-routing.', updateHint);
    } else if (status.skillBundle === 'missing' || status.skillBundle === 'invalid') {
      add('fail', 'skill bundle', `The registered tokenwise-routing asset is ${status.skillBundle}.`, updateHint);
    } else {
      add('warn', 'skill bundle', 'Bundle integrity could not be verified.', updateHint);
    }
  } catch (error) {
    if (!(error instanceof SetupError)) throw error;
    add('fail', 'plugin registration', `cannot verify: ${error.message}`, [`Run \`${installCommand}\` or reinstall TokenWise.`]);
    add('warn', 'skill bundle', 'Bundle integrity could not be verified.');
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
  add('ok', 'config', configPath);

  const subscriptions = loaded.value.policy?.subscriptions ?? [];
  if (subscriptions.length === 0) {
    add('fail', 'subscriptions', 'policy.subscriptions is empty, so routing is blocked by design.', [`Run \`${installCommand}\` to detect and confirm subscriptions.`]);
    return finish();
  }
  let providers;
  try {
    providers = await inspectUsage(env, deps, loaded.value.policy);
  } catch (error) {
    if (!(error instanceof SetupError)) throw error;
    add('fail', 'quota source', error.message, error.hints);
    return finish();
  }
  if (!providers) {
    add('pending', 'quota source', 'This shell cannot access the OpenChamber agent usage tool.', [TOOL_HINT]);
    for (const id of subscriptions) add('pending', describe(id), 'enabled; quota not checked from this shell');
    return finish();
  }
  add('ok', 'quota source', 'OpenChamber Settings → General → Usage limits (the agent usage tool)');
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
    'Reload the managed instance in OpenChamber to finish.',
    `To enable it again: ${commandOf('install', deps)}`,
  ];
  return { ok: true, exitCode: 0, data, lines };
}
