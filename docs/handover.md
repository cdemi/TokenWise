# TokenWise recovery and troubleshooting

See [README.md](../README.md) for installation and usage, [architecture.md](architecture.md) for the module map and policy details, and [examples/README.md](../examples/README.md) for offline examples.

TokenWise is a routing plugin and setup CLI. `install` writes its private user config and copies its plugin runtime into OpenCode's user plugin directory; it does not modify `opencode.json`, OpenChamber settings, provider accounts, or billing settings, and it cannot verify every provider-side billing option. The npm package will be `@cdemi/tokenwise` once released (not yet published); the checkout uses `node bin/tokenwise.js`, while an installed CLI uses `tokenwise`. The CLI command, agent, and plugin ID remain `tokenwise`.

## Before you change anything

- Disable pay-as-you-go, overage, extra usage, credits, and paid fallbacks in your provider and OpenChamber account settings. TokenWise fails closed without them being enabled, but some providers do not expose every billing setting to the plugin. An OpenChamber Claude `extra_usage` window blocks that provider; Codex spend-control and credit windows never qualify.
- Keep OpenChamber's built-in limit failover (fallback model/account switching) off so it does not compete with TokenWise's guarded retry. Do not use OpenChamber Auto routing for TokenWise sessions.
- Keep only one of `TOKENWISE_COOKIE` and `TOKENWISE_CLIENT_TOKEN` in the server environment, and never put credentials in TokenWise config JSON or CLI request JSON.
- The repository tests and examples use no credentials and make no real model requests. Provider billing settings and live production inference remain user-managed.

## Check a local setup

From the repository root (Node.js 22+, OpenCode 2.5.1 on `PATH` for the e2e check):

```bash
npm test
printf '{"prompt":"Summarize the release notes"}\n' | node bin/tokenwise.js route --demo --pretty
node bin/tokenwise.js doctor
node e2e/setup.js
node e2e/opencode.js
```

`route --demo` uses synthetic time-relative models and quotas in a temporary private state directory, reads no user config, and dispatches nothing. `node e2e/setup.js` is the isolated setup acceptance harness for install, doctor, uninstall, managed setup, and registration. `node e2e/opencode.js` starts isolated OpenCode servers with loopback mock providers; if OpenChamber 2.10.2 is installed (`openchamber` on `PATH` or `OPENCHAMBER_WEB_ROOT`), it also checks the installed quota routes and `usage.read` adapter with fabricated data. Once published (not yet available), the npm package is `@cdemi/tokenwise`, with `npx @cdemi/tokenwise install` or `npm i -g @cdemi/tokenwise` and `tokenwise install` as equivalent paths.

## If quota is exhausted

