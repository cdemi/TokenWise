# TokenWise examples

All files here are safe synthetic samples. They contain no credentials, no
confirmed subscriptions, and no live model/account data.

- `tokenwise.config.json` — options file with `policy.subscriptions: []` (no
  confirmed subscriptions). Only add a subset of `openai`, `claude-agent`, or
  `opencode-go` after the user explicitly confirms it. Copy it to a private,
  non-group/world-writable location (for example
  `~/.config/tokenwise/config.json`, mode `600`) and pass it with `--config`.
- `models-search.json` — synthetic full OpenChamber `models.search` envelope
  (`schemaVersion: 1`, `ok: true`, `action`, `data.models` with array `cost`).
- `usage-read.json` — synthetic full OpenChamber `usage.read` envelope,
  including OpenCode Go windows with `windowSeconds: null`. Its timestamps are
  frozen for illustration; fresh readings or `--demo` are needed for routing
  because stale snapshots fail closed.
- `route-input.json` — normalized `models` plus prompt, task, override, exclude,
  sessionID and a `usageRead` envelope snapshot.
- `bridge-input.json` — combined `modelsSearch` + `usageRead` envelopes for the
  OpenChamber lead-agent bridge.
- `feedback.json` — explicit outcome feedback payload for `tokenwise feedback`.
- `openchamber-bridge.md` — how the lead agent passes tool JSON to the CLI,
  exit codes, demo mode, and feedback/explain usage.

Quick offline demonstration (time-relative synthetic quotas, temporary state,
no user config read, no dispatch):

```bash
printf '{"prompt":"Summarize the release notes"}\n' | node bin/tokenwise.js route --demo
```
