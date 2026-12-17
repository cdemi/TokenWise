# TokenWise Architecture

## Purpose and scope

TokenWise is a subscription-aware model router plugin for OpenCode 2.5.1 that also runs under the OpenChamber 2.10.2 managed OpenCode instance. It discovers the active trusted catalog, selects only user-confirmed subscription models with fresh quota and capability fit, switches the session model before dispatch, and enforces the approved route at request time. It fails closed and never falls back to paid, overage, extra-usage, or pay-as-you-go routes.

Repository state is branch `master` at verified implementation commit `e8b292a` (base `c081069` `Initial commit`), no fork. The repository does not install or modify the live OpenCode/OpenChamber configuration; see [handover.md](handover.md) for verified status and the manual recovery playbook.

## Module map

| Module | Responsibility |
| --- | --- |
| `src/plugin.js` | Portable server plugin `{ id: 'tokenwise', setup(ctx) }`; wires lazy config/router loading and the live catalog into hooks. Reloads config on the next admission when config was absent or unconfirmed. |
| `src/catalog.js` | Builds the trusted active catalog from OpenCode `model.list`/`provider.list` and non-secret `integration.list`/`get` metadata; never reads credential values. |
| `src/hooks.js` | Session admission, `switchModel` confirmation, request gates, one-time guarded retry failover, native subagent delegation, observations, title suppression, agent registration, durable session opt-in. |
| `src/router.js` | Combines usage, optional enrichment, persisted history/observations, policy decision, sanitized explanations, 5-second fresh-usage cache. |
| `src/policy.js` | Eligibility, quota freshness/reserves/burn pressure, capability/variant checks, rejection reasons and ranking. |
| `src/scoring.js` | Task inference (including final review) and weighted scoring from quality, reliability, latency, quota, economy, and effort fit. |
| `src/usage.js` | Loopback OpenChamber usage reader (`/api/quota/providers`, `/api/quota/:providerId`) and `usage.read` snapshot normalization. |
| `src/intelligence.js` | Optional models.dev, OpenCode Go official metadata, and Artificial Analysis benchmark enrichment with validated cache. |
| `src/state.js` | Private atomic local state store for decisions, observations, history, and enrichment cache, with bounded reads and fail-closed repair errors. |
| `bin/tokenwise.js` | Dry-run routing, explanation, and explicit feedback CLI. |
| `e2e/opencode.js` | Isolated black-box harness against installed OpenCode 2.5.1 with loopback mock providers. |
| `test/` | Offline unit/CLI/hook/catalog/usage/intelligence tests. |

## Request lifecycle

1. **Activation.** A session is managed when it uses the `tokenwise` agent, starts a prompt with `tokenwise:` (`--`, `auto`, `off`, or `pin provider/model[#variant]` with `--`), or has a persisted active session mode. Ordinary sessions are untouched.
2. **Protected work.** Sessions with OpenChamber `metadata.openchamber` `poolId`, `roundId`, or `kind: 'workflow-agent'` are skipped so teams, rounds, workflows, and owner-managed assignments keep their approved selections.
3. **Admission.** Under a per-session lock, TokenWise rejects busy/pending sessions, re-reads session state, classifies role (`lead` from `metadata.openchamber.lead`, `child` from parent/subagent lineage or operator-child/remote-owner metadata, otherwise `regular`), detects image input, and resolves pin precedence: owner-selected child pin, explicit directive pin, remembered picker pin. A picker change after a TokenWise selection becomes a pin until `tokenwise: auto`.
4. **Route decision.** `router.route()` loads freshness-bound usage, optional enrichment, quota history, and observations, then calls policy. A blocked decision returns curated reasons and the earliest reset (`retryAt`) without touching a provider.
5. **Switch before dispatch.** On `route`, TokenWise calls `session.switchModel`, re-reads the session to confirm the selection stuck, persists `lastModel`, strips the directive while preserving mention offsets, and records an in-memory ticket.
6. **Request gates.** `experimental.model.resolve` verifies the approved route; `model.request` re-checks subscription, capability, and fresh quota before provider dispatch and saves the sanitized explanation. `http.response` and `experimental.ws.receive` mark an accepted primary dispatch. Mid-request blocks say no request was sent and require a new TokenWise prompt.
7. **Guarded retry failover.** For a managed session, the `retry` hook records the failure observation/cooldown and vetoes automatic retry by default. It may switch once to another eligible provider and set `{ retry: true, delay: 0 }` only for a retryable quota/limit/access/unreachable or 429/503/529 failure on an unaccepted primary dispatch, with no pin and no prior switch, on the first retry (attempt 2). Accepted or pinned responses are never replayed.
8. **Observation.** The event stream records step success/failure and latency; titles are suppressed for active sessions; a visible `tokenwise` primary agent cloned from `build` without a fixed model is registered.

