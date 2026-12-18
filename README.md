# TokenWise

TokenWise is a subscription-aware model router plugin for OpenCode 2.5.1 and the OpenChamber 2.10.2 managed OpenCode instance. It routes through subscription providers you explicitly confirm, only when quota is fresh and the model fits the task, and blocks instead of falling back to paid, overage, extra-usage, or pay-as-you-go usage.

## Quick start

You need:

- **Node.js 22 or newer**. There are no dependencies to install; `npm install` is not needed.
- A downloaded copy of this repository (or your local clone) and a terminal in its folder. Run the CLI from this folder. The npm package is not published yet; once `@cdemi/tokenwise` is released, you can run `npx @cdemi/tokenwise install` (or `npm i -g @cdemi/tokenwise` and then `tokenwise install`) instead. The CLI command, agent, and plugin ID remain `tokenwise`.
- A running **OpenChamber** with at least one supported subscription signed in and reporting fresh quota: ChatGPT/Codex (`openai`), Claude (`claude-agent`), or OpenCode Go (`opencode-go`). OpenCode Go routes only the exact model `deepseek-v4.1-flash`.
- Paid overage, extra usage, and pay-as-you-go credits turned **off** for those accounts in provider/account and OpenChamber settings. TokenWise cannot see every billing setting or change any of them.

From the downloaded TokenWise folder, run one command:

```bash
node --version   # must be 22 or newer
node bin/tokenwise.js install
```

Once `@cdemi/tokenwise` is released on npm (not yet published), the equivalent paths are `npx @cdemi/tokenwise install`, or `npm i -g @cdemi/tokenwise` followed by `tokenwise install`.

The installer checks OpenChamber's quota for supported subscriptions, detects subscribed providers with fresh quota, and shows what it will enable. It asks **one confirmation** that paid overage/extra usage and credits are OFF for any newly enabled provider, then writes a private config at `~/.config/tokenwise/config.json` (or `$XDG_CONFIG_HOME/tokenwise/config.json`, mode `600`). It also registers the plugin by copying a self-contained runtime to `$XDG_CONFIG_HOME/opencode/plugins/tokenwise` (default `~/.config/opencode/plugins/tokenwise`), which OpenCode auto-discovers; it does **not** edit `opencode.json`. No JSON editing is needed. Existing OpenCode settings/plugins and existing TokenWise subscriptions are preserved. Providers with overage/extra usage active, stale or unreadable quota, or no quota windows are skipped.

When it finishes, reload OpenCode (`/reload`) or restart the OpenChamber managed instance. Then either select the **`tokenwise`** agent and send a prompt, or prefix a prompt with `tokenwise:`:

```text
tokenwise: Summarize this repository and suggest the next three steps.
```

Follow-up prompts in that session stay routed until you turn routing off. Check readiness at any time with the read-only doctor command:

```bash
node bin/tokenwise.js doctor
```

`doctor` checks Node, plugin registration, your config, and fresh quota for each enabled subscription without changing files or printing secrets. It exits `0` when ready, `2` when not ready, `3` when pending (managed quota can only be verified inside OpenChamber), and `1` on error; it accepts `--json`.

### Managed OpenChamber

For a managed OpenChamber instance, use its managed usage channel instead of loopback quota HTTP:

```bash
node bin/tokenwise.js install --managed [--providers openai,claude-agent,opencode-go] [--yes]
```

`--managed` writes `"quotaSource": "managed"` and enables all three recognized providers unless `--providers` narrows the list. **Prerequisite:** enable OpenChamber's **Agent usage tool** (`usage.read`) in OpenChamber settings; without it TokenWise stays blocked. From a plain shell, managed quota cannot be checked during install, so install reports `pending` and exits `0` until TokenWise checks quota inside OpenChamber on the first routed prompt. From inside OpenChamber's managed process, the injected channel is detected and quota can be verified. `quotaSource: "managed"` cannot be combined with `baseUrl`, `snapshot`, or `snapshotFile`.

