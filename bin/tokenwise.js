#!/usr/bin/env node
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';

const EXIT_OK = 0;
const EXIT_ERROR = 1;
const EXIT_BLOCKED = 2;
const MAX_STDIN_BYTES = 5 * 1024 * 1024;
const MAX_ERROR_CHARS = 800;
const SETUP_COMMANDS = new Set(['install', 'doctor', 'uninstall']);
const COMMANDS = new Set(['route', 'explain', 'feedback', 'observe', 'help', 'version', ...SETUP_COMMANDS]);
const DEMO_SUBSCRIPTIONS = Object.freeze(['openai', 'opencode-go']);

class CliError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CliError';
    this.code = code;
  }
}

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmptyString = value => typeof value === 'string' && value.trim().length > 0;
const finite = value => typeof value === 'number' && Number.isFinite(value);

function messageOf(error) {
  if (error instanceof Error && typeof error.message === 'string' && error.message.trim()) return error.message;
  if (typeof error === 'string' && error.trim()) return error;
  return 'Unexpected error';
}

function redact(text) {
  let result = String(text ?? '');
  const secrets = [];
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== 'string' || value.length < 6) continue;
    if (/(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH)/i.test(key)) secrets.push(value);
  }
  secrets.sort((left, right) => right.length - left.length);
  for (const secret of secrets) {
    if (result.includes(secret)) result = result.split(secret).join('[redacted]');
  }
  result = result
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk|pk|rk|ghp|gho|ghu|github_pat|xox[abpr])[-_][A-Za-z0-9_-]{8,}/gi, '[redacted]')
    .replace(/([?&](?:api[_-]?key|key|token|secret|access_token)=)[^&\s]+/gi, '$1[redacted]')
    .replace(/\b([A-Za-z0-9_-]*(?:api[_-]?key|token|secret|password)[A-Za-z0-9_-]*\s*[:=]\s*)[^\s,;]+/gi, '$1[redacted]');
  return result.length > MAX_ERROR_CHARS ? `${result.slice(0, MAX_ERROR_CHARS)}…` : result;
}

function writeJson(value, pretty) {
  const text = JSON.stringify(value, null, pretty ? 2 : 0);
  process.stdout.write(`${text === undefined ? 'null' : text}\n`);
}

function writeError(code, message) {
  const safe = redact(message);
  process.stderr.write(`${JSON.stringify({ error: { code, message: safe } })}\n`);
}

async function readStdinText() {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > MAX_STDIN_BYTES) throw new CliError('input_error', 'Standard input exceeds the 5 MiB limit');
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) throw new CliError('input_error', 'Expected a JSON request on standard input');
  return text;
}

function parseJsonInput(text) {
  try {
    return JSON.parse(text);
  } catch (error) {
    const position = /position (\d+)/i.exec(messageOf(error))?.[1];
    throw new CliError('input_error', position
      ? `Standard input is not valid JSON (at position ${position})`
      : 'Standard input is not valid JSON');
  }
}

function parseArgs(argv) {
  const flags = {
    config: undefined, stateDir: undefined, demo: false, pretty: false, help: false, version: false,
    baseUrl: undefined, yes: false, noEnrichment: false, json: false, managed: false, providers: undefined,
  };
  const positional = [];
  let command;
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--') {
      positional.push(...argv.slice(index + 1));
      break;
    }
    if (argument === '-h' || argument === '--help') {
      flags.help = true;
    } else if (argument === '-v' || argument === '--version') {
      flags.version = true;
    } else if (argument === '--pretty') {
      flags.pretty = true;
    } else if (argument === '--demo') {
      flags.demo = true;
    } else if (argument === '--yes' || argument === '-y') {
      flags.yes = true;
    } else if (argument === '--no-enrichment') {
      flags.noEnrichment = true;
    } else if (argument === '--json') {
      flags.json = true;
    } else if (argument === '--managed') {
      flags.managed = true;
    } else if (argument === '--providers' || argument.startsWith('--providers=')) {
      const value = argument === '--providers' ? argv[++index] : argument.slice('--providers='.length);
      if (!nonEmptyString(value) || value.includes('\0')) throw new CliError('usage_error', '--providers requires a comma-separated list such as openai,claude-agent');
      if (flags.providers !== undefined) throw new CliError('usage_error', '--providers may only be provided once');
      flags.providers = value.split(',').map(item => item.trim()).filter(Boolean);
    } else if (argument === '--base-url' || argument.startsWith('--base-url=')) {
      const value = argument === '--base-url' ? argv[++index] : argument.slice('--base-url='.length);
      if (!nonEmptyString(value) || value.includes('\0')) throw new CliError('usage_error', '--base-url requires a loopback URL such as http://127.0.0.1:3000');
      if (flags.baseUrl !== undefined) throw new CliError('usage_error', '--base-url may only be provided once');
      flags.baseUrl = value;
    } else if (argument === '--config' || argument.startsWith('--config=')) {
      const value = argument === '--config' ? argv[++index] : argument.slice('--config='.length);
      if (!nonEmptyString(value) || value.includes('\0')) throw new CliError('usage_error', '--config requires a file path');
      if (flags.config !== undefined) throw new CliError('usage_error', '--config may only be provided once');
      flags.config = value;
    } else if (argument === '--state-dir' || argument.startsWith('--state-dir=')) {
      const value = argument === '--state-dir' ? argv[++index] : argument.slice('--state-dir='.length);
      if (!nonEmptyString(value) || value.includes('\0')) throw new CliError('usage_error', '--state-dir requires a directory path');
      if (flags.stateDir !== undefined) throw new CliError('usage_error', '--state-dir may only be provided once');
      flags.stateDir = value;
    } else if (argument.startsWith('-')) {
      throw new CliError('usage_error', `Unknown option: ${argument.split('=')[0]}`);
    } else if (command === undefined && COMMANDS.has(argument)) {
      command = argument;
    } else if (command === undefined) {
      throw new CliError('usage_error', `Unknown command: ${argument}`);
    } else {
      positional.push(argument);
    }
  }
  return { command, positional, flags };
}

