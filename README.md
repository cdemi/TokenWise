# TokenWise

[![npm version](https://img.shields.io/npm/v/@cdemi/tokenwise.svg)](https://www.npmjs.com/package/@cdemi/tokenwise)
[![CI](https://github.com/cdemi/TokenWise/actions/workflows/ci.yml/badge.svg)](https://github.com/cdemi/TokenWise/actions/workflows/ci.yml)

**Subscription-aware model routing for OpenCode and OpenChamber — picks the provider, model, and reasoning effort automatically and never falls back to pay-as-you-go.**

## What is TokenWise?

TokenWise is a plugin for [OpenCode](https://opencode.ai), the AI coding agent, and for [OpenChamber](https://github.com/openchamber/openchamber), its desktop/web interface. It automatically chooses which AI provider, model, and reasoning effort to use for each task across the subscriptions you already have — ChatGPT, Claude, and OpenCode Go — based on how hard the task is and how much quota is left. If no subscription can take the task safely, it stops and explains why instead of using paid overage or pay-as-you-go credits.

![OpenChamber shows a SQLite migration prompt routed to DeepSeek V4.1 Flash at max effort, with a tokenwise-prefixed follow-up in the composer](https://raw.githubusercontent.com/cdemi/TokenWise/master/assets/screenshots/openchamber-routing.png)

*OpenChamber after TokenWise picked DeepSeek V4.1 Flash at `max` effort for a migration plan. The composer shows a draft follow-up. This local demo uses simulated subscriptions and a mock model response.*

## Why

- **One prompt, several subscriptions.** Manually deciding between ChatGPT, Claude, and OpenCode Go for every task gets old fast.
- **Don't waste premium quota on easy tasks.** A quick rename does not need your highest-effort reasoning model.
- **Don't hit a limit in the middle of work.** TokenWise checks quota freshness before routing and keeps a reserve so you have room left.
- **No surprise pay-as-you-go charges.** Paid routes, overage, credits, and extra usage are never used as a fallback.
- **OpenChamber's built-in Auto routing doesn't know your subscriptions or quota.** TokenWise owns routing for the sessions you opt in.

**How it decides (in plain terms):** it reads fresh usage data for the subscriptions you confirmed, estimates whether the task is routine, standard, or complex (plus needs like reasoning, tools, images, or a large context), then ranks eligible models by fit, quality evidence, reliability, speed, relative list price, and quota health. If nothing qualifies, it blocks the prompt with a reason and the earliest reset time when known.

## Requirements

- **Node.js 22 or newer.**
- **OpenCode 2.5.1** (the version declared in the package's `engines` field). OpenChamber's managed OpenCode instance is verified with OpenChamber 2.10.2.
- **At least one supported subscription signed in and reporting fresh quota:**
  - ChatGPT/Codex — provider ID `openai`
  - Claude — provider ID `claude-agent`
  - OpenCode Go — provider ID `opencode-go` (routes only `deepseek-v4.1-flash`)
- **Paid overage, extra usage, and pay-as-you-go credits turned off** with each provider. TokenWise cannot verify or change every billing setting.

## Quick start

### Install from npm (recommended)

With OpenChamber running and your subscription signed in, run one command:

```bash
npx @cdemi/tokenwise install
```

Or install the CLI globally and run it directly:

```bash
npm install -g @cdemi/tokenwise
tokenwise install
```

`install` detects subscribed providers with fresh quota and shows what it will enable. It asks **one confirmation** that paid overage, extra usage, and credits are OFF for any newly enabled provider, then:

- writes a private config to `~/.config/tokenwise/config.json` (or `$XDG_CONFIG_HOME/tokenwise/config.json`, mode `600`);
- copies a self-contained plugin into `~/.config/opencode/plugins/tokenwise` (or `$XDG_CONFIG_HOME/opencode/plugins/tokenwise`), which OpenCode auto-discovers — **no `opencode.json` edits**;
- enables anonymous public pricing enrichment by default (`--no-enrichment` opts out).

Rerunning `install` is idempotent: it preserves existing settings and asks nothing unless a new subscription is enabled. In scripts, `--yes` asserts that billing is off; without it, install needs an interactive terminal.

Then reload OpenCode (`/reload`) or restart the OpenChamber managed instance and check readiness:

```bash
npx @cdemi/tokenwise doctor
# or, after a global install:
tokenwise doctor
```

`doctor` is read-only, prints no secrets, and exits `0` ready, `2` not ready, `3` pending (managed quota can only be verified inside OpenChamber), or `1` on error.

![Terminal shows the npm installer registering the TokenWise plugin and doctor reporting ready with fresh quota](https://raw.githubusercontent.com/cdemi/TokenWise/master/assets/screenshots/install-doctor.png)

*The published npm installer and `doctor` in a local demo with simulated subscriptions and quota.*

### OpenChamber users (managed mode)

Enable OpenChamber's **Agent usage tool** setting (`usage.read`), then:

```bash
npx @cdemi/tokenwise install --managed
```

This writes `"quotaSource": "managed"`. Add `--providers openai,claude-agent,opencode-go` to narrow providers or `--yes` for automation. From a plain shell, managed quota cannot be checked yet: install reports `pending` until TokenWise checks quota on the first routed prompt inside OpenChamber.

If OpenChamber uses a different loopback port or requires login, see [Troubleshooting](#troubleshooting) and `npx @cdemi/tokenwise help install`.

### Install from source

No dependencies are needed:

```bash
git clone https://github.com/cdemi/TokenWise.git
cd TokenWise
node bin/tokenwise.js install
```

When running from a checkout, use `node bin/tokenwise.js` wherever this README says `tokenwise`.

### Try it offline

No config, credentials, or model calls are involved:

```bash
printf '{"prompt":"Summarize the release notes"}\n' | npx @cdemi/tokenwise route --demo --pretty
```

## Using it

Select the **`tokenwise`** agent, or start a prompt with `tokenwise:`. A prefixed prompt opts the session in, and follow-up prompts stay routed until you turn routing off. The directive is stripped before the prompt reaches the model. Commands below use `tokenwise`; without a global install, run `npx @cdemi/tokenwise` instead (or `node bin/tokenwise.js` from a checkout).

![OpenCode shows the Tokenwise agent selected and the session’s switch to DeepSeek V4.1 Flash at Max effort](https://raw.githubusercontent.com/cdemi/TokenWise/master/assets/screenshots/opencode-agent.png)

*The OpenCode web UI shows the model switch and the Tokenwise agent in the picker. This local demo uses simulated subscriptions and a mock model response.*

| Prompt | Effect |
| --- | --- |
| `tokenwise: <prompt>` or `tokenwise: -- <prompt>` | Route this prompt and keep the session opted in |
| `tokenwise: pin provider/model[#variant] -- <prompt>` | Pin a model; add `#variant` or `#default` to pin effort too |
| `tokenwise: auto -- <prompt>` | Clear the remembered pin and route automatically |
| `tokenwise: off -- <prompt>` | Stop routing this session and send the prompt untouched |

Example session:

```text
tokenwise: Fix the failing test in src/router.js
tokenwise: pin opencode-go/deepseek-v4.1-flash -- Explain this stack trace
tokenwise: auto -- Reorganize these notes
tokenwise: off -- Write a plain commit message
```

Use model and variant IDs from your active OpenCode catalog; `openai` and `claude-agent` model IDs are discovered dynamically. Changing the model picker after a TokenWise selection becomes a pin rather than permission to overwrite it.

To see why a model was picked, inspect the latest saved decision for a session:

```bash
tokenwise explain <sessionID>
```

<details>
<summary>See the saved routing decision for the SQLite migration prompt</summary>

![TokenWise explain output shows OpenCode Go, DeepSeek V4.1 Flash at max effort, complex task classification, and 80 percent quota remaining](https://raw.githubusercontent.com/cdemi/TokenWise/master/assets/screenshots/explain-route.png)

*The saved decision from the same local demo with simulated subscriptions. It records the selected model and effort, the reason for the choice, and the quota used in the decision.*

</details>

A real example generated from offline synthetic demo data (timestamps vary):

```json
{
  "at": 1797590318930,
  "status": "route",
  "reasons": [
    "For routine work, lower effort, latency, and quota use carry more weight.",
    "Catalog list price informed the ranking of subscription models."
  ],
  "model": { "providerID": "opencode-go", "id": "deepseek-v4.1-flash", "variant": "low" },
  "factors": {
    "score": 0.9440598431901583,
    "complexity": "routine",
    "cost": { "basis": "catalog-list-price", "inputUsdPerMillion": 0.15, "outputUsdPerMillion": 0.6 },
    "quality": { "basis": "prior" },
    "effort": { "basis": "advertised-variant", "normalizedLevel": 0.3 },
    "quota": { "remainingPercent": 55, "reservePercent": 20, "resetAt": 1797591518888 }
  }
}
```

Blocked decisions include `retryAt` when the reset time is known.

## Configuration

The defaults are good for most people — you normally never edit the file. `install` generates `~/.config/tokenwise/config.json` (or `$XDG_CONFIG_HOME/tokenwise/config.json`) with a shape like:

```json
{
  "policy": {
    "subscriptions": ["openai", "claude-agent", "opencode-go"]
  },
  "baseUrl": "http://127.0.0.1:3000",
  "enrichment": true
}
```

Managed OpenChamber uses `"quotaSource": "managed"` instead of `baseUrl`. Keys worth knowing:

- `policy.subscriptions` — only confirmed provider IDs from `openai`, `claude-agent`, `opencode-go`; an empty list blocks routing by design.
- `baseUrl` — loopback OpenChamber origin (`http://127.0.0.1:<port>`, `localhost`, or `::1`). Cannot be combined with `quotaSource: "managed"`.
- `enrichment` — default `true` for new installs; anonymous GETs to `models.dev` and `opencode.ai` fetch public model prices. Set `false` to disable; nothing about you or your prompts is sent.
- `stateDir` — override the private state directory (default `$XDG_STATE_HOME/tokenwise` or `~/.local/state/tokenwise`).
- `snapshot` / `snapshotFile` — advanced: use a fresh `usage.read` snapshot instead of live loopback quota.

`policy` also accepts reserve floors (`reservePercent`, `routineReservePercent`, `complexReservePercent`, `leadReservePercent`) and other tuning; see [docs/architecture.md](docs/architecture.md) and `npx @cdemi/tokenwise help install`. The config must be user-owned and not group/world-writable (`chmod 600` recommended); never put credentials in it.

## Updating and uninstalling

Update with npm, then rerun `install` and reload:

```bash
npm install -g @cdemi/tokenwise@latest   # or use npx @cdemi/tokenwise@latest below
tokenwise install
```

With npx, just run `npx @cdemi/tokenwise@latest install`. Existing config, subscriptions, and OpenCode settings are preserved, and the registered plugin copy is refreshed.

Uninstall the plugin registration:

```bash
tokenwise uninstall
# or: npx @cdemi/tokenwise uninstall
```

This removes only the TokenWise plugin copy at `~/.config/opencode/plugins/tokenwise`. Your config, state, `opencode.json`, and other plugins stay untouched. To remove all TokenWise data too, delete `~/.config/tokenwise` and `~/.local/state/tokenwise` (respecting any XDG or `TOKENWISE_CONFIG` overrides). Reload OpenCode or restart OpenChamber afterward.

## Troubleshooting

A ready `tokenwise doctor` looks like this:

```text
[ok] node: v22.x
[ok] plugin registration: registered in ~/.config/opencode/plugins/tokenwise
[ok] config: ~/.config/tokenwise/config.json
[ok] quota source: http://127.0.0.1:3000
[ok] ChatGPT/Codex (openai): fresh quota readable with room left
[ok] Claude (claude-agent): fresh quota readable with room left
[ok] OpenCode Go (opencode-go): fresh quota readable with room left
Ready: the plugin is registered and an enabled subscription has usable quota. Not verified here: the host's model catalog, provider permissions, and per-model limits; if a prompt is blocked, run `explain <sessionID>` for the reason.
```

- **Install cannot read quota:** start OpenChamber, confirm its loopback port with `--base-url` or `TOKENWISE_BASE_URL`, and check which auth variable your instance expects. If OpenChamber requires login, set **one** of `TOKENWISE_CLIENT_TOKEN` (Bearer) or `TOKENWISE_COOKIE` (full `Cookie` header) in the install shell *and* the OpenCode/OpenChamber server process. For managed OpenChamber, use `install --managed` and enable the Agent usage tool.
- **`doctor` says no supported subscription / not ready:** sign in to a provider in OpenChamber, turn off overage/extra usage/credits, ensure its quota is fresh, then rerun `install`; skipped providers print why.
- **Managed install or `doctor` is pending (exit `3`):** enable OpenChamber's **Agent usage tool** (`usage.read`) in settings, then confirm inside OpenChamber by sending a `tokenwise:` prompt. Plain-shell install/doctor cannot verify managed quota.
- **OpenCode shows a generic API error:** OpenCode 2.5.1 returns a generic error when a prompt hook blocks. Run `tokenwise explain <sessionID>` for the curated reason and `retryAt`, fix the cause, and send a new prompt. Blocked prompts send nothing.
- **Confirmation refused or non-interactive:** run install in an interactive terminal, or pass `--yes` only after confirming paid overage/extra usage/credits are OFF. Declining changes nothing.
- **Plugin registration path conflict:** install/uninstall refuses to replace a directory it does not own at `.../opencode/plugins/tokenwise`; move or remove that directory, then rerun.

## Limitations

- **Billing settings are user-managed.** TokenWise blocks providers it knows have extra usage or billing windows (for example an OpenChamber Claude `extra_usage` window), but it cannot verify or change every account setting. Keep paid overage, extra usage, and credits OFF yourself.
- **Quota must be fresh and readable.** Readings older than 5 minutes, failed, future, unknown, or exhausted block routing rather than falling back to history or payment.
- **Mid-request failover is very limited.** At most one guarded switch is allowed on the first retry (attempt 2) after a confirmed HTTP refusal (`429`, `503`, `529`, or Go access `403`) on an unaccepted, unpinned primary HTTP dispatch. ChatGPT uses WebSocket and Claude uses the Agent SDK, so those calls never switch; accepted, pinned, overridden, transport/timeout, and WebSocket/SDK calls are never replayed, and there is no retry on the same provider. Only confirmed limits create a provider-wide cooldown.
- **Managed mode needs OpenChamber.** With `quotaSource: "managed"`, quota can only be checked inside a managed OpenChamber process with the Agent usage tool enabled; plain shells report pending.
- **Avoid competing routing.** Leave OpenChamber fallback model/account switching off and don't use OpenChamber Auto routing for TokenWise sessions. Standalone authenticated loopback usage is not verified; without auth the endpoint returns 401.

## Documentation

- [Architecture and scoring details](docs/architecture.md)
- [Recovery, troubleshooting, and known limits](docs/handover.md)
- [Examples and offline demos](examples/README.md) and [OpenChamber bridge notes](examples/openchamber-bridge.md)
- [Contributing and development workflow](CONTRIBUTING.md)