With no explicit quota source (`--base-url`, `TOKENWISE_BASE_URL`, an auth environment variable, or an existing `baseUrl`/snapshot config), `install` probes the host-injected managed channel and prefers it when reachable; explicit sources still win. If the default loopback host is unreachable and you are in an interactive terminal, `install` offers managed setup; non-interactive automation should pass `--managed --yes`. `doctor` exits `3` (pending) outside OpenChamber's managed process and verifies quota through the channel when run inside it.

### Different port or protected OpenChamber

The default loopback host is `http://127.0.0.1:3000`. Use `--base-url` or `TOKENWISE_BASE_URL` for a different loopback port; precedence is flag, environment, existing config, then default:

```bash
node bin/tokenwise.js install --base-url http://127.0.0.1:4100
```

The origin must be bare loopback (`http`/`https` on `localhost`, `127.0.0.1`, or `::1`, with no path or credentials).

If OpenChamber requires login, set **one** variable in the shell running `install`:

- `TOKENWISE_CLIENT_TOKEN` — client token sent as Bearer auth.
- `TOKENWISE_COOKIE` — full `Cookie` header including cookie names (for example `name=value`; join multiple cookies with `; `).

Use the client token or session cookie your instance already expects. TokenWise does not mint credentials, and these docs do not provide an unverified way to obtain one. The value is sent only to loopback during install and is never printed or stored. The OpenCode/OpenChamber server process needs the same variable for live routing. Without auth the endpoint returns 401; standalone authenticated loopback was not verified here. If you cannot supply live auth, use [snapshot handoff](#advanced-manual-configuration-optional).

### Installer defaults and automation

- **Pricing enrichment:** new installs enable public pricing enrichment by default (`"enrichment": true`) and make anonymous GET requests to `models.dev` and `opencode.ai` for public model prices. Nothing about you or your prompts is sent, it works offline, and `--no-enrichment` opts out. Artificial Analysis benchmarks are used only if you set `TOKENWISE_AA_KEY` yourself (only the AA key header is sent). Existing configs are not silently enrolled.
- **Automation:** `--yes` asserts that overage/extra usage/credits are OFF for newly enabled providers. Without it, install requires a real terminal confirmation and refuses piped input. `--providers` narrows which detected providers are enabled (or names additions in managed mode), and `--yes` never widens an existing explicit `policy.subscriptions` list without `--providers`. `--json` prints machine-readable output. Install exits `0` when ready (or managed and pending its first in-OpenChamber check), `2` when installed but not currently ready, and `1` on error; no partial config is written before confirmation.
- **Help:** run `node bin/tokenwise.js help install` for all flags.

## Check, rerun, and upgrade

- **Rerun:** `node bin/tokenwise.js install` is idempotent. If nothing changed it asks nothing, leaves config bytes unchanged, and still ensures registration. If a new supported subscription has fresh quota, it asks only about that newly enabled provider and preserves existing keys and subscriptions.
- **Upgrade:** update or replace the TokenWise files, rerun `node bin/tokenwise.js install`, and reload OpenCode or restart the managed OpenChamber instance. Existing config and subscriptions are preserved, and the registered plugin copy is kept current.
- **Check:** `node bin/tokenwise.js doctor` is read-only and never creates state or config.

## Use TokenWise

Select the `tokenwise` agent, or start a prompt with a directive. A prefixed prompt opts the session in, and follow-ups keep routing until you opt out. The directive is stripped before the prompt reaches the model.

| Prompt | Effect |
| --- | --- |
| `tokenwise: <prompt>` or `tokenwise: -- <prompt>` | Route this prompt and keep the session opted in |
| `tokenwise: pin provider/model[#variant] -- <prompt>` | Pin a model; add `#variant` or `#default` to pin effort too |
| `tokenwise: auto -- <prompt>` | Clear the remembered pin and route automatically |
| `tokenwise: off -- <prompt>` | Stop routing this session and send the prompt untouched |

Example everyday session flow:

```text
tokenwise: Fix the failing test in src/router.js
tokenwise: pin opencode-go/deepseek-v4.1-flash -- Explain this stack trace
tokenwise: auto -- Reorganize these notes
tokenwise: off -- Write a plain commit message
```

Use model and variant IDs from your active OpenCode catalog; `openai` and `claude-agent` model IDs are discovered dynamically. Malformed directives fail closed before switching or sending. Changing the model picker after a TokenWise selection becomes a pin, not permission to overwrite it. Native OpenCode subagents from a managed session are opted in and keep their pins; OpenChamber `ownWork`/operator children keep owner-selected pins, and pool/round/workflow-agent assignments keep owner-managed choices.

Inspect a session's latest saved decision (sanitized status, model, reasons, score factors, and `retryAt` when blocked, or `null`):

```bash
node bin/tokenwise.js explain <sessionID>
```

OpenCode 2.5.1 shows a generic API error when a prompt hook blocks; `explain` or the OpenCode server log shows the curated reason. Record optional explicit outcome feedback with `node bin/tokenwise.js feedback < examples/feedback.json` (requires `providerID`, `id`, and boolean `ok`; alias `observe`).

## Guardrails and what to expect

- **Cost and provider safety:** only confirmed subscription providers qualify; credits, balances, overage, extra-usage, and pay-as-you-go windows never do. TokenWise blocks Claude when its report shows extra usage enabled, and never enables a provider that reports overage active during install. OpenAI requires ChatGPT OAuth, Claude Agent requires its Claude Code login, and Go requires its stored Go/Console connection; auth overrides, custom endpoints, and Claude account rotation are ineligible. There is no paid fallback.
- **Freshness and reserves:** usage must be no older than 5 minutes (a hard cap; `policy.maxUsageAgeMs` can only tighten it). Reserve floors are routine/child 20%, complex 15%, lead/final review 5%, with a universal 5% base. Go windows with `windowSeconds: null` are accepted without a duration bonus and still need a future reset.
- **Retries are tightly limited:** at most **one** guarded switch, only on the first retry (OpenCode attempt 2) after an observed HTTP refusal (`429`, `503`, `529`, or Go access `403`) on an unaccepted, unpinned primary dispatch. TokenWise never replays a sent WebSocket frame, Claude Agent SDK call, accepted HTTP response, or transport-only failure, and never retries on the same provider. A confirmed limit records a provider-wide cooldown; transport/timeout and `502`/`503`/`504`/`529` faults are failed observations without a cooldown.
- **Blocked prompts:** missing, stale, failed, unknown, or exhausted data blocks before dispatch. Refresh usage or wait for quota recovery, then submit a new prompt. A prompt-less wake after reload/restart may continue only on the exact last approved model/variant if still selected and fresh checks pass; restored routes never fail over.
- **Privacy and state:** state lives under `$XDG_STATE_HOME/tokenwise` (default `~/.local/state/tokenwise`) in a private `0700` user-owned directory. Saved explanations contain curated reasons, the selected model, non-sensitive score factors, and `retryAt`; credentials are never read from config JSON or written to state. Managed mode uses only OpenChamber's host-injected agent-tool endpoint and token, which are never printed or stored. Pricing enrichment is the only network metadata fetch: new installs enable it by default, `--no-enrichment` or `"enrichment": false` turns it off, and Artificial Analysis data is attributed to Artificial Analysis.

## Troubleshooting

- **Install cannot read quota:** start OpenChamber, confirm its port with `--base-url` or `TOKENWISE_BASE_URL`, and check which auth variable your instance expects. The server process also needs that variable for live routing. For a managed OpenChamber instance with no loopback host in this shell, use `install --managed` (or run install inside the managed process so its injected channel is detected) and enable the Agent usage tool.
- **No supported subscription found:** sign in to a provider in OpenChamber, turn off overage/extra usage/credits, and ensure its quota is fresh. Rerun `install`; skipped providers print why they were not enabled.
- **Confirmation required or declined:** run install in an interactive terminal, or use `--yes` only after confirming overage/extra usage/credits are OFF. Declining or a non-interactive run without `--yes` changes nothing.
- **Managed install or doctor is pending:** enable OpenChamber's Agent usage tool (`usage.read`) in OpenChamber settings, then verify inside OpenChamber by sending a `tokenwise:` prompt. From a plain shell, managed quota cannot be checked and `doctor` exits `3`.
- **Plugin registration path conflict:** install refuses to replace a non-TokenWise directory or unexpected entries at `$XDG_CONFIG_HOME/opencode/plugins/tokenwise`. Move or remove that directory yourself, then rerun.
- **OpenCode returns a generic API error:** use `node bin/tokenwise.js explain <sessionID>` or the server log. Common causes are a blocked route, malformed directive, invalid attachment/skill, or missing quota; fix it and send a new prompt.
- **Config rejected:** install never overwrites an unsafe or unparseable config. Fix file ownership/mode (`600` recommended), JSON syntax, or unsupported keys, then rerun. `quotaSource: "managed"` cannot be combined with `baseUrl`, `snapshot`, or `snapshotFile`.
- **State repair error:** fix permissions or remove/repair the named corrupt JSON file in the indicated `decisions`, `observations`, or `history` folder, then retry.
- **Competing failover:** leave OpenChamber fallback model empty/None, account switching off, and do not use OpenChamber Auto routing for TokenWise sessions.

## Uninstall

```bash
node bin/tokenwise.js uninstall
```

This removes only the TokenWise-generated plugin copy at `$XDG_CONFIG_HOME/opencode/plugins/tokenwise` (default `~/.config/opencode/plugins/tokenwise`). Your TokenWise config, state, other plugins, `opencode.json`, project config, and OpenChamber's generated `opencode.managed.json` stay untouched. Reload OpenCode or restart the managed instance afterward. If you manually added a plugin entry elsewhere, remove that too so the plugin is not still loaded. To remove TokenWise data as well, delete your TokenWise config (`~/.config/tokenwise`) and state (`~/.local/state/tokenwise`), respecting any XDG or `TOKENWISE_CONFIG` overrides you used.

## Advanced manual configuration (optional)

Use `install` for normal setup. These manual steps are an alternative for advanced users; **do not combine a manual `plugins[]` entry with installer-managed registration**, or OpenCode may load TokenWise twice. The installer already registers its own copy under OpenCode's plugins directory and does not edit `opencode.json`.

- **Manual plugin entry:** in OpenCode 2.5.1, add the absolute **directory** path (not a file) to the existing `plugins` array in your user or project config, for example `~/.config/opencode/opencode.json` or `opencode.json`. For OpenChamber managed instances, use your user/project config, never the regenerated `opencode.managed.json`, and ensure the OpenCode process can read the path.
- **Manual TokenWise config:** create the private config file (mode `600`) with only `stateDir`, `policy`, `baseUrl`, `snapshot`, `snapshotFile`, `quotaSource`, or `enrichment`. Minimal one-provider example: `{ "policy": { "subscriptions": ["openai"] }, "baseUrl": "http://127.0.0.1:3000", "enrichment": true }`. `policy.subscriptions` may contain only confirmed IDs from `openai`, `claude-agent`, `opencode-go`; an empty list blocks routing. For managed OpenChamber, use `{ "quotaSource": "managed", "policy": { "subscriptions": ["openai"] } }` and enable OpenChamber's Agent usage tool (`usage.read`). `quotaSource` may only be `"managed"` and cannot be combined with `baseUrl`, `snapshot`, or `snapshotFile`. Credentials never go in this JSON.
- **Snapshot handoff:** instead of live loopback, set `snapshotFile` to an absolute JSON path (max 2 MiB, reread each route) or inline `snapshot`. Obtain the JSON from OpenChamber's agent `usage.read` tool after enabling that tool in OpenChamber settings. Accepted shapes are a `usage.read` v1 envelope, `{ "providers": [...] }`, or a provider array; data older than 5 minutes, timestamped in the future, failed, or past a required quota reset blocks routing. Snapshot config takes priority over `baseUrl`, and `install` rejects `--base-url` when a snapshot is configured.
- **Dry-run CLI:** `node bin/tokenwise.js route --demo --pretty` demonstrates routing offline with synthetic quotas; `node examples/make-request.mjs` generates fresh sample requests. See [examples](examples/README.md) and [the OpenChamber bridge notes](examples/openchamber-bridge.md).

## Documentation

- [Architecture and source evidence](docs/architecture.md)
- [Handover and recovery playbook](docs/handover.md)
- [Examples](examples/README.md) and [OpenChamber bridge notes](examples/openchamber-bridge.md)
- [Contributing and development workflow](CONTRIBUTING.md)
