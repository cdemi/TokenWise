# TokenWise architecture

TokenWise targets OpenChamber 2.11.0 with its bundled OpenCode 2.6.4, and retains support for OpenChamber 2.10.2 with OpenCode 2.5.1. The managed instance hosts the server plugin and supplies a private agent usage tool connection from OpenChamber Settings → General → Usage limits (the agent usage tool). `usage.read` is the only live quota source; neither local history nor CLI replay data can authorize a plugin request.

The repository's tests and demos do not touch live configuration. `install` writes only TokenWise's own user config and copies a self-contained plugin runtime under OpenCode's user plugins directory (`$XDG_CONFIG_HOME/opencode/plugins/tokenwise`); it never edits `opencode.json` or provider billing settings. See [README.md](../README.md) for installation and [handover.md](handover.md) for recovery, troubleshooting, and known limits.

## Modules

| Module | Responsibility |
| --- | --- |
| `src/plugin.js` | Portable server plugin `{ id: 'tokenwise', setup(ctx) }`; reloads the user config at admission and dispatch and rebuilds the router when options change. |
| `src/catalog.js` | Builds the trusted active catalog from OpenCode `model.list`/`provider.list` and non-secret `integration.list`/`get` metadata; never reads credential values. |
| `src/hooks.js` | Session admission, `switchModel` confirmation, request gates, one-time guarded retry failover, native subagent delegation, observations, title suppression, agent and skill registration, and durable session opt-in. |
| `src/skill.js` | Loads and validates the bundled `src/skills/tokenwise-routing/SKILL.md` and adds it to the managed OpenCode skill registry. |
| `src/router.js` | Combines usage, optional enrichment, persisted history/observations, policy decision, sanitized explanations, and bounded fresh-usage reuse. |
| `src/policy.js` | Eligibility, quota freshness/reserves/burn pressure, capability/variant checks, rejection reasons, and ranking. |
| `src/scoring.js` | Task inference (including final review) and weighted scoring from quality, reliability, latency, quota, economy, and effort fit. |
| `src/usage.js` | Normalizes `usage.read` results, filters unsupported meters and validates freshness, timestamps, and scoped limits. |
| `src/setup.js` | Subscription discovery or explicit selection, confirmation, registration, and read-only readiness checks. |
| `src/intelligence.js` | Optional models.dev, OpenCode Go official metadata, and Artificial Analysis benchmark enrichment with validated cache. |
| `src/state.js` | Private atomic local state store for decisions, observations, history, and enrichment cache, with bounded reads and fail-closed repair errors. |
| `src/registration.js` | Self-contained plugin copy registration at `$XDG_CONFIG_HOME/opencode/plugins/tokenwise`, with sha256 ownership marker, idempotent updates, and refusal to overwrite competing or unexpected trees. |
| `src/managed.js` | Managed OpenChamber usage reader through the host-injected loopback `/api/openchamber/agent-tool` endpoint and token (`openchamber_usage` / `usage.read`). |
| `bin/tokenwise.js` | Setup (`install`, `doctor`, `uninstall`), dry-run routing, explanation, and explicit feedback CLI. |
| `e2e/` | Installed OpenCode 2.5.1 and 2.6.x host checks, packed skill discovery and lifecycle (`e2e/setup.js`), and an optional installed OpenChamber quota contract check. |
| `test/` | Offline unit, CLI, hook, catalog, usage, setup, registration, managed, and intelligence tests. |

## Request lifecycle

