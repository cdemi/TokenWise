// Catalog normalization and OpenCode V2 plugin-context discovery.
//
// Verified against the upstream v2.5.1 and v2.6.x plugin APIs:
// - ctx.model.list() -> { location, data: Model.Info[] }. Passing no input uses
//   the plugin's current location; results are chat models of available
//   providers.
// - ctx.provider.list() -> { location, data: Provider.Info[] }. Only active
//   providers are returned.
// - ctx.integration.list()/get() -> { location, data }. Connection metadata
//   exposes kind/method/status only; no secret values are resolved or read.
//
// normalizeCatalog(rawModels, context?) accepts:
// 1. a normalized Model[] (provider, id, name, variants, price, context, tools,
//    image, reasoning, required, released, benchmark, multiplier);
// 2. an OpenCode v2 Model.Info[] array (providerID, modelID, capabilities, cost,
//    limit, variants, status, enabled, time, ...);
// 3. a v2 GET /api/model response { location, data: Model.Info[] }, or a
//    normalized { models: Model[] } wrapper.
//
// The live plugin additionally checks subscription transport and connection
// metadata; normalizing a dry-run catalog never authorizes a dispatch.

const ALLOWED_PROVIDERS = new Set(['openai', 'claude-agent', 'opencode-go']);
const OPENCODE_GO_MODEL = 'deepseek-v4.1-flash';
const MAX_EPOCH_MS = 8.64e15;
const CLAUDE_PACKAGE = 'aisdk:@opencode/claude-agent';
const GO_PACKAGE = '@opencode/ai/providers/openai-compatible';
const OPENAI_PACKAGES = new Set([
  '@opencode/ai/providers/openai',
  '@opencode/ai/providers/openai/chat',
  '@opencode/ai/providers/openai/responses',
]);
const CLAUDE_BILLING_ENV = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_OAUTH_TOKEN',
];

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function finiteNonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function finitePositive(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function isIdentifier(value) {
  return typeof value === 'string' && value.length > 0 && !/[\s/]/.test(value);
}

function unwrapArray(value) {
  if (Array.isArray(value)) return value;
  if (isObject(value)) {
    if (Array.isArray(value.data)) return value.data;
    if (Array.isArray(value.models)) return value.models;
  }
  return undefined;
}

function normalizeVariants(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const variants = [];
  for (const item of value) {
    const id = typeof item === 'string' ? item : isObject(item) ? item.id : undefined;
    if (typeof id !== 'string' || id.trim().length === 0 || seen.has(id)) continue;
    seen.add(id);
    variants.push(id);
  }
  return variants;
}

function normalizePrice(value) {
  if (!isObject(value)) return undefined;
  const input = finiteNonNegative(value.input);
  const output = finiteNonNegative(value.output);
  return input === undefined || output === undefined ? undefined : { input, output };
}

function priceFromModel(raw) {
  const direct = normalizePrice(raw.price);
  if (direct) return direct;
  if (!Array.isArray(raw.cost)) return undefined;
  const entries = [];
  for (const item of raw.cost) {
    if (!isObject(item)) continue;
    const input = finiteNonNegative(item.input);
    const output = finiteNonNegative(item.output);
    if (input === undefined || output === undefined) continue;
    entries.push({ input, output, tiered: item.tier !== undefined && item.tier !== null });
  }
  const selected = entries.find((entry) => !entry.tiered) ?? entries[0];
  return selected ? { input: selected.input, output: selected.output } : undefined;
}

function contextFromModel(raw) {
  const limit = isObject(raw.limit) ? finitePositive(raw.limit.context) : undefined;
  return limit ?? finitePositive(raw.context);
}

function toolsFromModel(raw) {
  if (typeof raw.tools === 'boolean') return raw.tools;
  if (isObject(raw.capabilities) && typeof raw.capabilities.tools === 'boolean') return raw.capabilities.tools;
  return undefined;
}

function imageFromModel(raw) {
  if (typeof raw.image === 'boolean') return raw.image;
  if (isObject(raw.capabilities) && Array.isArray(raw.capabilities.input)) {
    return raw.capabilities.input.some((item) => typeof item === 'string' && item.toLowerCase().startsWith('image'));
  }
  return undefined;
}

function reasoningFromModel(raw, variants) {
  if (typeof raw.reasoning === 'boolean') return raw.reasoning;
  if (isObject(raw.capabilities) && raw.capabilities.reasoning !== undefined) {
    const reasoning = raw.capabilities.reasoning;
    if (typeof reasoning === 'boolean') return reasoning;
    if (isObject(reasoning) && typeof reasoning.supported === 'boolean') return reasoning.supported;
  }
  return variants.length > 0 ? true : undefined;
}

function releasedFromModel(raw) {
  const direct = finiteNonNegative(raw.released);
  if (direct !== undefined && direct <= MAX_EPOCH_MS) return direct;
  if (isObject(raw.time)) {
    const value = finiteNonNegative(raw.time.released);
    if (value !== undefined && value <= MAX_EPOCH_MS) return value;
  }
  if (typeof raw.releaseDate === 'string' && raw.releaseDate.trim().length > 0) {
    const parsed = Date.parse(raw.releaseDate);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= MAX_EPOCH_MS) return parsed;
  }
  return undefined;
}

