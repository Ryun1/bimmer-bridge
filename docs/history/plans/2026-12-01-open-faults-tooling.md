# Open-Faults Tooling (0.12.0) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build feedback section C (C1–C10): warnings that name the side to update and a one-step Mac update, offline fault-text lookup and job search, a per-session snapshot with "what changed" and a markdown report, a bounded watch, dual mileage, a battery guard, pin notes and expected-silent modules.

**Architecture:** Almost all of it is the Mac server (`mac-mcp/src`): five new tools (`ediabas_fault_text`, `ediabas_find_jobs`, `ediabas_changes`, `ediabas_session_report`, `ediabas_watch`), a per-session snapshot store fed by the same hook every car read already passes through (`onOk` / `runChunk`), and new `config.local.json` keys read once at start-up. One agent change: the file job list can carry each job's arguments and results (`describe-file?detail=true`), so the job search covers result names. Four phases, each its own branch and PR, each shippable on its own.

**Tech Stack:** TypeScript + vitest + zod (`mac-mcp/`), C# on .NET 10 (`vm-agent/`, Task 6 only), bash (`dev/update-mac.sh`), PowerShell 5.1 (`vm-setup/update.ps1`, one message).

**Spec:** [docs/history/specs/2026-12-01-open-faults-tooling.md](../specs/2026-12-01-open-faults-tooling.md) (facts, decisions per item).

## Global Constraints

