import assert from 'node:assert/strict';
import { realpath, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { delimiter, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { decide } from '../src/policy.js';
import { readManagedUsage } from '../src/managed.js';

export const AGENT_TOOL_PATH = '/api/openchamber/agent-tool';
export const FAKE_AGENT_TOOL_TOKEN = 'fixture-agent-tool-token-not-a-real-secret';

/** Inject the same private usage.read channel into each isolated child. */
export async function startAgentTool(readAction) {
  const requests = [];
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      requests.push({ method: req.method, path: req.url, headers: req.headers, body });
      if (req.url !== AGENT_TOOL_PATH || req.method !== 'POST'
        || req.headers.authorization !== `Bearer ${FAKE_AGENT_TOOL_TOKEN}`
        || body.tool !== 'openchamber_usage' || body.input?.action !== 'usage.read') {
        res.writeHead(403).end();
        return;
      }
      const data = await readAction(body.input);
      res.end(JSON.stringify({ schemaVersion: 1, action: 'usage.read', ok: true, data }));
    } catch (error) {
      res.end(JSON.stringify({ schemaVersion: 1, action: 'usage.read', ok: false, error: { message: error.message } }));
    }
  });
  await new Promise((ready, fail) => server.once('error', fail).listen(0, '127.0.0.1', ready));
  return {
    env: {
      OPENCHAMBER_AGENT_TOOL_URL: `http://127.0.0.1:${server.address().port}${AGENT_TOOL_PATH}`,
      OPENCHAMBER_AGENT_TOOL_TOKEN: FAKE_AGENT_TOOL_TOKEN,
    },
    requests,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

async function installedPackage() {
  if (process.env.OPENCHAMBER_WEB_ROOT) return resolve(process.env.OPENCHAMBER_WEB_ROOT);
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    const cli = await realpath(join(directory, 'openchamber')).catch(() => undefined);
    if (cli?.endsWith('/build/bin/cli.js')) return resolve(dirname(cli), '../..');
  }
}

export async function checkOpenChamber(test) {
  const root = await installedPackage();
  if (!root) return false;
  await test('Installed OpenChamber usage.read preserves subscription and scoped limits', async () => {
    const { name, version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    assert.equal(name, '@openchamber/web');
    assert.match(version, /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/);
    console.log(`Checking OpenChamber ${version} quota adapter`);
    const native = file => import(pathToFileURL(join(root, 'build/server/lib', file)).href);
    const [{ createUsageReadAction }, { buildResult }, { codexUsageWindows },
      { toClaudeUsage }, { parseOpenCodeGoUsage }] = await Promise.all([
      native('openchamber-control/usage-read.js'),
      native('quota/utils/formatters.js'), native('quota/providers/codex-usage.js'),
      native('quota/providers/claude/transforms.js'), native('quota/providers/opencode-go.js'),
    ]);

    // Exercise installed OpenChamber code with fabricated upstream meter data.
    const resetAt = Date.now() + 3_600_000;
    const resetSeconds = Math.floor(resetAt / 1_000);
    const resetISO = new Date(resetAt).toISOString();
    const usage = new Map([
      ['codex', { windows: codexUsageWindows({
        rate_limit: { primary_window: { used_percent: 5, limit_window_seconds: 18_000, reset_at: resetSeconds } },
        spend_control: { individual_limit: { unit: 'usd', used: 0, limit: 0 } },
      }) }],
      ['claude', toClaudeUsage({ limits: [
        { kind: 'session', percent: 5, resets_at: resetISO },
        { kind: 'weekly_scoped', percent: 100, resets_at: resetISO, scope: { model: { display_name: 'Claude Opus 5.5' } } },
      ] })],
      ['opencode-go', { windows: parseOpenCodeGoUsage({ usage: { rolling: { percent: 10, resetsAt: resetISO } } }) }],
    ]);
    const quota = {
      listConfiguredQuotaProviders: async () => [...usage.keys()],
      listUsagePageProviders: () => [...usage.keys()].map(providerId => ({ providerId, providerName: providerId })),
      fetchQuotaForProvider: async providerId => buildResult({
        providerId, providerName: providerId, ok: true, configured: true, usage: usage.get(providerId),
      }),
    };
    let enabled = true;
    const tool = await startAgentTool(createUsageReadAction({
      readSettings: async () => ({ agentUsageToolEnabled: enabled }), loadQuota: async () => quota,
    }));
    try {
      const providers = await readManagedUsage({ env: tool.env });
      const model = (provider, id, name) => ({ provider, id, name, available: true });
      const models = [
        model('openai', 'gpt-fixture', 'GPT fixture'),
        model('claude-agent', 'opus', 'Opus 5.5 (1M context)'),
        model('opencode-go', 'deepseek-v4.1-flash', 'Go fixture'),
      ];
      for (const { provider, id } of models) {
        const decision = decide({
          models, providers, override: { providerID: provider, id },
          policy: { subscriptions: ['openai', 'claude-agent', 'opencode-go'] },
        });
        assert.equal(decision.status, provider === 'claude-agent' ? 'blocked' : 'route', decision.reasons.join(' '));
      }
      enabled = false;
      await assert.rejects(readManagedUsage({ env: tool.env }), /disabled.*Usage limits \(the agent usage tool\)/);
    } finally {
      await tool.close();
    }
  });
  return true;
}
