#!/usr/bin/env node
// Print a fresh synthetic request for the CLI. No network, config, or credentials.
import { readFile } from 'node:fs/promises';

const mode = process.argv[2] ?? 'bridge';
if (!['usage', 'bridge', 'route'].includes(mode)) {
  process.stderr.write('Usage: node examples/make-request.mjs [usage|bridge|route]\n');
  process.exit(1);
}

const now = Date.now();
const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

function window(remainingPercent, windowSeconds, resetInMs) {
  return {
    usedPercent: 100 - remainingPercent,
    remainingPercent,
    windowSeconds,
    resetAfterSeconds: Math.round(resetInMs / 1_000),
    resetAt: now + resetInMs,
  };
}

function provider(providerId, providerName, windows) {
  return {
    providerId,
    providerName,
    ok: true,
    configured: true,
    fetchedAt: now,
    planLabel: 'synthetic demo',
    usage: { windows },
  };
}

const usageRead = {
  schemaVersion: 1,
  ok: true,
  action: 'usage.read',
  data: {
    providers: [
      provider('codex', 'Codex', {
        '5h': window(65, 5 * hour, 15 * minute),
        weekly: window(80, 7 * day, 3 * day),
      }),
      provider('claude', 'Claude', {
        '5h': window(70, 5 * hour, 25 * minute),
        '7d': window(85, 7 * day, 4 * day),
      }),
      provider('opencode-go', 'OpenCode Go', {
        '5h': window(55, null, 20 * minute),
        weekly: window(75, null, 5 * day),
        monthly: window(90, null, 20 * day),
      }),
    ],
  },
};

if (mode === 'usage') {
  process.stdout.write(`${JSON.stringify(usageRead, null, 2)}\n`);
  process.exit(0);
}

const modelsSearch = JSON.parse(await readFile(new URL('./models-search.json', import.meta.url), 'utf8'));
const models = modelsSearch.data.models.map((entry) => {
  const slash = entry.id.indexOf('/');
  const providerID = entry.id.slice(0, slash);
  const id = entry.id.slice(slash + 1);
  const cost = entry.cost?.[0];
  return {
    provider: providerID,
    id,
    name: entry.name,
    variants: entry.variants,
    ...(cost ? { price: { input: cost.input, output: cost.output } } : {}),
    context: providerID === 'opencode-go' ? 128_000 : 400_000,
    tools: true,
    image: providerID !== 'opencode-go',
    reasoning: true,
    available: true,
    ...(entry.released === undefined ? {} : { released: entry.released }),
  };
});

const request = mode === 'route'
  ? {
      prompt: 'Summarize the release notes in three bullets.',
      sessionID: 'ses_synthetic_example',
      task: { complexity: 'routine', role: 'regular' },
      models,
      usageRead,
    }
  : {
      prompt: 'Rename the helper functions in this file and summarize the change.',
      sessionID: 'ses_synthetic_bridge_example',
      task: { complexity: 'routine', role: 'lead' },
      modelsSearch,
      usageRead,
    };

process.stdout.write(`${JSON.stringify(request, null, 2)}\n`);
