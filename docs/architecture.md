# TokenWise architecture

TokenWise is a subscription-aware model router plugin for OpenCode 2.5.1, also used with the OpenChamber 2.10.2 managed OpenCode instance. It discovers the active trusted catalog, routes only user-confirmed subscription providers with fresh quota and capability fit, switches the session model before dispatch, and enforces the approved route at request time. It fails closed and never falls back to paid, overage, extra-usage, or pay-as-you-go routes.

The repository's tests and demos do not touch live configuration. `install` writes only TokenWise's own user config and copies a self-contained plugin runtime under OpenCode's user plugins directory (`$XDG_CONFIG_HOME/opencode/plugins/tokenwise`); it never edits `opencode.json` or provider billing settings. See [README.md](../README.md) for installation and [handover.md](handover.md) for recovery, troubleshooting, and known limits.

## Modules

| Module | Responsibility |
| --- | --- |
| `src/plugin.js` | Portable server plugin `{ id: 'tokenwise', setup(ctx) }`; reloads the user config at admission and dispatch and rebuilds the router when options change. |
| `src/catalog.js` | Builds the trusted active catalog from OpenCode `model.list`/`provider.list` and non-secret `integration.list`/`get` metadata; never reads credential values. |
| `src/hooks.js` | Session admission, `switchModel` confirmation, request gates, one-time guarded retry failover, native subagent delegation, observations, title suppression, agent registration, and durable session opt-in. |
| `src/router.js` | Combines usage, optional enrichment, persisted history/observations, policy decision, sanitized explanations, and bounded fresh-usage reuse. |
| `src/policy.js` | Eligibility, quota freshness/reserves/burn pressure, capability/variant checks, rejection reasons, and ranking. |
| `src/scoring.js` | Task inference (including final review) and weighted scoring from quality, reliability, latency, quota, economy, and effort fit. |
| `src/usage.js` | Loopback OpenChamber usage reader (`/api/quota/providers`, `/api/quota/:providerId`) and `usage.read` snapshot normalization. |
| `src/intelligence.js` | Optional models.dev, OpenCode Go official metadata, and Artificial Analysis benchmark enrichment with validated cache. |
| `src/state.js` | Private atomic local state store for decisions, observations, history, and enrichment cache, with bounded reads and fail-closed repair errors. |
| `src/setup.js` | One-command `install`, read-only `doctor`, and `uninstall`: loopback or managed quota inspection, one overage confirmation for new subscriptions, atomic private config writes, and registration calls. |
| `src/registration.js` | Self-contained plugin copy registration at `$XDG_CONFIG_HOME/opencode/plugins/tokenwise`, with sha256 ownership marker, idempotent updates, and refusal to overwrite competing or unexpected trees. |
| `src/managed.js` | Managed OpenChamber usage reader through the host-injected loopback `/api/openchamber/agent-tool` endpoint and token (`openchamber_usage` / `usage.read`). |
| `bin/tokenwise.js` | Setup (`install`, `doctor`, `uninstall`), dry-run routing, explanation, and explicit feedback CLI. |
| `e2e/` | Installed OpenCode 2.5.1 and OpenChamber 2.10.2 contract checks plus isolated setup acceptance (`e2e/setup.js`). |
| `test/` | Offline unit, CLI, hook, catalog, usage, setup, registration, managed, and intelligence tests. |

## Request lifecycle

