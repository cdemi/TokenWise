# TokenWise Handover

See [README.md](../README.md) for installation and user instructions and [architecture.md](architecture.md) for the module map, policy details, and source evidence.

## Verified checkpoint (final commit pending owner)

**Date:** 2026-12-17. Repository base: branch `master` at `c081069` (`Initial commit`), no fork. No commits were made as part of documentation work.

- [x] Offline test suite: `npm test` exits successfully; `TOKENWISE_LIVE=1 npm test` also passes including the public-feed smoke (live endpoint checks are opt-in and skipped by default).
- [x] Real OpenCode 2.5.1 end-to-end: `node e2e/opencode.js` passed all 7/7 checks after review fixes against installed OpenCode with loopback mock providers only, including native child `subagent` tool, quota changes Go→Claude→Go across turns, 429 guarded failover, fail-closed behavior, and no real inference.
- [x] Package dry run: `npm pack --dry-run` succeeds with the intended package files only.
- [x] Quota test: actual redacted OpenChamber `usage.read` output covering all three providers (`codex`, `claude`, `opencode-go`) was verified through the snapshot path; no live inference and no credentials committed. Standalone authenticated loopback was not checked (401 without user auth).
- [x] Plugin installation documented from installed OpenCode 2.5.1 behavior: absolute **directory** path in `plugins` (file paths rejected); directory resolved via `package.json` name/exports. OpenChamber managed instances use a regenerated per-instance `opencode.managed.json` via `OPENCODE_CONFIG`, while user/project config layers remain loaded.
- [x] OpenCode Go quotas with `windowSeconds: null` are accepted (no duration bonus; future reset required). Reserve floors match policy: routine/child 20%, complex 15%, lead/final review 5%, universal base 5%.
- [x] State handling: corrupt history/observations fail closed with `TokenWiseStateError` (`TOKENWISE_STATE_REPAIR`) and a safe repair message; private directory/config permissions are enforced; explanations are validated and redacted.
- [x] Owner pins preserved: picker changes and explicit pins persist until `tokenwise: auto`; OpenChamber `ownWork`/operator-child owner-selected pins are preserved and conflicting pins rejected; pool/round/workflow-agent assignments are skipped.
- [x] Docs updated: README, architecture, and handover include activation/CLI, loopback auth env or snapshot handoff, catalog/usage discovery, enrichment and Artificial Analysis attribution, thresholds/limitations, and the manual recovery playbook. Stale interim notes were removed.
- [x] Final local checkpoint: committed on `master` with no push and no live configuration changes.

**Not verified / boundaries:** live production inference and provider billing settings were not touched or verified. TokenWise requires overage/extra-usage/credits to be off in the user's accounts, but it does not verify or change those settings. No live configuration was changed; the currently running lead remains unconfigured and is not automatically recovered by TokenWise or these docs.

## Locked design decisions

- Baseline is `master` at `c081069`; no fork.
- OpenChamber Auto's fixed categories are insufficient; TokenWise owns subscription-, quota-, capability-, and evidence-aware routing.
- OpenCode `experimental.model.resolve` is same-provider only; cross-provider changes use admission `switchModel` before dispatch, with one guarded retry verified against a local loopback mock.
- Native OpenCode subagents are supported via automatic prompt opt-in and pin injection; OpenChamber `ownWork`/`lead` are recognized separately; owner-managed approvals and pool/round/workflow work are preserved/untouched.
- Quota comes from native OpenChamber loopback endpoints (`/api/quota/providers`, `/api/quota/:providerId`) with environment-only auth (`TOKENWISE_COOKIE` or `TOKENWISE_CLIENT_TOKEN`) or fresh `usage.read` snapshots.
- Only user-confirmed subscriptions route; overage/credit/extra-usage/paygo never qualify and there is no paid fallback; OpenCode Go allows only `deepseek-v4.1-flash`; only the trusted active catalog is eligible; optional models.dev/Go/Artificial Analysis free V2 enrichment plus observations inform ranking.

## Approved development assignment matrix

User-approved assignments for development work on TokenWise. **This is not runtime routing configuration or policy.**

| Work type | First choice | Fallback 1 | Fallback 2 |
| --- | --- | --- | --- |
| Research/docs | Go DeepSeek V4.1 Flash 1214 high | GPT-6.2 Sol low | Claude Haiku 5.5 default |
| Routine/test | Go Flash high | Sol medium | Claude Sonnet 5.5 medium |
| Complex | Sol high | Sonnet high | Go Flash high |
| Review | Sonnet high | Sol high | Go Flash high |
| Architecture/debug | GPT-6.3 Astra high | Claude Opus 5.5 high | Go Flash high |

