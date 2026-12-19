import { readUsage } from './usage.js';

const AGENT_TOOL_PATH = '/api/openchamber/agent-tool';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
// OpenChamber's usage.read lists providers for up to 10s and each provider
// read for up to 30s. Keep a bound while allowing the host to finish.
const REQUEST_TIMEOUT_MS = 45_000;
const MAX_RESPONSE_CHARS = 8 * 1024 * 1024;

export const MISSING_ENV_MESSAGE = 'TokenWise needs OpenChamber with the agent usage tool enabled. OpenChamber Settings → General → Usage limits (the agent usage tool). The managed connection is missing.';
const INVALID_URL_MESSAGE = 'Managed quota source is unavailable: OpenChamber managed tool URL is not a loopback agent-tool endpoint.';
export const DISABLED_MESSAGE = 'Quota access is disabled. Enable the agent usage tool in OpenChamber Settings → General → Usage limits (the agent usage tool).';
const REQUEST_FAILED_MESSAGE = 'Managed quota source is unavailable: OpenChamber managed tool request failed.';
const BAD_RESPONSE_MESSAGE = 'Managed quota source is unavailable: OpenChamber returned an invalid usage response.';
const INVALID_REQUEST_MESSAGE = 'Managed quota source request is invalid.';

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function managedEndpoint(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw !== raw.trim()) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) return null;
  if (url.username !== '' || url.password !== '') return null;
  if (url.pathname !== AGENT_TOOL_PATH) return null;
  if (url.search !== '' || url.hash !== '') return null;
  return url;
}

function managedToken(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  if (/[\s\u0000-\u001f\u007f]/.test(raw)) return null;
  return raw;
}

export function hasManagedConnection(env = process.env) {
  return managedEndpoint(env.OPENCHAMBER_AGENT_TOOL_URL) !== null
    && managedToken(env.OPENCHAMBER_AGENT_TOOL_TOKEN) !== null;
}

function requestedProviders(only) {
  if (only === undefined) return undefined;
  if (!Array.isArray(only) || only.some(id => typeof id !== 'string' || id.length === 0 || /[\s\u0000-\u001f\u007f]/.test(id))) {
    throw new Error(INVALID_REQUEST_MESSAGE);
  }
  return [...new Set(only)];
}

function isToolDisabled(error) {
  if (!isRecord(error) || typeof error.message !== 'string') return false;
  return /usage tool is turned off/i.test(error.message);
}

async function postManagedUsage(endpoint, token, input, fetchImpl) {
  if (typeof fetchImpl !== 'function') throw new Error(REQUEST_FAILED_MESSAGE);
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(REQUEST_FAILED_MESSAGE));
    }, REQUEST_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();
  });

  let text;
  try {
    const result = await Promise.race([
      (async () => {
        const answer = await fetchImpl(endpoint, {
          method: 'POST',
          redirect: 'error',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ tool: 'openchamber_usage', input }),
          signal: controller.signal,
        });
        if (!answer || typeof answer !== 'object') return null;
        if (answer.redirected === true || answer.type === 'opaqueredirect') return { redirect: true };
        if (answer.ok === false || (answer.status !== undefined && answer.status !== 200)) return { failed: true };
        if (typeof answer.text !== 'function') return null;
        return { text: await answer.text() };
      })(),
      timeout,
    ]);
    if (!result || result.redirect || result.failed) throw new Error(REQUEST_FAILED_MESSAGE);
    text = result.text;
  } catch (error) {
    if (error instanceof Error && error.message === REQUEST_FAILED_MESSAGE) throw error;
    throw new Error(REQUEST_FAILED_MESSAGE);
  } finally {
    clearTimeout(timer);
  }

  if (typeof text !== 'string' || text.length > MAX_RESPONSE_CHARS) throw new Error(BAD_RESPONSE_MESSAGE);
  // OpenChamber's keepResponseAlive can write spaces before the JSON body.
  const trimmed = text.trim();
  if (!trimmed) throw new Error(BAD_RESPONSE_MESSAGE);
  let envelope;
  try {
    envelope = JSON.parse(trimmed);
  } catch {
    throw new Error(BAD_RESPONSE_MESSAGE);
  }
  if (!isRecord(envelope)) throw new Error(BAD_RESPONSE_MESSAGE);
  if (envelope.ok === false && isToolDisabled(envelope.error)) throw new Error(DISABLED_MESSAGE);
  if (envelope.schemaVersion !== 1 || envelope.action !== 'usage.read' || typeof envelope.ok !== 'boolean') {
    throw new Error(BAD_RESPONSE_MESSAGE);
  }
  if (envelope.ok !== true || !isRecord(envelope.data) || !Array.isArray(envelope.data.providers)) {
    throw new Error(BAD_RESPONSE_MESSAGE);
  }
  return envelope;
}

/**
 * Read normalized usage records from the trusted managed OpenChamber agent
 * tool channel. Only the host-injected endpoint and token are used; they are
 * never returned, persisted, or included in errors.
 */
export async function readManagedUsage({
  env = process.env,
  fetchImpl = globalThis.fetch,
  now = Date.now,
  only,
} = {}) {
  const environment = env !== null && typeof env === 'object' ? env : {};
  const providers = requestedProviders(only);
  if (providers !== undefined && providers.length === 0) return [];

  const rawUrl = environment.OPENCHAMBER_AGENT_TOOL_URL;
  const rawToken = environment.OPENCHAMBER_AGENT_TOOL_TOKEN;
  const url = managedEndpoint(rawUrl);
  const token = managedToken(rawToken);
  if (url === null || token === null) {
    if (typeof rawUrl !== 'string' || rawUrl.length === 0 || typeof rawToken !== 'string' || rawToken.length === 0) {
      throw new Error(MISSING_ENV_MESSAGE);
    }
    if (url === null) throw new Error(INVALID_URL_MESSAGE);
    throw new Error(MISSING_ENV_MESSAGE);
  }

  const input = { action: 'usage.read' };
  if (providers !== undefined && providers.length === 1) input.providerId = providers[0];
  const envelope = await postManagedUsage(rawUrl, token, input, fetchImpl);
  let records;
  try {
    records = await readUsage({ snapshot: envelope, now });
  } catch {
    throw new Error(BAD_RESPONSE_MESSAGE);
  }
  if (!Array.isArray(records)) throw new Error(BAD_RESPONSE_MESSAGE);
  return providers === undefined
    ? records
    : records.filter(record => providers.includes(record.providerId));
}