1. **Activation.** A session is managed when it uses the `tokenwise` agent, starts a prompt with `tokenwise:` (`--`, `auto`, `off`, or `pin provider/model[#variant]` with `--`), or has a persisted active session mode. Ordinary sessions are untouched.
2. **Protected work.** Sessions with OpenChamber `metadata.openchamber` `poolId`, `roundId`, or `kind: 'workflow-agent'` are skipped so teams, rounds, workflows, and owner-managed assignments keep their approved selections.
3. **Admission.** Under a per-session lock, TokenWise rejects busy/pending sessions, re-reads session state, classifies role (`lead` from `metadata.openchamber.lead`, `child` from parent/subagent lineage or operator-child/remote-owner metadata, otherwise `regular`), detects image input, and resolves pin precedence: owner-selected child pin, explicit directive pin, remembered picker pin. A picker change after a TokenWise selection becomes a pin until `tokenwise: auto`. A child created without the `subagent` tool (for example a command subtask) under an opted-in parent is gated and keeps its created model as an exact pin.
4. **Route decision.** `router.route()` loads freshness-bound usage, optional enrichment, quota history, and observations, then calls policy. A blocked decision returns curated reasons and the earliest reset (`retryAt`) without touching a provider.
5. **Switch before dispatch.** On `route`, TokenWise calls `session.switchModel`, re-reads the session to confirm the selection stuck, persists `lastModel`, strips the directive while preserving mention offsets, and records an in-memory ticket.
6. **Request gates.** `experimental.model.resolve` verifies the approved route; `model.request` re-checks subscription, capability, and fresh quota before provider dispatch and saves the sanitized explanation. `http.response` and `experimental.ws.receive` mark an accepted primary dispatch. A ticket becomes dispatchable only after OpenCode admits the routed message to the inbox; the first request waits up to 5 seconds for that proof. Mid-request blocks say no request was sent and require a new TokenWise prompt. Without an in-memory ticket (plugin reload, restart, eviction), a primary or compaction request may restore one only from the persisted approval of the same exact model/variant that the session still selects, after a fresh catalog, policy, and quota check; restored tickets never fail over.
7. **Guarded retry failover.** The `retry` hook records faults and cooldowns. On the first retry (attempt 2), an observed HTTP refusal (`429`, `503`, `529`, or a Go access `403`) can switch an unaccepted, unpinned primary dispatch once to a different eligible provider. WebSocket sends and Claude Agent SDK calls are never replayed; a transport or stream error alone does not establish refusal, and accepted responses are final.
8. **Observation.** The event stream records step success/failure and time to first token when available; titles are suppressed for active sessions. A successful dispatch check keeps the original routing explanation.

## Policy and safety decisions

- **Subscriptions and no pay-as-you-go:** `policy.subscriptions` is mandatory and non-empty. Credits and spend-control windows such as Codex `usage` never qualify. An OpenChamber Claude `extra_usage` window signals enabled extra usage and blocks that provider. Providers do not report all billing settings, so account-side overage must still be disabled by the user; TokenWise does not verify or change it.
- **Catalog trust:** active models must use the native subscription package, endpoint, and connection. Known credential overrides, mismatched quota sources, alternate backends, duplicates, and unavailable/deprecated/non-chat entries are excluded. OpenAI requires an active ChatGPT OAuth connection; Claude Agent requires its external Claude Code connection without billing environment overrides; OpenCode Go requires a Go/Console connection with no competing Console account. `opencode-go` is restricted to `deepseek-v4.1-flash` in both the catalog and backing `modelID`.
- **Quota:** a reading must be configured, `ok: true`, non-future, fresh (hard 5-minute cap), and valid. Claude's original reset countdown bounds freshness when OpenChamber restamps a cached response. Its scoped quota keys are display names, matched against catalog model names and aliases; ambiguous scopes fail closed. Failed current reads never fall back to history. Qualifying windows need valid `remainingPercent` and a future `resetAt`; Go's `windowSeconds: null` grants no duration bonus. Exhausted/invalid windows report their reset where known.
- **Reserves and burn:** reserve floors are routine/child 20%, complex 15%, and lead/final review 5%, with a universal base floor of 5% (configurable under `policy`). Scoring projects 60 minutes of same-window burn from up to 7 days of quota history and observations. Resets remain authoritative for eligibility and `retryAt`.
- **Scoring:** task complexity (`routine`/`standard`/`complex`) and role are inferred from prompt/task hints. Scoring combines benchmark quality, observed success/latency, quota health, list-price economy (comparison only, never billing), and advertised effort fit. Unknown price uses a conservative positive prior, never zero. At most 3 alternatives (one per model) are returned. Per-route cooldowns are observation-driven and variant-aware.
- **Overrides and pins:** overrides must name an exact catalog provider/model with an optional advertised variant, and still satisfy subscription, fresh quota, and capability checks. Pins persist for the session until `tokenwise: auto`; conflicting child pins fail closed.

