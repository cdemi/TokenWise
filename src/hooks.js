const AGENT = 'tokenwise';
const PREFIX = 'tokenwise:';
const CHILD_HEADER = 'You are a subagent spawned by another session.\n';
const DEFAULT_COOLDOWN_MS = 60_000;
const UNKNOWN_QUOTA_COOLDOWN_MS = 120_000;
const MAX_TRACKED_SESSIONS = 256;
const TERMINAL_EVENTS = [
  'session.execution.succeeded',
  'session.execution.failed',
  'session.execution.interrupted',
];
const EVENTS = [
  'session.step.started',
  'session.step.streamed',
  'session.step.ended',
  'session.step.failed',
  'session.inbox.cancelled',
  'session.deleted',
  ...TERMINAL_EVENTS,
];

const openChamber = session => session?.metadata?.openchamber;
const protectedWork = metadata => Boolean(metadata?.poolId || metadata?.roundId || metadata?.kind === 'workflow-agent');
const key = sessionID => `session/${sessionID}`;
const modelKey = model => `${model.providerID}/${model.id}`;

function blocked(reason) {
  return new Error(`TokenWise: ${reason}`);
}

function modelRef(model) {
  if (!model || typeof model.providerID !== 'string' || typeof model.id !== 'string') return undefined;
  const { providerID, id, variant } = model;
  return { providerID, id, ...(variant && variant !== 'default' ? { variant } : {}) };
}

function sameModel(left, right) {
  return left?.providerID === right?.providerID && left?.id === right?.id
    && (left?.variant ?? 'default') === (right?.variant ?? 'default');
}

function honorsPin(model, pin) {
  return modelKey(model) === modelKey(pin) && (!pin.variant || sameModel(model, pin));
}

