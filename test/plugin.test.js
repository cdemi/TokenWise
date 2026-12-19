import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { installHooks } from '../src/hooks.js';
import plugin from '../src/plugin.js';
import { parseRoutingSkill } from '../src/skill.js';

const first = { providerID: 'openai', id: 'one', variant: 'low' };
const second = { providerID: 'claude-agent', id: 'two', variant: 'high' };
const models = [
  { provider: first.providerID, id: first.id },
  { provider: second.providerID, id: second.id },
];
const route = model => ({ status: 'route', model, reasons: ['eligible'] });
const quotaUnavailable = { status: 'blocked', reasons: ['Subscription usage is unavailable or unconfigured.'] };

async function fixture(t, options = {}) {
  const hooks = { session: new Map(), tool: new Map() };
  const requests = [];
  const observations = [];
  const selections = [];
  const durable = options.durable ?? new Map();
  const sessions = new Map([
    ['s', { id: 's', agent: 'build', model: first, time: {} }],
    ['child', { id: 'child', agent: 'explore', parentID: 's', model: first, time: {} }],
  ]);
  const build = { id: 'build', name: 'Build', model: first, permissions: [{ effect: 'ask' }] };
  const agents = new Map([['build', build], ['explore', { id: 'explore' }]]);
  let time = 10_000;
  let eventReader;
  let eventSignal;
  let sequence = 0;
  function register(domain) {
    return async (name, callback) => {
      hooks[domain].set(name, callback);
      return { dispose() { hooks[domain].delete(name); } };
    };
  }
  const ctx = {
    session: {
      hook: register('session'),
      get: async ({ sessionID }) => ({ data: structuredClone(sessions.get(sessionID)) }),
      switchModel: async ({ sessionID, model }) => {
        await options.switchModel?.();
        sessions.get(sessionID).model = model;
        selections.push({ sessionID, model });
      },
    },
    tool: { hook: register('tool') },
    agent: {
      get: async ({ agentID }) => agents.get(agentID),
      transform: async callback => {
        callback({
          get: id => agents.get(id),
          update: (id, mutate) => {
            const draft = {};
            mutate(draft);
            agents.set(id, draft);
          },
        });
        return { dispose() { agents.delete('tokenwise'); } };
      },
    },
    skill: options.skill,
    storage: {
      get: async key => durable.get(key),
      set: async (key, value) => durable.set(key, structuredClone(value)),
      remove: async key => durable.delete(key),
    },
    model: {
      list: async () => ({ data: [
        { providerID: first.providerID, id: first.id, name: 'One', price: { input: 1, output: 1 },
          variants: [{ id: 'low' }, { id: 'high' }],
          capabilities: { tools: true, input: ['text'], output: ['text'] } },
        { providerID: second.providerID, id: second.id, name: 'Two', price: { input: 2, output: 2 },
          variants: [{ id: 'low' }, { id: 'high' }],
          capabilities: { tools: true, input: ['text'], output: ['text'] } },
      ] }),
    },
    provider: { list: async () => ({ data: [
      { id: first.providerID, package: '@opencode/ai/providers/openai/responses' },
      { id: second.providerID, package: 'aisdk:@opencode/claude-agent' },
    ] }) },
    integration: { list: async () => ({ data: [
      { id: 'openai', connections: [{ type: 'credential', method: 'oauth' }] },
      { id: 'claude-agent', connections: [{ type: 'credential', method: 'external' }] },
    ] }) },
    event: {
      async *subscribe({ signal }) {
        eventSignal = signal;
        signal.addEventListener('abort', () => eventReader.resolve(undefined), { once: true });
        while (!signal.aborted) {
          eventReader = Promise.withResolvers();
          const item = await eventReader.promise;
          if (!item) return;
          yield item.event;
          item.done();
        }
      },
    },
  };
  const cleanup = options.plugin
    ? await plugin.setup(ctx)
    : await installHooks(ctx, {
      listModels: async () => models,
      now: () => time,
      ...(options.admissionWaitMs ? { admissionWaitMs: options.admissionWaitMs } : {}),
      getRouter: async () => ({
        route: async input => {
          requests.push(structuredClone(input));
          if (options.route) return options.route(input);
          const model = input.override ?? [first, second].find(candidate =>
            !input.exclude.includes(`${candidate.providerID}/${candidate.id}`));
          return model && !input.exclude.includes(`${model.providerID}/${model.id}`)
             ? route(model) : quotaUnavailable;
        },
        observe: async result => { observations.push(result); },
      }),
    });
  t.after(cleanup);
  async function emitEvent(type, data = {}, created = ++time) {
    await new Promise(resolve => eventReader.resolve({
      event: { type, data: { sessionID: 's', ...data }, created },
      done: resolve,
    }));
  }
  return {
    hooks, sessions, agents, requests, observations, selections, durable, cleanup,
    signal: eventSignal,
    setTime: value => { time = value; },
    // Like OpenCode, admit the message to the inbox after the prompt hook
    // succeeds; `admit: false` models a later attachment/skill rejection.
    async prompt(text, sessionID = 's', extra = {}, metadata, { admit = true } = {}) {
      const event = {
        sessionID, messageID: `m${++sequence}`, delivery: 'steer', metadata,
        prompt: { text, ...extra },
      };
      await hooks.session.get('prompt')(event);
      if (admit) await emitEvent('session.inbox.enqueued', { sessionID, inboxID: event.messageID }, time);
      return event;
    },
    emit: emitEvent,
    modelEvent: (model, sessionID = 's') => ({ model, sessionID, agent: 'build', kind: 'primary' }),
  };
}