1. Identify the exhausted provider/window with native `usage.read` (requires the OpenChamber agent usage tool setting) or loopback `GET /api/quota/providers` then `GET /api/quota/:providerId` (environment auth if required). A fresh `usage.read` JSON snapshot is also accepted.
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
| `Confirm subscription provider IDs in policy.subscriptions before routing.` | The user config has no confirmed subscriptions or uses an unsupported ID. Set `policy.subscriptions` to only user-confirmed IDs from `openai`, `claude-agent`, and `opencode-go`. |
| `No user-confirmed subscription for this catalog provider.` / paid route | The selected model's provider is not a confirmed subscription or the catalog marks it paid. Do not enable paid fallback; choose an eligible confirmed provider. |
| `The latest subscription usage read failed` / `Subscription usage is stale` / `Subscription quota windows are unknown` | Refresh the usage source and check loopback auth or snapshot freshness. Failed, stale, future, or unknown readings block routing rather than falling back to history. |
| `quota is exhausted` / `below the ... reserve` / `missing, invalid, or past its reset` | Wait for `retryAt`/the reset, refresh usage, and verify the window. A new prompt can then route. |
| `Claude reports that extra usage is enabled; disable it before routing.` | Disable extra usage in the Claude/OpenChamber account settings, refresh usage, and retry. |
| `OpenCode Go subscription allows only deepseek-v4.1-flash.` | OpenCode Go routes only that model. Use it or another confirmed provider. |
| `Required image input support is not confirmed` / tools / reasoning / context / variant | The catalog or requested variant does not satisfy the request. Remove the override/exclude or choose a capable model; overrides never bypass capability checks. |
| `Observed route cooldown is active until ...` | A confirmed provider limit is cooling the provider down for all sessions. Wait for the cooldown/reset; do not bypass it. Transient timeouts/5xx faults do not create a provider-wide cooldown. |
| Generic OpenCode API error after a prompt hook rejects | OpenCode 2.5.1 returns a generic error for hook rejections. Run `tokenwise explain <sessionID>` or inspect the OpenCode server log for the curated reason and `retryAt` when known. |
| `the routed prompt was not admitted by OpenCode` / `there is no current approved route` | OpenCode validates attachments and skills after the prompt hook. Fix the request and submit a new TokenWise prompt. A prompt-less wake can restore only the exact persisted approval that the session still selects after a fresh check, and restored routes never fail over. |
| `another prompt is being admitted for this session` | Wait for the previous prompt to finish or cancel it before submitting another. |
| `the session model or agent changed` / `OpenCode did not retain the approved model selection` | Submit the prompt again in the TokenWise session. A manual picker change becomes a pin; use `tokenwise: auto -- <prompt>` to clear it. |
| `TokenWise state requires a private, user-owned directory` | State defaults to `$XDG_STATE_HOME/tokenwise` (or `~/.local/state/tokenwise`). Make the directory and its subfolders private (`chmod 700`) and user-owned, or point `stateDir` at a private directory. |
| `TokenWise saved ... state needs repair` (`TOKENWISE_STATE_REPAIR`) | Saved observations or quota history contain a corrupt/unreadable JSON file. Remove or repair the named invalid file in the indicated state bucket, then retry. A corrupt newer explanation does not hide an older valid explanation. |
| `[pending] quota source: managed ... not reachable from this shell` | Managed mode uses OpenChamber's host-injected Agent usage channel. Outside an OpenChamber managed process quota cannot be verified (`install` is pending with exit `0`; `doctor` is pending with exit `3`). Enable OpenChamber's Agent usage tool (`usage.read`) and verify with a `tokenwise:` prompt inside OpenChamber. |
| Plugin registration path conflict at `.../opencode/plugins/tokenwise` | `install`/`uninstall` refuses to replace a directory it does not own or one with unexpected entries. Move or remove that directory yourself, then rerun. |
| Config load error / unsupported option | Use only `stateDir`, `policy`, `baseUrl`, `snapshot`, `snapshotFile`, `quotaSource`, and `enrichment`. `quotaSource` may only be `"managed"` and cannot be combined with `baseUrl`, `snapshot`, or `snapshotFile`. The file must be user-owned, readable by the server process, and not group/world writable (`chmod 600` recommended). |

## Configuration and integration checks

