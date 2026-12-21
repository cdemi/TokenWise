import { safeReasons } from './router.js';
import { registerRoutingSkill } from './skill.js';

const AGENT = 'TokenWise';
const PREFIX = 'tokenwise:';
const CHILD_HEADER = 'You are a subagent spawned by another session.\n';
const UNKNOWN_QUOTA_COOLDOWN_MS = 120_000;
const MAX_TRACKED_SESSIONS = 256;
// Usage readings are reused only while fresh and before their reset; the
// router caps reuse at 60 seconds. Admission reads more often than dispatch.
const ADMISSION_USAGE_REUSE_MS = 15_000;
const DISPATCH_USAGE_REUSE_MS = 60_000;
const RESTORABLE_KINDS = new Set(['primary', 'compaction']);
// OpenCode runs prompt hooks before it validates attachments and skills and
// admits the message to the inbox. A ticket is used only after that admission
// is observed; the first dispatch waits briefly for the event.
const ADMISSION_PROOF_WAIT_MS = 5_000;
const ROLES = new Set(['lead', 'child', 'regular']);
const COMPLEXITIES = new Set(['routine', 'standard', 'complex']);
const TERMINAL_EVENTS = [
  'session.execution.succeeded',
  'session.execution.failed',
  'session.execution.interrupted',
];
const EVENTS = [
  'session.step.started',
  'session.step.first-token',
  'session.step.ended',
  'session.step.failed',
  'session.inbox.enqueued',
  'session.inbox.delivered',
  'session.inbox.cancelled',
  'session.deleted',
  ...TERMINAL_EVENTS,
];

const openChamber = session => session?.metadata?.openchamber;
const protectedWork = metadata => Boolean(metadata?.poolId || metadata?.roundId || metadata?.kind === 'workflow-agent');
const key = sessionID => `session/${sessionID}`;
const modelKey = model => `${model.providerID}/${model.id}`;

