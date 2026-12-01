# Drain-Read Feedback (0.11.0) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the daily drain-test read comparable day to day from the bridge's own output: every fault-detail set, info-memory details, a wake-up view for the KGM history, "new since the last car session" marks, clearer texts, a policy revision line, the Mac kept awake during a car session, and the CAS key-secret jobs refused.

**Architecture:** Almost all of it is the Mac server (`mac-mcp/src`): formatter changes, one new view (`formatHistory.ts`), a small file-backed store of the last car reads (`historyStore.ts`) fed by `runJobBatch`, and a keep-awake helper driven by the car-session clock. The policy file gains a `revision` key (format change → version 6) and two CAS deny entries; both parsers learn the key. Docs and the bimmer-bridge skill follow.

**Tech Stack:** TypeScript + vitest (`mac-mcp/`), C# on .NET 10 (`vm-agent/`, only the policy parser), shared JSON fixtures in `policy/`.

**Spec:** [docs/history/specs/2026-11-30-drain-read-feedback.md](../specs/2026-11-30-drain-read-feedback.md) (items A1–A10, C1–C4, the decisions and the builder-check calls).

## Global Constraints

- Nothing new is sent to the car except `IS_LESEN_DETAIL` per info code (A1). No describe, `_RESULTS` or mileage read is added to any tool to support a label.
- Never run an EDIABAS job, a BMW tool or the cable over SSH or from a test; no `mcp__bimmer-bridge` call is needed for this plan.
- Every field a view does not place still prints (an `other:` line), as `formatBattery.ts` does.
- "New" marks compare with the read from an **earlier car session** (spec, "Previous-read store"); never call a set "first/last occurrence" in tool output.
- Version `0.11.0` in the five places `release.sh` compares (`VERSION`, `vm-agent/Directory.Build.props`, `mac-mcp/package.json`, both version fields of `mac-mcp/package-lock.json`). Policy `version` 6.
- Change `policy.json` and its cases in the same commit; update `docs/api.md` "Job policy" first (docs/development.md).
- Work in the worktree `.worktrees/feedback-1130`, branch `docs/feedback-2026-11-30` (rename to `feat/drain-read-feedback` before the PR).
- Test commands: `npm --prefix mac-mcp test`; `npm --prefix mac-mcp run typecheck`; `npm --prefix mac-mcp run test:dev`; `PATH=/opt/homebrew/opt/dotnet@10/bin:$PATH dotnet test vm-agent/EdiabasAgent.Tests` (the default `dotnet` is 11 and cannot run the suite).

## Review Focus

1. **`D_MOTOR` or `d_0012` instead of `N62_TUE`** (and `D_KGM`-style groups): the history store must key by the resolved SGBD (`result.variant` when present), or a group read compares with nothing → Task 4, `key uses the variant over the requested name`.
2. **The sleep-cycle sequence is all zeros (or repeats)**, as after the fuse pull: several shifts fit; the view must not state one count as fact → Task 6, `a repeating sequence gives the smallest shift and says it may be more`.
3. **The block 3 field names at the car differ from the decoded layout** (`_xx_i` suffixes, `_HEX`): the view must fall back to printing the fields, never drop them → Task 5, `unknown names go to other: and the generic set lines`.
4. **The store file is missing, empty, corrupt or unwritable**: the read still prints (no marks, one line saying the comparison is unavailable) → Task 4, `a corrupt file reads as empty` and `a failed write does not fail the call`.
5. **Two parallel calls write the store at once** (Desktop runs `read_faults` and `ediabas_jobs` in parallel): no lost entry, no torn file → Task 4, `two records to different keys both survive` (write via temp file + rename, read-modify-write synchronously).

---

### Task 1: Fault texts — every detail set, step size, missing texts, unpowered modules (A3, A6, A7)

**Files:**
- Modify: `mac-mcp/src/formatEdiabas.ts` (`detailLines` `:63`, `faultRow` `:73`), `mac-mcp/src/errors.ts:308`
- Test: `mac-mcp/test/formatEdiabas.test.ts`, `mac-mcp/test/format.test.ts` (or wherever `IFH-0009` text is asserted; grep)

**Interfaces:**
- Produces: `faultRow(set: ResultSet, n: number, ecu?: string): string[]` (new optional `ecu` for the two labels below); `KM_STEP_8: ReadonlySet<string>` in `formatEdiabas.ts` = `{"N62_TUE", "KGM_60"}`.