## Policy and safety decisions

- **Subscriptions and no paygo:** `policy.subscriptions` is mandatory and limited to user-confirmed `openai`, `claude-agent`, `opencode-go`. Credit/balance/overage/extra-usage/pay-as-you-go windows are ignored and never qualify a route. Paid models and `subscriptionIncluded: false` are rejected. There is no paid fallback; billing overage/extra usage must be disabled by the user in provider/OpenChamber settings, and TokenWise does not verify or change them.
- **Catalog trust:** only active, available, chat/text-capable, non-deprecated allowlisted models are used. Duplicate conflicting catalog entries are rejected. `opencode-go` is restricted to `deepseek-v4.1-flash` (catalog id and backing model id). OpenAI requires an active, healthy OAuth/ChatGPT credential connection; API-key/environment/external connections are rejected. Discovery never reads secret values or mutates providers/models.
- **Quota:** a reading must be configured, `ok: true`, non-future, and no older than 5 minutes by default (`maxUsageAgeMs`). Failed, stale, missing, or unknown quota fails closed; failed current reads never fall back to history. Non-credit quota windows need valid `remainingPercent` and a future `resetAt`; `windowSeconds` may be `null` (Go quota) and then grants no duration bonus. Reserves are floors: routine/child 20%, complex 15%, lead/final review 5%, universal base 5% (all configurable in `policy`).
- **Scoring:** task complexity (`routine`/`standard`/`complex`) and role are inferred from prompt/task hints. Scoring combines benchmark quality, observed success/latency, quota health with 60-minute same-window burn projection, list-price economy (comparison only, never billing), and advertised effort fit. Up to 7 days of history/observations are used; at most 3 alternatives (one per model) are returned. Unknown price uses a conservative positive prior, never zero. Cooldowns are observation-driven and variant-aware.
- **Overrides and pins:** overrides must name an exact catalog provider/model with an optional advertised variant, and still satisfy subscription, fresh quota, and capability checks. Pins persist for the session until `tokenwise: auto`; conflicting child pins fail closed.

## Optional enrichment

Off by default (`enrichment: false`):

- `models.dev` (`https://models.dev/api.json`): list prices for non-Go providers, fallback prices for Go.
- OpenCode Go official model metadata (`https://opencode.ai/inference/go/v1/models`): authoritative Go price and time-scheduled peak multiplier.
- Artificial Analysis free V2 (`https://artificialanalysis.ai/api/v2/language/models/free`): quality/latency/throughput benchmarks when `TOKENWISE_AA_KEY` is present; attributed as `Artificial Analysis (https://artificialanalysis.ai)` in decision reasons. Matching is conservative and rejects ambiguity.

Requests are fixed HTTPS GETs with 5-second timeouts, bounded response bodies, redirect rejection, atomic cache writes, 24-hour freshness, stale-cache fallback up to 7 days, and no model/catalog data sent (only the AA key header). Failures leave the trusted catalog usable.

## Platform integration decisions (evidence)