function generalHelp() {
  return `TokenWise CLI — one-command setup, routing dry runs and explicit outcome feedback.

Quick start (needs a running OpenChamber with your subscription connected):
  tokenwise install            Detect subscriptions, write config, register plugin.
  tokenwise doctor             Check config and quota readiness (read-only).
  tokenwise uninstall          Remove only the plugin registration.

Usage:
  tokenwise install [--base-url <url> | --managed] [--providers <ids>] [--yes] [--no-enrichment] [--json]
  tokenwise doctor [--json]
  tokenwise uninstall [--json]
  tokenwise route [options] < request.json
  tokenwise explain <sessionID> [options]
  tokenwise feedback [options] < observation.json   (alias: observe)
  tokenwise help [command]
  tokenwise --version

Commands:
  install   See "tokenwise help install". Exit 0 ready (or managed and pending
            its first in-OpenChamber check), 2 installed but no usable quota,
            1 error (nothing partial is written before confirmation).
  doctor    Exit 0 ready, 2 not ready, 3 pending (managed quota can only be
            verified inside OpenChamber), 1 error. Never changes anything.
  uninstall Removes only the OpenCode plugin registration; config and state stay.
  route     Dry-run routing from stdin JSON: prompt, models (or modelsSearch
            with an OpenChamber models.search envelope), optional task,
            override, exclude, sessionID and usageRead/usage/snapshot. Returns
            JSON; exit 0 route, exit 2 blocked (stdout includes retryAt if any),
            exit 1 invalid input/config/runtime error (JSON on stderr).
  explain   Print the latest saved explanation JSON for sessionID (or null).
  feedback  Record an explicit outcome observation for quality learning
            (requires providerID, id and boolean ok; alias observe).

Options:
  --config <path>   Read options JSON (sets TOKENWISE_CONFIG).
  --state-dir <dir> Override the private state directory.
  --demo            Offline route demo with synthetic time-relative models and
                    quotas in a temporary state directory that is deleted; no
                    user config is read and nothing is dispatched.
  --pretty          Pretty-print JSON output.
  -h, --help        Show help (per command after a command).
  -v, --version     Print package version.

Route request fields:
  prompt (required), models OR modelsSearch, task, override
  ("provider/id[#variant]" or {providerID,id,variant?}), exclude,
  sessionID, usageRead/usage/snapshot. modelsSearch and usageRead accept the
  successful OpenChamber tool envelopes; failed ok:false envelopes are rejected.

Feedback request fields:
  providerID, id, ok (boolean) required; optional variant, at, latencyMs,
  quality (0..1), cooldownUntil, kind. Outcomes are only learned from explicit
  feedback.

The CLI never invokes a model, runs a shell, or starts a daemon.
`;
}