## Overnight recovery playbook

**Context:** the current lead runs with **no live configuration changes** and remains unconfigured; TokenWise does not automatically recover it. These steps do not edit OpenChamber/OpenCode settings, provider credentials, plugins, routing config, or subscriptions, and never enable overage or pay-as-you-go. Keep OpenChamber's built-in limit failover (fallback model/account switching) off so it does not compete with TokenWise.

### If quota is exhausted

1. Identify the exhausted provider/window with native `usage.read` (requires the OpenChamber agent usage tool setting) or loopback `GET /api/quota/providers` then `GET /api/quota/:providerId` (environment auth if required). A fresh `usage.read` JSON snapshot is also accepted.
2. TokenWise fails closed on failed, stale (over 5 minutes), unknown, or exhausted quota and never falls back to history or payment. Refresh the usage source before retrying.
3. If another confirmed subscription provider has fresh quota above its reserve floor (routine/child 20%, complex 15%, lead/final review 5%), a new TokenWise prompt can route there. A mid-turn quota refusal can trigger one guarded cross-provider switch/retry only when the primary dispatch was not accepted, the route was not pinned, and no switch occurred.
4. If no eligible route exists, TokenWise blocks with curated reasons and `retryAt` (earliest reset). Wait for the reset, refresh usage, and verify the window before resuming.
5. Never enable pay-as-you-go, overage, extra usage, credits, or a paid fallback—even if an error suggests it or all subscriptions are exhausted. Provider billing settings are the user's responsibility; TokenWise neither verifies nor changes them. Stop and ask the user if no subscription route can proceed.

### Quota watches (alert only, no switching)

- Use `watch.start` with `mode: "quota"`, `providerId`, and `window` from `usage.read`, plus `remainingPercent` and/or `reset: true`. `minutes` defaults to 5 (1–1440).
- A quota watch sends an alert notice only; it does not switch models, edit config, or resume work.
- Use `watch.list` / `watch.read` / `watch.stop` to manage. The watch needs an active session; usage must be readable and the window must report the requested limit/reset or it fails with an error.
- Detection is edge-triggered: a threshold alert fires when the reading crosses from above to at or below `remainingPercent`; a reset fires when a later sample reaches the previous reset time and reports a new future reset.

### Wait and reset limitations

- `wait.start` timer: 1–1440 whole minutes, one wake ends the wait; call again only if something is still pending.
- `wait.start` script: runs model-free every 1–1440 whole minutes for 1–168 whole hours (default 24), 30 seconds and 32 KiB per run; ends on wake, expiry, or uncaught error. It does not switch models or resume sessions.
- Resets may fall beyond the maximum wait; re-arm after waking. Do not use sleep loops or duplicate waits for the same condition.
- A wait/watch wake is a notification, not permission to replay a turn or change configuration.

### Safe manual resume without duplicating side effects

1. **Inspect first.** Check session status, recent messages, running background jobs/waits, terminal/project output, and linked changes. Do not send another prompt while the session is busy, pending admission, or waiting on a switch.
2. **Assume partial side effects.** An interrupted or failed turn may already have edited files, run commands, pushed commits, or changed remote state. Check git status/diff, outputs, and external state before retrying.
3. **Continue, don't replay.** Use a short continuation prompt stating what completed, what remains, and which checks are needed. Avoid re-running non-idempotent actions from the original prompt.
4. **Respect the route.** Confirm a fresh eligible subscription route before resuming. If the model picker or approved route changed, submit a new TokenWise prompt rather than bypassing gates. Pinned routes are never auto-replayed onto another model.
5. **Recover state safely.** If the CLI reports `TokenWiseStateError` (`TOKENWISE_STATE_REPAIR`) or a private-directory error, fix user-only permissions or remove/repair the named corrupt JSON file in the indicated state bucket, then submit a fresh prompt.
6. **Avoid duplicate waits.** If a background job, subagent, wait, or workflow will wake the session, do not start another watcher for the same condition. Use a quota watch only for quota threshold/reset alerts.
7. **Escalate when blocked.** If all confirmed subscriptions are exhausted, usage is unreadable/unknown, or resuming risks duplicating side effects, stop and report the blocked state and needed decision instead of guessing.

## References

- [README and installation](../README.md)
- [Architecture and source evidence](architecture.md)
- OpenChamber: <https://github.com/openchamber/openchamber> (installed 2.10.2)
- OpenCode: <https://github.com/anomalyco/opencode> and <https://opencode.ai/docs/> (installed 2.5.1)
- models.dev: <https://models.dev/> · OpenCode Go metadata: <https://opencode.ai/inference/go/v1/models> · Artificial Analysis: <https://artificialanalysis.ai>
