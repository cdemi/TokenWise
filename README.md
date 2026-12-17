# TokenWise

Subscription-aware model routing for OpenCode 2.5.1, usable with the OpenChamber 2.10.2 managed OpenCode instance. TokenWise routes only through user-confirmed subscription providers with fresh quota and capability fit. It fails closed on missing, stale, or unknown data and never falls back to paid, overage, extra-usage, or pay-as-you-go routes.

**Nothing here changes your live configuration.** This repository and its docs do not install, enable, or modify OpenCode, OpenChamber, provider accounts, or the currently running lead. The current lead remains unconfigured and is not automatically recovered; installation and config changes below are explicit user actions.

## Offline quickstart

Requirements: Node.js 22+ (OpenCode 2.5.1 on `PATH` for the e2e harness). These commands need no credentials, network, or real inference:

```bash
npm test
printf '{"prompt":"Summarize the release notes"}\n' | node bin/tokenwise.js route --demo --pretty
node e2e/opencode.js
```

- `npm test` runs the unit/CLI suite offline (the opt-in live endpoint smoke test only runs with `TOKENWISE_LIVE=1`).
- `route --demo` uses synthetic time-relative quotas/models and a temporary private state directory; it reads no user config and dispatches nothing.
- `e2e/opencode.js` starts an isolated OpenCode 2.5.1 server with loopback mock providers and no inherited credentials. It verifies activation, `switchModel`, quota changes across providers, 429 failover, fail-closed behavior, and the native child `subagent` tool.

## Install (user-owned configuration)

### 1. Add the absolute plugin directory

TokenWise is an OpenCode server plugin. OpenCode 2.5.1 loads a configured absolute path only when it is a **directory** containing `package.json` (this repo's `exports` points to `src/plugin.js`); an absolute file path is rejected. Resolve the repo directory to an absolute path, then add that directory to the `plugins` array:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/absolute/path/to/TokenWise"]
}
```

- **OpenCode 2.5.1 standalone:** put this in your user config `~/.config/opencode/opencode.json` (or `$XDG_CONFIG_HOME/opencode/opencode.json`), or in a project `opencode.json` / `.opencode/opencode.json`. OpenCode watches config and reloads plugins; use `/reload` if needed.
- **OpenChamber managed instance:** OpenChamber launches managed OpenCode with a per-instance `opencode.managed.json` via `OPENCODE_CONFIG` and regenerates that file, so do not edit it. Managed OpenCode still loads your user-level and project config alongside it: add the same absolute plugin directory in user `~/.config/opencode/opencode.json` (or project config) on the machine or container running OpenChamber, then reload the managed instance. The path must be readable by that OpenCode process.

### 2. User-owned TokenWise config

Create `$XDG_CONFIG_HOME/tokenwise/config.json` (default `~/.config/tokenwise/config.json`) or set `TOKENWISE_CONFIG` to an absolute file path in the environment of the OpenCode/OpenChamber server. Keep the file user-owned; `chmod 600` is recommended (the loader refuses unsafe group/world permission bits). Supported keys are only `stateDir`, `policy`, `baseUrl`, `snapshot`, `snapshotFile`, and `enrichment`.

```json
{
  "policy": { "subscriptions": [] },
  "baseUrl": "http://127.0.0.1:3000",
  "enrichment": false
}
```

Set `policy.subscriptions` to **only** providers you have explicitly confirmed, from `openai`, `claude-agent`, and `opencode-go`. An empty list blocks routing by design. Credentials belong in the server environment, never in this JSON.

Billing overage/extra usage **must be disabled by the user** in provider/OpenChamber settings; TokenWise does not verify or change billing settings. TokenWise itself ignores credit/balance/overage/extra-usage windows and has no paid fallback.

### 3. Disable competing native failover

OpenChamber's built-in limit failover (fallback model and account switching) competes with TokenWise's guarded retry. Leave OpenChamber's fallback model empty/None and account switching off, and do not use OpenChamber Auto routing for TokenWise sessions. TokenWise also vetoes OpenCode automatic retries for managed sessions except its own single safe switch below.

## Usage and catalog sources

- **Model catalog:** discovered live from the active OpenCode catalog and provider/integration metadata (`model.list`, `provider.list`, non-secret integration status). Only active, available, chat/text-capable, non-deprecated models of allowlisted providers are eligible. Paid routes and `subscriptionIncluded: false` are rejected. `opencode-go` allows only `deepseek-v4.1-flash`. OpenAI requires an active OAuth/ChatGPT connection; API-key and environment-key OpenAI routes are excluded. Credential values are never read.
- **Live usage:** set `baseUrl` to a bare loopback OpenChamber origin (`http://127.0.0.1:3000` or your actual port; `localhost`, `127.0.0.1`, `::1` only). When your instance requires auth, put **one** secret in the server environment, never in config JSON:
  - `TOKENWISE_COOKIE` — full `Cookie` header value, including the cookie name (for example `name=value`; join multiple cookies with `; `), or
  - `TOKENWISE_CLIENT_TOKEN` — OpenChamber client token, sent as `Authorization: Bearer`.
  TokenWise calls `GET /api/quota/providers` and `GET /api/quota/:providerId` (`codex`, `claude`, `opencode-go`), rejects redirects/non-2xx, uses a 5-second timeout, and treats failed/stale readings as ineligible. Standalone authenticated loopback is not verified here; without user auth the endpoint returns 401.