test('ordinary sessions and approved OpenChamber assignments retain their existing selection', async t => {
  const f = await fixture(t);
  await f.prompt('hello');
  await f.hooks.session.get('experimental.model.resolve')(f.modelEvent(first));
  for (const metadata of [{ poolId: 'pool' }, { roundId: 'round' }, { kind: 'workflow-agent' }]) {
    f.sessions.get('s').metadata = { openchamber: metadata };
    assert.equal((await f.prompt('tokenwise: hello')).prompt.text, 'tokenwise: hello');
  }
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.selections, []);
  assert.deepEqual(f.agents.get('tokenwise').permissions, f.agents.get('build').permissions);
  assert.equal(f.agents.get('tokenwise').model, undefined);
});

test('admission awaits the cross-provider switch, preserves mentions and checks the actual request', async t => {
  const switching = Promise.withResolvers();
  const allowSwitch = Promise.withResolvers();
  const f = await fixture(t, {
    route: input => route(input.override ?? second),
    switchModel: async () => { switching.resolve(); await allowSwitch.promise; },
  });
  const text = 'tokenwise: inspect @photo';
  const pending = f.prompt(text, 's', {
    files: [{ uri: 'file:///tmp/photo.png', mention: { start: 19, end: 25 } }],
  });
  await switching.promise;
  assert.deepEqual(f.sessions.get('s').model, first);
  await assert.rejects(f.prompt('follow-up while switching'), /another prompt/);
  allowSwitch.resolve();
  assert.deepEqual((await pending).prompt, {
    text: 'inspect @photo',
    files: [{ uri: 'file:///tmp/photo.png', mention: { start: 8, end: 14 } }],
  });
  assert.deepEqual(f.requests[0].task, { role: 'regular', image: true });
  assert.deepEqual(f.selections, [{ sessionID: 's', model: second }]);
  await assert.rejects(f.prompt('premature follow-up'), /previous prompt/);
  await assert.rejects(f.hooks.session.get('experimental.model.resolve')(f.modelEvent(first)), /approved session route/);
  await assert.rejects(f.hooks.session.get('model.request')(f.modelEvent({ ...second, variant: 'low' })), /approved session route/);
  const title = { ...f.modelEvent(second), kind: 'title' };
  await f.hooks.session.get('title')(title);
  assert.equal(title.result, '');
  await f.hooks.session.get('model.request')(f.modelEvent(second));
  assert.deepEqual(f.requests[1].override, second);
  await f.emit('session.execution.succeeded');
  await f.prompt('next turn');
  assert.equal(f.requests.at(-1).prompt, 'next turn');
});

test('a blocked or revoked quota cannot proceed through admission or the model backstop', async t => {
  let available = false;
  const f = await fixture(t, { route: () => available ? route(first) : quotaUnavailable });
  f.sessions.get('s').agent = 'tokenwise';
  await assert.rejects(f.prompt('hello'), /usage is unavailable/);
  assert.deepEqual(f.selections, []);
  await assert.rejects(f.hooks.session.get('experimental.model.resolve')(f.modelEvent(first)), /no current approved route/);
  available = true;
  await f.prompt('hello again');
  available = false;
  await assert.rejects(f.hooks.session.get('model.request')(f.modelEvent(first)), /usage is unavailable/);
});