function installHelp() {
  return `Usage: tokenwise install [--base-url <url> | --managed] [--providers <ids>] [--yes]
                         [--no-enrichment] [--config <path>] [--json]

Detects the OpenChamber quota host (--base-url, TOKENWISE_BASE_URL, your config,
else http://127.0.0.1:3000; loopback only) and enables the subscriptions that
report fresh quota: Codex -> openai, Claude -> claude-agent, OpenCode Go ->
opencode-go (exact deepseek-v4.1-flash only). Providers with extra usage/overage
active are never enabled.

Managed OpenChamber: with no source given, install prefers OpenChamber's managed
usage channel when this shell has it. If the default host is unreachable and you
are at a terminal, it offers managed setup. --managed installs it explicitly
(quotaSource "managed") for ALL three recognized providers, or only those in
--providers openai,claude-agent,opencode-go; quota cannot be checked from a
plain shell, so the install reports "pending" until TokenWise's first in-
OpenChamber check. Prerequisite: enable OpenChamber's Agent usage tool.
--providers also narrows which detected providers are enabled in other modes.

Before enabling a NEW subscription you confirm once that paid overage, extra
usage and credits are OFF (--yes asserts this in automation). A rerun with
nothing new asks nothing, and --yes never widens an existing explicit
policy.subscriptions list unless --providers names the additions. TokenWise
cannot verify or change billing settings.

Writes ~/.config/tokenwise/config.json (or $XDG_CONFIG_HOME/tokenwise, or
--config/TOKENWISE_CONFIG) atomically with mode 600, never overwriting a file it
cannot parse; existing keys and subscriptions are preserved. New configs enable
public pricing enrichment (anonymous fetches of public model prices from
models.dev and opencode.ai); --no-enrichment opts out. Then registers the plugin
in your user-level OpenCode config. Auth for a protected host is read from
TOKENWISE_CLIENT_TOKEN or TOKENWISE_COOKIE and is never printed or stored; the
OpenCode/OpenChamber server process needs the same variable.
`;
}

function doctorHelp() {
  return `Usage: tokenwise doctor [--config <path>] [--json]

Read-only check of Node, your TokenWise config, and quota readiness for each
enabled subscription, plus plugin registration. Exit 0 ready, 2 not ready, 3 pending
(managed quota is verifiable only inside OpenChamber), 1 error. Prints no secrets.
`;
}

function uninstallHelp() {
  return `Usage: tokenwise uninstall [--json]

Removes only the TokenWise plugin entry from your user-level OpenCode config.
Your TokenWise config and state are left untouched.
`;
}

function routeHelp() {
  return `Usage: tokenwise route [--config <path>] [--state-dir <dir>] [--demo] [--pretty] < request.json

Reads one JSON request from stdin and calls the TokenWise router dry-run.
Required: prompt and models (or modelsSearch with an OpenChamber models.search
result, or --demo for synthetic models). Optional: task, override, exclude,
sessionID, and usageRead/usage/snapshot (an OpenChamber usage.read result).

Exit 0 for a route, exit 2 for blocked with the router JSON on stdout (retryAt
included when reported), exit 1 for errors with sanitized JSON on stderr.
--demo ignores user config, uses synthetic time-relative quotas and models, and
removes its temporary state directory afterwards.
`;
}

function explainHelp() {
  return `Usage: tokenwise explain <sessionID> [--config <path>] [--state-dir <dir>] [--pretty]

Calls the runtime explain(sessionID) method and prints the saved explanation as
JSON (or null when no explanation exists).
`;
}

function feedbackHelp() {
  return `Usage: tokenwise feedback [--config <path>] [--state-dir <dir>] [--pretty] < observation.json
       tokenwise observe [--config <path>] [--state-dir <dir>] [--pretty] < observation.json

Records an explicit outcome observation via the runtime observe(providerID, id,
ok, ...). Requires providerID, id and boolean ok; optional variant, at,
latencyMs, quality (0..1), cooldownUntil and kind. Prints a JSON
{"status":"observed","observation":...} result.
`;
}

function helpFor(command) {
  if (command === 'route') return routeHelp();
  if (command === 'explain') return explainHelp();
  if (command === 'feedback' || command === 'observe') return feedbackHelp();
  if (command === 'install') return installHelp();
  if (command === 'doctor') return doctorHelp();
  if (command === 'uninstall') return uninstallHelp();
  return generalHelp();
}