- **Snapshot handoff:** instead of live auth, use `snapshotFile` (absolute path to a JSON file, max 2 MiB, reread on each route) or inline `snapshot`. Accepts an OpenChamber `usage.read` v1 envelope (`{ "schemaVersion": 1, "ok": true, "action": "usage.read", "data": { "providers": [...] } }`), `{ "providers": [...] }`, or a provider array. The OpenChamber agent `usage.read` tool must be enabled in settings to obtain one. Snapshots and readings must be no older than 5 minutes by default and before their earliest reset; stale, future, failed, or unknown data blocks routing.
- **CLI bridge:** OpenChamber's `models.search` and `usage.read` tool outputs can be piped directly to `tokenwise route` as `modelsSearch` and `usageRead` (successful envelopes only; failed envelopes are rejected). The CLI is a dry-run router: it never calls a model, runs a shell, or starts a daemon. See [examples/openchamber-bridge.md](examples/openchamber-bridge.md).

## Using TokenWise

### Activation and directives

Select the `tokenwise` agent (a visible Build copy with no fixed model), or prefix a prompt with a directive. A prefixed prompt opts the session in, and follow-up prompts in that session keep routing until turned off. The directive is stripped from the prompt sent to the model.

| Prompt | Effect |
| --- | --- |
| `tokenwise: <prompt>` or `tokenwise: -- <prompt>` | Route this prompt; session stays opted in |
| `tokenwise: pin provider/model[#variant] -- <prompt>` | Pin an exact eligible route (`--` required) |
| `tokenwise: auto -- <prompt>` | Clear the remembered pin and route automatically |
| `tokenwise: off -- <prompt>` | Turn routing off for this session and send the prompt untouched |

Malformed directives fail closed before switching or sending. A manual model-picker change after a TokenWise selection is treated as a pin, not consent to overwrite it.

### Lead, regular, and child sessions

- **Lead:** an OpenChamber lead session (`metadata.openchamber.lead`) is classified `lead`. Leads and final reviews use the lowest reserve floor (5%) so they can keep coordinating; prompt with `tokenwise:` or the `tokenwise` agent.
- **Regular:** ordinary sessions are `regular`; activate explicitly with the `tokenwise` agent or a `tokenwise:` prompt. Directive/pin behavior is per session and persists across plugin reloads.
- **Child:** a native OpenCode subagent launched from a managed session is opted in automatically by the `subagent` tool hook, which prefixes the child prompt with `tokenwise: pin ... --` when the tool or agent has a model pin (otherwise `tokenwise: --`). OpenChamber `ownWork`/operator-child sessions keep the model pin chosen by their owner; a conflicting explicit pin is rejected. `poolId`, `roundId`, and `workflow-agent` work (approved team/round/workflow assignments) is skipped entirely and keeps owner-managed choices.

### CLI explanation, overrides, and feedback

```bash
node bin/tokenwise.js route [--config <path>] [--state-dir <dir>] [--pretty] < request.json
node bin/tokenwise.js explain <sessionID> [--config <path>] [--state-dir <dir>]
node bin/tokenwise.js feedback [--state-dir <dir>] < examples/feedback.json
```