function setEnv(t, updates) {
  const previous = new Map(Object.entries(updates).map(([name]) => [name, process.env[name]]));
  for (const [name, value] of Object.entries(updates)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  t.after(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

const skillConnection = {
  OPENCHAMBER_AGENT_TOOL_URL: 'http://127.0.0.1:1234/api/openchamber/agent-tool',
  OPENCHAMBER_AGENT_TOOL_TOKEN: 'dummy-test-token',
};

test('bundled skill has a quoted trigger and near misses distinct from routing opt-in', async () => {
  const raw = await readFile(new URL('../src/skills/tokenwise-routing/SKILL.md', import.meta.url), 'utf8');
  assert.match(raw, /^---\nname: tokenwise-routing\ndescription: "[^"\n]+"\n---\n/);
  const { description, content } = parseRoutingSkill(raw);
  assert.match(description, /check setup, explain a routed or blocked prompt, diagnose subscription quota or failover, or pin or clear/);
  assert.match(description, /Skip ordinary coding tasks, generic token counts and unrelated provider errors/);
  assert.match(content, /Why did TokenWise choose Flash\?/);
  assert.match(content, /Clear my\s+TokenWise pin/);
  assert.match(content, /Why did this TokenWise child stop with quota left\?/);
  assert.match(content, /Skip\s+“Summarize this file” even in a routed session/);
  assert.match(content, /Loading this skill does not opt\s+in/);
  assert(raw.split('\n').length <= 105);
});

test('skill transform replays without duplication and shares agent and hook disposal', async t => {
  setEnv(t, skillConnection);
  const fetchUsage = t.mock.method(globalThis, 'fetch', async () => { throw new Error('usage tool disabled'); });
  let transform;
  const f = await fixture(t, { skill: {
    async transform(callback) {
      transform = callback;
      return { dispose() { transform = undefined; } };
    },
  } });
  function apply(entries = []) {
    const editor = { list: () => entries, add: skill => entries.push(skill) };
    assert.equal(transform(editor), undefined, 'transform callback must be synchronous');
    return entries;
  }
  const [skill] = apply();
  assert.equal(skill.id, 'tokenwise-routing');
  assert.equal(skill.name, 'tokenwise-routing');
  assert.equal(skill.path, 'skill://tokenwise-routing/SKILL.md');
  assert.match(skill.content, /^# Operate TokenWise in OpenChamber\n/);
  assert.equal(apply([skill]).length, 1);
  assert.deepEqual(apply(), [skill], 'fresh editor after replay must receive exactly one identical skill');
  for (const existing of [
    { id: skill.id, name: 'another-name', content: 'Keep my same-ID skill' },
    { id: 'another-id', name: skill.name, content: 'Keep my same-name skill' },
  ]) {
    assert.deepEqual(apply([existing]), [existing]);
  }
  assert.equal(fetchUsage.mock.callCount(), 0, 'discovery must never read quota');
  await f.cleanup();
  assert.equal(transform, undefined);
  assert(!f.agents.has('tokenwise'));
  assert.equal(f.hooks.session.size, 0);
  assert(f.signal.aborted);
});

test('skill registration and editor failures leave routing hooks active', async t => {
  setEnv(t, skillConnection);
  const skill = t.mock.fn(async callback => {
    callback({ list: () => [], add() { throw new Error('editor rejected skill'); } });
    throw new Error('host rejected transform');
  });
  const f = await fixture(t, { skill: { transform: skill } });
  assert.equal(skill.mock.callCount(), 1);
  assert(f.agents.has('tokenwise'));
  await f.prompt('tokenwise: inspect');
  await f.hooks.session.get('model.request')(f.modelEvent(first));
  assert.equal(f.requests.length, 2, 'admission and dispatch recheck must still run');
});

function mockUsage(t) {
  setEnv(t, skillConnection);
  const now = Date.now();
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    schemaVersion: 1, ok: true, action: 'usage.read',
    data: { providers: [{
      providerId: 'claude', ok: true, configured: true, fetchedAt: now,
      usage: { windows: { '5h': {
        remainingPercent: 80, resetAt: now + 3_600_000, windowSeconds: 18_000,
      } } },
    }] },
  }));
}

test('without OpenChamber only opted-in prompts block and explain how to recover', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tokenwise-plugin-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = join(dir, 'config.json');
  setEnv(t, { TOKENWISE_CONFIG: config, OPENCHAMBER_AGENT_TOOL_URL: undefined, OPENCHAMBER_AGENT_TOOL_TOKEN: undefined });
  await writePluginConfig(config, dir);
  const transform = t.mock.fn();
  const f = await fixture(t, { plugin: true, skill: { transform } });
  assert.equal(transform.mock.callCount(), 0, 'plain OpenCode must not advertise the skill');
  await f.prompt('ordinary message');
  await assert.rejects(f.prompt('tokenwise: hello'), /TokenWise needs OpenChamber.*Usage limits \(the agent usage tool\)/);
  await writeFile(config, JSON.stringify({ baseUrl: 'http://localhost:3000' }));
  await assert.rejects(f.prompt('try again'), /routing data is unavailable/);
  assert.deepEqual(f.selections, []);
});

async function writePluginConfig(file, dir) {
  await mkdir(join(dir, 'state'), { recursive: true, mode: 0o700 });
  await writeFile(file, JSON.stringify({
    stateDir: join(dir, 'state'),
    policy: { subscriptions: ['claude-agent'] },
  }), { mode: 0o600 });
}

test('plugin retries rejected configuration on a later admission', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tokenwise-plugin-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configFile = join(dir, 'config.json');
  setEnv(t, { TOKENWISE_CONFIG: configFile });
  mockUsage(t);
  await writeFile(configFile, '{', { mode: 0o600 });
  const f = await fixture(t, { plugin: true });
  await assert.rejects(f.prompt('tokenwise: hello'), /routing data is unavailable/);
  assert.deepEqual(f.selections, []);
  await writePluginConfig(configFile, dir);
  await f.prompt('tokenwise: hello');
  assert.equal(f.selections.length, 1);
  assert.equal(f.selections[0].model.providerID, 'claude-agent');
  assert.equal(f.selections[0].model.id, 'two');
});