1. **Activation.** A session is managed when it uses the `TokenWise` agent, starts a prompt with `tokenwise:` (`--`, `auto`, `off`, or `pin provider/model[#variant]` with `--`), or has a persisted active session mode. Ordinary sessions are untouched.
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
| `experimental.model.resolve` is a gate only | OpenCode resolves same-provider model references after the hook; changing provider yields no resolution (`ModelUnavailableError`). Cross-provider changes use `session.switchModel` at admission/retry. |
| Native subagents vs OpenChamber ownWork/lead | OpenCode's native `subagent` tool prefixes child prompts with `You are a subagent spawned by another session.`; TokenWise's `tool.execute.before` adds a `tokenwise: pin ... --` directive without changing the tool's own model pin. OpenChamber `ownWork` creates nested operator-child sessions whose owner-selected model pin is preserved; conflicting pins are rejected. OpenChamber `lead` sessions carry `metadata.openchamber.lead`; lead and `ownWork` are mutually exclusive and lead is user-created. |
| Pool/round/workflow protection | TokenWise skips `poolId`, `roundId`, and `workflow-agent` sessions, matching OpenChamber's own limit failover refusal for pool/round sessions. Owner-managed assignments remain untouched. |
| Agent usage tool | OpenChamber injects `OPENCHAMBER_AGENT_TOOL_URL` and `OPENCHAMBER_AGENT_TOOL_TOKEN` into the managed runtime. TokenWise validates the endpoint, rejects redirects, and sends a bearer-authenticated `usage.read` POST, scoped to `providerId` for a single-provider check. The connection is never written to config or state. |
| Quota watches alert only | OpenChamber `watch.start` `mode: "quota"` polls a provider/window and wakes on a downward threshold crossing or confirmed reset. It never switches models; only a new TokenWise prompt routes. |

## Bundled help skill

The package and installer carry one copy of `src/skills/tokenwise-routing/SKILL.md`. Registration validates its fixed metadata and body before staging and records its hash in the existing marker. `doctor` distinguishes a verified bundle, an older registration without it, and missing or invalid assets. It does not check what the running host displays.

In the managed runtime, `ctx.skill.transform` registers `tokenwise-routing` under `skill://tokenwise-routing/SKILL.md`. The synchronous transform supplies the body without frontmatter and leaves an existing matching ID or name untouched on every replay. The plugin loads the asset once, requires the injected managed connection, and never needs to make a quota call to advertise the skill. OpenCode handles skill permissions; the plugin neither overrides them nor opts in a session when the skill loads.

The registration is disposed alongside the agent transform and hooks. Skill failures leave routing hooks active. Reinstall from an updated package and reload the managed instance to refresh it; uninstall and reload removes it while preserving independently discovered skills.

## State, privacy, and configuration

- The config accepts `policy`, `stateDir`, and `enrichment`. Unknown or removed options are rejected. Snapshot inputs are confined to CLI dry runs and tests.
- State directories are private (`0700`) and user-owned. Records are complete JSON files published via temporary file plus hard link, with retention caps (decisions 256, observations 512, history 256), bounded concurrent reads, and validation on read. Corrupt/unreadable history or observations fail closed with `TokenWiseStateError` (`TOKENWISE_STATE_REPAIR`) naming the bucket and repair step; one corrupt newer explanation does not hide an older valid one.
- Saved session explanations contain only curated reason text, selected catalog model, non-sensitive score factors, and `retryAt`. Credentials are never written to state.
- Fresh successful live usage readings are reused for at most 5 seconds by default, 15 seconds at admission, and 60 seconds for the per-provider dispatch re-check. Readings are never reused past their earliest window reset, past the 5-minute freshness cap or after a failure. The newest completed read for a provider supersedes older cached readings in both directions, so a slower older read cannot repopulate the cache or override newer results.
- Session state records `active`, `lastModel`, an optional pin (`override`), and `approved` (exact model/variant, task class including final-review inputs, prompt message ID, time). `approved` is written only after the routed message's `session.inbox.enqueued`/`delivered` event; until then the in-memory ticket cannot dispatch. Admission clears `approved` before routing and a cancelled prompt clears it. Malformed or inconsistent approvals are ignored.
- Provider-wide cooldowns come only from confirmed limits (HTTP 429 or quota, rate, usage, budget, or Go-access refusal). Transport, timeout, and 5xx faults are failed observations without a cooldown; the failed request is not retried.

## Testing

See [CONTRIBUTING.md](../CONTRIBUTING.md) for commands. The setup and plugin harnesses inject a local Agent usage tool with fabricated quota. The optional installed-adapter check exercises OpenChamber's own `usage.read` with synthetic provider data, including a disabled tool and a Claude model-specific limit.

## References

- OpenChamber: <https://github.com/openchamber/openchamber>
- OpenCode: <https://github.com/anomalyco/opencode> and <https://opencode.ai/docs/>
- OpenCode plugins: <https://opencode.ai/docs/build/plugins>
- models.dev: <https://models.dev/> · OpenCode Go metadata: <https://opencode.ai/inference/go/v1/models>
- Artificial Analysis: <https://artificialanalysis.ai>