## Optional enrichment

New installs enable public pricing enrichment by default (`enrichment: true`); existing configs are not silently enrolled, and `--no-enrichment` or `enrichment: false` turns it off. When enabled it uses:

- `models.dev` (`https://models.dev/api.json`): list prices for non-Go providers and fallback prices for Go.
- OpenCode Go official model metadata (`https://opencode.ai/inference/go/v1/models`): authoritative Go price and time-scheduled peak multiplier.
- Artificial Analysis free V2 (`https://artificialanalysis.ai/api/v2/language/models/free`): quality/latency/throughput benchmarks when `TOKENWISE_AA_KEY` is present; attributed as `Artificial Analysis (https://artificialanalysis.ai)` in decision reasons. Matching is conservative and rejects ambiguity.

Fetches are fixed HTTPS GETs with 5-second timeouts, bounded response bodies, redirect rejection, atomic cache writes, 24-hour freshness, stale-cache fallback up to 7 days, and no model/catalog data sent (only the AA key header). Failures leave the trusted catalog usable.

## Platform integration decisions

| Decision | Reason and consequence |
| --- | --- |
| Do not build on OpenChamber Auto | OpenChamber 2.10.2 Auto routing has fixed built-in categories plus user categories, a single-choice classifier, per-category model/variant/agent, and a fallback. It has no subscription, quota, capability, or observation awareness, so TokenWise owns routing. |
| `experimental.model.resolve` is a gate only | OpenCode 2.5.1 resolves same-provider model references after the hook; changing provider yields no resolution (`ModelUnavailableError`). Cross-provider changes use `session.switchModel` at admission/retry. |
| Self-contained user plugin registration | `install` copies the package runtime (`package.json`, `src/`, `bin/`) to `$XDG_CONFIG_HOME/opencode/plugins/tokenwise` with a private ownership marker. OpenCode 2.5.1 auto-discovers that directory without any `opencode.json` edit; registration is idempotent, updates atomically, and refuses competing directories or unexpected entries. A manual absolute-directory entry in `plugins[]` is an advanced alternative and must not be combined with installer registration, or OpenCode may load TokenWise twice. OpenChamber managed instances pass a regenerated per-instance `opencode.managed.json` via `OPENCODE_CONFIG`; user-level and project config layers remain loaded. Config changes reload plugins; `/reload` forces a reload. |
| Native subagents vs OpenChamber ownWork/lead | OpenCode's native `subagent` tool prefixes child prompts with `You are a subagent spawned by another session.`; TokenWise's `tool.execute.before` adds a `tokenwise: pin ... --` directive without changing the tool's own model pin. OpenChamber `ownWork` creates nested operator-child sessions whose owner-selected model pin is preserved; conflicting pins are rejected. OpenChamber `lead` sessions carry `metadata.openchamber.lead`; lead and `ownWork` are mutually exclusive and lead is user-created. |
| Pool/round/workflow protection | TokenWise skips `poolId`, `roundId`, and `workflow-agent` sessions, matching OpenChamber's own limit failover refusal for pool/round sessions. Owner-managed assignments remain untouched. |
| Usage source and auth | Usage comes from loopback quota HTTP, `usage.read` snapshots, or managed OpenChamber mode (`quotaSource: "managed"`). The live reader accepts only bare loopback origins, calls `GET /api/quota/providers` then `GET /api/quota/:providerId`, rejects redirects/paths/embedded credentials, uses a 5-second timeout, and normalizes failures to `ok: false`. Auth comes only from `TOKENWISE_COOKIE` (full `Cookie` header value) or `TOKENWISE_CLIENT_TOKEN` (Bearer, mutually exclusive) in the server environment. Snapshots accept `usage.read` v1 envelopes, `{ providers: [...] }`, or provider arrays, reread from file per acquisition; standalone authenticated loopback is not verified and returns 401 without user auth. Managed mode POSTs `{ tool: "openchamber_usage", input: { action: "usage.read" } }` to the host-injected loopback `/api/openchamber/agent-tool` endpoint with the host-injected token (never printed, persisted, or put in request bodies), and requires OpenChamber's Agent usage tool (`usage.read`). With no explicit quota source, `install` probes and prefers a reachable managed channel; explicit sources win. |
| Quota watches alert only | OpenChamber `watch.start` `mode: "quota"` polls a provider/window and wakes on a downward threshold crossing or confirmed reset. It never switches models; only a new TokenWise prompt routes. |