test('plugin reloads default config on the next admission when initially absent', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tokenwise-plugin-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configHome = join(dir, 'config');
  const stateHome = join(dir, 'state');
  await mkdir(configHome, { mode: 0o700 });
  await mkdir(stateHome, { mode: 0o700 });
  setEnv(t, { TOKENWISE_CONFIG: undefined, XDG_CONFIG_HOME: configHome, XDG_STATE_HOME: stateHome });
  mockUsage(t);
  const f = await fixture(t, { plugin: true });
  await assert.rejects(f.prompt('tokenwise: hello'), /Confirm subscription provider IDs/);
  assert.deepEqual(f.selections, []);
  const configDir = join(configHome, 'tokenwise');
  await mkdir(configDir, { mode: 0o700 });
  await writePluginConfig(join(configDir, 'config.json'), dir);
  await f.prompt('tokenwise: hello');
  assert.equal(f.selections.length, 1);
  assert.equal(f.selections[0].model.providerID, 'claude-agent');
});

test('revoking subscriptions after admission blocks the next dispatch', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tokenwise-plugin-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configFile = join(dir, 'config.json');
  setEnv(t, { TOKENWISE_CONFIG: configFile });
  mockUsage(t);
  await writePluginConfig(configFile, dir);
  const f = await fixture(t, { plugin: true });
  await f.prompt('tokenwise: inspect');
  const selected = f.sessions.get('s').model;
  await writeFile(configFile, JSON.stringify({ stateDir: dir, policy: { subscriptions: [] } }));
  await assert.rejects(f.hooks.session.get('model.request')(f.modelEvent(selected)), /Confirm subscription provider IDs/);
});

test('malformed control directives fail closed without routing or sending', async t => {
  const f = await fixture(t);
  for (const text of [
    'tokenwise: pin openai/one please do the task',
    'tokenwise: pin openai/one',
    'tokenwise: pin',
    'tokenwise: pin openai/one#low --no-space',
    'tokenwise: off please do the task',
    'tokenwise: off',
    'tokenwise: auto please choose',
    'tokenwise: auto --',
    'tokenwise: off --',
  ]) {
    await assert.rejects(f.prompt(text), /TokenWise:/, text);
    assert.deepEqual(f.requests, [], text);
    assert.deepEqual(f.selections, [], text);
    assert.equal(f.durable.size, 0, text);
  }
});

test('the tokenwise opt-in survives a plugin reload and the off directive clears it', async t => {
  const before = await fixture(t);
  await before.prompt('tokenwise: first');
  const after = await fixture(t, { durable: before.durable });
  await assert.rejects(after.hooks.session.get('experimental.model.resolve')(after.modelEvent(second)), /new TokenWise prompt/);
  await after.prompt('second');
  assert.equal(after.requests[0].sessionID, 's');
  await after.emit('session.execution.succeeded');
  assert.equal((await after.prompt('tokenwise: off -- third')).prompt.text, 'third');
  await after.prompt('fourth');
  assert.equal(after.requests.length, 1);
});

test('delegation requires a fresh ticket for opted-in sessions and keeps pins', async t => {
  const before = await fixture(t);
  await before.prompt('tokenwise: first');
  const after = await fixture(t, { durable: before.durable });
  const pending = { sessionID: 's', tool: 'subagent', input: { agent: 'explore', prompt: 'investigate' } };
  await assert.rejects(after.hooks.tool.get('execute.before')(pending), /new TokenWise prompt/);
  assert.deepEqual(pending.input, { agent: 'explore', prompt: 'investigate' });

  const ordinary = { sessionID: 'child', tool: 'subagent', input: { agent: 'explore', prompt: 'plain' } };
  await after.hooks.tool.get('execute.before')(ordinary);
  assert.equal(ordinary.input.prompt, 'plain');

  after.sessions.set('agentOnly', { id: 'agentOnly', agent: 'tokenwise', model: first, time: {} });
  await assert.rejects(after.hooks.tool.get('execute.before')({
    sessionID: 'agentOnly', tool: 'subagent', input: { agent: 'explore', prompt: 'check' },
  }), /new TokenWise prompt/);

  after.sessions.set('protected', {
    id: 'protected', agent: 'tokenwise', model: first, time: {},
    metadata: { openchamber: { poolId: 'pool' } },
  });
  const protectedTool = { sessionID: 'protected', tool: 'subagent', input: { agent: 'explore', prompt: 'work' } };
  await after.hooks.tool.get('execute.before')(protectedTool);
  assert.equal(protectedTool.input.prompt, 'work');

  await after.prompt('tokenwise: fresh');
  after.agents.set('pinned', { id: 'pinned', model: second });
  const inherited = { sessionID: 's', tool: 'subagent', input: { agent: 'pinned', prompt: 'investigate' } };
  await after.hooks.tool.get('execute.before')(inherited);
  assert.equal(inherited.input.prompt, 'tokenwise: pin claude-agent/two#high -- investigate');
  const explicit = {
    sessionID: 's', tool: 'subagent',
    input: { agent: 'pinned', prompt: 'check', model: 'openai/one#low' },
  };
  await after.hooks.tool.get('execute.before')(explicit);
  assert.equal(explicit.input.model, 'openai/one#low');
  assert.equal(explicit.input.prompt, 'tokenwise: pin openai/one#low -- check');
});