- Read-only stays read-only: no tool sends anything to the car except jobs the policy already allows; `ediabas_fault_text`, `ediabas_find_jobs`, `ediabas_changes` and `ediabas_session_report` send nothing to the car (the first two read `.prg` files through `describe-file`; the last two read the Mac's own files).
- Policy first on every `ediabas_*` tool (`policy.require()` / `checkShape` / `check`), then `preflight()` (policy hash + approvals watch), then the request — the pattern in `server.ts`.
- Never run an EDIABAS job, a BMW tool or the cable over SSH or from a test. No `mcp__bimmer-bridge` call is needed for this plan.
- Distances miles first, km in brackets (`formatKm`). Times the user reads print in the Mac's local time (`localTime`); files store ISO 8601.
- Every field a view does not place still prints (`other:` line). No "changed" line claims a cause.
- A server with `EDIABAS_AGENT_URL` set writes no snapshot, session or capture file unless `EDIABAS_DATA_DIR` is set (as `EDIABAS_HISTORY_FILE` works today).
- Do not touch `.worktrees/native-engine` or the `EDIABAS_BACKEND` code on its branch; that branch rebases on this work later.
- Every result stays under `TEXT_BUDGET` (60 000 characters) through `run()`'s `fitText`; add a `NARROW_HINT` for each new tool.
- Every new tool: `READ_ONLY` annotations, a row in `docs/tools.md`, a line in `INSTRUCTIONS` only if Claude must know when to use it (Task 14).
- Version **0.12.0** everywhere `release.sh` checks (Task 14).

## Review Focus

1. **A watch that meets a latch or a BMW tool midway** (`telegram_not_allowed`, `cable_in_use`, `not_run`): it must stop at once, print the rows it has, and name the code; never send again. → Task 13 test `stops at the first error and prints what it had`.
2. **Fault codes typed loosely** (`"0xA3A0"`, `"a3a0"`, `"A3A0 "`, `"XYZ"`): the first three are the same code; a bad one is reported on its own line and the rest of the lookup still runs. → Task 5 test `accepts 0x, any case and spaces; reports a bad code alone`.
3. **A drain read split by a >5-min pause** (two car sessions on one day): `ediabas_changes` must not compare the two halves. → Task 11 test `compares with the newest session that started at least 6 h earlier`.
4. **A `FORTTEXTE` table over 500 rows, or with `ORT` written in decimal**: codes still found. → Task 5 tests `falls back to a filtered read when the table is truncated` and `matches ORT numerically (0x2DED, 11757)`.
5. **A mistyped new key in `config.local.json`** (string offset, negative volts, unknown ECU shape): a start-up warning naming the key, that key ignored, the server still starts and every other key works. → Task 1 test `bad values warn and are ignored, others load`.

---

## Phase 1 — Mac only (branch `feat/desk-tools`)

### Task 1: New `config.local.json` keys and the data directory

**Files:**
- Modify: `mac-mcp/src/config.ts` (`LOCAL_KEYS`, `LocalConfig`, `Config`, `loadConfig`)
- Modify: `config.local.example.json` (one example of each key, with `_comment` lines)
- Test: `mac-mcp/test/config.test.ts`

**Interfaces:**
- Produces (on `Config`):
  - `dataDir: string | undefined` — `~/Library/Application Support/ediabas-bridge`; `EDIABAS_DATA_DIR` overrides; `undefined` when `EDIABAS_AGENT_URL` is set and `EDIABAS_DATA_DIR` is not.
  - `capturesDir: string | undefined` — `config.local.json` `capturesDir` (absolute or `~/…`), else `<dataDir>/captures`; `undefined` when `dataDir` is.
  - `odometerOffsets: Record<string, { km: number; note?: string }>` — keys upper-cased SGBD names; `km` an integer, may be negative, |km| ≤ 1 000 000.
  - `battery: { warnBelowVolts?: number; ignitionOnAmps?: number }` — volts 10–14, amps 0.1–100.
  - `expectedSilent: { ecu: string; reason: string }[]` — at most 20; `ecu` upper-cased, `reason` 1–120 characters.
  - `pinNotes: Record<string, string>` — key `ECU:JOB` upper-cased, value 1–120 characters, at most 50.
  - `historyPath` is unchanged.

- [ ] **Step 1: Write the failing tests** in `config.test.ts`: `loads every new key`, `dataDir follows EDIABAS_DATA_DIR and is undefined for an EDIABAS_AGENT_URL server`, `capturesDir defaults under dataDir and expands ~`, `bad values warn and are ignored, others load` (an `odometerOffsets` entry with `"km": "7718"`, `battery.warnBelowVolts: -1`, an `expectedSilent` entry without `reason`; expect one warning each naming the key, the good entries loaded, `voltageSources` unaffected).
- [ ] **Step 2: Run** `npm --prefix mac-mcp test -- config` — expect FAIL.
- [ ] **Step 3: Implement** one reader per key beside `readVoltageSources`, same warning style (`${path}: <key> … ; it is ignored.`). A bad entry inside a map/array drops that entry only.
- [ ] **Step 4: Run** `npm --prefix mac-mcp test -- config && npm --prefix mac-mcp run typecheck` — expect PASS.
- [ ] **Step 5: Commit** `Config: odometerOffsets, battery, expectedSilent, pinNotes, capturesDir and the data directory`.

### Task 2: Warnings that name the older side; a one-step Mac update (C1)

**Files:**
- Create: `mac-mcp/src/versions.ts`
- Modify: `mac-mcp/src/errors.ts` (`UPDATE_HINT` → `updateHint(side)`; `policyMismatch` takes the side), `mac-mcp/src/format.ts` (version line, both policy warnings), `mac-mcp/src/server.ts` (`preflight`, `vm_health`)
- Create: `dev/update-mac.sh`
- Test: `mac-mcp/test/versions.test.ts`, `mac-mcp/test/format.test.ts` (`formatHealth`), `mac-mcp/test/tools.test.ts`

**Interfaces:**
- Produces:
  - `compareVersions(a: string, b: string): -1 | 0 | 1 | null` (`x.y.z`, null when either does not parse).
  - `type OlderSide = "mac" | "agent" | "unknown"`; `olderSide(o: { macVersion: string; agentVersion: string; macPolicyVersion: number | null; agentPolicyVersion: number | null }): OlderSide` — the policy versions decide when they differ, else the server versions.
  - `updateHint(side: OlderSide): string` in `errors.ts`. Exact copy:
    - `mac`: ``The Mac server is the older side. Quit Claude completely (Cmd+Q) and open it again so it starts the current server; if vm_health still shows the old version, run `dev/update-mac.sh` in the bimmer-bridge repo on the Mac first.``
    - `agent`: the current `UPDATE_HINT` text, prefixed `The agent in the VM is the older side. `
    - `unknown`: `Update whichever side is older: …` followed by both fixes in one sentence each.
  - `diskVersion(readPkg?: () => string): string | null` in `versions.ts` — re-reads `../package.json` at call time.
- `formatHealth` gains the agent's policy version in its comparison (already has it) and one more line when `diskVersion() !== SERVER_VERSION`: `WARNING: this Mac server is running <running>, but the server files on disk are <disk>: quit Claude completely (Cmd+Q) and open it again.`
- `dev/update-mac.sh [--no-pull]`: `git -C <repo> pull --ff-only` (skipped with `--no-pull`; refuses a dirty tree), then in `mac-mcp/`: `npm ci`, `npm run typecheck`, `npm test`, `npm run build`; prints the absolute `dist/index.js` path and "Quit Claude (Cmd+Q) and open it again; Claude Desktop must start `node <that path>` (claude_desktop_config.json, mcpServers.bimmer-bridge)." Never edits any config. `set -euo pipefail`, stops at the first failure.

- [ ] **Step 1: Write failing tests:** `versions.test.ts` — `compareVersions` (`0.9.1` < `0.11.0`, equal, garbage → null); `olderSide` (agent policy 6 vs Mac 5 → `mac`; same policy, Mac 0.12.0 vs agent 0.11.0 → `agent`; unparsable → `unknown`). `format.test.ts` — the A1 health (Mac 0.9.1, agent 0.11.0, policy 5 vs 6, different shas) prints the `mac` hint in all three warnings and never the agent's Update line; the disk-version line appears when `diskVersion` differs. `tools.test.ts` — a `policy_mismatch` refusal from an older Mac carries the `mac` hint.
- [ ] **Step 2: Run** `npm --prefix mac-mcp test -- versions format tools` — expect FAIL.
- [ ] **Step 3: Implement** `versions.ts`, `updateHint`, and thread `olderSide` into `formatHealth`'s three warnings and `policyMismatch` (in `preflight`, from `h.version`, `h.policyVersion`, `policy.version`). `agentOutdated` keeps the `agent` hint. Write `dev/update-mac.sh` (chmod +x).
- [ ] **Step 4: Run** `npm --prefix mac-mcp test && npm --prefix mac-mcp run typecheck && bash -n dev/update-mac.sh && dev/update-mac.sh --no-pull` — expect PASS, and the script ends with the restart line.
- [ ] **Step 5: Commit** `Version warnings name the older side; vm_health sees a stale server process; dev/update-mac.sh`.

### Task 3: Pin notes and what changed in the approvals (C9)

**Files:**
- Modify: `mac-mcp/src/approvalWatch.ts`, `mac-mcp/src/format.ts` (approvals lines), `mac-mcp/src/server.ts` (pass `pinNotes`)
- Modify: `vm-setup/update.ps1` (one `Write-Note` after the config step)
- Test: `mac-mcp/test/approvalWatch.test.ts`, `mac-mcp/test/format.test.ts`

**Interfaces:**
- Consumes: `Config.pinNotes` (Task 1).
- Produces: `ApprovalWatch.observe` keeps returning `string | null`; the notice becomes `[approvals changed] reviewedJobs in the VM changed since <local time of the last seen list>: added <entries or none>; removed <entries or none>; now <n> pinned. Only the owner should change it.` (same caps: `NOTICE_ENTRIES_MAX`, 80 characters each). The first observation still only sets the baseline.
- `formatHealth(..., pinNotes?: Record<string, string>)`: each pinned line `  CAS:STATUS_WUP@f6249b42e439 — <note>` when `pinNotes["CAS:STATUS_WUP"]` exists.
- `update.ps1`: after its config step, `Write-Note ('reviewedJobs kept: ' + <n> + ' entries' + (': ' + list, when any))`.

- [ ] **Step 1: Write failing tests:** `approvalWatch.test.ts` — `names added and removed entries` (baseline `[CAS…, NVE…]`, then `[CAS…]` → `removed NVE_65:STATUS_PAIRING@f62e5f225aaf`, `added none`); `format.test.ts` — `pin lines carry their note`.
- [ ] **Step 2: Run** `npm --prefix mac-mcp test -- approvalWatch format` — expect FAIL.
- [ ] **Step 3: Implement**; update the copy in `docs/tools.md` ("Approvals changed") in the same commit.
- [ ] **Step 4: Run** `npm --prefix mac-mcp test` — PASS; `pwsh -NoProfile -Command "[ScriptBlock]::Create((Get-Content -Raw vm-setup/update.ps1)) | Out-Null"` when `pwsh` exists — no error.
- [ ] **Step 5: Commit** `Approvals: the notice names what was added and removed; pin notes in vm_health; update.ps1 lists the pins it kept`.

### Task 4: Expected-silent modules (C10)

**Files:**
- Modify: `mac-mcp/src/formatEdiabas.ts` (`itemErrorText` call sites in the fault report and job blocks), `mac-mcp/src/faults.ts` (`BatchDeps` gains `expectedSilent`), `mac-mcp/src/server.ts`
- Test: `mac-mcp/test/formatEdiabas.test.ts`, `mac-mcp/test/tools.test.ts`

**Interfaces:**
- Consumes: `Config.expectedSilent` (Task 1).
- Produces: `silentText(ecu: string, err: AgentErrorInfo | null | undefined, silent: { ecu: string; reason: string }[]): string | null` in `formatEdiabas.ts` — non-null only for `ediabas_error` whose text holds `IFH-0009` and whose ECU (case-insensitive) is listed: `not answering, as expected: <reason> (expectedSilent in config.local.json)`. Used in `ediabas_read_faults`, `ediabas_jobs` blocks and `ediabas_job` (a single job: the result is not `isError`, the line is the whole text). Only the `IFH-0009` case changes.

- [ ] **Step 1: Write failing tests:** `PGS_65_2 IFH-0009 prints as expected-silent`, `PGS_65_2 IFH-0006 still prints the cable hint`, `an unlisted ECU's IFH-0009 is unchanged`, and the tools test for `ediabas_read_faults` with `PGS_65_2` and `KGM_60` (KGM's table still prints).
- [ ] **Step 2: Run** `npm --prefix mac-mcp test -- formatEdiabas tools` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm --prefix mac-mcp test` — PASS.
- [ ] **Step 5: Commit** `expectedSilent: an IFH-0009 from a listed module prints as expected, with its reason`.

### Task 5: `ediabas_fault_text` — offline fault and info texts, in batch (C2)

**Files:**
- Create: `mac-mcp/src/faultText.ts`
- Modify: `mac-mcp/src/server.ts` (register the tool, `NARROW_HINT`)
- Test: `mac-mcp/test/faultText.test.ts`, `mac-mcp/test/tools.test.ts`

**Interfaces:**
- Consumes: `client.describeFileTable({ ecu, table, filter? })`, `client.listEcus(filter?)`, `policy.checkShape`.
- Produces:
  - `parseCode(s: string): number | null` — hex with or without `0x`, any case, trimmed, 1–4 hex digits.
  - `ortNumber(cell: string): number | null` — `0x…` hex or plain decimal.
  - `lookupFaultTexts(deps: { client; policy }, lookups: { ecu: string; codes: string[]; info?: boolean }[]): Promise<string>`.
  - Tool `ediabas_fault_text`, input `{ lookups: z.array({ ecu: Name, codes: z.array(z.string().max(12)).min(1).max(50), info: z.boolean().optional() }).min(1).max(20) }`.
- Behaviour: `checkShape` every ECU first (a refusal stops the call, nothing sent), then `preflight`, then per lookup one table read of `FORTTEXTE` (`IORTTEXTE` with `info`), no filter; when `truncated`, one filtered read per missing code (filter = 4 hex digits). Code column: `ORT`; text column: the first other column (`ORTTEXT`). Output per ECU: header `KGM_60.prg, IORTTEXTE (read from the SGBD file in the VM; nothing sent to the car):`, then `  944E  (no text in KGM_60.prg)` / `  9448  MPM AUS CTR_CBR`. `ecu_not_found`, or `sgbd_unreadable` with reason `group_file`: `listEcus(<name>)` → up to 3 `prg` names containing it, each looked up and labelled `candidate for SINE; the car picks the variant`; none → `no .prg file found for SINE`. A per-ECU error prints in its place (`itemErrorText` style); others still print.

- [ ] **Step 1: Write failing tests** (`faultText.test.ts` with a stub client): `accepts 0x, any case and spaces; reports a bad code alone`; `matches ORT numerically (0x2DED, 11757)`; `missing code prints (no text in X.prg)`; `falls back to a filtered read when the table is truncated`; `info reads IORTTEXTE`; `a group or unknown name looks up up to 3 .prg candidates, labelled`; `one ECU's error does not stop the others`. `tools.test.ts`: `ediabas_fault_text refuses a denied ECU before sending anything`.
- [ ] **Step 2: Run** `npm --prefix mac-mcp test -- faultText tools` — FAIL.
- [ ] **Step 3: Implement** `faultText.ts`, register the tool. Description says: from the SGBD file, no cable, codes in hex as the fault tables print them, `info: true` for info memory codes.
- [ ] **Step 4: Run** `npm --prefix mac-mcp test && npm --prefix mac-mcp run typecheck` — PASS.
- [ ] **Step 5: Commit** `ediabas_fault_text: fault and info texts from the SGBD files, several modules in one call`.

Phase 1 ends: open the PR (`feat/desk-tools`), version stays 0.11.0 until Task 14.

---

## Phase 2 — Job search (branch `feat/find-jobs`; agent 0.12.0)

### Task 6: Agent — `describe-file?detail=true` carries arguments and results

**Files:**
- Modify: `vm-agent/EdiabasAgent.Core/EdiabasModels.cs` (`FileDescribeJobEntry` gains `IReadOnlyList<JobParameterInfo>? Arguments = null, IReadOnlyList<JobParameterInfo>? Results = null`), `vm-agent/EdiabasAgent.Core/EdiabasService.cs` (`DescribeListFromFile(..., bool detail = false)`), `vm-agent/EdiabasAgent/EdiabasEndpoints.cs` (`Query(..., "detail")`, parsed as `code` is)
- Modify: `docs/api.md` (describe-file section)
- Test: `vm-agent/EdiabasAgent.Tests/DescribeFromFileTests.cs`

**Interfaces:**
- Produces: with `detail=true` (list only; with `job` or `table` → `bad_request`), each job carries `arguments` and `results` as `/describe-file?job=` gives them (same `JobParameterInfo` mapping); without it both are omitted (null → not serialised, as `code`). An older agent answers `bad_request` for the unknown parameter.

- [ ] **Step 1: Write failing tests:** `detail adds arguments and results to every listed job` (fixture SGBD), `detail with table is bad_request`, `without detail the fields are absent from the JSON`.
- [ ] **Step 2: Run** `dotnet test vm-agent/EdiabasAgent.Tests --filter DescribeFromFile` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `dotnet test vm-agent/EdiabasAgent.Tests` — PASS.
- [ ] **Step 5: Commit** `Agent: describe-file job list with detail=true carries arguments and results`.

### Task 7: `ediabas_find_jobs` — keyword search across SGBDs (C3)

**Files:**
- Create: `mac-mcp/src/findJobs.ts`
- Modify: `mac-mcp/src/agentClient.ts` (`describeFileJobs` takes `detail?: boolean`; schema: `arguments`/`results` optional on list jobs), `mac-mcp/src/server.ts`
- Test: `mac-mcp/test/findJobs.test.ts`, `mac-mcp/test/agentClient.test.ts`, `mac-mcp/test/tools.test.ts`

**Interfaces:**
- Consumes: Task 6's fields; `policy.evaluate`.
- Produces: `findJobs(deps: { client; policy }, ecus: string[], terms: string[], allowedOnly: boolean): Promise<string>`; tool input `{ ecus: z.array(Name).min(1).max(10), terms: z.array(z.string().min(2).max(40)).min(1).max(8), allowedOnly: z.boolean().optional() }`.
- Behaviour: `checkShape` every ECU, `preflight`, one `describeFileJobs({ ecu, detail: true })` per ECU. On `bad_request` from the agent (older than 0.12.0), ask again without `detail` and print `results not searched: the agent in the VM is older than 0.12.0 (run the Update line)`. A job's score = number of terms found (case-insensitive substring) in name, comment, any argument or any result (name or comment). Sort by score, then name; at most 25 jobs per ECU (`… N more; add a term or narrow ecus`). Per job: `  STATUS_FBD_FELDSTAERKE  [3 terms]  allowed (rule …) | needs review | refused (rule …)` using the Mac verdict, then the agent's if it differs; the comment's first line; `args: NAME (type)…`; `matching results: NAME — comment` (at most 6); then once per ECU `ediabas_describe <ECU> job=<JOB> shows what a job sends.` `allowedOnly` drops refused jobs (needs-review stay, marked).

- [ ] **Step 1: Write failing tests:** `ranks by terms matched across name, comment, args and results`; `allowedOnly drops refused jobs and keeps needs-review`; `caps at 25 per ECU with the more line`; `an agent without detail falls back and says results were not searched`; `agentClient sends detail=true`; tools: `refuses a denied ECU before sending`.
- [ ] **Step 2: Run** `npm --prefix mac-mcp test -- findJobs agentClient tools` — FAIL.
- [ ] **Step 3: Implement.** Tool description: terms are matched in the SGBD's own words, mostly German (e.g. `SCHLUESSEL`, `FBD`, `FUNK`, `ANTENNE`, `OEL`, `NIVEAU`, `DEJUST`, `PUMPE`); give several.
- [ ] **Step 4: Run** `npm --prefix mac-mcp test && npm --prefix mac-mcp run typecheck` — PASS.
- [ ] **Step 5: Commit** `ediabas_find_jobs: keyword search over job names, descriptions, arguments and results of several SGBDs`.

---

## Phase 3 — Mileage, battery, snapshots, report (branch `feat/session-snapshots`)

### Task 8: Dual mileage scale (C6)

**Files:**
- Create: `mac-mcp/src/mileage.ts`
- Modify: `mac-mcp/src/formatEdiabas.ts` (fault/detail mileage), `mac-mcp/src/formatBattery.ts` (`PM_INFO_1` mileage history), `mac-mcp/src/formatHistory.ts` (block 2/3 km), `mac-mcp/src/historyStore.ts` (`ViewContext.offsets`), `mac-mcp/src/faults.ts`, `mac-mcp/src/server.ts`
- Test: `mac-mcp/test/mileage.test.ts`, plus one case each in `formatEdiabas.test.ts`, `formatBattery.test.ts`, `formatHistory.test.ts`

**Interfaces:**
- Consumes: `Config.odometerOffsets` (Task 1).
- Produces: `type OdometerOffsets = Record<string, { km: number; note?: string }>`; `mileageText(km: number, ecu: string | undefined, offsets: OdometerOffsets): string` → without an offset, `formatKm(km)` unchanged; with one, `dash 122,355 mi (196,909 km); module 127,151 mi (offset 7,718 km from config.local.json)`. `measuredOffsetLine(batch: JobResult[], offsets): string | null` → when a batch holds `KOMB60 STATUS_GWSZ_ANZEIGE` (`STAT_GWSZ_ANZEIGE_WERT`, km) and `N62_TUE STATUS_SYSTEMCHECK_PM_INFO_1` (`STAT_KM_STAND_AKTUELL`, ×10 km as the battery view reads it): `Measured DME − dash in this read: 7,710 km (configured 7,718 km).` (the configured part only when set). Offsets reach formatters through `ViewContext.offsets` and a new `opts.offsets` on `formatFaultReport`.

- [ ] **Step 1: Write failing tests:** `no offset: unchanged`, `offset: dash first, module second`, `negative offset`, `measured line with and without a configured offset`, and one formatter case per view.
- [ ] **Step 2: Run** `npm --prefix mac-mcp test -- mileage formatEdiabas formatBattery formatHistory` — FAIL.
- [ ] **Step 3: Implement** and thread `offsets` from `buildServer` (`ServerParts.odometerOffsets`).
- [ ] **Step 4: Run** `npm --prefix mac-mcp test` — PASS.
- [ ] **Step 5: Commit** `Mileage on the dash scale first, with the module's own scale beside it (odometerOffsets)`.

### Task 9: Battery guard (C7)

**Files:**
- Create: `mac-mcp/src/batteryGuard.ts`
- Modify: `mac-mcp/src/carSession.ts` (`line()` takes the estimate), `mac-mcp/src/formatEdiabas.ts` (`formatVehicle`), `mac-mcp/src/faults.ts` (`runJobBatch` prepends the warning), `mac-mcp/src/server.ts`
- Test: `mac-mcp/test/batteryGuard.test.ts`, `mac-mcp/test/carSession.test.ts`, `mac-mcp/test/tools.test.ts`

**Interfaces:**
- Consumes: `Config.battery` (Task 1).
- Produces: `VOLT_FIELDS = ["STAT_BORDNETZSPANNUNG_WERT", "STAT_UBATT_IBS_WERT"]`; `lowVoltageWarning(results: JobResult[], warnBelowVolts: number | undefined): string | null` → the lowest such value under the limit: `WARNING: battery 11.94 V (NVE_65 STATUS_BORDNETZSPANNUNG) is below 12.2 V: keep this read short; there is no charger at the car.`; `CarSession.line(amps?: number)` adds `; about 0.8 Ah used at an assumed 15 A with the ignition on (battery.ignitionOnAmps)` (Ah = minutes / 60 × amps, one decimal). The warning goes first in `ediabas_vehicle_status`, `ediabas_job` and `ediabas_jobs` text (after the approvals notice).

- [ ] **Step 1: Write failing tests:** `warns below the limit, names the reading`, `no limit configured: no warning`, `takes the lowest of two readings`, `non-numeric value ignored`, `session line with and without amps`.
- [ ] **Step 2: Run** `npm --prefix mac-mcp test -- batteryGuard carSession tools` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm --prefix mac-mcp test` — PASS.
- [ ] **Step 5: Commit** `Battery guard: a low-voltage warning on reads that carry the battery voltage; an Ah estimate on the session line`.

### Task 10: Snapshot store — every car read of a session saved (C4, part 1)

**Files:**
- Create: `mac-mcp/src/snapshotStore.ts`
- Modify: `mac-mcp/src/faults.ts` (`BatchDeps.onResult`, called in `runChunk` for each OKAY item), `mac-mcp/src/server.ts` (`ediabas_job` calls it too; wire the store from `Config.dataDir`)
- Test: `mac-mcp/test/snapshotStore.test.ts`, `mac-mcp/test/tools.test.ts`

**Interfaces:**
- Produces:
  - `interface SnapshotRead { ecu: string; job: string; args: string; at: string; variant: string | null; sets: ResultSet[] }`
  - `interface SessionSnapshot { start: string; reads: Record<string, SnapshotRead> }` — key `ECU:JOB` or `ECU:JOB:args` (upper case; args trimmed).
  - `class SnapshotStore { constructor(dir: string, now?: () => number, log?: (m: string) => void); record(sessionStart: number, req: { ecu: string; job: string; args?: string }, r: JobResult): boolean; sessions(): { start: string; file: string }[] /* newest first */; load(start: string): SessionSnapshot | null }`
  - Files: `<dataDir>/sessions/<start as YYYY-MM-DDTHH-mm-ssZ>.json`, written as `historyStore` writes (tmp + rename, never overwriting a file it could not read).
- Recorded: job status `OKAY`, a car ECU (`CarSession.isCarEcu`), a car session open, `results` not trimmed. Not recorded: TMODE/UTILITY, trimmed reads, errors. `ediabas_watch` (Task 13) records only its last read.

- [ ] **Step 1: Write failing tests:** `records an OKAY read under its session`, `args make separate keys`, `last read of a key wins`, `trimmed, error and interface reads are not recorded`, `an unreadable file is never overwritten`, `sessions() newest first`, tools: `read_faults with details records FS_LESEN and each FS_LESEN_DETAIL`, `an EDIABAS_AGENT_URL server without EDIABAS_DATA_DIR records nothing`.
- [ ] **Step 2: Run** `npm --prefix mac-mcp test -- snapshotStore tools` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm --prefix mac-mcp test` — PASS.
- [ ] **Step 5: Commit** `Snapshot store: every full car read of a car session saved per session`.

### Task 11: `ediabas_changes` — what changed since the last session (C4, part 2)

**Files:**
- Create: `mac-mcp/src/sessionDiff.ts`
- Modify: `mac-mcp/src/formatHistory.ts` (export `rowKey` and a `parseBlock(r: JobResult)` wrapper), `mac-mcp/src/formatBattery.ts` (export `completedCycleValues`), `mac-mcp/src/server.ts`
- Test: `mac-mcp/test/sessionDiff.test.ts`, `mac-mcp/test/tools.test.ts`

**Interfaces:**
- Consumes: `SnapshotStore.sessions/load` (Task 10), `cyclesShift`, `mileageText` (Task 8).
- Produces: `MIN_SESSION_GAP_MS = 6 * 3_600_000`; `pickPair(sessions, chosen?: string): { cur; prev } | { error: string }` — `cur` the chosen (default newest) session, `prev` the newest that started at least 6 h before it; `diffSessions(cur: SessionSnapshot, prev: SessionSnapshot, offsets): string`; tool `ediabas_changes` input `{ session?: z.string().max(40) }` (a start as `sessions()` lists it).
- Sections, each skipped with `not compared: <SGBD JOB> not read in <which> session` when a side lacks the read:
  1. `Faults` per ECU: `new`, `gone`, `still` (code + text), frequency change when both have the detail.
  2. `Info memory` per ECU: same, plus frequency change per code.
  3. `KGM wake-ups`: rows of block 3 not in the previous read (identity `rowKey`), counted by module; block 1 new records.
  4. `Sleep cycles` (`PM_INFO_1`): `cyclesShift` count, the new values listed.
  5. `Battery`: `STAT_Q_SOC_AKTUELL_WERT` (`PM_INFO_2`) and IBS `STAT_UBATT_IBS_WERT` old → new with the delta.
  6. `Mileage`: dash (`KOMB60 STATUS_GWSZ_ANZEIGE`) old → new and the distance driven, via `mileageText`.
- Header: `Comparing the car session of <local cur start> with <local prev start> (<n> sessions between, less than 6 h apart, not used).` No car traffic; `policy.require()` only (no preflight).

- [ ] **Step 1: Write failing tests:** `compares with the newest session that started at least 6 h earlier`; `faults new, gone, still`; `info frequency change`; `KGM new rows by module`; `sleep cycles new count`; `SOC and IBS delta`; `a read missing on one side says not compared`; `fewer than two usable sessions: says so`.
- [ ] **Step 2: Run** `npm --prefix mac-mcp test -- sessionDiff tools` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm --prefix mac-mcp test` — PASS.
- [ ] **Step 5: Commit** `ediabas_changes: faults, info memory, wake-ups, sleep cycles, battery and mileage against the previous car session`.

### Task 12: `ediabas_session_report` — markdown export (C8)

**Files:**
- Create: `mac-mcp/src/sessionReport.ts`
- Modify: `mac-mcp/src/server.ts`
- Test: `mac-mcp/test/sessionReport.test.ts`, `mac-mcp/test/tools.test.ts`

**Interfaces:**
- Consumes: `SnapshotStore` (Task 10), `pickPair` / `diffSessions` (Task 11), `formatFaultTable`, `formatJobResult`, `Config.capturesDir`.
- Produces: `sessionMarkdown(cur: SessionSnapshot, diff: string | null, offsets): string`; `saveReport(dir: string, start: Date, text: string): string` (returns the path; `bridge-session-YYYY-MM-DD-HHmm.md`, then `-2`, `-3`… never overwriting; creates the folder); tool input `{ session?: string, save?: boolean }`.
- Markdown: `# Bridge session <local start>`, `## Faults` (one `###` per ECU: the fault table in a fenced block, details under it), `## Info memory`, `## Readings` (every other read, its formatted view in a fenced block), `## Changes since <prev>` (Task 11's text, or why there is none). With `save`, the result ends `Saved to <path>.`; without, it returns the markdown only.

- [ ] **Step 1: Write failing tests:** `sections in order, one per ECU`, `save never overwrites (-2 suffix)`, `no capturesDir (dev server): save refuses with invalid_arguments, nothing written`, `no session stored: says so`.
- [ ] **Step 2: Run** `npm --prefix mac-mcp test -- sessionReport tools` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm --prefix mac-mcp test` — PASS.
- [ ] **Step 5: Commit** `ediabas_session_report: a car session as markdown, saved to capturesDir on request`.

---

## Phase 4 — Watch (branch `feat/watch`)

### Task 13: `ediabas_watch` — one status job, bounded (C5)

**Files:**
- Create: `mac-mcp/src/watch.ts`
- Modify: `mac-mcp/src/server.ts` (register; add to `CAR_TOOLS`), `mac-mcp/src/historyStore.ts` (`isHistoryJob`)
- Test: `mac-mcp/test/watch.test.ts`, `mac-mcp/test/tools.test.ts`

**Interfaces:**
- Consumes: `client.runJob`, `policy.check`, `preflight`, `onOk`, `SnapshotStore.record` (last read only), `lowVoltageWarning` (Task 9).
- Produces: `WATCH_MAX_SECONDS = 45`, `WATCH_MAX_RUNS = 45`; `watchJob(deps: { runOnce: () => Promise<JobResult>; sleep: (ms: number) => Promise<void>; now: () => number }, o: { intervalSeconds: number; durationSeconds: number }): Promise<{ lines: string[]; runs: number; stopped: string | null }>`; tool input `{ ecu: Name, job: Name, args?, results?, intervalSeconds: z.number().int().min(1).max(10).optional() /* 2 */, durationSeconds: z.number().int().min(1).max(45).optional() /* 30 */ }`.
- Behaviour: refuse (`invalid_arguments`, nothing sent) a stored-history job (new export `isHistoryJob(ecu: string, job: string): boolean` in `historyStore.ts`, from `HISTORY_JOBS`: the KGM blocks and `PM_INFO_1/2`, which change only between sessions) and `TMODE`/`UTILITY`. `STATUS_IBS_MESSWERTE` is allowed (battery current while modules go to sleep is a use). `policy.check` once, `preflight` once, then runs at `t = 0, interval, 2·interval …` while `t < duration` and runs `< WATCH_MAX_RUNS`; each run waits for the previous answer (no overlap). First run: the whole result (`formatJobResult`). Later runs: only fields whose value changed, `+mm:ss FIELD old → new`; `+mm:ss no change` collapsed into `(n reads without change)`. Any error ends the watch: `Stopped at +mm:ss: [code] …`; earlier lines stay. Footer `Ran <n> times in <s> s.`, then the car-session line (it is a car tool).

- [ ] **Step 1: Write failing tests** (fake clock and `sleep`): `prints the first read whole, then only changes with stamps`; `never exceeds 45 s or 45 runs`; `stops at the first error and prints what it had` (a `telegram_not_allowed` on run 3 → no 4th call); `refuses a history job and TMODE before sending`; `refused by the policy: nothing sent`; tools: `each run extends the car session; only the last read is snapshotted`.
- [ ] **Step 2: Run** `npm --prefix mac-mcp test -- watch tools` — FAIL.
- [ ] **Step 3: Implement.** Description: for watching a status while the user presses a key or a button at the car; at most 45 s; counts toward the ignition-on time; stops at the first error and must not be re-run after a refusal or a latch.
- [ ] **Step 4: Run** `npm --prefix mac-mcp test && npm --prefix mac-mcp run typecheck` — PASS.
- [ ] **Step 5: Commit** `ediabas_watch: one allowed status job every 1-10 s for at most 45 s, changes only`.

---

## Task 14: Docs, skill, version 0.12.0 (last, on the final branch)

**Files:**
- Modify: `docs/tools.md` (a row per new tool; the config keys; changed approvals and health text), `docs/install.md` (`dev/update-mac.sh`, `config.local.json` keys), `docs/at-the-car.md` (battery guard, watch, `ediabas_changes` after the drain read), `docs/api.md` (Task 6 already), `skills/bimmer-bridge/SKILL.md` and `references/` (when to use each new tool; `ediabas_find_jobs` terms in German; never re-pin `NVE_65:STATUS_PAIRING` — the gate latches on `31 FA`), `skills/bimmer-bridge/references/changelog.md`, `mac-mcp/src/server.ts` `INSTRUCTIONS` (one sentence: `ediabas_fault_text` and `ediabas_find_jobs` read files only and work without the car; `ediabas_changes` after a car read)
- Modify: `VERSION`, `vm-agent/Directory.Build.props`, `mac-mcp/package.json`, `mac-mcp/package-lock.json` → `0.12.0`
- Test: `mac-mcp/test/errorCodesDoc.test.ts` (already checks the codes table), `./release.sh --dry-run`

- [ ] **Step 1: Write the docs and skill changes; bump the versions** (`npm --prefix mac-mcp version 0.12.0 --no-git-tag-version`).
- [ ] **Step 2: Run** `./release.sh --no-build` — every suite PASS, versions agree.
- [ ] **Step 3: Commit** `0.12.0: docs and skill for the open-faults tools`.

## After merge (the owner's)

1. `dev/update-mac.sh`, then quit Claude Desktop (Cmd+Q) and reopen; `vm_health` shows Mac 0.12.0 with no version warning. (Today's A1 needs only the restart.)
2. `python3 dev/serve.py`, paste the Update line in the VM (agent 0.12.0, for `ediabas_find_jobs` results); `update.ps1` lists the pins it kept.
3. Add to `config.local.json` as wanted: `odometerOffsets` (`N62_TUE` ≈ 7718 km, and `PGS_65_2` once measured), `battery`, `expectedSilent` (`PGS_65_2` while F36 is out), `pinNotes`, `capturesDir` (the e61 project's `captures/`); restart Claude.
4. At the desk: `ediabas_fault_text` with the 01/12 list (TELE60_2 A3A0/A391, HUD_60 A4F5, HKL_65_2 A2B2, VID_65_2 A38F, LM_AHL E51C, CID_60 A46D, IHKA60 9C7A, ALBV60F A719, CDC_E65 D810, SINE 9D12, KOMB60 A554, KGM_60 944E/9450/944D with `info`), then the C3 searches.
