# OpenChamber lead-agent bridge

The CLI is a dry-run router: it never dispatches a prompt, invokes a model, runs
a shell, or starts a daemon. An OpenChamber lead agent can pass the JSON
envelopes returned by its `models.search` and `usage.read` tools directly to
`tokenwise route`.

## Tool shapes the bridge accepts

`models.search` returns a full envelope (`schemaVersion`, `ok`, `action`,
`data`). See `models-search.json` for a complete synthetic example; its shape is:

```json
{
  "schemaVersion": 1,
  "ok": true,
  "action": "models.search",
  "data": {
    "models": [
      {
        "id": "opencode-go/deepseek-v4.1-flash",
        "name": "DeepSeek V4.1 Flash 1214",
        "provider": "OpenCode Go",
        "variants": ["low", "high", "max"],
        "cost": [{ "input": 0.15, "output": 0.6, "cache": { "read": 0.003, "write": 0 } }],
        "status": "active"
      }
    ],
    "total": 1,
    "next": null
  }
}
```

The CLI accepts this successful envelope (and also a bare `{ "models": [...] }`
result or a `data.models` array). It rejects failed envelopes with
`ok: false` as an input error. For each entry the bridge only adapts identity:
the display `provider` and qualified `id` become the catalog `provider` and
unqualified `id`. Everything else — including the `cost` array, `variants`,
`status`, `paid`, `disabled`, `enabled`, `subscriptionIncluded`, and
`available` flags — is passed through to `normalizeCatalog`, so catalog
guardrails and pricing rules are applied in one place. Conflicting provider,
qualified `id`, or `modelID` fields (for example `opencode-go/...` paired with
`provider: "OpenAI"`, `providerID: "openai"`, or a different `modelID`) are
rejected rather than silently resolved.

`usage.read` returns its own envelope. Timestamps are epoch milliseconds and
must describe a fresh reading (generated at read time, no older than 5 minutes
and before the earliest reset). The field shape is:

```text
{
  "schemaVersion": 1,
  "ok": true,
  "action": "usage.read",
  "data": {
    "providers": [
      {
        "providerId": "codex" | "claude" | "opencode-go",
        "providerName": "...",
        "ok": true,
        "configured": true,
        "fetchedAt": <epoch-ms now>,
        "usage": {
          "windows": {
            "<window-name>": {
              "usedPercent": <0..100>,
              "remainingPercent": <0..100>,
              "windowSeconds": <positive number, or null for OpenCode Go>,
              "resetAt": <epoch-ms in the future>
            }
          }
        }
      }
    ]
  }
}
```

The CLI validates and passes the successful `usage.read` envelope through to the
router, which supports this envelope (and its unwrapped `{ "providers": [...] }`
shape). Failed `usage.read` envelopes with `ok: false` are rejected. Provider
IDs in the snapshot are `codex`, `claude`, and `opencode-go`. Windows need
`remainingPercent` and a future `resetAt`; `windowSeconds` may be `null` for
OpenCode Go windows (as real `usage.read` reports them), while numeric
`windowSeconds` must be positive. Stale or failed readings fail closed and
cause a blocked result. Scoped Claude quota windows use display names and are
matched conservatively against catalog model names and aliases; ambiguous
scopes block.

Print a complete fresh synthetic `usage.read` envelope:

```bash
node examples/make-request.mjs usage
```

`make-request.mjs` uses the current clock for `fetchedAt` and every `resetAt`,
and sets synthetic remaining quotas. It does not read user config, contact
OpenChamber, or contain credentials. Regenerate it rather than reusing old
snapshot output.

## Combined route request

Put the tool envelopes under `modelsSearch` and `usageRead` alongside the
routing fields:

```json
{
  "prompt": "Rename the helper functions in this file and summarize the change.",
  "sessionID": "ses_example",
  "task": { "complexity": "routine", "role": "lead" },
  "override": "openai/gpt-5-mini#low",
  "exclude": ["claude-agent/claude-sonnet-demo"],
  "modelsSearch": { "schemaVersion": 1, "ok": true, "action": "models.search", "data": { "models": [], "total": 0, "next": null } },
  "usageRead": { "schemaVersion": 1, "ok": true, "action": "usage.read", "data": { "providers": [] } }
}
```

The empty arrays above are placeholders for shape only. Generate a complete
fresh request instead of reusing stored snapshots:

```bash
node examples/make-request.mjs bridge > /tmp/tokenwise-bridge-request.json
node bin/tokenwise.js route --demo < /tmp/tokenwise-bridge-request.json
```

`--demo` ignores user config and the request's `usageRead` timestamps, and uses
synthetic models and time-relative quotas in a temporary private state
directory. To route against the generated fresh snapshot with your own
confirmed subscriptions, use your private config (no `--demo`):

```bash
node examples/make-request.mjs bridge | node bin/tokenwise.js route --config /path/to/tokenwise-config.json
```

The checked-in `tokenwise.config.json` has `"subscriptions": []` and therefore
blocks routing until the user explicitly confirms providers. `make-request.mjs
route` emits the same synthetic request with a normalized `models` array
instead of `modelsSearch`.

The CLI reads only the documented fields. Do not include credentials, API keys,
cookies, auth headers, or account labels in the JSON; none are needed because
this is a dry run. `prompt`, `models`/`modelsSearch`, `task`, `override`,
`exclude`, `sessionID`, and `usageRead`/`usage`/`snapshot` are the supported
inputs. `override` may be `"provider/id"`, `"provider/id#variant"`, or an object
`{ "providerID": "...", "id": "...", "variant": "..." }`.

## Results and exit codes

- `status: "route"` exits `0`; the selected model and reasons are printed as JSON
  on stdout.
- `status: "blocked"` exits `2`; the blocked JSON stays on stdout and includes
  `retryAt` (epoch milliseconds) when the router reports one.
- Invalid input, bad config, or a runtime failure exits `1`; a sanitized JSON
  error is printed to stderr and no raw secrets are echoed.

`--pretty` pretty-prints stdout JSON. `--config <path>` reads an options JSON
file; `--state-dir <dir>` overrides the private state directory. Never add a
provider to `policy.subscriptions` without explicit user confirmation.

## Offline demo

```bash
printf '{"prompt":"Summarize the release notes"}\n' | node bin/tokenwise.js route --demo --pretty
```

Demo mode ignores user config, builds synthetic models and time-relative
synthetic quotas only for the demonstration, marks the result `"demo": true`,
uses a temporary private state directory, and deletes it afterwards. It does
not persist into real state or dispatch anything. `--demo` cannot be combined
with `--config` or `--state-dir`.

## Explicit outcome feedback and explanation

Outcome observations are only recorded when explicitly supplied; the CLI does
not infer quality or send anything to a model:

```bash
state=$(mktemp -d)
chmod 700 "$state"
node bin/tokenwise.js feedback --state-dir "$state" < examples/feedback.json
node bin/tokenwise.js explain ses_example --state-dir "$state"
rm -rf "$state"
```

Required fields are `providerID`, `id`, and a boolean `ok`. Optional fields are
`variant`, `at`, `latencyMs`, `quality` (0..1), `cooldownUntil`, and `kind`.
`observe` is an alias for `feedback`. `examples/feedback.json` omits `at` so
the CLI records the current time.

The `explain` command above prints the latest saved explanation for that session
(`null` if none). Use the same config and state directory as the plugin to see
its saved decisions. State defaults to `$XDG_STATE_HOME/tokenwise` (or
`~/.local/state/tokenwise`) and must be private (`0700`) and user-owned.