function providerAndId(raw) {
  let provider = typeof raw.provider === 'string'
    ? raw.provider
    : typeof raw.providerID === 'string' ? raw.providerID : undefined;
  let id = typeof raw.id === 'string' ? raw.id : undefined;
  if (id !== undefined && provider !== undefined && id.startsWith(`${provider}/`)) {
    id = id.slice(provider.length + 1);
  }
  if (provider === undefined && typeof raw.id === 'string') {
    const slash = raw.id.indexOf('/');
    if (slash > 0) {
      provider = raw.id.slice(0, slash);
      id = raw.id.slice(slash + 1);
    }
  }
  return { provider, id };
}

function isChatCapable(raw) {
  if (raw.type !== undefined && raw.type !== 'chat') return false;
  if (!isObject(raw.capabilities)) return true;
  const input = raw.capabilities.input;
  const output = raw.capabilities.output;
  if (Array.isArray(input) && input.length > 0
    && !input.some((item) => typeof item === 'string' && item.startsWith('text'))) return false;
  if (Array.isArray(output) && output.length > 0
    && !output.some((item) => typeof item === 'string' && item.startsWith('text'))) return false;
  return true;
}

function isUsableModel(raw) {
  if (raw.enabled === false || raw.disabled === true) return false;
  if (raw.available === false || raw.unavailable === true || raw.providerAvailable === false) return false;
  if (raw.status === 'deprecated' || raw.deprecated === true) return false;
  if (raw.paid === true || raw.subscriptionIncluded === false) return false;
  return isChatCapable(raw);
}

function normalizeOne(raw) {
  if (!isObject(raw) || !isUsableModel(raw)) return undefined;
  const { provider, id } = providerAndId(raw);
  if (!isIdentifier(provider) || !ALLOWED_PROVIDERS.has(provider)) return undefined;
  if (!isIdentifier(id)) return undefined;
  if (provider === 'opencode-go') {
    if (id !== OPENCODE_GO_MODEL) return undefined;
    // An alias must not route the approved Go model id to a different backing model.
    if (raw.modelID !== undefined && raw.modelID !== id) return undefined;
  }

  const variants = normalizeVariants(raw.variants);
  const model = {
    provider,
    id,
    name: typeof raw.name === 'string' && raw.name.length > 0 ? raw.name : id,
    variants,
  };
  const price = priceFromModel(raw);
  if (price) model.price = price;
  const context = contextFromModel(raw);
  if (context !== undefined) model.context = context;
  const tools = toolsFromModel(raw);
  if (tools !== undefined) model.tools = tools;
  const image = imageFromModel(raw);
  if (image !== undefined) model.image = image;
  const reasoning = reasoningFromModel(raw, variants);
  if (reasoning !== undefined) model.reasoning = reasoning;
  model.available = true;
  const released = releasedFromModel(raw);
  if (released !== undefined) model.released = released;
  if (isObject(raw.benchmark)) model.benchmark = { ...raw.benchmark };
  const multiplier = finitePositive(raw.multiplier);
  if (multiplier !== undefined) model.multiplier = multiplier;
  return model;
}

function indexProviders(providers) {
  const map = new Map();
  for (const provider of providers) {
    if (!isObject(provider) || !isIdentifier(provider.id)) continue;
    if (provider.activation === 'disabled' || provider.disabled === true
      || provider.available === false || provider.unavailable === true) continue;
    map.set(provider.id, provider);
  }
  return map;
}

