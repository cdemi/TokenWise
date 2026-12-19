# <img src="https://raw.githubusercontent.com/cdemi/TokenWise/master/assets/icon.svg" alt="" width="40" height="40" align="absmiddle"> TokenWise

[![npm version](https://img.shields.io/npm/v/@cdemi/tokenwise.svg)](https://www.npmjs.com/package/@cdemi/tokenwise)
[![CI](https://github.com/cdemi/TokenWise/actions/workflows/ci.yml/badge.svg)](https://github.com/cdemi/TokenWise/actions/workflows/ci.yml)

**Built for OpenChamber.** TokenWise picks the provider, model, and reasoning effort for each prompt across your ChatGPT, Claude, and OpenCode Go subscriptions.

It checks remaining quota, keeps a reserve, and ranks eligible models by task fit, quality, speed, and recent results. If no subscription qualifies, it stops and explains why. It never falls back to pay-as-you-go.

![OpenChamber session where two tokenwise-prefixed prompts were routed to DeepSeek V4.1 Flash, a migration plan at max effort and a short summary at low effort](https://raw.githubusercontent.com/cdemi/TokenWise/master/assets/screenshots/openchamber-routing.png)

*Two `tokenwise:` prompts in one OpenChamber session. The architecture task ran at `max` effort and the short summary at `low`, both on DeepSeek V4.1 Flash. This local demo uses simulated subscriptions and mock model responses.*

## Requirements

- **Node.js 22 or newer** for the TokenWise CLI. Use the latest security-patched release in your Node.js line.
- **[OpenChamber](https://github.com/openchamber/openchamber) 2.11.0** with its bundled OpenCode **2.6.4** is recommended. OpenChamber **2.10.2** with OpenCode **2.5.1** remains supported, and the server plugin supports OpenCode **2.6.x**. Live quota is available only through **OpenChamber Settings → General → Usage limits (the agent usage tool)**.
- **At least one supported subscription signed in and reporting fresh quota:**
  - ChatGPT/Codex — provider ID `openai`
  - Claude — provider ID `claude-agent`
  - OpenCode Go — provider ID `opencode-go` (routes only `deepseek-v4.1-flash`)
- **Paid overage, extra usage, and pay-as-you-go credits turned off** with each provider. TokenWise cannot verify or change every billing setting.

## Quick start

In OpenChamber, enable the agent usage tool: **OpenChamber Settings → General → Usage limits (the agent usage tool)**. Then connect your subscriptions. Leave Auto routing and built-in limit failover off for TokenWise sessions.

![OpenChamber General settings with the Usage limits switch, which enables the agent usage tool, turned on](https://raw.githubusercontent.com/cdemi/TokenWise/master/assets/screenshots/agent-usage-tool.png)

*OpenChamber 2.10.2 settings with **Usage limits** on. Screenshot taken in a local demo.*

Run this on the machine and user account that runs OpenChamber:

```bash
npx @cdemi/tokenwise install
```

If you installed the CLI with `npm install -g @cdemi/tokenwise`, run `tokenwise install` instead.

When OpenChamber provides the agent usage tool to the installer, it detects subscriptions. In a regular terminal, enter the provider IDs you use, separated by commas, or pass `--providers openai,claude-agent` for ChatGPT and Claude. Confirm once that paid overage, extra usage, and credits are **OFF** for the new subscriptions.

![TokenWise install in a plain terminal shows provider selection, the paid-overage confirmation, and pending quota verification](https://raw.githubusercontent.com/cdemi/TokenWise/master/assets/screenshots/install.png)

*`tokenwise install` from a plain terminal (CLI installed globally) in a local demo. The subscriptions are simulated. Quota verification stays pending until the first routed prompt in OpenChamber.*

Restart OpenChamber's managed instance, then send a prompt in OpenChamber:

```text
tokenwise: Explain how this project is organized
```

**“Quota verification is pending until the first tokenwise: prompt in OpenChamber”** is expected from a regular terminal. The plugin checks quota before sending the prompt. No URL, credentials, or model rankings are needed for setup.

The installer creates a private config, registers a self-contained copy at `$XDG_CONFIG_HOME/opencode/plugins/tokenwise` (default `~/.config/opencode/plugins/tokenwise`), and enables public pricing enrichment for new installs. Use `--no-enrichment` to opt out. It never edits `opencode.json`.

The managed plugin automatically provides the `tokenwise-routing` help skill. In an ordinary OpenChamber session, ask “Why did TokenWise choose Flash?” or “Help me check my TokenWise setup.” Loading the skill does not opt the session into routing. An existing user or project skill with the same ID or name takes precedence.

### Check setup or automate it

```bash
npx @cdemi/tokenwise doctor
```

`doctor` checks registration, skill bundle integrity, and configuration without changing anything. It checks quota only when OpenChamber supplies the tool connection. A regular terminal still reports pending even after a successful prompt. Bundle integrity does not confirm that the skill is visible in the running instance.

| Command | Exit 0 | Exit 1 | Exit 2 | Exit 3 |
| --- | --- | --- | --- | --- |
| `install` | Installed, quota verified or pending | Setup or confirmation error | Installed, no usable quota | — |
| `doctor` | Ready | Command error | Not ready | Local checks passed, quota unverified |

Use `--json` for scripts. For example, `npx @cdemi/tokenwise install --providers openai --yes` selects ChatGPT on a new install and asserts that paid overage is off. `--yes` alone never guesses subscriptions in a regular terminal or widens an existing explicit list. Reruns preserve existing IDs; `--providers` names additions. When detection is available, additions must also have discoverable quota.

### Try it offline

No config, credentials, or model calls are involved:

```bash
printf '{"prompt":"Summarize the release notes"}\n' | npx @cdemi/tokenwise route --demo --pretty
```

## Using it

Start a prompt with `tokenwise:` or select the `tokenwise` agent. Follow-ups stay opted in. TokenWise strips the directive before dispatch. Ordinary sessions keep their own model. OpenChamber leads and children keep their roles; owner-selected child models stay pinned. Pool, round, and workflow assignments are skipped.

For the commands below, use `npx @cdemi/tokenwise` in place of `tokenwise`, install the CLI with `npm install -g @cdemi/tokenwise`, or run `node bin/tokenwise.js` from a checkout.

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
tokenwise explain <sessionID> --pretty
```

<details>
<summary>See the saved routing decision for the summary prompt</summary>

![tokenwise explain output shows OpenCode Go, DeepSeek V4.1 Flash at low effort, routine task classification, and 80 percent quota remaining](https://raw.githubusercontent.com/cdemi/TokenWise/master/assets/screenshots/explain-route.png)

*The latest saved decision for the session in the first screenshot (the summary prompt), from the same local demo with simulated subscriptions. It records the selected model and effort, the reasons, and the quota used in the decision.*

</details>

Blocked decisions include `retryAt` when the reset time is known. To record an outcome, use `tokenwise feedback` with JSON on stdin. See the [offline examples](examples/README.md) for feedback and dry-run routing.

## Configuration

The defaults are good for most people — you normally never edit the file. `install` generates `~/.config/tokenwise/config.json` (or `$XDG_CONFIG_HOME/tokenwise/config.json`) with a shape like:

```json
{
  "policy": {
    "subscriptions": ["openai", "claude-agent", "opencode-go"]
  },
  "enrichment": true
}
```

- `policy.subscriptions` — only confirmed provider IDs from `openai`, `claude-agent`, `opencode-go`; an empty list blocks routing by design.
- `enrichment` — default `true` for new installs; anonymous GETs to `models.dev` and `opencode.ai` fetch public model prices. Set `false` to disable; nothing about you or your prompts is sent.
- `stateDir` — override the private state directory (default `$XDG_STATE_HOME/tokenwise` or `~/.local/state/tokenwise`).

`policy` also accepts reserve floors (`reservePercent`, `routineReservePercent`, `complexReservePercent`, `leadReservePercent`) and other tuning; see [docs/architecture.md](docs/architecture.md) and `npx @cdemi/tokenwise help install`. The config must be user-owned and not group/world-writable (`chmod 600` recommended); never put credentials in it.

## Updating and uninstalling

Run `npx @cdemi/tokenwise@latest install` to refresh the registered plugin and its skill, then restart the managed instance. If you installed the CLI globally, update it first with `npm install -g @cdemi/tokenwise@latest` and rerun `tokenwise install`.

Uninstall the plugin registration:

```bash
tokenwise uninstall
# or: npx @cdemi/tokenwise uninstall
```

This removes the registered TokenWise plugin and its bundled skill. Independent skills, config, and state stay. To remove all TokenWise data too, delete `~/.config/tokenwise` and `~/.local/state/tokenwise` (respecting any XDG, `stateDir`, or `TOKENWISE_CONFIG` overrides). Restart OpenChamber's managed instance afterward.

## Troubleshooting

- **“TokenWise needs OpenChamber” or quota access disabled:** enable the agent usage tool in **OpenChamber Settings → General → Usage limits (the agent usage tool)**, restart the managed instance, and retry in OpenChamber. If the connection is unavailable, opted-in prompts stop before dispatch.
- **No eligible route:** check the subscription login, remaining quota, and reset time in OpenChamber. Run `tokenwise explain <sessionID> --pretty` to inspect the decision. A prompt blocked before dispatch cannot load a skill; ask for help from an ordinary session.
- **Plugin missing:** run `tokenwise doctor` under the account that runs OpenChamber. If you use `TOKENWISE_CONFIG`, the managed instance needs the same absolute path.
- **Help skill missing or replaced:** check `doctor`'s `skill bundle` result, and reinstall and reload if it reports an older or damaged bundle. Discovery requires the managed OpenChamber connection, without a successful quota read. Check for an existing skill with the same ID or name and for skill permissions.
- **Plugin registration path conflict:** install/uninstall refuses to replace a directory it does not own at `.../opencode/plugins/tokenwise`; move or remove that directory, then rerun.

## Limitations

- **Billing settings are user-managed.** TokenWise blocks providers it knows have extra usage or billing windows (for example an OpenChamber Claude `extra_usage` window), but it cannot verify or change every account setting. Keep paid overage, extra usage, and credits OFF yourself.
- **Quota must be fresh and readable.** Readings older than 5 minutes, failed, future, unknown, or exhausted block routing rather than falling back to history or payment.
- **Mid-request failover is very limited.** At most one guarded switch is allowed on the first retry (attempt 2) after a confirmed HTTP refusal (`429`, `503`, `529`, or Go access `403`) on an unaccepted, unpinned primary HTTP dispatch. ChatGPT uses WebSocket and Claude uses the Agent SDK, so those calls never switch; accepted, pinned, overridden, transport/timeout, and WebSocket/SDK calls are never replayed, and there is no retry on the same provider. Only confirmed limits create a provider-wide cooldown.

## Documentation

- [Architecture and scoring details](docs/architecture.md)
- [Recovery, troubleshooting, and known limits](docs/handover.md)
- [Contributing and development workflow](CONTRIBUTING.md)