async function packageVersion() {
  try {
    const raw = await readFile(new URL('../package.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw);
    return typeof parsed.version === 'string' && parsed.version ? parsed.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function parseModelRef(value, label = 'override') {
  if (value === undefined) return undefined;
  if (typeof value === 'string') {
    const match = /^([^/\s#]+)\/([^\s#]+)(?:#([^\s#]+))?$/.exec(value);
    if (!match) throw new CliError('input_error', `${label} must be a model reference "provider/id" or "provider/id#variant"`);
    return { providerID: match[1], id: match[2], ...(match[3] ? { variant: match[3] } : {}) };
  }
  if (!isRecord(value)) throw new CliError('input_error', `${label} must be a model reference or object`);
  if (!nonEmptyString(value.providerID) || !nonEmptyString(value.id)) {
    throw new CliError('input_error', `${label} must include providerID and id`);
  }
  if (value.variant !== undefined && !nonEmptyString(value.variant)) {
    throw new CliError('input_error', `${label}.variant must be a non-empty string`);
  }
  return {
    providerID: value.providerID,
    id: value.id,
    ...(value.variant !== undefined ? { variant: value.variant } : {}),
  };
}

function validateTask(task) {
  if (task === undefined) return undefined;
  if (!isRecord(task)) throw new CliError('input_error', 'task must be a JSON object');
  if (task.complexity !== undefined && !['routine', 'standard', 'complex'].includes(task.complexity)) {
    throw new CliError('input_error', 'task.complexity must be "routine", "standard", or "complex"');
  }
  if (task.role !== undefined && !['lead', 'child', 'regular'].includes(task.role)) {
    throw new CliError('input_error', 'task.role must be "lead", "child", or "regular"');
  }
  return task;
}

function validateExclude(exclude) {
  if (exclude === undefined) return undefined;
  if (!Array.isArray(exclude) || !exclude.every(nonEmptyString)) {
    throw new CliError('input_error', 'exclude must be an array of "provider/id" strings');
  }
  return exclude;
}

function validateSessionID(sessionID, label = 'sessionID') {
  if (sessionID === undefined) return undefined;
  if (typeof sessionID !== 'string' || sessionID.length === 0 || sessionID.length > 1024) {
    throw new CliError('input_error', `${label} must be a non-empty string of at most 1024 characters`);
  }
  return sessionID;
}

function failureDetail(envelope) {
  const error = envelope?.error;
  if (typeof error === 'string' && error.trim()) return `: ${error.trim()}`;
  if (isRecord(error) && typeof error.message === 'string' && error.message.trim()) return `: ${error.message.trim()}`;
  return '';
}

function envelopeFailure(label, envelope) {
  return new CliError('input_error', `${label} reported failure (ok:false)${failureDetail(envelope)}`);
}

function snapshotFromPayload(payload) {
  for (const key of ['snapshot', 'usageRead', 'usage']) {
    if (!Object.hasOwn(payload, key) || payload[key] === undefined) continue;
    const value = payload[key];
    if (Array.isArray(value)) return value;
    if (!isRecord(value)) throw new CliError('input_error', `${key} must be the JSON object returned by usage.read`);
    if (value.ok === false) throw envelopeFailure('usage.read', value);
    if (Array.isArray(value.providers)) return value;
    if (value.schemaVersion !== 1 || value.ok !== true || value.action !== 'usage.read'
      || !isRecord(value.data) || !Array.isArray(value.data.providers)) {
      throw new CliError('input_error', `${key} must be a usage.read result or successful v1 envelope`);
    }
    return value;
  }
  return undefined;
}

const PROVIDER_ALIASES = new Map([
  ['openai', 'openai'], ['claude-agent', 'claude-agent'], ['claude', 'claude-agent'],
  ['claude agent', 'claude-agent'], ['opencode-go', 'opencode-go'], ['opencode go', 'opencode-go'],
]);

function canonicalProvider(value) {
  if (!nonEmptyString(value)) return undefined;
  return PROVIDER_ALIASES.get(value.trim().toLowerCase());
}

function parseModelField(value, label) {
  if (value === undefined) return undefined;
  if (!nonEmptyString(value)) throw new CliError('input_error', `${label} must be a non-empty string`);
  const slash = value.indexOf('/');
  if (slash < 0) return { id: value };
  if (slash === 0 || slash === value.length - 1) {
    throw new CliError('input_error', `${label} has an invalid qualified model reference`);
  }
  return { provider: value.slice(0, slash), id: value.slice(slash + 1) };
}

function adaptSearchEntry(entry, index) {
  const label = `modelsSearch.models[${index}]`;
  if (!isRecord(entry)) throw new CliError('input_error', `${label} must be an object`);
  for (const field of ['id', 'modelID', 'providerID', 'providerId', 'provider']) {
    if (entry[field] !== undefined && !nonEmptyString(entry[field])) {
      throw new CliError('input_error', `${label}.${field} must be a non-empty string`);
    }
  }
  const idField = parseModelField(entry.id, `${label}.id`);
  const modelField = parseModelField(entry.modelID, `${label}.modelID`);
  const idProvider = idField?.provider === undefined ? undefined : canonicalProvider(idField.provider) ?? idField.provider;
  const modelProvider = modelField?.provider === undefined ? undefined : canonicalProvider(modelField.provider) ?? modelField.provider;
  const providerID = nonEmptyString(entry.providerID) ? canonicalProvider(entry.providerID) ?? entry.providerID.trim() : undefined;
  const providerId = nonEmptyString(entry.providerId) ? canonicalProvider(entry.providerId) ?? entry.providerId.trim() : undefined;
  const displayField = canonicalProvider(entry.provider);
  const providers = [providerID, providerId, idProvider, modelProvider, displayField]
    .filter(value => value !== undefined);
  if (new Set(providers).size > 1) {
    throw new CliError('input_error', `${label} has conflicting provider fields`);
  }
  const ids = [idField?.id, modelField?.id].filter(value => value !== undefined);
  if (new Set(ids).size > 1) {
    throw new CliError('input_error', `${label} has conflicting model id fields`);
  }
  const provider = providerID ?? providerId ?? idProvider ?? modelProvider
    ?? displayField ?? (nonEmptyString(entry.provider) ? entry.provider.trim() : undefined);
  const id = idField?.id ?? modelField?.id;
  if (!provider || !id) throw new CliError('input_error', `${label} must identify a provider and model id`);
  // Override only identity (display provider -> id, qualified id -> unqualified)
  // and let normalizeCatalog apply its own price/capability/guardrail rules.
  return { ...entry, provider, id };
}

function searchModelsFrom(search) {
  if (Array.isArray(search)) return search;
  if (!isRecord(search)) throw new CliError('input_error', 'modelsSearch must be an OpenChamber models.search result');
  const envelope = Object.hasOwn(search, 'ok') || Object.hasOwn(search, 'schemaVersion') || Object.hasOwn(search, 'action');
  if (!envelope) {
    if (Array.isArray(search.models)) return search.models;
    throw new CliError('input_error', 'modelsSearch must be a models.search result with a models array');
  }
  if (search.ok === false) throw envelopeFailure('models.search', search);
  if (search.schemaVersion !== 1 || search.ok !== true || search.action !== 'models.search') {
    throw new CliError('input_error', 'modelsSearch envelope must be ok:true, schemaVersion:1, action:"models.search"');
  }
  if (!isRecord(search.data) || !Array.isArray(search.data.models)) {
    throw new CliError('input_error', 'models.search envelope data must contain a models array');
  }
  return search.data.models;
}

function bridgeModelsSearch(search) {
  return searchModelsFrom(search).map(adaptSearchEntry);
}

function demoModels(now) {
  const day = 24 * 60 * 60 * 1000;
  return [
    {
      provider: 'openai', id: 'gpt-5-demo-fast', name: 'Synthetic OpenAI Fast (demo)',
      variants: ['low', 'medium'], price: { input: 0.25, output: 2 }, context: 400000,
      tools: true, image: true, reasoning: true, available: true, released: now - 30 * day,
    },
    {
      provider: 'openai', id: 'gpt-5-demo-pro', name: 'Synthetic OpenAI Pro (demo)',
      variants: ['high', 'max'], price: { input: 2, output: 10 }, context: 400000,
      tools: true, image: true, reasoning: true, available: true, released: now - 10 * day,
    },
    {
      provider: 'claude-agent', id: 'claude-demo-sonnet', name: 'Synthetic Claude Sonnet (demo)',
      variants: ['low', 'high'], price: { input: 1, output: 5 }, context: 200000,
      tools: true, image: true, reasoning: true, available: true, released: now - 20 * day,
    },
    {
      provider: 'opencode-go', id: 'deepseek-v4.1-flash', name: 'Synthetic OpenCode Go Flash (demo)',
      variants: ['medium', 'high'], price: { input: 0.1, output: 0.4 }, context: 128000,
      tools: true, image: false, reasoning: true, available: true, released: now - 15 * day,
    },
  ];
}

function demoSnapshot(now) {
  const window = (remainingPercent, windowSeconds, resetInMs) => {
    const resetAt = now + resetInMs;
    return {
      usedPercent: 100 - remainingPercent,
      remainingPercent,
      windowSeconds,
      resetAt,
      resetAfterSeconds: Math.floor(resetInMs / 1000),
    };
  };
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  const provider = (providerId, providerName, windows) => ({
    providerId,
    providerName,
    ok: true,
    configured: true,
    fetchedAt: now,
    planLabel: 'synthetic demo',
    usage: { windows },
  });
  return {
    providers: [
      provider('codex', 'Codex', {
        '5h': window(65, 5 * 60 * 60, 15 * minute),
        weekly: window(80, 7 * 24 * 60 * 60, 3 * day),
      }),
      provider('claude', 'Claude', {
        '5h': window(70, 5 * 60 * 60, 25 * minute),
        '7d': window(85, 7 * 24 * 60 * 60, 4 * day),
      }),
      provider('opencode-go', 'OpenCode Go', {
        '5h': window(55, 5 * 60 * 60, 20 * minute),
        weekly: window(75, 7 * 24 * 60 * 60, 5 * day),
        monthly: window(90, 30 * 24 * 60 * 60, 20 * day),
      }),
    ],
  };
}

function rawModelsFromPayload(payload, demo) {
  if (Object.hasOwn(payload, 'models') && payload.models !== undefined) {
    if (Array.isArray(payload.models)) {
      const searchEntries = payload.models.some(entry => isRecord(entry)
        && typeof entry.id === 'string' && entry.id.includes('/'));
      return { source: searchEntries ? 'search' : 'catalog', value: payload.models };
    }
    if (isRecord(payload.models)) return { source: 'search', value: payload.models };
    throw new CliError('input_error', 'models must be an array of model records');
  }
  if (Object.hasOwn(payload, 'modelsSearch') && payload.modelsSearch !== undefined) {
    return { source: 'search', value: payload.modelsSearch };
  }
  if (demo) return { source: 'catalog', value: demoModels(Date.now()) };
  throw new CliError('input_error', 'models is required (provide a models array or modelsSearch from OpenChamber models.search)');
}

async function normalizeModels(raw) {
  let catalogModule;
  try {
    catalogModule = await import('../src/catalog.js');
  } catch (error) {
    throw new CliError('runtime_error', `TokenWise catalog runtime is unavailable: ${messageOf(error)}`);
  }
  if (typeof catalogModule.normalizeCatalog !== 'function') {
    throw new CliError('runtime_error', 'TokenWise catalog runtime does not export normalizeCatalog');
  }
  let normalized;
  try {
    normalized = await catalogModule.normalizeCatalog(raw);
  } catch (error) {
    throw new CliError('input_error', `Models could not be normalized: ${messageOf(error)}`);
  }
  if (!Array.isArray(normalized)) throw new CliError('runtime_error', 'normalizeCatalog did not return an array');
  return normalized;
}

function parseRoutePayload(payload, { demo }) {
  if (!isRecord(payload)) throw new CliError('input_error', 'Request JSON must be an object');
  if (typeof payload.prompt !== 'string' || payload.prompt.trim().length === 0) {
    throw new CliError('input_error', 'prompt must be a non-empty string');
  }
  const task = validateTask(payload.task);
  const override = parseModelRef(payload.override);
  const exclude = validateExclude(payload.exclude);
  const sessionID = validateSessionID(payload.sessionID);
  const snapshot = snapshotFromPayload(payload);
  const rawModels = rawModelsFromPayload(payload, demo);
  return { prompt: payload.prompt, task, override, exclude, sessionID, snapshot, rawModels };
}

function parseObservationPayload(payload) {
  if (!isRecord(payload)) throw new CliError('input_error', 'Observation JSON must be an object');
  if (!nonEmptyString(payload.providerID)) throw new CliError('input_error', 'providerID must be a non-empty string');
  if (!nonEmptyString(payload.id)) throw new CliError('input_error', 'id must be a non-empty model id');
  if (typeof payload.ok !== 'boolean') {
    throw new CliError('input_error', 'ok must be an explicit boolean describing the observed outcome');
  }
  const observation = { providerID: payload.providerID, id: payload.id, ok: payload.ok };
  const optional = [
    ['variant', value => nonEmptyString(value), 'variant must be a non-empty string'],
    ['at', value => finite(value) && value >= 0, 'at must be a non-negative epoch millisecond number'],
    ['latencyMs', value => finite(value) && value >= 0, 'latencyMs must be a non-negative number'],
    ['quality', value => finite(value) && value >= 0 && value <= 1, 'quality must be a number between 0 and 1'],
    ['cooldownUntil', value => finite(value) && value >= 0, 'cooldownUntil must be a non-negative epoch millisecond number'],
    ['kind', value => nonEmptyString(value), 'kind must be a non-empty string'],
  ];
  for (const [key, valid, message] of optional) {
    if (payload[key] === undefined) continue;
    if (!valid(payload[key])) throw new CliError('input_error', message);
    observation[key] = payload[key];
  }
  return observation;
}

async function loadRuntime() {
  let runtime;
  try {
    runtime = await import('../src/router.js');
  } catch (error) {
    throw new CliError('runtime_error', `TokenWise runtime is unavailable: ${messageOf(error)}`);
  }
  if (typeof runtime.createRouter !== 'function' || typeof runtime.loadOptions !== 'function') {
    throw new CliError('runtime_error', 'TokenWise runtime does not export createRouter and loadOptions');
  }
  return runtime;
}

async function optionsFromRuntime(runtime, parsed, snapshot) {
  let options;
  try {
    options = await runtime.loadOptions();
  } catch (error) {
    throw new CliError('config_error', messageOf(error) || 'Unable to load TokenWise configuration');
  }
  if (!isRecord(options)) options = {};
  const adjusted = { ...options };
  if (parsed.flags.stateDir !== undefined) adjusted.stateDir = parsed.flags.stateDir;
  if (snapshot !== undefined) {
    adjusted.snapshot = snapshot;
    delete adjusted.snapshotFile;
  }
  return adjusted;
}

async function createRouterChecked(runtime, options) {
  try {
    const router = await runtime.createRouter(options);
    if (!isRecord(router)) throw new Error('createRouter did not return a router');
    return router;
  } catch (error) {
    throw new CliError('runtime_error', `Unable to initialize TokenWise runtime: ${messageOf(error)}`);
  }
}

async function runRoute(parsed) {
  if (parsed.positional.length > 0) throw new CliError('usage_error', 'route does not accept positional arguments; provide JSON on stdin');
  if (parsed.flags.demo && parsed.flags.stateDir !== undefined) {
    throw new CliError('usage_error', '--demo cannot be combined with --state-dir; demo state is always temporary');
  }
  if (parsed.flags.demo && parsed.flags.config !== undefined) {
    throw new CliError('usage_error', '--demo cannot be combined with --config; demo ignores user configuration');
  }
  const payload = parseJsonInput(await readStdinText());
  const request = parseRoutePayload(payload, { demo: parsed.flags.demo });
  const bridgeSource = request.rawModels.source === 'search'
    ? bridgeModelsSearch(request.rawModels.value)
    : request.rawModels.value;
  const models = await normalizeModels(bridgeSource);
  const routeArgs = { prompt: request.prompt, models };
  if (request.task !== undefined) routeArgs.task = request.task;
  if (request.override !== undefined) routeArgs.override = request.override;
  if (request.exclude !== undefined) routeArgs.exclude = request.exclude;
  if (request.sessionID !== undefined) routeArgs.sessionID = request.sessionID;

  let result;
  if (parsed.flags.demo) {
    // Demo mode is completely self-contained: it ignores user config, writes
    // only to a temporary private state directory, and removes it afterwards.
    const tempDir = await mkdtemp(join(tmpdir(), 'tokenwise-demo-'));
    try {
      const runtime = await loadRuntime();
      const options = {
        stateDir: tempDir,
        policy: { subscriptions: [...DEMO_SUBSCRIPTIONS] },
        snapshot: demoSnapshot(Date.now()),
        enrichment: false,
      };
      const router = await createRouterChecked(runtime, options);
      result = await router.route(routeArgs);
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  } else {
    const runtime = await loadRuntime();
    const options = await optionsFromRuntime(runtime, parsed, request.snapshot);
    const router = await createRouterChecked(runtime, options);
    try {
      result = await router.route(routeArgs);
    } catch (error) {
      throw new CliError('runtime_error', `Routing failed: ${messageOf(error)}`);
    }
  }
  if (!isRecord(result) || (result.status !== 'route' && result.status !== 'blocked')) {
    throw new CliError('runtime_error', 'TokenWise router returned an unexpected result');
  }
  const output = parsed.flags.demo ? { ...result, demo: true } : result;
  writeJson(output, parsed.flags.pretty);
  return result.status === 'blocked' ? EXIT_BLOCKED : EXIT_OK;
}

async function runExplain(parsed) {
  if (parsed.flags.demo) throw new CliError('usage_error', '--demo is only supported by route');
  if (parsed.positional.length !== 1) throw new CliError('usage_error', 'explain requires exactly one sessionID');
  const sessionID = validateSessionID(parsed.positional[0], 'sessionID');
  const runtime = await loadRuntime();
  const options = await optionsFromRuntime(runtime, parsed, undefined);
  const router = await createRouterChecked(runtime, options);
  let result;
  try {
    result = await router.explain(sessionID);
  } catch (error) {
    throw new CliError('runtime_error', `Explain failed: ${messageOf(error)}`);
  }
  writeJson(result === undefined ? null : result, parsed.flags.pretty);
  return EXIT_OK;
}

async function runFeedback(parsed) {
  if (parsed.flags.demo) throw new CliError('usage_error', '--demo is only supported by route');
  if (parsed.positional.length > 0) throw new CliError('usage_error', 'feedback does not accept positional arguments; provide JSON on stdin');
  const payload = parseJsonInput(await readStdinText());
  const observation = parseObservationPayload(payload);
  const runtime = await loadRuntime();
  const options = await optionsFromRuntime(runtime, parsed, undefined);
  const router = await createRouterChecked(runtime, options);
  let result;
  try {
    result = await router.observe(observation);
  } catch (error) {
    throw new CliError('runtime_error', `Feedback failed: ${messageOf(error)}`);
  }
  const output = { status: 'observed', observation };
  if (result !== undefined) output.result = result;
  writeJson(output, parsed.flags.pretty);
  return EXIT_OK;
}

async function askYesNo(question) {
  const { createInterface } = await import('node:readline/promises');
  const readline = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(?:es)?$/i.test((await readline.question(`${question} [y/N] `)).trim());
  } finally {
    readline.close();
  }
}

function writeSetupError(error, json) {
  const hints = Array.isArray(error.hints) ? error.hints.map(redact) : [];
  const message = redact(error.message);
  if (json) {
    process.stderr.write(`${JSON.stringify({ error: { code: error.code, message, ...(hints.length ? { hints } : {}) } })}\n`);
  } else {
    process.stderr.write([`Error: ${message}`, ...hints.map(hint => `  - ${hint}`)].join('\n') + '\n');
  }
}

async function runSetup(parsed) {
  const { command, flags } = parsed;
  if (parsed.positional.length > 0) throw new CliError('usage_error', `${command} does not accept positional arguments`);
  if (flags.demo || flags.stateDir !== undefined) throw new CliError('usage_error', `--demo and --state-dir are not supported by ${command}`);
  if (command !== 'install' && (flags.baseUrl !== undefined || flags.yes || flags.noEnrichment || flags.managed || flags.providers !== undefined)) {
    throw new CliError('usage_error', '--base-url, --yes, --no-enrichment, --managed and --providers are only supported by install');
  }
  let setup;
  try {
    setup = await import('../src/setup.js');
  } catch (error) {
    throw new CliError('runtime_error', `TokenWise setup module is unavailable: ${messageOf(error)}`);
  }
  const progress = flags.json ? process.stderr : process.stdout;
  const deps = { log: line => progress.write(`${redact(line)}\n`) };
  // Without --yes, the overage confirmation needs a real terminal; piped input never counts as consent.
  if (command === 'install' && !flags.yes && process.stdin.isTTY && process.stdout.isTTY) deps.confirm = askYesNo;
  try {
    const result = command === 'install'
      ? await setup.install({
        baseUrl: flags.baseUrl, yes: flags.yes, managed: flags.managed, providers: flags.providers,
        enrichment: flags.noEnrichment ? false : undefined,
      }, deps)
      : await setup[command]({}, deps);
    if (flags.json) writeJson(result.data, flags.pretty);
    else process.stdout.write(`${result.lines.map(redact).join('\n')}\n`);
    return result.exitCode;
  } catch (error) {
    if (error?.name !== 'SetupError') throw new CliError('runtime_error', messageOf(error));
    writeSetupError(error, flags.json);
    return EXIT_ERROR;
  }
}

async function main(argv) {
  try {
    const parsed = parseArgs(argv);
    if (parsed.flags.version) {
      process.stdout.write(`${await packageVersion()}\n`);
      return EXIT_OK;
    }
    if (parsed.flags.config !== undefined) {
      process.env.TOKENWISE_CONFIG = resolve(parsed.flags.config);
    }
    if (parsed.flags.stateDir !== undefined) parsed.flags.stateDir = resolve(parsed.flags.stateDir);

    let command = parsed.command;
    if (parsed.flags.help) {
      process.stdout.write(helpFor(command));
      return EXIT_OK;
    }
    if (!SETUP_COMMANDS.has(parsed.command) && (parsed.flags.baseUrl !== undefined || parsed.flags.yes
      || parsed.flags.noEnrichment || parsed.flags.json || parsed.flags.managed || parsed.flags.providers !== undefined)) {
      throw new CliError('usage_error', '--base-url, --yes, --no-enrichment, --managed, --providers and --json are only supported by install, doctor and uninstall');
    }
    if (command === undefined) {
      command = process.stdin.isTTY ? 'help' : 'route';
    }
    if (command === 'help') {
      if (parsed.positional.length > 1) throw new CliError('usage_error', 'help accepts at most one command name');
      const target = parsed.positional[0];
      if (target !== undefined && !COMMANDS.has(target)) throw new CliError('usage_error', `Unknown command: ${target}`);
      process.stdout.write(helpFor(target));
      return EXIT_OK;
    }
    if (command === 'version') {
      if (parsed.positional.length > 0) throw new CliError('usage_error', 'version does not accept arguments');
      process.stdout.write(`${await packageVersion()}\n`);
      return EXIT_OK;
    }
    if (SETUP_COMMANDS.has(command)) return await runSetup({ ...parsed, command });
    if (command === 'route') return await runRoute(parsed);
    if (command === 'explain') return await runExplain(parsed);
    if (command === 'feedback' || command === 'observe') return await runFeedback(parsed);
    throw new CliError('usage_error', `Unknown command: ${command}`);
  } catch (error) {
    if (error instanceof CliError) {
      writeError(error.code, error.message);
    } else {
      writeError('runtime_error', messageOf(error));
    }
    return EXIT_ERROR;
  }
}

process.exitCode = await main(process.argv.slice(2));