test('mid-turn lost quota fails closed at model.request and recovers on a new prompt', async t => {
  let available = true;
  let preferred = first;
  const f = await fixture(t, {
    route: input => available ? route(input.override ?? preferred)
      : { ...quotaUnavailable, retryAt: 20_000 },
  });
  f.sessions.get('s').model = second;
  await f.prompt('tokenwise: inspect');
  assert.deepEqual(f.selections, [{ sessionID: 's', model: first }]);
  await f.hooks.session.get('model.request')(f.modelEvent(first));
  assert.equal(f.requests.at(-1).sessionID, 's');

  available = false;
  await assert.rejects(f.hooks.session.get('model.request')(f.modelEvent(first)), error => {
    assert.match(error.message, /usage is unavailable/);
    assert.match(error.message, /No request was sent/);
    assert.match(error.message, /Submit a new TokenWise prompt/);
    return true;
  });
  assert.equal(f.requests.at(-1).sessionID, 's');
  assert.deepEqual(f.requests.at(-1).override, first);
  assert.deepEqual(f.selections, [{ sessionID: 's', model: first }]);
  await assert.rejects(f.hooks.session.get('model.request')(f.modelEvent(first)), /No request was sent/);

  await f.emit('session.execution.failed');
  await assert.rejects(f.prompt('again'), /usage is unavailable/);
  preferred = second;
  available = true;
  await f.prompt('again');
  assert.deepEqual(f.sessions.get('s').model, second);
  await f.hooks.session.get('model.request')(f.modelEvent(second));
  assert.equal(f.selections.length, 2);
});

test('lead and delegated tasks get the correct role without overriding existing child assignments', async t => {
  const f = await fixture(t);
  f.sessions.get('s').metadata = { openchamber: { lead: { at: 1 } } };
  await f.prompt('tokenwise: coordinate');
  assert.equal(f.requests[0].task.role, 'lead');
  const tool = { sessionID: 's', tool: 'subagent', input: { agent: 'explore', prompt: 'investigate' } };
  await f.hooks.tool.get('execute.before')(tool);
  assert.equal(tool.input.prompt, 'tokenwise: -- investigate');
  await f.prompt(`You are a subagent spawned by another session.\n${tool.input.prompt}`, 'child');
  assert.equal(f.requests.at(-1).task.role, 'child');
  const explicit = { ...tool, input: { agent: 'explore', prompt: 'check it', model: 'openai/one#low' } };
  await f.hooks.tool.get('execute.before')(explicit);
  assert.equal(explicit.input.model, 'openai/one#low');
  assert.equal(explicit.input.prompt, 'tokenwise: pin openai/one#low -- check it');

  f.sessions.set('owned', {
    id: 'owned', model: first, time: {},
    metadata: { openchamber: { kind: 'operator-child', parentID: 's' } },
  });
  await assert.rejects(f.prompt('tokenwise: pin claude-agent/two#high -- bypass', 'owned'), /conflicts/);
  await f.prompt('tokenwise: examine', 'owned');
  assert.deepEqual(f.requests.at(-1).override, first);
  assert.equal(f.requests.at(-1).task.role, 'child');
});

test('a pin or picker change stays exact until the user asks for automatic routing again', async t => {
  const f = await fixture(t);
  await f.prompt('tokenwise: pin claude-agent/two#high -- examine');
  await f.emit('session.execution.succeeded');
  await f.prompt('follow-up');
  assert.deepEqual(f.requests.at(-1).override, second);
  await f.emit('session.execution.succeeded');
  f.sessions.get('s').model = first;
  await f.prompt('picker pin');
  assert.deepEqual(f.requests.at(-1).override, first);
  await f.emit('session.execution.succeeded');
  await f.prompt('tokenwise: auto -- choose again');
  assert.equal(f.requests.at(-1).override, undefined);
});

test('default effort stays pinned and native OpenChamber children inherit routing from their managed owner', async t => {
  const f = await fixture(t);
  const defaultSecond = { providerID: second.providerID, id: second.id };
  await f.prompt('tokenwise: pin claude-agent/two#default -- examine');
  assert.deepEqual(f.requests[0].override, { ...defaultSecond, variant: 'default' });
  await f.hooks.session.get('model.request')(f.modelEvent(defaultSecond));
  assert.deepEqual(f.requests.at(-1).override, { ...defaultSecond, variant: 'default' });

  f.sessions.set('owned', {
    id: 'owned', model: defaultSecond, time: {},
    metadata: { openchamber: { kind: 'operator-child', parentID: 's' } },
  });
  await f.prompt('Review findings', 'owned', {}, { openchamber: { promptedBy: { sessionID: 's', title: 'Lead' } } });
  assert.equal(f.requests.at(-1).sessionID, 'owned');
  assert.equal(f.requests.at(-1).task.role, 'child');
  assert.deepEqual(f.requests.at(-1).override, { ...defaultSecond, variant: 'default' });
});

