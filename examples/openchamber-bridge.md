# OpenChamber lead-agent bridge

The CLI is a dry-run router: it never dispatches a prompt, invokes a model, or
runs a shell. An OpenChamber lead agent can pass the JSON envelope returned by
its `models.search` and `usage.read` tools directly to `tokenwise route`.

## Tool shapes the bridge accepts

`models.search` returns a full envelope (`schemaVersion`, `ok`, `action`, `data`):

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

`usage.read` returns its own envelope:

```json
{
  "schemaVersion": 1,
  "ok": true,
  "action": "usage.read",
  "data": {
    "providers": [
      {
        "providerId": "codex",
        "providerName": "Codex",
        "ok": true,
        "configured": true,
        "fetchedAt": 1797546000000,
        "usage": {
          "windows": {
            "5h": { "usedPercent": 25, "remainingPercent": 75, "windowSeconds": 18000, "resetAt": 1797549600000 },
            "weekly": { "usedPercent": 20, "remainingPercent": 80, "windowSeconds": 604800, "resetAt": 1797805200000 }
          }
        }
      },
      {
        "providerId": "opencode-go",
        "providerName": "OpenCode Go",
        "ok": true,
        "configured": true,
        "fetchedAt": 1797546000000,
        "usage": {
          "windows": {
            "5h": { "usedPercent": 45, "remainingPercent": 55, "windowSeconds": null, "resetAt": 1797550800000 }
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
cause a blocked result.

## Combined route request

Put the tool envelopes under `modelsSearch` and `usageRead` alongside the routing
fields, then pipe the combined object to `tokenwise route`:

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

Complete synthetic examples are in `examples/bridge-input.json` and
`examples/route-input.json`. The JSON fixtures use frozen synthetic timestamps
so their shapes stay readable; replace `usageRead` with a fresh `usage.read`
result (or use `--demo`, which constructs time-relative quotas) before expecting
a live route, because stale snapshots fail closed:

```bash
node bin/tokenwise.js route < examples/bridge-input.json
```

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
provider to `policy.subscriptions` without explicit user confirmation. The
sample `examples/tokenwise.config.json` intentionally has `"subscriptions": []`.

## Offline demo

```bash
printf '{"prompt":"Summarize the release notes"}\n' | node bin/tokenwise.js route --demo
```

Demo mode ignores user config, builds synthetic models and time-relative
synthetic quotas only for the demonstration, marks the result `"demo": true`,
uses a temporary private state directory, and deletes it afterwards. It does
not persist into real state or dispatch anything.

## Explicit outcome feedback and explanation

Outcome observations are only recorded when explicitly supplied; the CLI does
not infer quality or send anything to a model:

```bash
node bin/tokenwise.js feedback < examples/feedback.json
```

Required fields are `providerID`, `id`, and a boolean `ok`. Optional fields are
`variant`, `at`, `latencyMs`, `quality` (0..1), `cooldownUntil`, and `kind`.
`observe` is an alias for `feedback`.

Read the latest saved explanation for a session (`null` if none):

```bash
node bin/tokenwise.js explain ses_example
```