- [ ] **Step 1: Write the failing tests**
  - `detail with three sets prints each`: an outcome with 3 sets (set 1 has `F_ORT_NR` 0x29DD, `F_HFK` 3, `F_UW_KM` 204624, one `F_UW1_*`; sets 2 and 3 only `F_UW_KM` 204632 / 204640 and `F_UW1_*`) → lines contain `set 1 of 3`, `set 2 of 3`, `set 3 of 3` each followed by its own mileage; no line contains `first` or `last`.
  - `single-set detail keeps today's layout`: unchanged output for the existing one-set fixture (no `set 1 of 1`).
  - `8 km label for N62_TUE`: `faultRow(set, 1, "N62_TUE")` contains `logged at (module odometer, 8 km steps):`; with `"PGS_65_2"` it is `logged at (module odometer):`.
  - `missing SGBD text`: `F_ORT_TEXT` `"unbekannter Fehlerort"` with `ecu` `KGM_60` → the row ends `unbekannter Fehlerort (no text in KGM_60.prg)`; case-insensitive match.
  - `IFH-0009 names an unpowered module`: the text contains `the module is unpowered (fuse pulled or supply fault)`.
- [ ] **Step 2:** Run `npm --prefix mac-mcp test -- formatEdiabas format` — Expected: FAIL on those five.
- [ ] **Step 3:** Implement. `detailLines` takes every set from the first fault set onward that carries `F_UW_KM` or an `F_UWi_*` key; with more than one, prefix each block `set i of n:`. Thread `ecu` from `itemSection`/`formatFaultTable` (the `FaultReport.ecu`; use the result's `variant` when present so `D_MOTOR` gets `N62_TUE`). The `IFH-0009` sentence becomes: `…did not answer: the ignition is off, the module is not fitted, asleep or unpowered (fuse pulled or supply fault), or this SGBD does not match the module fitted. …` (keep the rest).
- [ ] **Step 4:** Run `npm --prefix mac-mcp test && npm --prefix mac-mcp run typecheck` — Expected: PASS.
- [ ] **Step 5:** Commit: `git commit -am "Fault details: every environment set, 8 km steps on N62_TUE and KGM_60, 'no text in <SGBD>.prg', IFH-0009 names an unpowered module"`

---

### Task 2: Info-memory details (A1)

**Files:**
- Modify: `mac-mcp/src/faults.ts` (`readFaults` `:59-133`), `mac-mcp/src/formatEdiabas.ts` (`FaultReport`, `formatFaultReport`, `itemSection` for info)
- Modify: `mac-mcp/src/server.ts` (the `ediabas_read_faults` description: details now cover info codes too)
- Test: `mac-mcp/test/tools.test.ts` (the existing `details` tests and stub agent)

**Interfaces:**
- Consumes: `detailLines` (Task 1).
- Produces: `FaultReport.infoDetails?: { code: number; outcome: BatchItem | { error: string } }[]`; `FaultReport.infoNotDetailed?: number[]`.

- [ ] **Step 1: Write the failing tests**
  - `details with info memory runs IS_LESEN_DETAIL per info code`: stub `KGM_60` `FS_LESEN` empty, `IS_LESEN` codes 0x9448, 0x9449 → the second request holds `{ecu:"KGM_60", job:"IS_LESEN_DETAIL", args:"37960"}` and `"37961"`; the output prints a `detail:` block under each info row.
  - `info details count against the same cap after fault details`: 19 fault codes and 3 info codes → 19 `FS_LESEN_DETAIL` + 1 `IS_LESEN_DETAIL` sent; output `Info not detailed (over 20 in one call): 9449, 944A`.
  - `a refused IS_LESEN_DETAIL stops the call before anything is sent`: a policy that denies `IS_LESEN_DETAIL` → `[job_not_allowed]`, zero requests (the probe, as for `FS_LESEN_DETAIL`).
  - `no info details without includeInfoMemory`: only `FS_LESEN_DETAIL` items.
- [ ] **Step 2:** Run `npm --prefix mac-mcp test -- tools` — Expected: FAIL.
- [ ] **Step 3:** Implement: probes add `IS_LESEN_DETAIL` per ECU when `includeInfo`; after the fault items, append info items (codes from `detailCodes(r.info)`) under the same `MAX_DETAILS`; split outcomes back by job; `itemSection` for info gets a `detailFor` like faults; print `Info not detailed …` beside `Not detailed …`.
- [ ] **Step 4:** Run `npm --prefix mac-mcp test && npm --prefix mac-mcp run typecheck` — Expected: PASS.
- [ ] **Step 5:** Commit: `git commit -am "ediabas_read_faults details: IS_LESEN_DETAIL for each info code, under the same cap"`

---

### Task 3: Keep the Mac awake during a car session (A10)

**Files:**
- Create: `mac-mcp/src/keepAwake.ts`
- Modify: `mac-mcp/src/carSession.ts` (expose the start), `mac-mcp/src/server.ts` (`:144`, where `CarSession` is built and `onOk` records)
- Test: create `mac-mcp/test/keepAwake.test.ts`; `mac-mcp/test/carSession.test.ts`

**Interfaces:**
- Produces: `CarSession.startedAt(): number | null` (the current session's start, `null` when none is active). `class KeepAwake { constructor(spawn: (cmd: string, args: string[]) => { kill(): void }, log: (msg: string) => void); touch(): void; stop(): void }`.

- [ ] **Step 1: Write the failing tests**
  - `startedAt is null before a read, the first read's time during the session, and null after the 5 min gap`.
  - `touch spawns caffeinate -i -t 300`; `a second touch kills the first and spawns again`; `stop kills it`; `a spawn that throws logs once and later touches do not throw`.
- [ ] **Step 2:** Run `npm --prefix mac-mcp test -- keepAwake carSession` — Expected: FAIL.
- [ ] **Step 3:** Implement with `/usr/bin/caffeinate -i -t <CAR_SESSION_GAP_MS/1000>` (the assertion lapses by itself when the session does). In `server.ts`, `onOk` for a car read (not `TMODE`/`UTILITY`; reuse `CarSession`'s set) calls `keepAwake.touch()`; process `exit`/`SIGTERM` call `stop()`. The real `spawn` is `child_process.spawn(cmd, args, { stdio: "ignore" })`.
- [ ] **Step 4:** Run `npm --prefix mac-mcp test && npm --prefix mac-mcp run typecheck` — Expected: PASS.
- [ ] **Step 5:** Commit: `git commit -am "Mac server: hold caffeinate -i while a car session is open"`

---

### Task 4: The previous-read store

**Files:**
- Create: `mac-mcp/src/historyStore.ts`
- Modify: `mac-mcp/src/config.ts` (`historyPath`, beside `auditLogPath` `:40`, `:210`), `mac-mcp/src/faults.ts` (`BatchDeps` gains `history?`; `runJobBatch` records), `mac-mcp/src/server.ts` (builds the store, passes `car.startedAt`)
- Test: create `mac-mcp/test/historyStore.test.ts`; `mac-mcp/test/config.test.ts`

**Interfaces:**
- Consumes: `CarSession.startedAt()` (Task 3).
- Produces:
  - `config.historyPath: string` — `EDIABAS_HISTORY_FILE` or `~/Library/Application Support/ediabas-bridge/last-reads.json`.
  - `interface StoredRead { at: string; sets: ResultSet[] }`.
  - `historyKey(r: JobResult, requestedEcu: string): string | null` — `"<SGBD>:<JOB>"` upper-case, SGBD = `r.variant ?? requestedEcu`; `null` unless the pair is one of `KGM_60:STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1/2/3`, `N62_TUE:STATUS_SYSTEMCHECK_PM_INFO_1/2`.
  - `class HistoryStore { constructor(path: string, now?: () => number, log?: (m: string) => void); baseline(key: string, sessionStart: number): StoredRead | undefined; record(key: string, sessionStart: number, sets: ResultSet[]): void }`.
  - `BatchDeps.history?: { store: HistoryStore; sessionStart: () => number | null }`; `runJobBatch` returns per item the `baseline` it used (for Tasks 5–6) and passes it to `formatJobResult(r, ctx)`.
  - `interface ViewContext { previous?: StoredRead; notCompared?: string; batch?: JobResult[] }`; `formatJobResult(r: JobResult, ctx?: ViewContext): string`.

- [ ] **Step 1: Write the failing tests**
  - `baseline is the current read when it came from an earlier session`; `baseline is the previous read when current is from this session` (record twice with the same `sessionStart`, then `baseline` returns the first session's read, not the second).
  - `a new session moves current to previous`.
  - `key uses the variant over the requested name` (`D_MOTOR` with variant `N62_TUE` → `N62_TUE:STATUS_SYSTEMCHECK_PM_INFO_1`); `other jobs have no key`.
  - `runJobBatch does not record or compare a read with results set` → `ctx.notCompared` = `trimmed with results`; `does not record a job status other than OKAY or no sets`; `raw records but formats raw` (no marks).
  - `a corrupt file reads as empty` (and logs once); `a failed write does not fail the call` (unwritable path → the tool text still returns; `log` called).
  - `two records to different keys both survive` (two stores on one path, interleaved `record` calls).
- [ ] **Step 2:** Run `npm --prefix mac-mcp test -- historyStore config tools` — Expected: FAIL.
- [ ] **Step 3:** Implement: JSON `{ "<key>": { previous?: StoredRead & {session:number}, current?: … } }`; every `record` re-reads the file, updates one key, writes `<path>.tmp` then `renameSync`, creating the folder. Read only in `runJobBatch` (not `ediabas_job`, which also goes through it if it shares the path; if `ediabas_job` has its own path, route it through the same helper). `notCompared` text when no baseline: `first read stored; nothing to compare with yet`.
- [ ] **Step 4:** Run `npm --prefix mac-mcp test && npm --prefix mac-mcp run typecheck` — Expected: PASS.
- [ ] **Step 5:** Commit: `git commit -am "Mac server: keep the last car read of the history jobs, compared by car session"`

---

### Task 5: The KGM wake-up view (A2)

**Files:**
- Create: `mac-mcp/src/formatHistory.ts`
- Modify: `mac-mcp/src/formatEdiabas.ts` (`formatJobResult` dispatch beside `isBatteryResult` `:235`)
- Test: create `mac-mcp/test/formatHistory.test.ts`

**Interfaces:**
- Consumes: `ViewContext` (Task 4).
- Produces: `isHistoryResult(r: JobResult): boolean` (KGM block job names, status `OKAY`, at least one `STAT_WECKER_CAN_ID*`, `STAT_VERURSACHER*` or `STAT_ANZAHL_FAHRTEN_WECKER*` key); `formatHistoryResult(r: JobResult, ctx?: ViewContext): string`; `addressNames(batch: JobResult[]): Map<number, string>` (from block 3's `SG_ID`/`SG_NAME` pairs).

Layouts (spec, "What the session and the files established"): records are the numeric suffix of the result names; block 3 can list several `SG_ID`/`SG_NAME` per record (`_xx_i`).

- [ ] **Step 1: Write the failing tests** (fixtures built from the decoded names; Step 0 of the owner's next read can replace them with the raw output)
  - `block 3 prints one row per record`: header `| # | Module(s) | Diag id | CAN id | km (dash, 8 km steps) | Rel. time (s) |`, km through `formatKm`, then `Wake-ups by module: PGS 9, KBM 3, …` sorted by count.
  - `block 3 with two modules for one CAN id names both` (`PGS / CAS`).
  - `block 1 names the address from block 3 in the same batch` (`ctx.batch`) → `0x27 PGS (name from block 3)`; without block 3 → `0x27`.
  - `block 2 prints one row per record` (wake-ups, km, trip counts, rel. time).
  - Every block's footer: `Rel. time: the instrument cluster's seconds counter; the SGBD does not say what it counts from.`
  - `rows not in the previous car read are marked`: `ctx.previous` with records 1–20 shifted → new rows carry `*`, legend `* not in the read of <at>`; with `ctx.notCompared` the legend line is that text.
  - `unknown names go to other: and the generic set lines`: a result with none of the key names is not a history result (`isHistoryResult` false); one with extra names prints them on `other:`.
- [ ] **Step 2:** Run `npm --prefix mac-mcp test -- formatHistory` — Expected: FAIL.
- [ ] **Step 3:** Implement; `runJobBatch` passes `ctx.batch` = the batch's OK results.
- [ ] **Step 4:** Run `npm --prefix mac-mcp test && npm --prefix mac-mcp run typecheck` — Expected: PASS.
- [ ] **Step 5:** Commit: `git commit -am "Wake-up view for KGM_60 history blocks 1-3, with rows new since the last car session"`

---

### Task 6: Battery view against the previous car read (A8 via option 2)

**Files:**
- Modify: `mac-mcp/src/formatBattery.ts` (`formatBatteryResult(r, ctx?)`; the cycles section near `:191`)
- Test: `mac-mcp/test/formatBattery.test.ts`

**Interfaces:**
- Consumes: `ViewContext` (Task 4).
- Produces: `cyclesShift(prev: string[], cur: string[]): { shift: number; ambiguous: boolean } | null` — newest first (`AKTUELL`, `VOR_1_ZYKLUS` … `VOR_31_ZYKLEN`); the smallest `k` in `0..31` with `prev[0..32-k) == cur[k..32)`; `ambiguous` when another `k` also fits; `null` when none fits.

- [ ] **Step 1: Write the failing tests**
  - `two new cycles`: `cur` = `[a,b, ...prev[0..30)]` → `Sleep cycles since the read of <at>: 2 new (newest first: …decoded…)`.
  - `a repeating sequence gives the smallest shift and says it may be more`: all-zero `prev` and `cur` → `0 or more new cycles (the record repeats, so the count cannot be told)`.
  - `no fit`: → `more than 31 new cycles, or the record was reset`.
  - `PM_INFO_2 shows the previous now values beside today's and no mark`: a line `Previous car read (<at>): <the same "now" fields>`; no `new` word in the day history.
- [ ] **Step 2:** Run `npm --prefix mac-mcp test -- formatBattery` — Expected: FAIL.
- [ ] **Step 3:** Implement; `PM_INFO_2`'s "now" fields are those the view already prints under its current-day heading (no `_VOR_n_TAG` suffix).
- [ ] **Step 4:** Run `npm --prefix mac-mcp test && npm --prefix mac-mcp run typecheck` — Expected: PASS.
- [ ] **Step 5:** Commit: `git commit -am "Battery view: sleep cycles new since the last car session; PM_INFO_2 beside the previous read"`

---

### Task 7: Policy version 6 — `revision` and the CAS key-secret jobs (A5, A9)

**Files:**
- Modify: `docs/api.md` "Job policy" (first), `policy/policy.json`, `policy/policy-cases.json`, `policy/policy-parse-cases.json`, `policy/README.md`
- Modify: `vm-agent/EdiabasAgent.Core/JobPolicy.cs` (`TopKeys` `:27`, parse), `mac-mcp/src/policy.ts` (`PolicySchema` `:59`, the parsed type), `mac-mcp/src/format.ts` (`policyLines` `:29`)
- Test: `vm-agent/EdiabasAgent.Tests/JobPolicyTests.cs`, `mac-mcp/test/policy.test.ts`, `mac-mcp/test/format.test.ts`

**Interfaces:**
- Produces: policy key `"revision"`: optional string, 1–300 chars; `Policy.revision: string | null` (Mac).

- [ ] **Step 1: Find the SGBDs and groups.** With `groupsBySgbd` from `dev/sgbd-sweep.ts` over `~/ediabas-ecu/Ecu`, list every `.prg` that has a job named `STATUS_FBD_DATEN` or `STATUS_HS_DATEN` and every group that resolves to one. Expected at least `CAS` and `D_CAS`; record the list in the commit message.
- [ ] **Step 2: Write the failing cases**
  - `policy-cases.json`: for each SGBD and group from step 1 and each of the two jobs, `"allowed": false, "rule": "deny.ecuJob"`; plus `CAS` `STATUS_FBD_FELDSTAERKE` and `CAS` `STATUS_WUP` unchanged (whatever they give today).
  - `policy-parse-cases.json`: a valid text with `"revision": "x"`; invalid: `"revision": 5`, `"revision": ""`, a 301-char revision.
  - `format.test.ts`: the policy line block contains `Policy revision: 2026-11-30 (0.11.0): …`.
- [ ] **Step 3:** Run `npm --prefix mac-mcp test -- policy format` and the agent suite — Expected: FAIL.
- [ ] **Step 4:** Implement: `"version": 6`; `"revision": "2026-11-30 (0.11.0): CAS STATUS_FBD_DATEN and STATUS_HS_DATEN refused (they return key secrets). 2026-11-29 (0.9.1): IDENT_FUNKTIONAL and FS_LESEN_FUNKTIONAL refused on the chassis SGBDs."`; the `ecuJobs` entries; both parsers accept the key; `vm_health` prints `Policy revision: <text>` after the `Job policy:` line, from the Mac's copy (the hashes already prove the agent's is the same), through `clean`.
- [ ] **Step 5:** Run all four test commands — Expected: PASS (fix any test pinning version 5 or the policy hash).
- [ ] **Step 6:** Commit: `git commit -am "Policy v6: revision line in vm_health; CAS STATUS_FBD_DATEN and STATUS_HS_DATEN refused"`

---

### Task 8: Docs, skill, version

**Files:**
- Modify: `skills/bimmer-bridge/SKILL.md`, `skills/bimmer-bridge/references/job-cookbook.md`, `ecu-map.md`, `playbooks/battery-drain.md`, `changelog.md`
- Create: `skills/bimmer-bridge/references/playbooks/remote-locking.md`
- Modify: `docs/tools.md` (read_faults details, the views, the store and its path), `docs/at-the-car.md` (Mac awake, lid open, Claude open), `docs/history/changes.md`, `README.md` (Status, "What changed in 0.11.0"), the five version places

- [ ] **Step 1: SKILL.md** — tools table: details cover info codes; "Reporting": a module the user says is unpowered answers `IFH-0009`, report it and do not ask for a retry; session routine step 4: keep the Mac awake, on power, lid open, and the Claude app open before going to the car; the views mark what is new since the last car session.
- [ ] **Step 2: job-cookbook.md** — `KGM_60` `IS_LESEN`/`IS_LESEN_DETAIL` (texts 9445–944C, no text for 944D/944E/9450, conditions Zeit 1/2), the history block layouts and step sizes; `N62_TUE` detail sets and `FS_LESEN_LANG` (`F_KM_FIRST/NEXT/LAST`, not yet described through the policy; "set 1 is probably the first occurrence" as inferred); `CAS` remote-reception candidates (matched by name, describe at the car before use), `STATUS_WUP` = stored wake-up pattern, the two refused key-secret jobs; `KOMB60` `STATUS_GWSZ_ANZEIGE` as a candidate (describe from the file first; `STATUS_ABSOLUTER_GWSZ` sends `$23`, not what its comment says).
- [ ] **Step 3: ecu-map.md** — `KGM_60` has info memory; `KOMB60` none; `PGS_65_2` silent with F36 out (2026-11-30, expected); `CAS2.C05` is the NCS name, `CAS.PRG` the SGBD.
- [ ] **Step 4: battery-drain.md** — the two-call routine (one `read_faults` with details for the five modules; `KGM_60` info memory in its own `read_faults`; one `ediabas_jobs` with blocks 1 and 3 and the battery jobs), in parallel; the info-memory read and its texts; the clock-reset note attributed to the owner's reference (BMW SI B 62 02 10); the fuse-pull pattern as seen 2026-11-29/30; `PM_INFO_2`'s day history did not shift 29/11 → 30/11.
- [ ] **Step 5: remote-locking.md** — read-only parts only (CAS faults, the candidates from step 2 marked unconfirmed, block 3's CAS wake-ups); link it from SKILL.md's references line. Multimeter steps stay in the owner's `bmw-e61` skill.
- [ ] **Step 6:** Set `0.11.0` in the five places; changelog entries (skill and `changes.md`): deploy Mac server and agent together (policy v6).
- [ ] **Step 7:** Run `./release.sh` (with `PATH=/opt/homebrew/opt/dotnet@10/bin:$PATH`) — Expected: every suite passes, including `dev/test/doc-links.test.ts` and `mac-mcp/test/errorCodesDoc.test.ts`, and it prints `Release 0.11.0`.
- [ ] **Step 8:** Commit: `git commit -am "0.11.0: docs and skill for the drain-read follow-ups"`

---

### After merge (the owner's)

- Deploy as `docs/install.md` "Updating" (after 0.10.0's desk install, plan `2026-11-29-safety-review-fixes.md` task 10), restart Claude Desktop; `vm_health` shows policy version 6 and the revision line.
- At the next read, run the KGM blocks once with `raw: true` added to the batch and send the output back, so the history view's fixtures can be checked against real names (Review Focus 3).