## State, privacy, and configuration

- Config JSON allows only `stateDir`, `policy`, `baseUrl`, `snapshot`, `snapshotFile`, `quotaSource`, and `enrichment`; unknown options fail. `quotaSource` may only be `"managed"` and cannot be combined with `baseUrl`, `snapshot`, or `snapshotFile`. Defaults follow XDG (`$XDG_CONFIG_HOME/tokenwise/config.json`, `$XDG_STATE_HOME/tokenwise`), or `TOKENWISE_CONFIG` for an absolute config path. The config must be a user-owned regular file without group/world write bits; `chmod 600` is recommended. Credentials are never accepted from config JSON.
- State directories are private (`0700`) and user-owned. Records are complete JSON files published via temporary file plus hard link, with retention caps (decisions 256, observations 512, history 256), bounded concurrent reads, and validation on read. Corrupt/unreadable history or observations fail closed with `TokenWiseStateError` (`TOKENWISE_STATE_REPAIR`) naming the bucket and repair step; one corrupt newer explanation does not hide an older valid one.
- Saved session explanations contain only curated reason text, selected catalog model, non-sensitive score factors, and `retryAt`. Credentials are never written to state; snapshot files are size-capped at 2 MiB and reread on each acquisition.
- Fresh successful live usage readings are reused for at most 5 seconds by default, 15 seconds at admission, and 60 seconds for the per-provider dispatch re-check. Readings are never reused past their earliest window reset, past the 5-minute freshness cap, after a failure, or for snapshot files. The newest completed read for a provider supersedes older cached readings in both directions, so a slower older read cannot repopulate the cache or override newer results.
- Session state records `active`, `lastModel`, an optional pin (`override`), and `approved` (exact model/variant, task class including final-review inputs, prompt message ID, time). `approved` is written only after the routed message's `session.inbox.enqueued`/`delivered` event; until then the in-memory ticket cannot dispatch. Admission clears `approved` before routing and a cancelled prompt clears it. Malformed or inconsistent approvals are ignored.
- Provider-wide cooldowns come only from confirmed limits (HTTP 429 or quota, rate, usage, budget, or Go-access refusal). Transport, timeout, and 5xx faults are failed observations without a cooldown; the failed request is not retried.

## Testing

`npm test` runs the offline unit/CLI suite (Node.js 22+). `node e2e/setup.js` exercises install, doctor, uninstall, managed setup, registration, and standalone plugin auto-load in isolated temporary directories. `node e2e/opencode.js` requires OpenCode 2.5.1 on `PATH` and exercises the installed plugin contract through loopback mock providers without credentials or real inference; when OpenChamber 2.10.2 is installed (`openchamber` on `PATH` or `OPENCHAMBER_WEB_ROOT`), it also checks the installed quota routes and `usage.read` adapter with fabricated data. See [handover.md](handover.md) for known unverified limits.

## References

- OpenChamber: <https://github.com/openchamber/openchamber>
- OpenCode: <https://github.com/anomalyco/opencode> and <https://opencode.ai/docs/>
- OpenCode plugins: <https://opencode.ai/docs/build/plugins>
- models.dev: <https://models.dev/> · OpenCode Go metadata: <https://opencode.ai/inference/go/v1/models>
- Artificial Analysis: <https://artificialanalysis.ai>