function indexIntegrations(integrations) {
  const map = new Map();
  for (const integration of integrations) {
    if (!isObject(integration) || !isIdentifier(integration.id)) continue;
    map.set(integration.id, integration);
  }
  return map;
}

function activeConnection(integration) {
  return Array.isArray(integration?.connections) ? integration.connections[0] : undefined;
}

function needsAuth(connection) {
  return isObject(connection) && isObject(connection.status) && connection.status.status === 'needs_auth';
}

function openAiAuthAllowed(integration) {
  const active = activeConnection(integration);
  if (!isObject(active) || needsAuth(active)) return false;
  // Every OpenAI v2.5.1 integration OAuth method is a ChatGPT sign-in
  // (browser, device-code, or ChatGPT token sharing). Key/env/external
  // connections are metered or unconfirmed and must be rejected.
  return active.type === 'credential' && active.method === 'oauth';
}

function providerIntegration(providerID, provider, integrationMap) {
  if (!integrationMap) return undefined;
  const integrationID = isObject(provider) && typeof provider.integrationID === 'string' && provider.integrationID.length > 0
    ? provider.integrationID
    : providerID;
  return integrationMap.get(integrationID);
}

function subscriptionConnection(providerID, provider, integrationMap) {
  const integrationID = provider.integrationID ?? providerID;
  if (provider.experimental?.identity !== undefined) return false;
  if (providerID === 'openai') return integrationID === 'openai' && openAiAuthAllowed(integrationMap.get(integrationID));
  const active = activeConnection(integrationMap.get(integrationID));
  if (active?.type !== 'credential' || needsAuth(active)) return false;
  if (providerID === 'claude-agent') {
    return integrationID === 'claude-agent' && active.method === 'external'
      && !CLAUDE_BILLING_ENV.some(name => Boolean(process.env[name]));
  }
  // OpenChamber checks Console credentials before a standalone Go key. If
  // both are active, it cannot identify which account supplied the meter.
  return ['key', 'oauth'].includes(active.method)
    && (integrationID === 'opencode' || (integrationID === 'opencode-go'
      && !activeConnection(integrationMap.get('opencode'))));
}

function overridesAuthentication({ settings, headers }) {
  return ['apiKey', 'authToken', 'accessToken'].some(key => settings?.[key] !== undefined)
    || Object.keys(headers ?? {}).some(key => /^(?:authorization|api-key|x-api-key|x-goog-api-key)$/i.test(key));
}

function subscriptionTransport(provider, model, variant) {
  const layers = variant ? [provider, model, variant] : [provider, model];
  if (layers.some(overridesAuthentication)) return false;
  const baseURL = (variant?.settings?.baseURL ?? model.settings?.baseURL ?? provider.settings?.baseURL);
  const pkg = model.package ?? provider.package;
  switch (provider.id) {
    case 'openai':
      return OPENAI_PACKAGES.has(pkg) && (baseURL === undefined || /^https:\/\/(?:api\.openai\.com\/v1|chatgpt\.com\/backend-api\/codex)\/?$/.test(baseURL));
    case 'claude-agent':
      return pkg === CLAUDE_PACKAGE && baseURL === undefined && layers.every(layer =>
        layer.settings?.configDir === undefined || (typeof layer.settings.configDir === 'string'
          && layer.settings.configDir === process.env.CLAUDE_CONFIG_DIR));
    case 'opencode-go':
      return pkg === GO_PACKAGE && /^https:\/\/opencode\.ai\/(?:inference\/go\/openai|zen\/go)\/v1\/?$/.test(baseURL);
    default:
      return false;
  }
}

function providerAllowed(providerID, provider, integrationMap, requireOpenAiAuth, live) {
  if (!ALLOWED_PROVIDERS.has(providerID)) return false;
  if (live) return subscriptionConnection(providerID, provider, integrationMap);
  const integration = providerIntegration(providerID, provider, integrationMap);
  if (providerID === 'openai' && requireOpenAiAuth) {
    return Boolean(integration) && openAiAuthAllowed(integration);
  }
  if (integration && needsAuth(activeConnection(integration))) return false;
  return true;
}

/**
 * Normalize OpenCode v2 raw models or already-normalized models into the
 * TokenWise catalog shape. Pure and synchronous; never reads credentials.
 * Excludes disabled, unavailable, deprecated, non-chat, non-text, and paid
 * models. `opencode-go` is restricted to the exact `deepseek-v4.1-flash`
 * catalog id and backing `modelID`.
 */