test('retry switches once after a quota refusal, observes dispatches, and reconsiders after cooldown', async t => {
  const f = await fixture(t);
  await f.prompt('tokenwise: do work');
  await f.hooks.session.get('model.request')(f.modelEvent(first));
  f.setTime(10_080);
  const failure = {
    ...f.modelEvent(first), attempt: 2, decision: { retry: true, delay: 5000 },
    error: { type: 'provider.quota', status: 429, retryAfterMs: 2000 },
  };
  f.hooks.session.get('http.response')({ ...f.modelEvent(first), response: { ok: false, status: 429 } });
  await f.hooks.session.get('retry')(failure);
  assert.deepEqual(failure.decision, { retry: true, delay: 0 });
  assert.deepEqual(f.selections, [{ sessionID: 's', model: second }]);
  assert.deepEqual(f.observations[0], {
    ...first, ok: false, kind: 'provider.quota', latencyMs: 80, at: 10_080, cooldownUntil: 12_080,
  });
  await f.hooks.session.get('model.request')(f.modelEvent(second));
  const timeout = {
    ...f.modelEvent(second), attempt: 3, decision: { retry: true, delay: 5000 },
    error: { type: 'provider.timeout' },
  };
  await f.hooks.session.get('retry')(timeout);
  assert.deepEqual(timeout.decision, { retry: false });
  assert.equal(f.selections.length, 1);
  await f.emit('session.execution.failed');

  f.setTime(90_000);
  await f.prompt('next after reset');
  assert.deepEqual(f.selections.at(-1), { sessionID: 's', model: first });
  await f.hooks.session.get('model.request')(f.modelEvent(first));
  const assistantMessageID = 'assistant';
  await f.emit('session.step.started', { assistantMessageID, model: first, started: 90_000 });
  await f.emit('session.step.first-token', { assistantMessageID }, 90_025);
  await f.emit('session.step.streamed', { assistantMessageID }, 90_050);
  await f.emit('session.step.ended', { assistantMessageID }, 90_100);
  assert.deepEqual(f.observations.at(-1), { ...first, ok: true, at: 90_100, latencyMs: 25 });
});

test('a provider error without direct evidence of refusal is never replayed', async t => {
  const f = await fixture(t);
  await f.prompt('tokenwise: inspect');
  await f.hooks.session.get('model.request')(f.modelEvent(first));
  const failure = {
    ...f.modelEvent(first), attempt: 2, decision: { retry: true, delay: 5000 },
    error: { type: 'provider.quota', status: 429 },
  };
  await f.hooks.session.get('retry')(failure);
  assert.deepEqual(failure.decision, { retry: false });
  assert.deepEqual(f.selections, []);
});

test('a WebSocket send or Claude SDK dispatch cannot fail over on an HTTP-shaped 429', async t => {
  for (const model of [first, second]) {
    const f = await fixture(t, { route: input => route(input.override ?? model) });
    f.sessions.get('s').model = model;
    await f.prompt('tokenwise: inspect');
    const event = f.modelEvent(model);
    await f.hooks.session.get('model.request')(event);
    if (model === first) f.hooks.session.get('experimental.ws.send')({ ...event, frame: '{}' });
    f.hooks.session.get('http.response')({ ...event, response: { ok: false, status: 429 } });
    const retry = { ...event, attempt: 2, decision: { retry: true, delay: 0 },
      error: { type: 'provider.quota', status: 429 } };
    await f.hooks.session.get('retry')(retry);
    assert.deepEqual(retry.decision, { retry: false });
    assert.deepEqual(f.selections, []);
  }
});

test('a pinned route or accepted response is never replayed on another model', async t => {
  for (const pin of [true, false]) {
    const f = await fixture(t);
    await f.prompt(pin ? 'tokenwise: pin openai/one#low -- inspect' : 'tokenwise: inspect');
    await f.hooks.session.get('model.request')(f.modelEvent(first));
    if (!pin) f.hooks.session.get('http.response')({ ...f.modelEvent(first), response: { ok: true } });
    const failure = {
      ...f.modelEvent(first), attempt: 2, decision: { retry: true, delay: 5000 },
      error: { type: 'provider.quota', status: 429 },
    };
    await f.hooks.session.get('retry')(failure);
    assert.deepEqual(failure.decision, { retry: false });
    assert.deepEqual(f.selections, []);
  }
});

test('exhausted fallback preserves provider failure and does not change model', async t => {
  const f = await fixture(t, { route: input => input.exclude.length || input.providerCooldowns.openai
    ? quotaUnavailable
    : route(first) });
  const failure = {
    ...f.modelEvent(first), attempt: 2, decision: { retry: true, delay: 5000 },
    error: { type: 'provider.quota', status: 429 },
  };
  await f.hooks.session.get('retry')(failure);
  assert.deepEqual(failure.decision, { retry: true, delay: 5000 });
  await f.prompt('tokenwise: inspect');
  await f.hooks.session.get('model.request')(f.modelEvent(first));
  f.hooks.session.get('http.response')({ ...f.modelEvent(first), response: { ok: false, status: 429 } });
  await f.hooks.session.get('retry')(failure);
  assert.deepEqual(failure.decision, { retry: false });
  assert.deepEqual(f.selections, []);
  await assert.rejects(f.hooks.session.get('model.request')(f.modelEvent(first)), /usage is unavailable/);
});

test('plugin cleanup aborts observation and removes registered hooks', async t => {
  const f = await fixture(t);
  await f.cleanup();
  assert.equal(f.signal.aborted, true);
  assert.equal(f.hooks.session.size, 0);
  assert.equal(f.hooks.tool.size, 0);
});

