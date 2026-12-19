# TokenWise recovery and troubleshooting

See [README.md](../README.md) for installation and usage, [architecture.md](architecture.md) for the module map and policy details, and [examples/README.md](../examples/README.md) for offline examples.


## Check setup

1. In a [supported OpenChamber version](../README.md#requirements), enable the agent usage tool: **OpenChamber Settings → General → Usage limits (the agent usage tool)**. Sign in to at least one supported subscription and disable paid overage, extra usage, and credits.
2. Run `npx @cdemi/tokenwise install` as the user running OpenChamber. In a regular terminal select the IDs yourself, for example `--providers openai` for ChatGPT. Keep the same `TOKENWISE_CONFIG` path if you use one; rerunning `install` refreshes the plugin copy.
3. Restart the managed OpenCode instance (2.5.1 or 2.6.x). Run `npx @cdemi/tokenwise doctor` for local checks. Exit 3 means the checks passed but this shell has no tool connection. A disabled or broken connection instead reports not ready (exit 2).
4. Send `tokenwise: Explain the project layout` in OpenChamber. On a block, inspect `npx @cdemi/tokenwise explain <sessionID>`. The plugin can verify quota only in the managed runtime.

## Help skill and pre-dispatch blocks

- Ask an ordinary OpenChamber session “Why did TokenWise choose Flash?” for on-demand `tokenwise-routing` guidance. Loading the skill does not turn routing on. A prompt blocked before dispatch cannot invoke the skill itself; use an ordinary session or run `doctor --json` and `explain <sessionID> --pretty` in the terminal.
- A `doctor` bundle check verifies the installed asset, not the live skill list. A legacy registration has no skill; reinstall with `npx @cdemi/tokenwise@latest install` and reload the managed instance to refresh a legacy, missing, or invalid bundle.
- If the bundle verifies but the skill is missing, check that OpenChamber supplied the managed connection and that the running instance has reloaded. A failed quota read alone does not hide it. Check skill permissions and whether a user or project skill with the same ID or name takes precedence.
- `tokenwise uninstall` and a reload remove the bundled skill with the plugin. Independent skills, config, and state are preserved.

## Before you change anything

- Keep OpenChamber's built-in limit failover (fallback model/account switching) off so it does not compete with TokenWise's guarded retry. Do not use OpenChamber Auto routing for TokenWise sessions.
- The repository tests and examples use no credentials and make no real model requests. Provider billing settings and live production inference remain user-managed.

## If quota is exhausted

1. Check the provider and model windows in OpenChamber, including remaining percentage and reset time.
2. TokenWise fails closed on failed, stale (over 5 minutes), unknown, or exhausted quota and never falls back to history or payment. Refresh the usage source before retrying.
3. If another confirmed subscription provider has fresh quota above its reserve floor (routine/child 20%, complex 15%, lead/final review 5%), a new TokenWise prompt can route there. A confirmed HTTP refusal on the first retry can trigger one guarded cross-provider switch only when the primary dispatch was not accepted and the route was not pinned. WebSocket sends, Claude Agent SDK calls, accepted responses, overrides, and pinned routes are never replayed.
4. If no eligible route exists, TokenWise blocks with curated reasons and `retryAt` (earliest reset) when known. Wait for the reset, refresh usage, and verify the window before resuming.
5. Never enable pay-as-you-go, overage, extra usage, credits, or a paid fallback, even if an error suggests it or all subscriptions are exhausted. Stop and ask the user if no subscription route can proceed.

## Quota watches (alert only, no switching)

- Use OpenChamber `watch.start` with `mode: "quota"`, `providerId`, and `window` from `usage.read`, plus `remainingPercent` and/or `reset: true`. `minutes` defaults to 5 (1–1440).
- A quota watch sends an alert notice only; it does not switch models, edit config, or resume work.
- Use `watch.list` / `watch.read` / `watch.stop` to manage it. The watch needs an active session; usage must be readable and the window must report the requested limit/reset or it fails with an error.
- Detection is edge-triggered: a threshold alert fires when the reading crosses from above to at or below `remainingPercent`; a reset fires when a later sample reaches the previous reset time and reports a new future reset.

## Wait and reset limits

- `wait.start` timer: 1–1440 whole minutes; one wake ends the wait. Call again only if something is still pending.
- `wait.start` script: runs model-free every 1–1440 whole minutes for 1–168 whole hours (default 24), with 30 seconds and 32 KiB per run; it ends on wake, expiry, or uncaught error. It does not switch models or resume sessions.
- Neither wait type switches models. Resets may fall beyond the maximum wait; re-arm after waking. Do not use sleep loops or duplicate waits for the same condition.
- A wait or watch wake is a notification, not permission to replay a turn or change configuration.

## Safe manual resume without duplicating side effects

1. **Inspect first.** Check session status, recent messages, running background jobs/waits, terminal/project output, and linked changes. Do not send another prompt while the session is busy, pending admission, or waiting on a switch.
2. **Assume partial side effects.** An interrupted or failed turn may already have edited files, run commands, pushed commits, or changed remote state. Check git status/diff, outputs, and external state before retrying.
3. **Continue, don't replay.** Use a short continuation prompt stating what completed, what remains, and which checks are needed. Avoid re-running non-idempotent actions from the original prompt.
4. **Respect the route.** Confirm a fresh eligible subscription route before resuming. If the model picker or approved route changed, submit a new TokenWise prompt rather than bypassing gates. Pinned routes are never auto-replayed onto another model.
5. **Recover state safely.** If the CLI or plugin reports `TokenWiseStateError` (`TOKENWISE_STATE_REPAIR`) or a private-directory/config-permission error, fix user-only permissions or remove/repair the named corrupt JSON file in the indicated state bucket, then submit a fresh prompt.
6. **Avoid duplicate waits.** If a background job, subagent, wait, or workflow will wake the session, do not start another watcher for the same condition. Use a quota watch only for quota threshold/reset alerts.
7. **Escalate when blocked.** If all confirmed subscriptions are exhausted, usage is unreadable or unknown, or resuming risks duplicating side effects, stop and report the blocked state and needed decision instead of guessing.

## Common blocks and fixes

| Symptom | What it means and what to do |
| --- | --- |
| `TokenWise needs OpenChamber` / disabled usage tool | Confirm the agent usage tool is enabled in OpenChamber Settings → General → Usage limits (the agent usage tool) and restart the managed instance. The connection comes from OpenChamber; do not copy it into a terminal or config. |
| `Confirm subscription provider IDs in policy.subscriptions before routing.` | The user config has no confirmed subscriptions or uses an unsupported ID. Set `policy.subscriptions` to only user-confirmed IDs from `openai`, `claude-agent`, and `opencode-go`. |
| `No user-confirmed subscription for this catalog provider.` / paid route | The selected model's provider is not a confirmed subscription or the catalog marks it paid. Do not enable paid fallback; choose an eligible confirmed provider. |
| `quota is exhausted` / `below the ... reserve` / `missing, invalid, or past its reset` | Wait for `retryAt`/the reset, refresh usage, and verify the window. A new prompt can then route. |
| `Claude reports that extra usage is enabled; disable it before routing.` | Disable extra usage in the Claude/OpenChamber account settings, refresh usage, and retry. |
| `OpenCode Go subscription allows only deepseek-v4.1-flash.` | OpenCode Go routes only that model. Use it or another confirmed provider. |
| `Required image input support is not confirmed` / tools / reasoning / context / variant | The catalog or requested variant does not satisfy the request. Remove the override/exclude or choose a capable model; overrides never bypass capability checks. |
| `Observed route cooldown is active until ...` | A confirmed provider limit is cooling the provider down for all sessions. Wait for the cooldown/reset; do not bypass it. Transient timeouts/5xx faults do not create a provider-wide cooldown. |
| `the routed prompt was not admitted by OpenCode` / `there is no current approved route` | OpenCode validates attachments and skills after the prompt hook. Fix the request and submit a new TokenWise prompt. A prompt-less wake can restore only the exact persisted approval that the session still selects after a fresh check, and restored routes never fail over. |
| `another prompt is being admitted for this session` | Wait for the previous prompt to finish or cancel it before submitting another. |
| `the session model or agent changed` / `OpenCode did not retain the approved model selection` | Submit the prompt again in the TokenWise session. A manual picker change becomes a pin; use `tokenwise: auto -- <prompt>` to clear it. |
| `TokenWise state requires a private, user-owned directory` | State defaults to `$XDG_STATE_HOME/tokenwise` (or `~/.local/state/tokenwise`). Make the directory and its subfolders private (`chmod 700`) and user-owned, or point `stateDir` at a private directory. |
| `TokenWise saved ... state needs repair` (`TOKENWISE_STATE_REPAIR`) | Saved observations or quota history contain a corrupt/unreadable JSON file. Remove or repair the named invalid file in the indicated state bucket, then retry. A corrupt newer explanation does not hide an older valid explanation. |
| Plugin registration path conflict at `.../opencode/plugins/tokenwise` | `install`/`uninstall` refuses to replace a directory it does not own or one with unexpected entries. Move or remove that directory yourself, then rerun. |

## Configuration and integration checks

- **CLI dry run:** the CLI never calls a model, runs a shell, or starts a daemon. For `route`, exit `0` means a route was selected, `2` means blocked (JSON on stdout, with `retryAt` when known), and `1` means invalid input/config or a runtime error (sanitized JSON on stderr). Use `tokenwise explain <sessionID>` to inspect the latest saved sanitized decision.

## Known limits and verification gaps

- Live production inference and provider billing settings are not touched or verified by the repository. TokenWise requires overage/extra-usage/credits to be off in user accounts, but it cannot verify or change all account settings.
- The installed OpenCode/OpenChamber e2e checks cover routing with loopback mocks and installed quota adapters. Persisted-approval restore for prompt-less wakes and command-subtask child gating are covered by unit tests only.
- Failover is limited to one guarded retry on an unaccepted, unpinned primary HTTP dispatch after an observed refusal (`429`, `503`, `529`, or Go access `403`). In practice ChatGPT uses WebSocket and Claude uses the Agent SDK, so neither switches; accepted, pinned, overridden, WebSocket, and SDK calls are never replayed. An observed refusal must match the failed dispatch status; transport, timeout, or stream errors alone do not establish refusal. Only confirmed limits create a provider-wide cooldown; other failures are recorded as observations.
- OpenChamber's quota watches only alert, and waits do not switch models or resume work. Their limits are listed above.

## References

- [README and installation](../README.md)
- [Architecture and platform decisions](architecture.md)
- OpenChamber: <https://github.com/openchamber/openchamber>
- OpenCode: <https://github.com/anomalyco/opencode> and <https://opencode.ai/docs/>
- models.dev: <https://models.dev/> · OpenCode Go metadata: <https://opencode.ai/inference/go/v1/models> · Artificial Analysis: <https://artificialanalysis.ai>