function parseRef(value) {
  const match = /^([^/\s#]+)\/([^\s#]+)(?:#([^\s#]+))?$/.exec(value);
  return match && modelRef({ providerID: match[1], id: match[2], variant: match[3] });
}

function promptDirective(text) {
  const start = text.startsWith(CHILD_HEADER) ? CHILD_HEADER.length : 0;
  if (!text.startsWith(PREFIX, start)) return { text };
  const body = text.slice(start + PREFIX.length).trimStart();
  const result = (command, remaining) => ({
    active: command !== 'off',
    auto: command === 'auto',
    override: command?.override,
    text: text.slice(0, start) + remaining,
    removed: text.length - start - remaining.length,
    start,
  });
  const control = /^(off|auto|pin)(?=\s|$)/.exec(body);
  if (!control) {
    const separator = /^--(?:[ \t]+|$)/.exec(body);
    return result(undefined, separator ? body.slice(separator[0].length) : body);
  }
  const command = control[1];
  const rest = body.slice(command.length);
  if (command === 'off' || command === 'auto') {
    const separator = /^(?:[ \t]+--(?:[ \t]+|$)|[ \t]*$)/.exec(rest);
    if (!separator) throw blocked(`use tokenwise: ${command} -- <prompt>.`);
    return result(command, rest.slice(separator[0].length));
  }
  const pinned = /^[ \t]+([^ \t\r\n]+)[ \t]+--(?:[ \t]+|$)/.exec(rest);
  const override = pinned && parseRef(pinned[1]);
  if (!override) throw blocked('use tokenwise: pin provider/model[#variant] -- <prompt>.');
  return result({ override }, rest.slice(pinned[0].length));
}

function applyDirective(prompt, directive) {
  if (directive.removed === undefined) return;
  prompt.text = directive.text;
  for (const attachment of [...prompt.files ?? [], ...prompt.skills ?? [], ...prompt.agents ?? []]) {
    const mention = attachment.mention;
    if (!mention || mention.end <= directive.start) continue;
    if (mention.start < directive.start + directive.removed) delete attachment.mention;
    else {
      mention.start -= directive.removed;
      mention.end -= directive.removed;
    }
  }
}

function decisionError(decision, recovery) {
  const reasons = decision?.reasons?.slice(0, 3).join(' ');
  const retryAt = decision?.retryAt;
  const retry = Number.isFinite(retryAt) && Math.abs(retryAt) <= 8.64e15
    ? ` Earliest reported reset: ${new Date(retryAt).toISOString()}.` : '';
  return blocked((reasons || 'No eligible subscription model.') + retry + (recovery ? ` ${recovery}` : ''));
}

function retryableFailure(error) {
  const { type, status } = error;
  return [
    'provider.quota', 'provider.rate-limit', 'provider.chatgpt-limit', 'provider.chatgpt-workspace-limit',
    'provider.go-limit', 'provider.go-access', 'provider.free-limit', 'provider.budget-limit',
    'provider.model-budget-limit', 'provider.unreachable', 'provider.timeout', 'provider.internal',
  ].includes(type) || [429, 502, 503, 504, 529].includes(status);
}

function safeToSwitch(error, dispatch) {
  if (dispatch?.kind !== 'primary' || dispatch.accepted) return false;
  return /^provider\.(?:quota|.*-limit|go-access|unreachable)$/.test(error.type)
    || [429, 503, 529].includes(error.status);
}

export async function installHooks(ctx, { getRouter, listModels, now = Date.now }) {
  const registrations = [];
  const admission = new Map();
  const managed = new Map();
  const steps = new Map();
  const controller = new AbortController();
  const session = async sessionID => {
    const response = await ctx.session.get({ sessionID });
    return response.data ?? response;
  };
  const saved = sessionID => ctx.storage.get(key(sessionID));

  async function pick({ sessionID, prompt, task, override, exclude, excludeProvider }, explain = true, admission = false) {
    try {
      const router = await getRouter({ admission });
      const models = await listModels();
      const providers = [...new Set(models.map(model => model.provider))];
      const unavailable = new Set(await Promise.all(providers.map(async provider =>
        provider === excludeProvider || await ctx.storage.get(`cooldown/${provider}`) > now() ? provider : null,
      )));
      return await router.route({
        prompt, task, override, models,
        exclude: [...exclude, ...models.filter(model => unavailable.has(model.provider))
          .map(({ provider, id }) => `${provider}/${id}`)],
        ...(explain ? { sessionID } : {}),
      });
    } catch {
      throw blocked('routing data is unavailable. Check the TokenWise configuration and quota source.');
    }
  }

  async function persist(sessionID, mode) {
    try {
      await ctx.storage.set(key(sessionID), mode);
    } catch {
      throw blocked('could not save session routing state.');
    }
  }

  function remember(sessionID, entry) {
    managed.delete(sessionID);
    managed.set(sessionID, entry);
    if (managed.size <= MAX_TRACKED_SESSIONS) return;
    for (const [id, value] of managed) {
      if (!value.pending && id !== sessionID) {
        managed.delete(id);
        break;
      }
    }
  }

  async function admit(event) {
    const { sessionID, messageID } = event;
    const text = event.prompt.text;
    const explicit = text.startsWith(PREFIX) || text.startsWith(CHILD_HEADER + PREFIX);
    const earlier = admission.get(sessionID);
    const request = { routed: explicit || managed.has(sessionID) };
    if (!earlier) admission.set(sessionID, request);
    try {
      const info = await session(sessionID);
      const chamber = openChamber(info);
      if (protectedWork(chamber) || protectedWork(event.metadata?.openchamber)) return;

      const directive = promptDirective(text);
      const mode = await saved(sessionID);
      const routed = request.routed || (mode?.active ?? info.agent === AGENT);
      if (earlier && (earlier.routed || routed)) throw blocked('another prompt is being admitted for this session.');
      if (!routed) return;
      request.routed = true;
      const current = managed.get(sessionID);
      const latest = await session(sessionID);
      if (protectedWork(openChamber(latest))) return;
      const { idle, busy } = latest.time ?? {};
      if ((busy !== undefined && (idle === undefined || busy > idle))
        || (current?.pending && current.idle === idle)) {
        throw blocked('wait for the previous prompt to finish or cancel it before submitting another.');
      }

      if (directive.active === false) {
        if (!directive.text.trim() && !event.prompt.files?.length && !event.prompt.skills?.length) {
          throw blocked('use tokenwise: off -- <prompt> to turn off routing for this session.');
        }
        await persist(sessionID, { active: false });
        managed.delete(sessionID);
        applyDirective(event.prompt, directive);
        return;
      }
      if (!directive.text.trim() && !event.prompt.files?.length && !event.prompt.skills?.length) {
        throw blocked('include a prompt or attachment after tokenwise:.');
      }

      // Re-read selection inside the admission lock. A picker change after a
      // TokenWise selection is a pin, not consent to silently overwrite it.
      const selected = modelRef(latest.model);
      const manuallyChanged = mode?.lastModel && selected && !sameModel(mode.lastModel, selected);
      const ownedChild = chamber?.kind === 'operator-child' || Boolean(chamber?.remoteOwner);
      const ownedPin = ownedChild && selected && (!mode?.lastModel || mode.override || manuallyChanged) ? selected : undefined;
      if (ownedPin && directive.override && !honorsPin(ownedPin, directive.override)) {
        throw blocked('the requested pin conflicts with the model selected for this OpenChamber child.');
      }
      const rememberedPin = manuallyChanged ? selected : mode?.override;
      const override = ownedPin ?? directive.override ?? (directive.auto ? undefined : rememberedPin);
      const task = {
        role: latest.parentID || chamber?.parentID || ownedChild ? 'child' : chamber?.lead ? 'lead' : 'regular',
        ...(event.prompt.files?.some(file => file.mime?.startsWith('image/')
          || /^(?:data:image\/|media:)/i.test(file.uri ?? '')
          || /\.(?:avif|gif|jpe?g|png|svg|webp)(?:[?#]|$)/i.test(file.uri ?? '')) ? { image: true } : {}),
      };
      const input = { sessionID, prompt: directive.text, task, override, exclude: [] };
      const activeMode = { active: true, ...(mode?.lastModel ? { lastModel: mode.lastModel } : {}),
        ...(override ? { override } : {}) };
      await persist(sessionID, activeMode);
      managed.delete(sessionID);
      const decision = await pick(input, true, true);
      const model = modelRef(decision?.model);
      if (decision?.status !== 'route' || !model
        || (override && !honorsPin(model, override))) throw decisionError(decision);
      await switchSelection(sessionID, latest, model);
      await persist(sessionID, { ...activeMode, lastModel: model });
      remember(sessionID, {
        model, pending: true, messageID, idle, admittedAt: now(), switched: false,
        input: { ...input, prompt: '', task: decision.task ?? task },
        failedModels: new Set(),
      });
      applyDirective(event.prompt, directive);
    } finally {
      if (!earlier) admission.delete(sessionID);
    }
  }

  async function switchSelection(sessionID, before, model) {
    const current = await session(sessionID);
    if (!sameModel(before.model, current.model) || before.agent !== current.agent) {
      throw blocked('the session model or agent changed; submit the prompt again.');
    }
    if (!sameModel(current.model, model)) {
      try {
        await ctx.session.switchModel({ sessionID, model });
      } catch {
        throw blocked('OpenCode could not select the approved model.');
      }
    }
    if (!sameModel((await session(sessionID)).model, model)) {
      throw blocked('OpenCode did not retain the approved model selection.');
    }
  }

  async function gate(event) {
    const { sessionID, model, agent } = event;
    const ticket = managed.get(sessionID);
    if (ticket) {
      if (protectedWork(openChamber(await session(sessionID)))) return;
      if (!ticket.model || !sameModel(ticket.model, model)) {
        throw blocked('the model request does not match the approved session route.');
      }
      return ticket;
    }
    const mode = await saved(sessionID);
    if (!(mode?.active ?? agent === AGENT)) return;
    if (protectedWork(openChamber(await session(sessionID)))) return;
    throw blocked('there is no current approved route. Submit a new TokenWise prompt.');
  }

  async function ensureRequest(event) {
    const ticket = await gate(event);
    if (!ticket || event.kind === 'title') return;
    if (event.kind === 'generate') throw blocked('standalone generation is outside the approved session route.');
    const recovery = 'No request was sent. Submit a new TokenWise prompt to route again.';
    let decision;
    try {
      // Re-check quota before every dispatch and persist the blocked result.
      decision = await pick({ ...ticket.input, override: ticket.model }, true);
    } catch (error) {
      const detail = error?.message?.startsWith('TokenWise: ') ? error.message.slice('TokenWise: '.length) : undefined;
      throw detail ? blocked(`${detail} ${recovery}`) : error;
    }
    if (decision?.status !== 'route' || !sameModel(ticket.model, decision.model)) {
      throw decisionError(decision, recovery);
    }
    // Another hook or a picker change may have run while quota was read.
    if (ticket !== managed.get(event.sessionID) || !sameModel(ticket.model, event.model)
      || !sameModel(ticket.model, (await session(event.sessionID)).model)) {
      throw blocked('the approved route changed while checking the request.');
    }
    ticket.dispatch = { kind: event.kind, model: event.model, at: now() };
  }

  function accepted(event) {
    const dispatch = managed.get(event.sessionID)?.dispatch;
    if (dispatch?.kind !== event.kind || !sameModel(dispatch?.model, event.model)) return;
    if (!event.response || event.response.ok) dispatch.accepted = true;
  }

  async function retry(event) {
    const { sessionID, model, error } = event;
    const entry = managed.get(sessionID);
    if (!entry || !sameModel(model, entry.model)) return;
    event.decision = { retry: false };
    const failover = retryableFailure(error);
    const at = now();
    const suggestedDelay = error.retryAfterMs;
    const quotaFailure = error.status === 429 || /quota|limit|access/.test(error.type);
    const cooldownUntil = failover
      ? at + Math.max(1000, Number.isFinite(suggestedDelay) ? suggestedDelay
        : quotaFailure ? UNKNOWN_QUOTA_COOLDOWN_MS : DEFAULT_COOLDOWN_MS)
      : undefined;
    entry.failedModels.add(modelKey(model));
    const dispatch = entry.dispatch && sameModel(entry.dispatch.model, model) ? entry.dispatch : undefined;
    try {
      const router = await getRouter();
      if (cooldownUntil !== undefined) {
        const key = `cooldown/${model.providerID}`;
        await ctx.storage.set(key, Math.max(await ctx.storage.get(key) ?? 0, cooldownUntil));
      }
      await router.observe({
        ...modelRef(model), at, ok: false, kind: error.type,
        ...(dispatch ? { latencyMs: Math.max(0, at - dispatch.at) } : {}),
        ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
      });
      // Auxiliary requests share the retry hook. Only a primary model
      // dispatch may switch. The 2.5.1 runner reports its first retry as
      // attempt 2 even though the conceptual initial dispatch is attempt 1.
      if (!failover || entry.input.override || entry.switched || event.attempt > 2
        || !safeToSwitch(error, dispatch)) return;
      const before = await session(sessionID);
      if (protectedWork(openChamber(before)) || !sameModel(before.model, model)) return;
      const decision = await pick({
        ...entry.input, exclude: [...entry.failedModels], excludeProvider: model.providerID,
      });
      const replacement = modelRef(decision?.model);
      if (decision?.status !== 'route' || !replacement || replacement.providerID === model.providerID) return;
      // Veto retries until the freshly checked cross-provider selection sticks.
      await switchSelection(sessionID, before, replacement);
      await persist(sessionID, { active: true, lastModel: replacement });
      entry.model = replacement;
      entry.switched = true;
      event.decision = { retry: true, delay: 0 };
    } catch {
      // The provider failure remains terminal if observation or failover cannot finish.
    }
  }

  async function beforeTool(event) {
    const { input, sessionID } = event;
    if (event.tool !== 'subagent' || typeof input?.prompt !== 'string') return;
    const parent = await session(sessionID);
    if (protectedWork(openChamber(parent))) return;
    if (!managed.has(sessionID)) {
      const active = (await saved(sessionID))?.active ?? parent.agent === AGENT;
      if (!active) return;
      throw blocked('no current approved route. Submit a new TokenWise prompt before delegating.');
    }
    if (input.sessionID) {
      const child = await session(input.sessionID);
      if (child.parentID !== sessionID || protectedWork(openChamber(child))) return;
      const { idle, busy } = child.time ?? {};
      if (busy !== undefined && (idle === undefined || busy > idle) || managed.get(child.id)?.pending) {
        throw blocked('wait for the subagent to finish before sending a follow-up.');
      }
    }
    const response = await ctx.agent.get({ agentID: input.agent });
    const agent = response?.data ?? response;
    const pinned = input.model || (agent?.model && modelKey(agent.model) +
      (agent.model.variant && agent.model.variant !== 'default' ? `#${agent.model.variant}` : ''));
    // The native tool still performs its own permission, lineage and model
    // validation. Only the child prompt opts in; the tool's pin is untouched.
    event.input = {
      ...input,
      prompt: `${PREFIX} ${pinned ? `pin ${pinned} -- ` : '-- '}${input.prompt}`,
    };
  }

  async function observeEvent(event) {
    const { sessionID, assistantMessageID } = event.data;
    const entry = managed.get(sessionID);
    if (event.type === 'session.deleted') {
      managed.delete(sessionID);
      steps.delete(sessionID);
      await ctx.storage.remove(key(sessionID));
      return;
    }
    if (!entry) return;
    if (TERMINAL_EVENTS.includes(event.type)) {
      // Timestamp comparisons in admission are the fallback when the bus
      // hasn't delivered this notification yet.
      if (event.created >= entry.admittedAt) entry.pending = false;
      steps.delete(sessionID);
      return;
    }
    if (event.type === 'session.inbox.cancelled') {
      if (entry.messageID === event.data.inboxID) managed.delete(sessionID);
      return;
    }
    if (event.type === 'session.step.started') {
      if (sameModel(entry.model, event.data.model)) {
        steps.set(sessionID, { id: assistantMessageID, model: event.data.model, started: event.data.started });
      }
      return;
    }
    const step = steps.get(sessionID);
    if (!step || step.id !== assistantMessageID) return;
    if (event.type === 'session.step.streamed') {
      step.streamed = event.created;
      return;
    }
    steps.delete(sessionID);
    if (event.data.error?.type === 'aborted'
      || event.type === 'session.step.failed' && entry.failedModels.has(modelKey(step.model))) return;
    const router = await getRouter();
    await router.observe({
      ...modelRef(step.model),
      at: event.created,
      ok: event.type === 'session.step.ended',
      latencyMs: Math.max(0, (step.streamed ?? event.created) - step.started),
      ...(event.data.error?.type ? { kind: event.data.error.type } : {}),
    });
  }

  const register = async (domain, name, callback) => {
    registrations.push(await ctx[domain].hook(name, callback));
  };
  try {
    await register('session', 'experimental.model.resolve', async event => { await gate(event); });
    await register('session', 'model.request', ensureRequest);
    await register('session', 'http.response', accepted);
    await register('session', 'experimental.ws.receive', accepted);
    await register('session', 'retry', retry);
    await register('tool', 'execute.before', beforeTool);
    await register('session', 'title', async event => {
      if (managed.has(event.sessionID) || (await saved(event.sessionID))?.active) event.result = '';
    });
    await register('session', 'prompt', admit);
    registrations.push(await ctx.agent.transform(editor => {
      const build = editor.get('build');
      if (!build || editor.get(AGENT)) return;
      editor.update(AGENT, draft => {
        Object.assign(draft, structuredClone(build), {
          id: AGENT, name: AGENT, mode: 'primary', hidden: false,
          description: 'Build with TokenWise subscription routing',
        });
        delete draft.model;
      });
    }));
  } catch (error) {
    await Promise.allSettled(registrations.map(registration => registration.dispose()));
    throw error;
  }
  const consume = async () => {
    for await (const event of ctx.event.subscribe({ types: EVENTS, signal: controller.signal })) {
      try {
        await observeEvent(event);
      } catch {
        // The stream is observational; an expired or unavailable store must
        // not forward or replay a provider call.
      }
    }
  };
  void consume().catch(() => {});
  return async () => {
    controller.abort();
    await Promise.allSettled(registrations.map(registration => registration.dispose()));
    managed.clear();
    steps.clear();
  };
}
