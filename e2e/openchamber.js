import assert from 'node:assert/strict';
import { realpath, readFile } from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import { delimiter, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { decide } from '../src/policy.js';
import { readUsage } from '../src/usage.js';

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
  await test('OpenChamber 2.10.2 quota routes and usage.read preserve subscription and scoped limits', async () => {
    const packageFile = join(root, 'package.json');
    const { version } = JSON.parse(await readFile(packageFile, 'utf8'));
    assert.equal(version, '2.10.2');
    const native = file => import(pathToFileURL(join(root, 'build/server/lib', file)).href);
    const [{ registerQuotaRoutes }, { createUsageReadAction }, { buildResult }, { codexUsageWindows },
      { toClaudeUsage }, { parseOpenCodeGoUsage }] = await Promise.all([
      native('quota/routes.js'), native('openchamber-control/usage-read.js'),
      native('quota/utils/formatters.js'), native('quota/providers/codex-usage.js'),
      native('quota/providers/claude/transforms.js'), native('quota/providers/opencode-go.js'),
    ]);

    // Exercise installed OpenChamber code with fabricated upstream meter data.
    // Only the two read endpoints run; no provider credentials are accessed.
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
    const app = createRequire(packageFile)('express')();
    registerQuotaRoutes(app, { getQuotaProviders: async () => quota });
    const server = http.createServer(app);
    await new Promise((ready, fail) => server.once('error', fail).listen(0, '127.0.0.1', ready));
    try {
      const readAction = createUsageReadAction({
        readSettings: async () => ({ agentUsageToolEnabled: true }), loadQuota: async () => quota,
      });
      const baseUrl = `http://127.0.0.1:${server.address().port}`;
      const verify = providers => {
        const model = (provider, id, name) => ({ provider, id, name, available: true });
        const models = [
          model('openai', 'gpt-fixture', 'GPT fixture'),
          model('claude-agent', 'opus', 'Opus 5.5 (1M context)'),
          model('opencode-go', 'deepseek-v4.1-flash', 'Go fixture'),
        ];
        for (const [provider, id, expected] of models.map(({ provider, id }) =>
          [provider, id, provider === 'claude-agent' ? 'blocked' : 'route'])) {
          const decision = decide({
            models, providers, override: { providerID: provider, id },
            policy: { subscriptions: ['openai', 'claude-agent', 'opencode-go'] },
          });
          assert.equal(decision.status, expected, decision.reasons.join(' '));
        }
      };
      verify(await readUsage({ baseUrl }));
      verify(await readUsage({ snapshot: {
        schemaVersion: 1, action: 'usage.read', ok: true, data: await readAction(),
      } }));
    } finally {
      await new Promise((done, fail) => server.close(error => error ? fail(error) : done()));
    }
  });
  return true;
}