| Decision | Evidence and consequence |
| --- | --- |
| Do not build on OpenChamber Auto | OpenChamber 2.10.2 routing has four fixed built-ins (`trivial`, `research`, `implement`, `hard`) plus user categories (max 32), a single-choice classifier, per-category model/variant/agent, and a fallback; it has no subscription/quota/capability/observation awareness and cannot target Auto. Source: `@openchamber/web@2.10.2` `build/server/lib/routing/{defaults,store,jev,runtime}.js`. |
| `experimental.model.resolve` is a gate only | OpenCode 2.5.1 `SessionRunnerModel.resolve` resolves same-provider model refs after the hook; a changed provider yields no resolution (`ModelUnavailableError`). Cross-provider changes therefore use `session.switchModel` at admission/retry. Source: bundled OpenCode server `SessionRunnerModel.resolve`. |
| Absolute plugin directory install | OpenCode 2.5.1 `ConfigPluginSource.scan` rejects absolute file targets ("configured plugin path must be a directory") and resolves directory packages via `package.json` name/exports; config key is `plugins` (plural). OpenChamber managed instances pass a regenerated per-instance `opencode.managed.json` via `OPENCODE_CONFIG`, while OpenCode still loads user-level and project config layers (verified by config discovery with `OPENCODE_CONFIG` set). |
| Native subagents vs OpenChamber ownWork/lead | OpenCode's native `subagent` tool prefixes child prompts with `You are a subagent spawned by another session.`; TokenWise's `tool.execute.before` adds a `tokenwise: pin ... --` directive without changing the tool's own model pin. OpenChamber `ownWork` creates nested operator-child sessions (`kind: 'operator-child'`/remote owner) whose owner-selected model pin is preserved; conflicting pins are rejected. OpenChamber `lead` sessions carry `metadata.openchamber.lead`; lead and `ownWork` are mutually exclusive and lead is user-created. |
| Pool/round/workflow protection | TokenWise skips `poolId`, `roundId`, and `workflow-agent` sessions. OpenChamber's own limit failover also refuses switching pool/round sessions. `pool.create` requires explicit user request and `approvedModels`; workflow runs allow at most 8 concurrent agents and 200 per ordinary run; coordinated rounds use an approved `roundPlan` of up to 8 groups of 200 unique job IDs. |
| Usage source and auth | Live reader accepts only bare loopback origins, calls `GET /api/quota/providers` then `GET /api/quota/:providerId`, rejects redirects/paths/embedded credentials, and normalizes failures to `ok: false`. Auth comes only from `TOKENWISE_COOKIE` (full `Cookie` header value, including name=value) or `TOKENWISE_CLIENT_TOKEN` (Bearer, mutually exclusive) in the server environment. Snapshots accept `usage.read` v1 envelopes, `{providers:[...]}`, or provider arrays, reread from file per acquisition. OpenChamber `usage.read` requires its agent usage tool setting. Standalone authenticated loopback was not verified (401 without user auth). |
| Quota watches alert only | OpenChamber `watch.start` `mode: "quota"` polls a provider/window (default 5 min, max 1440), wakes on downward threshold crossing or confirmed reset, and explicitly never switches models. |
| Wait/reset limits | Timer waits: 1–1440 whole minutes, one wake ends the wait. Script waits: every 1–1440 whole minutes for 1–168 whole hours (default 24), model-free, ending on wake/expiry/error. Neither switches models nor resumes work. |

## State, privacy, and configuration

- Config JSON allows only `stateDir`, `policy`, `baseUrl`, `snapshot`, `snapshotFile`, `enrichment`; unknown options fail. Defaults follow XDG (`$XDG_CONFIG_HOME/tokenwise/config.json`, `$XDG_STATE_HOME/tokenwise`). Keep config user-owned; `chmod 600` is recommended (the loader refuses unsafe group/world permission bits).
- State directories are private (`0700`) and user-owned. Records are complete JSON files published via temp file + hard link, with retention caps (decisions 256, observations 512, history 256), bounded concurrent reads, and validation on read. Corrupt/unreadable history or observations fail closed with `TokenWiseStateError` (`TOKENWISE_STATE_REPAIR`) naming the bucket and manual repair step; one corrupt newer explanation does not hide an older valid one.
- Saved session explanations contain only curated reason text, selected catalog model, non-sensitive score factors, and `retryAt`. Credentials are never read from config JSON or written to state; snapshot files are size-capped at 2 MiB.
- Usage cache lasts 5 seconds only for fresh records before their earliest reset; snapshot files bypass the cache.

## Implementation status

The implementation plan is complete for the verification scope recorded in [handover.md](handover.md): policy/catalog/safety constraints, loopback and snapshot usage, state validation/repair, enrichment, hooks/admission/guarded failover, CLI, and offline unit plus loopback-mock end-to-end coverage. Node `npm test` exits successfully; `node e2e/opencode.js` passes against installed OpenCode 2.5.1 with loopback mocks. Standalone authenticated loopback usage and live provider account settings are not verified; no live configuration was changed and the current lead remains unconfigured.

## References

- OpenChamber: <https://github.com/openchamber/openchamber> (installed 2.10.2)
- OpenCode: <https://github.com/anomalyco/opencode> and <https://opencode.ai/docs/> (installed 2.5.1)
- models.dev: <https://models.dev/> · OpenCode Go metadata: <https://opencode.ai/inference/go/v1/models>
- Artificial Analysis: <https://artificialanalysis.ai>
- Local package evidence: `@openchamber/web@2.10.2` `build/server/lib/{routing,quota,watch,openchamber-control,openchamber-sessions,workflows,pools,limit-failover,opencode}` and bundled `build/opencode-server`; `@opencode/cli@2.5.1`.
