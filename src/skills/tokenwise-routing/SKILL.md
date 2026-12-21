---
name: tokenwise-routing
description: "Use for TokenWise in OpenChamber: check setup, explain a routed or blocked prompt, diagnose subscription quota or failover, or pin or clear a session or child model and reasoning effort. Skip ordinary coding tasks, generic token counts and unrelated provider errors."
---

# Operate TokenWise in OpenChamber

Load this for questions such as “Why did TokenWise choose Flash?”, “Clear my
TokenWise pin”, or “Why did this TokenWise child stop with quota left?” Skip
“Summarize this file” even in a routed session. Loading this skill does not opt
in to routing, change the request, or authorize delegation.

## Check setup

- Run `tokenwise doctor --json` (or `npx @cdemi/tokenwise doctor --json`) as the
  user running OpenChamber. There is no `status` command. Exit `0` is ready,
  `1` is a command error, `2` is not ready, and `3` means local checks passed
  but this shell could not verify quota. Ready does not verify the live model
  catalog, permissions, per-model limits, or skill visibility.
- Check **OpenChamber Settings → General → Usage limits (the agent usage
  tool)**, subscription sign-in, and whether the managed instance was
  reloaded after installation. Keep OpenChamber Auto and built-in limit
  failover off for routed sessions.
- Ask the user to confirm billing settings and run setup changes. To refresh
  the managed bundle, they can run `npx @cdemi/tokenwise@latest install` then
  reload the managed instance. `tokenwise uninstall` removes the bundle,
  including this skill, while keeping user config, state and independent
  skills. Reload the managed instance after removal.

## Explain a route or block

- Run `tokenwise explain <sessionID> --pretty` for the intended session or
  child. Report the timestamp, routed or blocked status, selected provider,
  model and variant if present, curated reasons, quota versus reserve where
  reported, and the earliest known `retryAt` as a human-readable time.
- A `null` result means there is no saved explanation to inspect. A saved
  decision shows what TokenWise decided at that time; it does not prove that
  inference ran or that quota is still current. Check managed `usage.read`
  for current windows. `tokenwise route --demo` takes JSON on stdin and uses
  synthetic quota; CLI overrides and snapshots cannot authorize live requests.
- A prompt blocked before dispatch cannot invoke an agent. Inspect it from
  an ordinary session or run `doctor` and `explain` from a terminal.

## Route the next prompt

- Start with `tokenwise: <prompt>` or select the `TokenWise` agent. Follow-ups
  stay opted in. The plugin strips the directive before inference.
- Use `tokenwise: pin provider/model[#variant] -- <prompt>` with exact IDs
  from the active model catalog (`models.search`). Omit the variant for
  automatic effort on that model; `#default` locks provider default effort.
  Picker changes after a TokenWise selection become pins.
- Use `tokenwise: auto -- <prompt>` to clear a remembered pin; it cannot
  override an owner-selected child pin. `tokenwise: off -- <prompt>` exits
  routing and its protections. Offer the next prompt; never use `off` to
  evade a block.

## Delegate only when authorized

- In an approved routed parent, send plain prompts through the native
  `subagent` tool. TokenWise adds the directive. Omit the tool's `model` for
  automatic routing unless the selected agent already has its own pin.
- When explicitly requested, set `model` to `provider/model#variant` for a
  specific effort. A tool model without a variant pins the default effort.
  Preserve OpenChamber owner-selected child models and effort; conflicting
  pins block. Leave pool, round and workflow assignments alone.

## Check eligibility before recovery

- Only user-confirmed `openai` (ChatGPT OAuth), `claude-agent` (Claude Code
  connection), and `opencode-go/deepseek-v4.1-flash` subscription routes
  qualify. Use the trusted active catalog. Pins still require capabilities,
  valid provider and applicable model windows, and no active cooldown.
- Quota reads must be successful and no more than five minutes old, with a
  future reset and nonzero remaining quota at or above the reserve. Default
  reserves, in order: lead or final review 5%; otherwise routine or child
  20%; otherwise complex 15%; all other tasks 5%. The universal 5% floor is
  the minimum for every task. Custom policy can change these floors.
- Eligible routes are ranked by task, effort fit, quality, speed, recent
  outcomes, quota headroom and price estimates. Eligibility is checked again
  before dispatch. Billing settings cannot all be verified. The user must
  keep pay-as-you-go, extra usage, overage and credits off.

## Recover without replaying work

- On attempt 2, at most one switch to a different eligible provider can
  follow a confirmed matching HTTP refusal (`429`, `503`, `529`, or Go access
  `403`) of an unaccepted, unpinned primary dispatch. No retry on the same
  provider. No replay of accepted, pinned, overridden, restored, WebSocket,
  Claude Agent SDK or ambiguous transport requests. Only confirmed quota,
  rate or access limits cool the whole provider.
- Report the blocker. Wait for a known reset when needed, refresh quota, and
  check whether the prior turn produced side effects. If an eligible route
  is available, offer a new prompt that continues from the actual state.
  Keep live config and state untouched, keep connection details private,
  and leave billing consent and subscription changes to the user.