test('a wake after reload restores only the exact persisted approval with a fresh check', async t => {
  const before = await fixture(t);
  await before.prompt('tokenwise: first');
  assert.deepEqual(before.durable.get('session/s').approved.model, first);

  let available = false;
  const after = await fixture(t, {
    durable: before.durable,
    route: input => available ? route(input.override) : quotaUnavailable,
  });
  const resolve = after.hooks.session.get('experimental.model.resolve');
  // Not a restorable request kind, a mismatching model, or a failing fresh check.
  await assert.rejects(resolve({ ...after.modelEvent(first), kind: 'title' }), /new TokenWise prompt/);
  await assert.rejects(resolve(after.modelEvent(second)), /new TokenWise prompt/);
  await assert.rejects(resolve(after.modelEvent(first)), /usage is unavailable/);
  await assert.rejects(after.hooks.tool.get('execute.before')({
    sessionID: 's', tool: 'subagent', input: { agent: 'explore', prompt: 'x' },
  }), /new TokenWise prompt/);

  available = true;
  const restored = after.requests.length;
  await resolve(after.modelEvent(first));
  assert.deepEqual(after.requests[restored].override, { ...first, variant: 'low' });
  assert.equal(after.requests[restored].task.role, 'regular');
  await after.hooks.session.get('model.request')(after.modelEvent(first));
  assert.deepEqual(after.requests.at(-1).override, first);
  assert.deepEqual(after.selections, []);
  await assert.rejects(after.prompt('busy follow-up'), /previous prompt/);

  // A restored ticket never fails over, even after a confirmed HTTP refusal.
  await after.hooks.session.get('http.response')({ ...after.modelEvent(first), response: { ok: false, status: 429 } });
  const retry = { ...after.modelEvent(first), attempt: 2, error: { type: 'provider.rate-limit', status: 429 } };
  await after.hooks.session.get('retry')(retry);
  assert.deepEqual(retry.decision, { retry: false });
  assert.deepEqual(after.selections, []);
});

test('blocked, cancelled, changed, forged, and protected approvals are never restored', async t => {
  const durable = new Map();
  let blocked = false;
  const f = await fixture(t, { durable, route: input => blocked ? quotaUnavailable : route(input.override ?? first) });
  const restoreAfterReload = async (model = first) => {
    const after = await fixture(t, { durable, route: input => route(input.override) });
    return after.hooks.session.get('experimental.model.resolve')(after.modelEvent(model));
  };

  await f.prompt('tokenwise: approved');
  await f.emit('session.execution.succeeded');
  blocked = true;
  await assert.rejects(f.prompt('blocked follow-up'), /usage is unavailable/);
  assert.equal(durable.get('session/s').approved, undefined);
  await assert.rejects(restoreAfterReload(), /new TokenWise prompt/);

  blocked = false;
  const admitted = await f.prompt('approved again');
  assert.equal(durable.get('session/s').approved.messageID, admitted.messageID);
  await f.emit('session.inbox.cancelled', { inboxID: admitted.messageID });
  assert.equal(durable.get('session/s').approved, undefined);
  await assert.rejects(restoreAfterReload(), /new TokenWise prompt/);

  await f.prompt('tokenwise: approved third');
  const proof = structuredClone(durable.get('session/s'));
  for (const forged of [
    { ...proof, approved: { ...proof.approved, model: second } },
    { ...proof, approved: { ...proof.approved, at: Number.MAX_SAFE_INTEGER } },
    { ...proof, approved: { ...proof.approved, task: { role: 'owner' } } },
  ]) {
    durable.set('session/s', forged);
    await assert.rejects(restoreAfterReload(forged.approved.model), /new TokenWise prompt/);
  }
  // Turned off: the session is unmanaged again and nothing is routed.
  durable.set('session/s', { ...proof, active: false });
  const off = await fixture(t, { durable, route: input => route(input.override) });
  await off.hooks.session.get('experimental.model.resolve')(off.modelEvent(first));
  assert.deepEqual(off.requests, []);
  durable.set('session/s', proof);
  f.sessions.get('s').model = second;
  const changed = await fixture(t, { durable, route: input => route(input.override) });
  changed.sessions.get('s').model = second;
  await assert.rejects(changed.hooks.session.get('experimental.model.resolve')(changed.modelEvent(first)), /new TokenWise prompt/);

  const protectedFixture = await fixture(t, { durable, route: input => route(input.override) });
  protectedFixture.sessions.get('s').metadata = { openchamber: { poolId: 'pool' } };
  await protectedFixture.hooks.session.get('experimental.model.resolve')(protectedFixture.modelEvent(second));
  assert.deepEqual(protectedFixture.requests, []);
});