- **Plugin loading and registration:** normal `install` copies a self-contained plugin to `$XDG_CONFIG_HOME/opencode/plugins/tokenwise` (default `~/.config/opencode/plugins/tokenwise`); OpenCode 2.5.1 auto-discovers it without any `opencode.json` edit. Reload OpenCode (`/reload`) or restart the managed OpenChamber instance after install/upgrade/uninstall. If you register manually instead, add the absolute TokenWise repository directory (not a file path) to `plugins` in user/project config, never the regenerated `opencode.managed.json`, and ensure the managed OpenCode process can read it. Do not combine a manual entry with installer registration, or OpenCode may load TokenWise twice. OpenCode watches config and reloads plugins; use `/reload` if needed. Don't restart the background service just for config changes unless it is unhealthy.
- **Managed usage channel:** `quotaSource: "managed"` uses OpenChamber's host-injected loopback `/api/openchamber/agent-tool` endpoint and token with the `openchamber_usage` `usage.read` tool; the token is never printed, stored, or placed in request bodies. Enable the Agent usage tool in OpenChamber settings; without it TokenWise stays blocked. With no explicit quota source, `install` probes and prefers a reachable managed channel while explicit sources win. `install --managed` (optionally with `--providers openai,claude-agent,opencode-go` and `--yes`) writes this mode and cannot be combined with `--base-url` or existing `baseUrl`/snapshot config. From a plain shell quota remains pending until checked inside OpenChamber.
- **Loopback usage:** `baseUrl` must be a bare loopback origin (`http://127.0.0.1:<port>`, `http://localhost:<port>`, or `http://[::1]:<port>`) with no path, query, fragment, or embedded credentials. The configured provider list is re-read on every upstream read; each provider quota uses a 5-second timeout and rejects redirects. Standalone authenticated loopback was not verified; without user auth the endpoint returns 401. Set exactly one of `TOKENWISE_COOKIE` or `TOKENWISE_CLIENT_TOKEN`.
- **Snapshot handoff:** `snapshotFile` must be an absolute path, at most 2 MiB, and is reread on each route; `snapshot` accepts inline JSON. Accepted shapes are the `usage.read` v1 envelope, `{ "providers": [...] }`, or a provider array. Snapshot files are never cached; inline snapshot values are fixed and still expire by freshness and reset rules. All snapshots must be fresh (no older than 5 minutes by default and before their earliest reset). Obtain a fresh snapshot with OpenChamber's agent `usage.read` tool (enable it in settings) or see [examples/openchamber-bridge.md](../examples/openchamber-bridge.md).
- **CLI dry run:** the CLI never calls a model, runs a shell, or starts a daemon. For `route`, exit `0` means a route was selected, `2` means blocked (JSON on stdout, with `retryAt` when known), and `1` means invalid input/config or a runtime error (sanitized JSON on stderr). Use `tokenwise explain <sessionID>` to inspect the latest saved sanitized decision.
- **Setup commands:** `install` exits `0` ready (or managed and pending its first in-OpenChamber check), `2` installed but no usable quota right now, `1` error; `doctor` exits `0` ready, `2` not ready, `3` pending, `1` error; `uninstall` exits `0` on success. `--yes` asserts billing settings are OFF for newly enabled providers and never widens an existing explicit `policy.subscriptions` list without `--providers`.

## Known limits and verification gaps

- Live production inference and provider billing settings are not touched or verified by the repository. TokenWise requires overage/extra-usage/credits to be off in user accounts, but it cannot verify or change all account settings.
- Standalone authenticated loopback usage is not verified; without user auth the endpoint returns 401.
- The installed OpenCode/OpenChamber e2e checks cover routing with loopback mocks and installed quota adapters. Persisted-approval restore for prompt-less wakes and command-subtask child gating are covered by unit tests only.
- Failover is limited to one guarded retry on an unaccepted, unpinned primary HTTP dispatch after an observed refusal (`429`, `503`, `529`, or Go access `403`). In practice ChatGPT uses WebSocket and Claude uses the Agent SDK, so neither switches; accepted, pinned, overridden, WebSocket, and SDK calls are never replayed. An observed refusal must match the failed dispatch status; transport, timeout, or stream errors alone do not establish refusal. Only confirmed limits create a provider-wide cooldown; other failures are recorded as observations.
- OpenChamber's quota watches only alert, and waits do not switch models or resume work. Their limits are listed above.
- Managed OpenChamber quota can only be verified from inside a managed OpenChamber process with the Agent usage tool enabled; plain-shell install/doctor report pending rather than success or not-ready.

## References

- [README and installation](../README.md)
- [Architecture and platform decisions](architecture.md)
- [Examples and OpenChamber bridge](../examples/README.md) / [bridge details](../examples/openchamber-bridge.md)
- OpenChamber: <https://github.com/openchamber/openchamber>
- OpenCode: <https://github.com/anomalyco/opencode> and <https://opencode.ai/docs/>
- models.dev: <https://models.dev/> · OpenCode Go metadata: <https://opencode.ai/inference/go/v1/models> · Artificial Analysis: <https://artificialanalysis.ai>
