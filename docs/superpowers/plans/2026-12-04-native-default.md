# Native Default Backend Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** With no backend configured, the Mac server uses the native engine; `vm` stays selectable.

**Architecture:** One default in `mac-mcp/src/config.ts` changes from `"vm"` to `"native"`; tests that
relied on the old default name `vm`; docs and the bimmer-bridge skill say native is the default.

**Tech Stack:** TypeScript on Node 24, vitest (`mac-mcp/`); Markdown docs.

**Spec:** [docs/superpowers/specs/2026-12-04-native-default-design.md](../specs/2026-12-04-native-default-design.md)

## Global Constraints

- Valid values stay exactly `vm` and `native`; any other value stays a `config_error` with the existing message.
- Precedence unchanged: `EDIABAS_BACKEND`, then `config.local.json` `backend`, then the default.
- No change to the telegram rule, `policy/telegrams.json`, the gate, the VM backend or either engine.

## Review Focus

- `config.local.json` with `"backend": "vm"` and no env: must still give `vm` (test in Task 1).
- `EDIABAS_BACKEND=vm` overriding a `config.local.json` `"backend": "native"`: must give `vm` (test in Task 1).
- `EDIABAS_AGENT_URL` set with no backend (the replay agent / dev shell): now native, so the history
  store is used; a test that expected no store without naming `vm` must name `vm` (Task 1, step 4).
- An unknown value still reports `config_error` (existing test, unchanged).

---

### Task 1: Default backend is native

**Files:**
- Modify: `mac-mcp/src/config.ts` (the `backendText` default and the `backend` field's doc comment)
- Test: `mac-mcp/test/config.test.ts`, plus any test file whose run fails because it assumed `vm`

- [ ] **Step 1: Change the test** `"backend defaults to vm"` → `"backend defaults to native"`, asserting
  `loadConfig({}, "/h").config.backend` is `"native"`. Add `"EDIABAS_BACKEND=vm selects vm"` (backend `vm`,
  no warnings) and `"EDIABAS_BACKEND=vm wins over config.local.json native"` using the file-backed
  `loadConfig(env, home, path)` form already used near line 231.
- [ ] **Step 2: Run** `cd mac-mcp && npx vitest run test/config.test.ts` — expected: the default test FAILS.
- [ ] **Step 3: Implement**: `envBackend ?? local.backend ?? "native"`; doc comment "the native engine (default) or the VM agent".
- [ ] **Step 4: Run the whole suite** `cd mac-mcp && npm test`. Every test that fails only because it
  assumed the VM by default gets `EDIABAS_BACKEND: "vm"` (or `backend: "vm"`) added; no assertion changes.
- [ ] **Step 5: Run** `npm test` and `npm run build` — expected: all pass, build clean.
- [ ] **Step 6: Commit** "MCP server: native is the default backend; vm stays selectable".

### Task 2: Docs and skill say native is the default

**Files:** `docs/tools.md` (Backends), `docs/architecture.md` (~line 320), `docs/safety.md` (Native engine
intro), `docs/development.md` ("Trying the native backend" → setting up the default, plus how to choose
`vm`), `config.local.example.json` (`_comment`), `docs/native/m2-results.md` (section 5),
`docs/superpowers/specs/2026-11-22-native-engine-design.md` (MCP server line), `skills/bimmer-bridge/SKILL.md`
("Native backend" paragraph: native is the default; the VM backend is `EDIABAS_BACKEND=vm`).

- [ ] **Step 1: Edit** each file. M2 section 5's VM-default paragraph is replaced by: both backends enforce
  one telegram rule and list (VM `XGate32.dll` since 0.10, native `kline/src/gate.zig`), so the 2026-11-23
  reason is gone; native is the default from 2026-12-04 (this branch).
- [ ] **Step 2: Check** `git grep -n -i "vm (the default)\|stays the default\|defaults to vm"` — expected: only history files.
- [ ] **Step 3: Commit** "Docs: native is the default backend".