test('a command subtask child of a managed parent is gated on its own model', async t => {
  let childBlocked = false;
  const f = await fixture(t, {
    route: input => input.sessionID === 'cmd' && childBlocked ? quotaUnavailable : route(input.override ?? first),
  });
  const header = 'You are a subagent spawned by another session.\n';
  f.sessions.set('cmd', { id: 'cmd', agent: 'explore', parentID: 's', model: second, time: {} });
  await f.prompt(`${header}unmanaged parent`, 'cmd');
  assert.deepEqual(f.requests, []);

  await f.prompt('tokenwise: coordinate');
  await f.prompt(`${header}run the command task`, 'cmd');
  const request = f.requests.at(-1);
  assert.equal(request.sessionID, 'cmd');
  assert.equal(request.task.role, 'child');
  assert.deepEqual(request.override, { ...second, variant: 'high' });
  assert.deepEqual(f.sessions.get('cmd').model, second);
  await assert.rejects(f.hooks.session.get('model.request')(f.modelEvent(first, 'cmd')), /approved session route/);
  await f.hooks.session.get('model.request')(f.modelEvent(second, 'cmd'));

  f.sessions.set('cmd2', { id: 'cmd2', agent: 'explore', parentID: 's', model: second, time: {} });
  childBlocked = true;
  const route2 = f.requests.length;
  const blockedFixture = f.requests;
  await f.prompt(`${header}second child`, 'cmd2');
  assert.equal(blockedFixture[route2].sessionID, 'cmd2');
  await f.emit('session.execution.succeeded', { sessionID: 'cmd' });
  await assert.rejects(f.prompt('follow-up', 'cmd'), /usage is unavailable/);
  assert.deepEqual(f.sessions.get('cmd').model, second);

  f.sessions.set('pooled', {
    id: 'pooled', agent: 'explore', parentID: 's', model: second, time: {},
    metadata: { openchamber: { poolId: 'pool' } },
  });
  const count = f.requests.length;
  await f.prompt(`${header}pool work`, 'pooled');
  assert.equal(f.requests.length, count);
});

test('an approval and ticket are usable only after OpenCode admits the routed message', async t => {
  const f = await fixture(t, { admissionWaitMs: 20 });
  const rejected = await f.prompt('tokenwise: inspect @missing', 's', {}, undefined, { admit: false });
  assert.equal(f.durable.get('session/s').approved, undefined);
  await assert.rejects(f.hooks.session.get('model.request')(f.modelEvent(first)), /not admitted/);
  const after = await fixture(t, { durable: f.durable, route: input => route(input.override) });
  await assert.rejects(after.hooks.session.get('experimental.model.resolve')(after.modelEvent(first)), /new TokenWise prompt/);

  // A rejected message does not leave the session stuck as pending.
  f.setTime(10_000_000);
  const admitted = await f.prompt('tokenwise: inspect again');
  assert.notEqual(admitted.messageID, rejected.messageID);
  assert.equal(f.durable.get('session/s').approved.messageID, admitted.messageID);
  await f.hooks.session.get('model.request')(f.modelEvent(first));
});

test('a parent opted in by the tokenwise agent gates command children; off and protected parents do not', async t => {
  const f = await fixture(t);
  const header = 'You are a subagent spawned by another session.\n';
  f.sessions.get('s').agent = 'tokenwise';
  f.sessions.set('cmd', { id: 'cmd', agent: 'explore', parentID: 's', model: second, time: {} });
  await f.prompt(`${header}first command task`, 'cmd');
  assert.equal(f.requests.at(-1).sessionID, 'cmd');
  assert.deepEqual(f.requests.at(-1).override, { ...second, variant: 'high' });

  f.durable.set('session/s', { active: false });
  f.sessions.set('cmdOff', { id: 'cmdOff', agent: 'explore', parentID: 's', model: second, time: {} });
  const count = f.requests.length;
  await f.prompt(`${header}after off`, 'cmdOff');
  f.durable.delete('session/s');
  f.sessions.get('s').metadata = { openchamber: { roundId: 'round' } };
  f.sessions.set('cmdRound', { id: 'cmdRound', agent: 'explore', parentID: 's', model: second, time: {} });
  await f.prompt(`${header}round work`, 'cmdRound');
  assert.equal(f.requests.length, count);
});

test('restoring a final-review approval keeps its reserve classification', async t => {
  const durable = new Map([['session/s', {
    active: true, lastModel: first,
    approved: { model: first, messageID: 'm1', at: 1, task: { role: 'regular', complexity: 'complex', finalReview: true } },
  }]]);
  const f = await fixture(t, { durable });
  await f.hooks.session.get('experimental.model.resolve')(f.modelEvent(first));
  assert.equal(f.requests[0].task.finalReview, true);
  assert.equal(f.requests[0].task.complexity, 'complex');
});

test('local transport faults do not cool down the provider for sibling sessions; confirmed limits do', async t => {
  const f = await fixture(t);
  await f.prompt('tokenwise: inspect');
  await f.hooks.session.get('model.request')(f.modelEvent(first));
  for (const error of [{ type: 'provider.transport' }, { type: 'provider.timeout' }, { type: 'provider.internal', status: 503 }]) {
    const retry = { ...f.modelEvent(first), attempt: 2, error };
    await f.hooks.session.get('retry')(retry);
    assert.deepEqual(retry.decision, { retry: false });
  }
  assert.equal(f.durable.get('cooldown/openai'), undefined);
  assert.ok(f.observations.every(observation => observation.ok === false && observation.cooldownUntil === undefined));

  await f.hooks.session.get('retry')({ ...f.modelEvent(first), attempt: 3, error: { type: 'provider.rate-limit', status: 429 } });
  assert.ok(f.durable.get('cooldown/openai') > 0);
  assert.ok(Number.isFinite(f.observations.at(-1).cooldownUntil));
});
