# TokenWise examples

All files here are safe synthetic samples. They contain no credentials, no
confirmed subscriptions, and no live model or account data.

- [`tokenwise.config.json`](tokenwise.config.json) — options file with
  `policy.subscriptions: []` (no confirmed subscriptions). Only add a subset of
  `openai`, `claude-agent`, or `opencode-go` after the user explicitly confirms
  it. Copy it to a private, non-group/world-writable location (for example
  `~/.config/tokenwise/config.json`, mode `600`) and pass it with `--config`.
  With the empty list, routing is blocked by design.
- [`models-search.json`](models-search.json) — synthetic full OpenChamber
  `models.search` envelope (`schemaVersion: 1`, `ok: true`, `action`,
  `data.models` with array `cost`).
- [`make-request.mjs`](make-request.mjs) — prints a fresh synthetic JSON request
  to stdout using the current clock for all snapshot and reset timestamps. It
  reads no config, makes no network calls, and includes both `modelsSearch`
  and `usageRead` for replay on the CLI. The plugin always gets live quota
  from OpenChamber Settings → General → Usage limits (the agent usage tool).
- [`feedback.json`](feedback.json) — synthetic explicit outcome feedback payload
  for `tokenwise feedback`; `at` is omitted so the CLI records the current time.

`make-request.mjs` replaces stored usage snapshots so no checked-in example
depends on a stale timestamp. Generated snapshots are fresh when printed and
expire after 5 minutes by design; regenerate them instead of reusing old output.

Quick offline demonstration (time-relative synthetic quotas, temporary private
state, no user config read, no dispatch):

```bash
printf '{"prompt":"Summarize the release notes"}\n' | node bin/tokenwise.js route --demo --pretty
```

Replay a synthetic request with the example config. Its empty subscriptions
list deliberately returns `blocked` (exit 2). To try an eligible route, pass
a private copy with a confirmed subscription. Use temporary state to keep
synthetic readings separate from your history:

```bash
state=$(mktemp -d)
node examples/make-request.mjs | node bin/tokenwise.js route --config examples/tokenwise.config.json --state-dir "$state" --pretty
rm -rf "$state"
```

Record an explicit outcome in a private temporary state directory (no model
call or network access):

```bash
state=$(mktemp -d)
chmod 700 "$state"
node bin/tokenwise.js feedback --config examples/tokenwise.config.json --state-dir "$state" < examples/feedback.json
rm -rf "$state"
```

See [architecture.md](../docs/architecture.md) and [handover.md](../docs/handover.md) for details and recovery guidance.