- `route` reads stdin JSON: `prompt`, `models` or `modelsSearch`, `usageRead`/`usage`/`snapshot`, `task` (`complexity`: `routine`/`standard`/`complex`; `role`: `lead`/`child`/`regular`), `override` (`"provider/id#variant"` or `{providerID,id,variant}`), `exclude`, `sessionID`. Exit `0` route, `2` blocked (JSON on stdout, includes `retryAt` when known), `1` sanitized error on stderr.
- Overrides are exact catalog routes and still require a confirmed subscription, fresh quota, capability fit, and an advertised variant. They never bypass policy, and pinned routes are never auto-failed over.
- `explain` prints the latest saved sanitized decision for a session (`status`, model, curated reasons, factors, score, `retryAt` if blocked), or `null`. Use the same config/state directory as the plugin.
- `feedback` (alias `observe`) records explicit outcomes only: `providerID`, `id`, boolean `ok`, optional `variant`, `at`, `latencyMs`, `quality` (0–1), `cooldownUntil`, `kind`.
- Saved state lives under `$XDG_STATE_HOME/tokenwise` (default `~/.local/state/tokenwise`), private to the user (`0700`). If the CLI reports `TokenWiseStateError` (`TOKENWISE_STATE_REPAIR`) or a private-directory error, fix permissions to user-only or remove/repair the named corrupt JSON file in the indicated `decisions`, `observations`, or `history` folder, then retry.

## Optional enrichment and attribution

Enrichment is off by default (`"enrichment": false`) and works offline without it. Enabling it adds network lookups:

- **models.dev** (`https://models.dev/api.json`) — list prices for non-Go providers and fallback prices for Go.
- **OpenCode Go model metadata** (`https://opencode.ai/inference/go/v1/models`) — authoritative Go price and peak multiplier.
- **Artificial Analysis free V2** (`https://artificialanalysis.ai/api/v2/language/models/free`) — benchmark quality, latency, and throughput when `TOKENWISE_AA_KEY` is set in the environment. Benchmark evidence is attributed as **Artificial Analysis (https://artificialanalysis.ai)** in decision reasons; follow Artificial Analysis's terms and attribution requirements when using its data.

Fetches are fixed HTTPS GETs with timeouts, size limits, redirect rejection, and no catalog/model data sent (only the AA key header). Results are cached in the TokenWise state directory: fresh for 24 hours, stale-cache fallback up to 7 days, and failures leave the trusted catalog usable.

## Thresholds and limitations

- **Subscriptions/overage:** non-empty `policy.subscriptions` is mandatory; only confirmed subscription providers and non-credit quota windows count. Credit, balance, overage, extra-usage, and pay-as-you-go windows never qualify; there is no paid fallback.
- **Freshness and reserves:** usage must be no older than 5 minutes by default (`maxUsageAgeMs`). Reserve floors: routine/child **20%**, complex **15%**, lead/final review **5%** (universal base floor 5%); all are configurable under `policy`. Go quota windows with `windowSeconds: null` are accepted; they are scored without a duration bonus and still require a future reset.
- **Burn and ranking:** 60-minute same-window burn horizon; up to 7 days of quota history/observations; at most 3 alternatives. List price is only a comparison signal (never billing); unknown price uses a conservative prior. Observed step outcomes and latency inform reliability.
- **Pins and owner assignments:** pins override automatic routing until `tokenwise: auto`; picker changes become pins; `ownWork`/operator-child owner pins and protected pool/round/workflow assignments are preserved. Pins never auto-failover.
- **Failover is one guarded retry:** on a retryable quota/limit/access/unreachable error (or 429/503/529) for an unaccepted, non-pinned primary dispatch with no prior switch, TokenWise may switch once to another eligible provider and set `{ retry: true, delay: 0 }` on the first retry (attempt 2). If no eligible different provider exists, it does not switch and vetoes automatic retry; accepted responses are never replayed. There is no long-term automatic recovery.
- **Blocked behavior:** admission blocks before switching/sending and returns `TokenWise: ...` with curated reasons and earliest `retryAt` when available. Mid-request quota loss blocks with “No request was sent. Submit a new TokenWise prompt to route again.” Pending/busy sessions, malformed directives, conflicting child pins, and standalone generation on a managed route are blocked. Submit a fresh TokenWise prompt after refreshing quota; do not bypass hooks.
- **Competing native failover:** keep OpenChamber built-in failover (fallback model/account switching) off as described above. TokenWise's single guarded switch is the only automatic failover for managed sessions.

## Docs and references

- [Architecture and source evidence](docs/architecture.md)
- [Handover, verified checkpoint, and overnight recovery playbook](docs/handover.md)
- [Synthetic examples](examples/README.md) and [OpenChamber bridge notes](examples/openchamber-bridge.md)
- OpenChamber: <https://github.com/openchamber/openchamber> · OpenCode: <https://github.com/anomalyco/opencode> / <https://opencode.ai/docs/>
- models.dev: <https://models.dev/> · Artificial Analysis: <https://artificialanalysis.ai>
