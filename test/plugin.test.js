import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { installHooks } from '../src/hooks.js';
import plugin from '../src/plugin.js';

const first = { providerID: 'openai', id: 'one', variant: 'low' };
const second = { providerID: 'claude-agent', id: 'two', variant: 'high' };
const models = [
  { provider: first.providerID, id: first.id },
  { provider: second.providerID, id: second.id },
];
const route = model => ({ status: 'route', model, reasons: ['eligible'] });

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
    provider: { list: async () => ({ data: [{ id: first.providerID }, { id: second.providerID }] }) },
    integration: { list: async () => ({ data: [{ id: 'openai', connections: [{
      type: 'credential', method: 'oauth', status: { status: 'connected' },
    }] }] }) },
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
      getRouter: async () => ({
        route: async input => {
          requests.push(structuredClone(input));
          if (options.route) return options.route(input);
          const model = input.override ?? [first, second].find(candidate =>
            !input.exclude.includes(`${candidate.providerID}/${candidate.id}`));
          return model && !input.exclude.includes(`${model.providerID}/${model.id}`)
            ? route(model) : { status: 'blocked', reasons: ['quota unavailable'] };
        },
        observe: async result => { observations.push(result); },
      }),
    });
  t.after(cleanup);
  return {
    hooks, sessions, agents, requests, observations, selections, durable, cleanup,
    signal: eventSignal,
    setTime: value => { time = value; },
    async prompt(text, sessionID = 's', extra = {}) {
      const event = {
        sessionID, messageID: `m${++sequence}`, delivery: 'steer',
        prompt: { text, ...extra },
      };
      await hooks.session.get('prompt')(event);
      return event;
    },
    async emit(type, data = {}, created = ++time) {
      await new Promise(resolve => eventReader.resolve({
        event: { type, data: { sessionID: 's', ...data }, created },
        done: resolve,
      }));
    },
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
  const f = await fixture(t, { route: () => available ? route(first) : { status: 'blocked', reasons: ['quota unavailable'] } });
  f.sessions.get('s').agent = 'tokenwise';
  await assert.rejects(f.prompt('hello'), /quota unavailable/);
  assert.deepEqual(f.selections, []);
  await assert.rejects(f.hooks.session.get('experimental.model.resolve')(f.modelEvent(first)), /no current approved route/);
  available = true;
  await f.prompt('hello again');
  available = false;
  await assert.rejects(f.hooks.session.get('model.request')(f.modelEvent(first)), /quota unavailable/);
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

async function writeSnapshot(file) {
  const now = Date.now();
  await writeFile(file, JSON.stringify({
    schemaVersion: 1, ok: true, action: 'usage.read',
    data: { providers: [{
      providerId: 'claude', ok: true, configured: true, fetchedAt: now,
      usage: { windows: { '5h': {
        remainingPercent: 80, resetAt: now + 3_600_000, windowSeconds: 18_000,
      } } },
    }] },
  }), { mode: 0o600 });
}

async function writePluginConfig(file, dir, snapshotFile) {
  await mkdir(join(dir, 'state'), { recursive: true, mode: 0o700 });
  await writeFile(file, JSON.stringify({
    stateDir: join(dir, 'state'),
    snapshotFile,
    policy: { subscriptions: ['claude-agent'] },
  }), { mode: 0o600 });
}

test('plugin retries rejected configuration on a later admission', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tokenwise-plugin-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configFile = join(dir, 'config.json');
  const snapshotFile = join(dir, 'snapshot.json');
  setEnv(t, { TOKENWISE_CONFIG: configFile });
  await writeSnapshot(snapshotFile);
  await writeFile(configFile, '{', { mode: 0o600 });
  const f = await fixture(t, { plugin: true });
  await assert.rejects(f.prompt('tokenwise: hello'), /routing data is unavailable/);
  assert.deepEqual(f.selections, []);
  await writePluginConfig(configFile, dir, snapshotFile);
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
  const f = await fixture(t, { plugin: true });
  await assert.rejects(f.prompt('tokenwise: hello'), /Confirm subscription provider IDs/);
  assert.deepEqual(f.selections, []);
  const configDir = join(configHome, 'tokenwise');
  await mkdir(configDir, { mode: 0o700 });
  const snapshotFile = join(configDir, 'snapshot.json');
  await writeSnapshot(snapshotFile);
  await writePluginConfig(join(configDir, 'config.json'), dir, snapshotFile);
  await f.prompt('tokenwise: hello');
  assert.equal(f.selections.length, 1);
  assert.equal(f.selections[0].model.providerID, 'claude-agent');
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
  await assert.rejects(after.hooks.session.get('experimental.model.resolve')(after.modelEvent(first)), /new TokenWise prompt/);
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
      : { status: 'blocked', reasons: ['quota unavailable'], retryAt: 20_000 },
  });
  f.sessions.get('s').model = second;
  await f.prompt('tokenwise: inspect');
  assert.deepEqual(f.selections, [{ sessionID: 's', model: first }]);
  await f.hooks.session.get('model.request')(f.modelEvent(first));
  assert.equal(f.requests.at(-1).sessionID, 's');

  available = false;
  await assert.rejects(f.hooks.session.get('model.request')(f.modelEvent(first)), error => {
    assert.match(error.message, /quota unavailable/);
    assert.match(error.message, /No request was sent/);
    assert.match(error.message, /Submit a new TokenWise prompt/);
    return true;
  });
  assert.equal(f.requests.at(-1).sessionID, 's');
  assert.deepEqual(f.requests.at(-1).override, first);
  assert.deepEqual(f.selections, [{ sessionID: 's', model: first }]);
  await assert.rejects(f.hooks.session.get('model.request')(f.modelEvent(first)), /No request was sent/);

  await f.emit('session.execution.failed');
  await assert.rejects(f.prompt('again'), /quota unavailable/);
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