function blocked(reason) {
  return new Error(reason.startsWith('TokenWise ') ? reason : `TokenWise: ${reason}`);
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

const exactPin = model => ({ ...model, variant: model.variant ?? 'default' });

function roleOf(session, chamber) {
  const ownedChild = chamber?.kind === 'operator-child' || Boolean(chamber?.remoteOwner);
  return session.parentID || chamber?.parentID || ownedChild ? 'child' : chamber?.lead ? 'lead' : 'regular';
}

// Persisted proof of the last exact route TokenWise approved and switched to.
// Admission clears it before routing, so a blocked or cancelled prompt never
// leaves one behind. Anything malformed or inconsistent is not restorable.
function approvedRoute(mode, at) {
  const approved = mode?.approved;
  if (mode?.active !== true || approved === null || typeof approved !== 'object') return undefined;
  const model = modelRef(approved.model);
  const task = approved.task;
  if (!model || !/^[^/\s#]+$/.test(model.providerID) || !/^[^\s#]+$/.test(model.id)
    || (model.variant !== undefined && !/^[^\s#]+$/.test(model.variant))
    || !sameModel(model, modelRef(mode.lastModel))
    || !Number.isFinite(approved.at) || approved.at < 0 || approved.at > at
    || task === null || typeof task !== 'object' || !ROLES.has(task.role)
    || (task.complexity !== undefined && !COMPLEXITIES.has(task.complexity))) return undefined;
  return {
    model,
    messageID: typeof approved.messageID === 'string' ? approved.messageID : undefined,
    task: {
      ...(task.complexity ? { complexity: task.complexity } : {}),
      ...Object.fromEntries(['finalReview', 'image', 'tools', 'reasoning'].filter(name => task[name] === true)
        .map(name => [name, true])),
      ...(Number.isFinite(task.context) && task.context > 0 ? { context: task.context } : {}),
    },
  };
}

function parseRef(value) {
  const match = /^([^/\s#]+)\/([^\s#]+)(?:#([^\s#]+))?$/.exec(value);
  return match && { providerID: match[1], id: match[2], ...(match[3] ? { variant: match[3] } : {}) };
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
  const reasons = decision && safeReasons(decision).slice(0, 3).join(' ');
  const retryAt = decision?.retryAt;
  const retry = Number.isFinite(retryAt) && Math.abs(retryAt) <= 8.64e15
    ? ` Earliest reported reset: ${new Date(retryAt).toISOString()}.` : '';
  return blocked((reasons || 'No eligible subscription model.') + retry + (recovery ? ` ${recovery}` : ''));
}

// Confirmed provider quota, rate or access refusals: these cool the provider
// down for every session. Local transport, timeout and server faults are
// recorded as failed observations only, so one session's network error does
// not block other sessions' turns.
function limitFailure(error) {
  const { type, status } = error;
  return [
    'provider.quota', 'provider.rate-limit', 'provider.chatgpt-limit', 'provider.chatgpt-workspace-limit',
    'provider.go-limit', 'provider.go-access', 'provider.free-limit', 'provider.budget-limit',
    'provider.model-budget-limit',
  ].includes(type) || status === 429;
}

function transientFailure(error) {
  return ['provider.transport', 'provider.timeout', 'provider.internal'].includes(error.type)
    || [502, 503, 504, 529].includes(error.status);
}

function safeToSwitch(error, dispatch) {
  // SDK adapters and streams may surface a limit after processing the request.
  // A retry error alone does not establish that the original was refused.
  return dispatch?.kind === 'primary' && !dispatch.accepted && !dispatch.sentWebSocket
    && dispatch.model.providerID !== 'claude-agent' && dispatch.refused === error.status
    && ([429, 503, 529].includes(error.status) || error.status === 403 && error.type === 'provider.go-access');
}

export async function installHooks(ctx, {
  getRouter, listModels, now = Date.now, admissionWaitMs = ADMISSION_PROOF_WAIT_MS,
}) {
  const registrations = [];
  const admission = new Map();
  const managed = new Map();
  const restoring = new Map();
  const steps = new Map();
  const controller = new AbortController();
  const session = async sessionID => {
    const response = await ctx.session.get({ sessionID });
    return response.data ?? response;
  };
  const saved = sessionID => ctx.storage.get(key(sessionID));

  async function pick({ sessionID, prompt, task, override, exclude, excludeProvider }, { admission = false, checkOnly = false } = {}) {
    const usageReuseMs = checkOnly ? DISPATCH_USAGE_REUSE_MS : admission ? ADMISSION_USAGE_REUSE_MS : undefined;
    try {
      const router = await getRouter({ refresh: admission || checkOnly || excludeProvider !== undefined });
      const models = await listModels();
      const providers = [...new Set(models.map(model => model.provider))];
      const providerCooldowns = Object.fromEntries(await Promise.all(providers.map(async provider =>
        [provider, await ctx.storage.get(`cooldown/${provider}`)],
      )));
      return await router.route({
        prompt, task, override, models, providerCooldowns,
        exclude: [...exclude, ...models.filter(model => model.provider === excludeProvider)
          .map(({ provider, id }) => `${provider}/${id}`)],
        sessionID, checkOnly, ...(usageReuseMs ? { usageReuseMs } : {}),
      });
    } catch {
      throw blocked('routing data is unavailable. Check the TokenWise configuration and OpenChamber Settings → General → Usage limits (the agent usage tool).');
    }
  }

  async function persist(sessionID, mode) {
    try {
      await ctx.storage.set(key(sessionID), mode);
    } catch {
      throw blocked('could not save session routing state.');
    }
  }

  // A parent is opted in by persisted state or, before its first prompt, by
  // the TokenWise agent; an explicit off and protected work never cascade.
  async function parentOptedIn(parentID) {
    const mode = await saved(parentID);
    if (mode?.active === false) return false;
    const parent = await session(parentID).catch(() => undefined);
    // An unreadable parent cannot clear a persisted opt-in.
    if (!parent) return mode?.active === true;
    if (protectedWork(openChamber(parent))) return false;
    return mode?.active === true || parent.agent === AGENT;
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
      const ownerID = chamber?.kind === 'operator-child' ? chamber.parentID : undefined;
      const delegated = typeof ownerID === 'string' && ownerID !== sessionID
        && ownerID === event.metadata?.openchamber?.promptedBy?.sessionID
        && (await saved(ownerID))?.active === true;
      // A child created outside the subagent tool (for example a command
      // subtask) inherits the opt-in of its managed parent and keeps the model
      // it was created with as an exact pin.
      const ownedChild = chamber?.kind === 'operator-child' || Boolean(chamber?.remoteOwner);
      const inherited = mode === undefined && !explicit && !ownedChild && typeof info.parentID === 'string'
        && info.parentID !== sessionID && await parentOptedIn(info.parentID);
      const routed = request.routed || (mode?.active ?? (info.agent === AGENT || delegated || inherited));
      if (earlier && (earlier.routed || routed)) throw blocked('another prompt is being admitted for this session.');
      if (!routed) return;
      request.routed = true;
      const current = managed.get(sessionID);
      const latest = await session(sessionID);
      if (protectedWork(openChamber(latest))) return;
      const { idle, busy } = latest.time ?? {};
      if ((busy !== undefined && (idle === undefined || busy > idle))
        || (current?.pending && current.idle === idle
          && (current.admitted || now() - current.admittedAt < admissionWaitMs))) {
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
      const ownedPin = (ownedChild || inherited) && selected && (!mode?.lastModel || mode.override || manuallyChanged)
        ? exactPin(selected) : undefined;
      if (ownedPin && directive.override && !honorsPin(ownedPin, directive.override)) {
        throw blocked('the requested pin conflicts with the model selected for this OpenChamber child.');
      }
      const rememberedPin = manuallyChanged ? exactPin(selected) : mode?.override;
      const override = ownedPin ?? directive.override ?? (directive.auto ? undefined : rememberedPin);
      const task = {
        role: roleOf(latest, chamber),
        ...(event.prompt.files?.some(file => file.mime?.startsWith('image/')
          || /^(?:data:image\/|media:)/i.test(file.uri ?? '')
          || /\.(?:avif|gif|jpe?g|png|svg|webp)(?:[?#]|$)/i.test(file.uri ?? '')) ? { image: true } : {}),
      };
      const input = { sessionID, prompt: directive.text, task, override, exclude: [] };
      const activeMode = { active: true, ...(mode?.lastModel ? { lastModel: mode.lastModel } : {}),
        ...(override ? { override } : {}) };
      await persist(sessionID, activeMode);
      managed.delete(sessionID);
      const decision = await pick(input, { admission: true });
      const model = modelRef(decision?.model);
      if (decision?.status !== 'route' || !model
        || (override && !honorsPin(model, override))) throw decisionError(decision);
      await switchSelection(sessionID, latest, model);
      await persist(sessionID, { ...activeMode, lastModel: model });
      // The approval becomes usable and restorable only once OpenCode admits
      // this message to the inbox (see observeEvent).
      remember(sessionID, {
        model, pending: true, messageID, idle, admittedAt: now(), switched: false,
        admitted: false, admission: Promise.withResolvers(),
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
      if (!ticket.admitted) {
        // Keep this timer referenced: it must settle the request if no inbox event arrives.
        let timer;
        await Promise.race([ticket.admission.promise, new Promise(resolve => {
          timer = setTimeout(resolve, admissionWaitMs);
        })]).finally(() => clearTimeout(timer));
        if (!ticket.admitted) {
          if (managed.get(sessionID) === ticket) managed.delete(sessionID);
          throw blocked('the routed prompt was not admitted by OpenCode. Submit a new TokenWise prompt.');
        }
      }
      return ticket;
    }
    const mode = await saved(sessionID);
    if (!(mode?.active ?? agent === AGENT)) return;
    const info = await session(sessionID);
    if (protectedWork(openChamber(info))) return;
    const restored = await restore(event, mode, info);
    if (restored) return restored;
    throw blocked('there is no current approved route. Submit a new TokenWise prompt.');
  }

  // A wake (for example a background result) starts a turn without a prompt
  // hook. After a plugin reload or ticket eviction, the turn may continue only
  // on the exact persisted approved route, the current session selection, and
  // a fresh catalog, policy and quota check. Failover stays off for it.
  function restore(event, mode, info) {
    const { sessionID } = event;
    if (!RESTORABLE_KINDS.has(event.kind) || admission.has(sessionID)) return undefined;
    const approved = approvedRoute(mode, now());
    if (!approved || !sameModel(approved.model, event.model) || !sameModel(approved.model, info.model)) return undefined;
    if (!restoring.has(sessionID)) {
      restoring.set(sessionID, (async () => {
        const task = { ...approved.task, role: roleOf(info, openChamber(info)) };
        const input = { sessionID, prompt: '', task, override: exactPin(approved.model), exclude: [] };
        const decision = await pick(input, { admission: true });
        if (decision?.status !== 'route' || !sameModel(decision.model, approved.model)) {
          throw decisionError(decision, 'Submit a new TokenWise prompt to route again.');
        }
        const latest = await session(sessionID);
        const current = await saved(sessionID);
        if (admission.has(sessionID) || managed.has(sessionID) || protectedWork(openChamber(latest))
          || !sameModel(latest.model, approved.model) || !sameModel(approvedRoute(current, now())?.model, approved.model)) {
          throw blocked('the approved route changed while restoring it. Submit a new TokenWise prompt.');
        }
        const ticket = {
          model: approved.model, pending: true, messageID: undefined, idle: latest.time?.idle,
          admittedAt: now(), switched: true, restored: true, admitted: true,
          input: { ...input, override: current.override, task: decision.task ?? task },
          failedModels: new Set(),
        };
        remember(sessionID, ticket);
        return ticket;
      })().finally(() => restoring.delete(sessionID)));
    }
    return restoring.get(sessionID);
  }

  async function ensureRequest(event) {
    const ticket = await gate(event);
    if (!ticket || event.kind === 'title') return;
    if (event.kind === 'generate') throw blocked('standalone generation is outside the approved session route.');
    ticket.dispatch = undefined;
    const recovery = 'No request was sent. Submit a new TokenWise prompt to route again.';
    let decision;
    try {
      // Re-check quota before every dispatch and persist the blocked result.
      decision = await pick({ ...ticket.input, override: exactPin(ticket.model) }, { checkOnly: true });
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
    else dispatch.refused = event.response.status;
  }

  function sentWebSocket(event) {
    const dispatch = managed.get(event.sessionID)?.dispatch;
    if (dispatch?.kind === event.kind && sameModel(dispatch.model, event.model)) dispatch.sentWebSocket = true;
  }

  async function retry(event) {
    const { sessionID, model, error } = event;
    const entry = managed.get(sessionID);
    if (!entry || !sameModel(model, entry.model)) return;
    event.decision = { retry: false };
    const confirmedLimit = limitFailure(error);
    const failover = confirmedLimit || transientFailure(error);
    const at = now();
    const suggestedDelay = error.retryAfterMs;
    const cooldownUntil = confirmedLimit
      ? at + Math.max(1000, Number.isFinite(suggestedDelay) && suggestedDelay >= 0
        && suggestedDelay <= 8.64e15 - at ? suggestedDelay : UNKNOWN_QUOTA_COOLDOWN_MS)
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
      // dispatch may switch. OpenCode reports its first retry as
      // attempt 2 even though the conceptual initial dispatch is attempt 1.
      if (!failover || entry.input.override || entry.switched || event.attempt !== 2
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
      await persist(sessionID, {
        active: true, lastModel: replacement,
        approved: { model: replacement, task: entry.input.task, messageID: entry.messageID, at: now() },
      });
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
    const pinned = input.model ? (input.model.includes('#') ? input.model : `${input.model}#default`)
      : agent?.model && `${modelKey(agent.model)}#${agent.model.variant ?? 'default'}`;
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
    if (event.type === 'session.inbox.enqueued' || event.type === 'session.inbox.delivered') {
      if (!entry || entry.admitted || entry.messageID === undefined || entry.messageID !== event.data.inboxID) return;
      entry.admitted = true;
      entry.admission.resolve();
      const mode = await saved(sessionID);
      if (managed.get(sessionID) === entry && mode?.active === true && sameModel(mode.lastModel, entry.model)) {
        await ctx.storage.set(key(sessionID), {
          ...mode, approved: { model: entry.model, task: entry.input.task, messageID: entry.messageID, at: now() },
        });
      }
      return;
    }
    if (event.type === 'session.inbox.cancelled') {
      if (entry?.messageID === event.data.inboxID) managed.delete(sessionID);
      // A cancelled prompt never ran, so its approval must not be restorable.
      const mode = await saved(sessionID);
      if (typeof event.data.inboxID === 'string' && mode?.approved?.messageID === event.data.inboxID) {
        const { approved: _cancelled, ...rest } = mode;
        await ctx.storage.set(key(sessionID), rest);
      }
      return;
    }
    if (!entry) return;
    if (TERMINAL_EVENTS.includes(event.type)) {
      // Timestamp comparisons in admission are the fallback when the bus
      // hasn't delivered this notification yet.
      if (event.created >= entry.admittedAt) {
        entry.pending = false;
        entry.dispatch = undefined;
      }
      steps.delete(sessionID);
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
    if (event.type === 'session.step.first-token') {
      step.firstToken = event.created;
      return;
    }
    if (event.type !== 'session.step.ended' && event.type !== 'session.step.failed') return;
    steps.delete(sessionID);
    if (event.data.error?.type === 'aborted'
      || event.type === 'session.step.failed' && entry.failedModels.has(modelKey(step.model))) return;
    const router = await getRouter();
    await router.observe({
      ...modelRef(step.model),
      at: event.created,
      ok: event.type === 'session.step.ended',
      latencyMs: Math.max(0, (step.firstToken ?? event.created) - step.started),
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
    await register('session', 'experimental.ws.send', sentWebSocket);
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
    const skillRegistration = await registerRoutingSkill(ctx);
    if (skillRegistration) registrations.push(skillRegistration);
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