export function normalizeCatalog(rawModels, context = {}) {
  const list = unwrapArray(rawModels);
  if (!list) return [];

  const options = isObject(context) ? context : {};
  const hasProviders = Object.hasOwn(options, 'providers') && options.providers !== undefined;
  const providers = hasProviders ? unwrapArray(options.providers) : undefined;
  if (hasProviders && !providers) return [];
  const providerMap = providers ? indexProviders(providers) : undefined;

  const hasIntegrations = Object.hasOwn(options, 'integrations') && options.integrations !== undefined;
  const integrations = hasIntegrations ? unwrapArray(options.integrations) : undefined;
  if (hasIntegrations && !integrations) return [];
  const integrationMap = integrations ? indexIntegrations(integrations) : undefined;
  const requireOpenAiAuth = options.requireOpenAiAuth === true;
  const live = options.live === true && providerMap && integrationMap;

  const allowedProviders = new Set();
  if (providerMap) {
    for (const [providerID, provider] of providerMap) {
      if (providerAllowed(providerID, provider, integrationMap, requireOpenAiAuth, live)) allowedProviders.add(providerID);
    }
  }

  const output = [];
  for (const raw of list) {
    const model = normalizeOne(raw);
    if (!model) continue;
    if (providerMap) {
      if (!providerMap.has(model.provider) || !allowedProviders.has(model.provider)) continue;
    } else if (model.provider === 'openai' && requireOpenAiAuth) {
      const integration = integrationMap?.get('openai');
      if (!integration || !openAiAuthAllowed(integration)) continue;
    }
    if (live) {
      const provider = providerMap.get(model.provider);
      if (!subscriptionTransport(provider, raw)) continue;
      if (Array.isArray(raw.variants)) {
        model.variants = normalizeVariants(raw.variants.filter(variant =>
          typeof variant === 'string' || (isObject(variant) && subscriptionTransport(provider, raw, variant))));
      }
    }
    output.push(model);
  }
  return output;
}

async function readIntegrations(ctx, providerIDs) {
  const integration = ctx.integration;
  if (!isObject(integration)) return undefined;
  if (typeof integration.list === 'function') {
    try {
      return unwrapArray(await integration.list());
    } catch {
      return undefined;
    }
  }
  if (typeof integration.get === 'function') {
    const found = [];
    for (const integrationID of providerIDs) {
      try {
        const result = await integration.get({ integrationID });
        const data = isObject(result) && isObject(result.data) ? result.data : isObject(result) ? result : undefined;
        if (data) found.push(data);
      } catch {
        // Missing integration metadata stays unknown; strict OpenAI auth fails closed.
      }
    }
    return found;
  }
  return undefined;
}

/**
 * Discover the current location's normalized catalog through the OpenCode
 * V2 plugin context. Subscription confirmation is intentionally NOT read
 * here: the plugin receives the unmodified host ctx (no plugin options), and
 * the router's own user-config policy decides which providers are subscribed.
 * This function performs no transforms, activations, credential resolution, or
 * writes, and fails closed on missing connection or transport evidence.
 */
export async function catalog(ctx) {
  if (!isObject(ctx)) return [];
  if (!isObject(ctx.model) || typeof ctx.model.list !== 'function'
    || !isObject(ctx.provider) || typeof ctx.provider.list !== 'function') return [];

  let modelResponse;
  let providerResponse;
  try {
    [modelResponse, providerResponse] = await Promise.all([ctx.model.list(), ctx.provider.list()]);
  } catch {
    return [];
  }
  const rawModels = unwrapArray(modelResponse);
  const providers = unwrapArray(providerResponse);
  if (!rawModels || !providers) return [];

  const integrationIDs = new Set();
  for (const item of providers) {
    if (!isObject(item) || !isIdentifier(item.id) || !ALLOWED_PROVIDERS.has(item.id)) continue;
    if (item.activation === 'disabled' || item.disabled === true
      || item.available === false || item.unavailable === true) continue;
    integrationIDs.add(item.id);
    if (item.id === 'opencode-go') integrationIDs.add('opencode');
    if (typeof item.integrationID === 'string' && item.integrationID.length > 0) {
      integrationIDs.add(item.integrationID);
    }
  }
  const integrations = await readIntegrations(ctx, [...integrationIDs]);
  return normalizeCatalog(rawModels, {
    providers,
    integrations: integrations ?? [],
    live: true,
  });
}