test('retry switches once after a quota refusal, observes dispatches, and reconsiders after cooldown', async t => {
  const f = await fixture(t);
  await f.prompt('tokenwise: do work');
  await f.hooks.session.get('model.request')(f.modelEvent(first));
  f.setTime(10_080);
  const failure = {
    ...f.modelEvent(first), attempt: 2, decision: { retry: true, delay: 5000 },
    error: { type: 'provider.quota', status: 429, retryAfterMs: 2000 },
  };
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
  await f.emit('session.step.streamed', { assistantMessageID }, 90_025);
  await f.emit('session.step.ended', { assistantMessageID }, 90_100);
  assert.deepEqual(f.observations.at(-1), { ...first, ok: true, at: 90_100, latencyMs: 25 });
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
  const f = await fixture(t, { route: input => input.exclude.length
    ? { status: 'blocked', reasons: ['no fallback quota'] }
    : route(first) });
  const failure = {
    ...f.modelEvent(first), attempt: 2, decision: { retry: true, delay: 5000 },
    error: { type: 'provider.quota', status: 429 },
  };
  await f.hooks.session.get('retry')(failure);
  assert.deepEqual(failure.decision, { retry: true, delay: 5000 });
  await f.prompt('tokenwise: inspect');
  await f.hooks.session.get('model.request')(f.modelEvent(first));
  await f.hooks.session.get('retry')(failure);
  assert.deepEqual(failure.decision, { retry: false });
  assert.deepEqual(f.selections, []);
  await assert.rejects(f.hooks.session.get('model.request')(f.modelEvent(first)), /no fallback quota/);
});

test('plugin cleanup aborts observation and removes registered hooks', async t => {
  const f = await fixture(t);
  await f.cleanup();
  assert.equal(f.signal.aborted, true);
  assert.equal(f.hooks.session.size, 0);
  assert.equal(f.hooks.tool.size, 0);
});
