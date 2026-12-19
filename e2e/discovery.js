import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export async function waitFor(predicate, { timeoutMs = 15_000, message } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${message}`);
}

export async function startDiscoveryServer({ project, env }) {
  await mkdir(env.TMPDIR, { recursive: true });
  const child = spawn(process.env.OPENCODE_BIN || 'opencode', ['serve', '--hostname', '127.0.0.1', '--port', '0'], {
    cwd: project,
    env: { ...env, OPENCODE_DISABLE_FREE_MODELS: '1', OPENCODE_DISABLE_MODELS_FETCH: '1' },
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let error;
  child.stdout.on('data', chunk => { output += chunk.toString(); });
  child.stderr.on('data', chunk => { output += chunk.toString(); });
  child.once('error', cause => { error = cause; });
  const closed = new Promise(resolve => child.once('close', resolve));
  const signal = value => {
    if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, value);
    else child.kill(value);
  };
  async function stop() {
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
    const timer = setTimeout(() => {
      try { signal('SIGKILL'); } catch { /* Already stopped. */ }
    }, 5_000);
    try { signal('SIGTERM'); } catch { /* Already stopped. */ }
    await closed;
    clearTimeout(timer);
  }

  try {
    await waitFor(() => {
      if (error) throw error;
      if (child.exitCode !== null) throw new Error(`OpenCode exited (${child.exitCode}): ${output.slice(-1_000)}`);
      return /server password \S+/.test(output) && /server listening on http:\/\/\S+/.test(output);
    }, { timeoutMs: 20_000, message: 'OpenCode sandbox server readiness' });
  } catch (cause) {
    await stop();
    throw cause;
  }
  const password = /server password (\S+)/.exec(output)[1];
  const baseURL = /server listening on (http:\/\/\S+)/.exec(output)[1];
  const headers = { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}` };
  return {
    baseURL,
    headers,
    async list(domain) {
      const response = await fetch(`${baseURL}/api/${domain}`, { headers, signal: AbortSignal.timeout(10_000) });
      assert.equal(response.status, 200, `GET /api/${domain} failed: ${response.status}`);
      const { data } = await response.json();
      assert(Array.isArray(data), `GET /api/${domain} must return a list`);
      return data;
    },
    stop,
  };
}

export const skillID = 'tokenwise-routing';
export const skillAssetPath = join('src', 'skills', skillID, 'SKILL.md');
export const tokenwiseSkills = skills => skills.filter(({ id, name }) => id === skillID || name === skillID);
