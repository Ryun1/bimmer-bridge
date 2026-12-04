# Native becomes the default backend

Date: 2026-12-04. Status: approved (Ryan). Size: a small change.

## Intent

The spec ([native engine design](2026-11-22-native-engine-design.md), "MCP server") says the
default backend is `vm` until M2 passes, then `native`. M2 passed (trip D, 2026-12-04). The
VM stayed the default only because, on 2026-11-23, the native frame gate refused reads the VM
allowed. That reason has gone: since 0.10 the VM runs `XGate32.dll`, and the native gate
(`kline/src/gate.zig`) is built from the same rule (`gate/src/rule.zig`) and the same list
(`policy/telegrams.json`), so both refuse exactly the same telegrams. Native is as safe as the
VM, so it becomes the default.

## Goals, non-goals, anti-goals

- Goal: with no `EDIABAS_BACKEND` and no `backend` in `config.local.json`, the server uses
  `native`. `vm` stays selectable either way.
- Non-goals: widening the telegram rule (the 0x30 "report current state" reads are separate
  work, for both backends); removing the VM backend (M4); changing the job engine.
- Anti-goal: an unknown backend value silently picking one. It stays a `config_error`.

## Approaches

- **Flip the default in code and docs (chosen).**
- Docs only, code default left on `vm`: not what was asked.
- Remove the VM backend now: M4's job, after the Zig engine runs jobs.

## The change

- `mac-mcp/src/config.ts`: default `backend` is `native`.
- Tests: the default-backend test expects `native`; tests that assume the VM without saying so
  set `vm`.
- Docs: `tools.md`, `architecture.md`, `safety.md`, `development.md`, the
  `config.local.example.json` comment, M2 results section 5 (the reason is corrected), the
  spec's MCP server line (done), and the bimmer-bridge skill's health-check step.
- Claude Desktop's MCP config is the owner's: not edited. After this branch reaches main, a
  Desktop session switches to native unless its config sets `EDIABAS_BACKEND=vm`.

## Calls made while building (Claude)

- A set `EDIABAS_AGENT_URL` with no backend named still means `vm`. That variable names an agent
  (the replay agent, a dev shell); defaulting it to native would open the cable on the Mac and
  write the owner's data store from a dev setup.
- The VM install steps (`README.md` quick start, `docs/install.md`) now set `"backend": "vm"`,
  since they set up the VM.
