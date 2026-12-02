# Whole-car sweep, fault history, expected modules — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Three read-only Mac tools — `ediabas_sweep`, `ediabas_fault_history`, `ediabas_module_check` — plus the `expectedModules` / `battery.sweepStopBelowVolts` config and a one-off history seed, released as 0.13.0.

**Architecture:** Pure modules (`faTrc.ts`, `sweepState.ts`, `sweep.ts`, `moduleCheck.ts`, `faultHistory.ts`) take their I/O as injected functions and are unit-tested with fakes; `server.ts` wires them to `AgentClient`, `PolicyGuard`, `CarSession`, `SnapshotStore` the way `ediabas_watch` and `ediabas_changes` are wired. No agent, policy or telegram-rule change.

**Tech Stack:** TypeScript (Node, ESM), zod, `@modelcontextprotocol/sdk`, vitest. All commands run in `mac-mcp/`.

**Spec:** `docs/history/specs/2026-12-02-sweep-history-modules.md` (read it first; this plan cites its sections).

## Global Constraints

- Nothing new is sent to the car except `FS_LESEN`, `IS_LESEN`, `FS_LESEN_DETAIL`, `IS_LESEN_DETAIL` (sweep) and `N62_TUE` `STATUS_IBS_MESSWERTE` (voltage gate), each policy-checked by `policy.check`/`checkAll` before sending. Never `FS_LESEN_FUNKTIONAL` / `IDENT_FUNKTIONAL`.
- Every sweep request is a single `client.runJob({ ..., timeoutSeconds: 10 })`; one at a time.
- Sweep budget: `budgetSeconds` 10–40, default 35 (final review: 10–30, default 25, counted from the handler's start); before each request, stop if `elapsed + 10 s > budget`.
- Voltage gate: before the first module, then after every 6 modules; field `STAT_UBATT_IBS_WERT`; stop when `< battery.sweepStopBelowVolts` (10–14).
- Sweep refuses (nothing sent) unless `car.startedAt() !== null` (a car read in the last 5 min).
- Resume window 12 h; list must equal the stored list, else `invalid_arguments` until `restart: true`.
- Final stops: `telegram_not_allowed`, `telegram_check_unavailable`, `ediabas_unavailable`, `cable_in_use`, `ediabas_request_lost`, `job_timeout`. Non-final stops: budget, car session ≥ 10 min, low voltage, voltage read failed. `IFH-0009` → `silent`, continue. Any other error (incl. `not_run`, a refusal) → `error`, continue.
- `expectedModules`: at most 80 names in all, at most 100 option keys (`/^[0-9A-Z]{3}$/` after upper-casing), `note` 1–120 chars; names upper-cased. `config.local.example.json` ships the key empty.
- `fa.trc` path `C:\NCSEXPER\WORK\fa.trc`, read with `client.readLog`; its `modifiedAt` printed with every use.
- Seed file `<dataDir>/fault-history-seed.json`, `version: 1`; invalid → history still prints bridge reads with first line `seed file not used: <path>: <reason>`.
- No `dataDir` (dev server without `EDIABAS_DATA_DIR`) → `ediabas_sweep` is `config_error`, nothing sent; history and check say no sessions are stored.
- `VERSION` and `mac-mcp/package.json` → `0.13.0`.

## Review Focus

1. **A sweep resumed after the agent was restarted following a latch** — expected: the stored sweep is `final`; a plain call starts a new sweep (it never continues a final one). Test in Task 4.
2. **`fa.trc` gone or unreadable between two calls of one sweep** — expected: resume with the stored list and a line saying so, not an "list differs" refusal. Test in Task 4.
3. **A module read through its group name in an older session (`D_MOTOR`, variant `N62_TUE`)** — expected: history counts it as an `N62_TUE` read. Test in Task 6.
4. **A seed row and a bridge read on the same day for the same code** — expected: both rows, seed first, seed marked `hand-kept`; never merged. Test in Task 6.
5. **`expectedSilent` module that is also in the expected list** — expected: never sent by the sweep, shown as `skipped: <reason>`, and in the check under the `expectedSilent` line, not "expected but silent". Tests in Tasks 4 and 5.

---

### Task 1: Config keys `expectedModules` and `battery.sweepStopBelowVolts`

**Files:**
- Modify: `mac-mcp/src/config.ts` (`LOCAL_KEYS`, `LocalConfig`, `Config`, `BatterySettings`, `readBattery`, new `readExpectedModules`, `loadConfig`)
- Modify: `config.local.example.json`, `dev/serve.py` (`LOCAL_KEYS` tuple)
- Test: `mac-mcp/test/config.test.ts`

**Interfaces:**
- Produces: `export interface ExpectedModules { always: string[]; byOption: Record<string, string[]>; note?: string }`; `Config.expectedModules: ExpectedModules | undefined`; `BatterySettings.sweepStopBelowVolts?: number`; constants `EXPECTED_MODULES_MAX_NAMES = 80`, `EXPECTED_MODULES_MAX_OPTIONS = 100`.

- [ ] **Step 1: Failing tests** in `config.test.ts`:
  - `reads expectedModules, upper-casing names and option keys`: `{ always: ["kgm_60"], byOption: { "8sa": ["cdc_e65"] }, note: "E61" }` → `{ always: ["KGM_60"], byOption: { "8SA": ["CDC_E65"] }, note: "E61" }`.
  - `drops a bad option key with a warning`: key `"67"` → warning containing `expectedModules` and `"67"`, other keys kept.
  - `refuses more than 80 names`: 81 names over `always`+`byOption` → whole key ignored, one warning.
  - `reads battery.sweepStopBelowVolts 10–14`: `11.8` kept; `9.5` → warning, dropped.
  - Update the known-keys warning test (line ~166) to include `expectedModules`.
- [ ] **Step 2:** `npx vitest run test/config.test.ts` → FAIL (unknown key `expectedModules`).
- [ ] **Step 3:** Implement `readExpectedModules(path, value, warnings): ExpectedModules | undefined` following `readExpectedSilent`'s style; add `sweepStopBelowVolts` to `readBattery`; add `"expectedModules"` to `LOCAL_KEYS` (after `capturesDir`) and to `dev/serve.py`. In `config.local.example.json` add `"_expectedModules"` (what it is, `always`/`byOption`/`note`, limits, "the owner fills it; option codes as fa.trc writes them") and `"expectedModules": {}`; extend `"_battery"` with `sweepStopBelowVolts (10 to 14): ediabas_sweep stops below this STAT_UBATT_IBS_WERT (N62_TUE STATUS_IBS_MESSWERTE); the sweep refuses to run without it`.
- [ ] **Step 4:** `npx vitest run test/config.test.ts && cd .. && python3 -m unittest dev/test_serve.py` → PASS.
- [ ] **Step 5:** Commit `config: expectedModules and battery.sweepStopBelowVolts`.

### Task 2: `faTrc.ts` — parse the vehicle order, build the expected list

**Files:**
- Create: `mac-mcp/src/faTrc.ts`, `mac-mcp/test/data/fa.trc` (copy of `~/ediabas-ecu/fa.trc`, byte for byte; it has no VIN)
- Test: `mac-mcp/test/faTrc.test.ts`

**Interfaces:**
- Consumes: `ExpectedModules` (Task 1), `AgentClient.readLog`.
- Produces:
  ```ts
  export const FA_TRC_PATH = "C:\\NCSEXPER\\WORK\\fa.trc";
  export interface VehicleOrder { chassis: string; timeCriterion?: string; paint?: string; upholstery?: string; typeKey?: string; options: string[]; eWords: string[]; hWords: string[]; unparsed: string[] }
  export function parseFaTrc(text: string): VehicleOrder;
  export interface ExpectedModule { ecu: string; why: string[] }   // why: "always" and/or "$672"
  export function expectedList(order: VehicleOrder | null, cfg: ExpectedModules | undefined): ExpectedModule[];
  export type FaRead = { order: VehicleOrder; writtenAt: string | null } | { missing: string };
  export async function readVehicleOrder(client: Pick<AgentClient, "readLog">): Promise<FaRead>;
  export function orderLine(r: FaRead, mapped: number): string;
  ```

- [ ] **Step 1: Failing tests:**
  - `parses the owner's fa.trc`: chassis `E61`, timeCriterion `0306`, paint `U6BA`, upholstery `0A43`, typeKey `NH52`, `options.length === 59`, `options[0] === "205"`, options include `"672"`, `"8SA"`, `"991"`; `eWords` `["B090"]`; `unparsed` `[]`.
  - `keeps text it cannot place`: `"E61_#0306$205 junk$672"` → `options` `["205","672"]`, `unparsed` `["junk"]` (a marker's value is the `[0-9A-Z]+` run after it; anything else before the next marker is unparsed, trimmed).
  - `expectedList`: `always ["KGM_60"]`, `byOption { "672": ["CDC_E65"], "999": ["X"] }`, order with `672` → `[{ecu:"KGM_60",why:["always"]},{ecu:"CDC_E65",why:["$672"]}]`; a module in both gets `why ["always","$672"]`, listed once; `order null` → `always` only.
  - `readVehicleOrder` with a fake `readLog` returning `{ text, modifiedAt: "2026-11-29T14:02:00Z", truncated: false, ... }` → `order` and `writtenAt`; a fake throwing a `BridgeError` → `{ missing: "<code>: <message>" }`.
  - `orderLine` → `fa.trc from NCS Expert, written <localTime>: E61, type NH52, 59 option codes (2 mapped).`; missing → `no fa.trc (<reason>): load the car in NCS Expert first, then read again; only "always" modules are expected.`
- [ ] **Step 2:** `npx vitest run test/faTrc.test.ts` → FAIL (module not found).
- [ ] **Step 3:** Implement. Parse: chassis = text before the first `_` (trimmed); then split on the marker characters `# & % * $ - +` keeping the marker; marker → field (`#` timeCriterion, `&` paint, `%` upholstery, `*` typeKey, `$` options, `-` eWords, `+` hWords); text outside a marker's token (`/^[0-9A-Z]+/`) goes to `unparsed`. Upper-case options. `readLog({ path: FA_TRC_PATH, length: 4096 })`. Local time via `localTime` from `formatCommon.ts`.
- [ ] **Step 4:** `npx vitest run test/faTrc.test.ts` → PASS.
- [ ] **Step 5:** Commit `faTrc: parse NCS Expert's fa.trc and build the expected module list`.

### Task 3: `sweepState.ts` — the sweep's file and the resume decision

**Files:**
- Create: `mac-mcp/src/sweepState.ts`
- Test: `mac-mcp/test/sweepState.test.ts`

**Interfaces:**
- Consumes: `ExpectedModule` (Task 2).
- Produces:
  ```ts
  export type Outcome = "read" | "silent" | "error" | "skipped";
  export interface SweepState { startedAt: string; list: ExpectedModule[]; sessions: string[]; done: Record<string, { at: string; outcome: Outcome; code?: string; variant?: string | null; faults?: string[] }>; stopped?: { at: string; reason: string; final: boolean }; previousSilent: string[] }
  export const RESUME_WINDOW_MS = 12 * 3_600_000;
  export class SweepStore { constructor(path: string, log?: (m: string) => void); load(): SweepState | null; save(s: SweepState): boolean }
  export type Decision = { kind: "resume"; state: SweepState; note?: string } | { kind: "new"; state: SweepState } | { kind: "differs"; added: string[]; removed: string[] };
  export function decide(stored: SweepState | null, list: ExpectedModule[] | null, now: number, restart: boolean): Decision;
  ```
  The caller passes `list = null` when `fa.trc` could not be read this call; `decide` then resumes a stored, non-final sweep inside the window with its own list and `note: "fa.trc could not be read; the sweep's own list is used"` (Review Focus 2). With no resumable sweep and `list = null`, the caller builds the list from `always` alone and passes that.

- [ ] **Step 1: Failing tests:**
  - `starts new when nothing is stored` (`previousSilent []`).
  - `resumes within 12 h with the same list` (order of `list` entries compared by `ecu`, case-insensitive, as a set).
  - `starts new after 12 h`, `starts new when final`, `starts new with restart` — each new state carries `previousSilent` = the stored `done` entries with `outcome "silent"`.
  - `reports a different list` → `{ kind: "differs", added: ["X"], removed: ["Y"] }`; with `restart` → `new`.
  - `resumes with the stored list when the list is null` (note as above).
  - `SweepStore` round-trips through a temp dir; a file that is not valid JSON loads as `null`; `save` writes via temp file + `renameSync` (as `snapshotStore.ts`).
- [ ] **Step 2:** `npx vitest run test/sweepState.test.ts` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** → PASS.
- [ ] **Step 5:** Commit `sweepState: sweep file and resume decision`.

### Task 4: `sweep.ts` — one call of the sweep

**Files:**
- Create: `mac-mcp/src/sweep.ts`
- Test: `mac-mcp/test/sweep.test.ts`

**Interfaces:**
- Consumes: `SweepState`, `SweepStore`, `decide` (Task 3); `ExpectedModule` (Task 2); `detailCodes`, `isFaultSet`, `faultCode`, `faultCodeOf`, `MAX_DETAILS` (`formatEdiabas.ts`); `ediabasErrorId` (`errors.ts`); `faultStatus` (`faultStatus.ts`).
- Produces:
  ```ts
  export const SWEEP_JOB_TIMEOUT_SECONDS = 10;
  export const VOLTAGE_EVERY = 6;
  export const SWEEP_SESSION_LIMIT_MS = 10 * 60_000;
  export interface SweepDeps {
    runJob: (req: { ecu: string; job: string; args?: string }) => Promise<JobResult>;   // throws BridgeError; caller adds timeoutSeconds, onOk, onResult
    allowed: (req: { ecu: string; job: string; args?: string }) => string | null;     // null = allowed, else the refusal rule
    now: () => number;
    sessionStartedAt: () => number | null;
    sessionStart: () => string | null;                                                // ISO start of the current car session, recorded in state.sessions
    store: Pick<SweepStore, "save">;
    expectedSilent: readonly { ecu: string; reason: string }[];
    stopBelowVolts: number;
  }
  export interface SweepOptions { details: boolean; includeInfoMemory: boolean; budgetSeconds: number }
  export interface SweepCallResult { state: SweepState; lines: string[]; stop: { reason: string; final: boolean } | null; finished: boolean; reads: JobResult[] }
  export async function sweepCall(deps: SweepDeps, state: SweepState, o: SweepOptions): Promise<SweepCallResult>;
  export function isNoAnswer(e: BridgeError): boolean;     // ediabas_error with IFH-0009 (same test as silentText)
  ```
  Module order: `state.list` order, with `previousSilent` modules moved last (stable). `expectedSilent` modules → `done` `skipped`, line `ECU: skipped: <reason> (expectedSilent in config.local.json)`, nothing sent. A module whose `FS_LESEN` is refused by `allowed` → `error`, line `ECU: [job_not_allowed] … (rule R)`. With `details`, after `FS_LESEN` send `FS_LESEN_DETAIL` per `detailCodes` (cap `MAX_DETAILS` per module), each budget-checked; codes left over → `not detailed (budget)` or `not detailed (more than 20)`. With `includeInfoMemory`, `IS_LESEN` (and `IS_LESEN_DETAIL` with `details`); an `IS_LESEN` `ediabas_error` is not an error for the module (many have none).
  Line formats (spec "Output"): `CAS: 2 faults (0xA0B4 present now, 0xA0C1 stored)`, `CDC_E65: no faults`, `MPM_60: silent (no answer)`, `HUD_60: [code] message`. Closing: `Swept N of M (K left).` then `Stopped: <reason>` + `call ediabas_sweep again.` (non-final budget) / `ignition off; resume another day or after charging.` (session limit, voltage) / `final: the sweep must be restarted (restart: true) once the cause is dealt with.`; battery lines `Battery (STAT_UBATT_IBS_WERT): 12.31 V at <local time>`. When every module is done: `finished: true`, `stopped.final = true`, reason `done`.

- [ ] **Step 1: Failing tests** (fake `runJob` keyed by `ECU:JOB[:args]`, fake clock advanced by each call):
  - `refuses with no car session` → throws `BridgeError` `invalid_arguments` mentioning `ediabas_vehicle_status`; `runJob` never called.
  - `reads the voltage first, then modules, then the voltage after every 6`: 13 modules → call order `N62_TUE:STATUS_IBS_MESSWERTE`, 6 × `FS_LESEN`, voltage, 6 × `FS_LESEN`, voltage, 1 × `FS_LESEN`.
  - `stops below sweepStopBelowVolts, not final` (11.7 < 11.8): no further call; `stop.final === false`; line includes `11.7 V`.
  - `refuses when the first voltage read fails or lacks STAT_UBATT_IBS_WERT`; `stops (not final) when a later one does`.
  - `stops before a request that would cross the budget`: budget 35, each call 9 s → 3 module reads, `Stopped: time budget`.
  - `stops at 10 min of car session` (sessionStartedAt 9 min 55 s ago, next call +10 s).
  - `IFH-0009 marks silent and continues` (error `ediabas_error`, details `{ errorCode: 19, errorText: "IFH-0009: NO RESPONSE FROM CONTROLUNIT" }`).
  - `each final error stops for good` — table test over the six final codes: `stop.final === true`, no further `runJob`.
  - `not_run and other errors mark error and continue`.
  - `skips expectedSilent modules without sending` (Review Focus 5).
  - `moves previousSilent modules last`.
  - `resumes: modules already in done are not sent again` and `records the car session start once in state.sessions`.
  - `saves the state after every module` (count `store.save` calls ≥ modules done).
  - `with details, budget-checks each detail and lists the rest as not detailed (budget)`.
  - `finishes: final, reason done, finished true`.
- [ ] **Step 2:** `npx vitest run test/sweep.test.ts` → FAIL.
- [ ] **Step 3:** Implement `sweepCall` and `isNoAnswer` (factor the IFH-0009 test out of `silentText` in `formatEdiabas.ts` into `isNoAnswerError(err: AgentErrorInfo | null | undefined): boolean` and use it in both).
- [ ] **Step 4:** `npx vitest run test/sweep.test.ts test/formatEdiabas.test.ts` → PASS.
- [ ] **Step 5:** Commit `sweep: one call of the whole-car sweep, with budget, voltage and session stops`.

### Task 5: `moduleCheck.ts` — expected vs answering

**Files:**
- Create: `mac-mcp/src/moduleCheck.ts`
- Test: `mac-mcp/test/moduleCheck.test.ts`

**Interfaces:**
- Consumes: `FaRead`, `ExpectedModule`, `expectedList`, `orderLine` (Task 2); `SweepState` (Task 3); `SessionSnapshot` (`snapshotStore.ts`).
- Produces:
  ```ts
  export interface CheckInput { fa: FaRead; cfg: ExpectedModules | undefined; snapshots: SessionSnapshot[]; sweep: SweepState | null; expectedSilent: readonly { ecu: string; reason: string }[] }
  export function moduleCheck(i: CheckInput): string;
  ```
  Answering = any read in `snapshots` whose `variant` or `ecu` equals the module (upper-case), or `done[ecu].outcome === "read"`; silent = `done[ecu].outcome === "silent"` only. Sections and wording exactly as the spec's `#6` output block; the `(N)` counts; each expected module followed by its `why` in parentheses (`always` or `$672`); "Answering but not expected" lists reads of car modules (exclude `TMODE`, `UTILITY`) not in the list, by variant when known; option codes with no `byOption` entry, space-separated. When `KGM_60` is expected, last line `KGM LIN devices (LCPA) are not checked: their reads are not allowed yet.` Empty `cfg` → first line `expectedModules in config.local.json is empty: fill "always" and "byOption" first.` and only the answering list.

- [ ] **Step 1: Failing tests:** each section with one module (expected+answering via variant; expected+silent from sweep; expected not read; answering not expected; expectedSilent listed only on its own line — Review Focus 5); KGM line present/absent; empty cfg message; fa missing → `orderLine` missing text and `always` only; option codes without entry counted.
- [ ] **Step 2:** → FAIL. **Step 3:** Implement. **Step 4:** `npx vitest run test/moduleCheck.test.ts` → PASS.
- [ ] **Step 5:** Commit `moduleCheck: expected vs answering modules`.

### Task 6: `faultHistory.ts` — seed file and per-code timeline

**Files:**
- Create: `mac-mcp/src/faultHistory.ts`
- Test: `mac-mcp/test/faultHistory.test.ts`

**Interfaces:**
- Consumes: `SessionSnapshot`, `SnapshotRead`; `isFaultSet`, `faultCode`, `faultCodeOf`, `findKey` (`formatEdiabas.ts`); `faultStatus`; `kmKeys`, `localTime`, `valueText` (`formatCommon.ts`); `mileageText`, `OdometerOffsets` (`mileage.ts`).
- Produces:
  ```ts
  export const SEED_FILE = "fault-history-seed.json";
  export interface SeedEntry { ecu: string; code: string; date: string; state?: "present" | "stored" | "absent" | "cleared"; frequency?: number; dashMiles?: number; note?: string }
  export function readSeed(path: string): { entries: SeedEntry[]; source: string } | { error: string } | null;   // null = no file
  export interface HistoryQuery { ecu?: string; code?: string; includeInfoMemory: boolean }
  export function faultHistory(q: HistoryQuery, seed: ReturnType<typeof readSeed>, seedPath: string, sessions: SessionSnapshot[], offsets: OdometerOffsets): string;
  ```
  Codes compared as numbers (`parseInt(code, 16)`; seed `code` is hex without `0x`, 1–6 hex digits). A session counts for an ECU when an `FS_LESEN` read (args `""`) has `variant === ECU`, or `variant` null and `ecu === ECU`. Per row: `YYYY-MM-DD hh:mm | bridge session <local start> | <presence or "not in memory at this read"> | frequency <F_HFK or "—"> | <mileage or "—">`; the detail read `ECU:FS_LESEN_DETAIL:<decimal code>` (any key whose read's variant/ecu matches) supplies frequency and mileage when present (first `kmKeys` field of the matching fault set, through `mileageText(km, ecu, offsets)`). Seed rows: `<date> | hand-kept | <state or "—"> | frequency … | <dashMiles> mi (hand-kept) | <note>`. Rows sorted by date; a seed row sorts before a bridge row on the same date (Review Focus 4). A "not in memory" row right after an in-memory row gets ` (gone since <previous date>; cleared or self-healed — the read does not say which)`. Last line per code: `not read in N sessions (<dates>)` when N > 0. `includeInfoMemory` adds the same over `IS_LESEN`/`IS_LESEN_DETAIL`, headed `info memory`. Neither `ecu` nor `code` → throw `BridgeError("invalid_arguments", …)`.

- [ ] **Step 1: Failing tests:**
  - `readSeed`: valid file; missing file → `null`; bad JSON / `version` ≠ 1 / entry missing `code` / bad `date` / bad `state` → `{ error }` naming the entry index.
  - `timeline for one code across seed and two sessions` with exact rows.
  - `marks gone only when the module was read` (three sessions: in memory, not read, read without it → rows: in memory, then "not in memory … gone since …"; count line `not read in 1 session`).
  - `counts a read through a group name by its variant` (`ecu: "D_MOTOR", variant: "N62_TUE"`, Review Focus 3).
  - `never merges two variants` (`D_MOTOR` answered as `N62_TUE2` in one session → not an `N62_TUE` read).
  - `seed and bridge row on the same day: seed first, both kept` (Review Focus 4).
  - `ecu only lists every code ever seen, newest activity first`.
  - `invalid seed: first line seed file not used, bridge rows still printed`.
  - `mileage through odometerOffsets` (`N62_TUE` offset 7718 km → dash miles text as `mileageText` gives).
- [ ] **Step 2:** → FAIL. **Step 3:** Implement. **Step 4:** `npx vitest run test/faultHistory.test.ts` → PASS.
- [ ] **Step 5:** Commit `faultHistory: per-code timeline from the seed and every car session`.

### Task 7: Register the three tools in `server.ts`

**Files:**
- Modify: `mac-mcp/src/server.ts` (`ServerParts` gains `expectedModules?: ExpectedModules`, `dataDir?: string`; `battery` type gains `sweepStopBelowVolts`; `NARROW_HINT`; `CAR_TOOLS` adds `ediabas_sweep`; `INSTRUCTIONS`; three `registerTool` blocks; the `main` wiring at the end passes `config.expectedModules`, `config.dataDir`)
- Test: `mac-mcp/test/tools.test.ts` (tool list; a `describe` per tool using the existing fake agent)

**Interfaces:**
- Consumes: everything above. Wiring for the sweep's `runJob`: `client.runJob({ ...req, timeoutSeconds: SWEEP_JOB_TIMEOUT_SECONDS })` then `onOk(req.ecu)` and `onResult(req, r)` (so every read lands in the snapshot and extends the car session); `allowed` from `policy.evaluate`; `sessionStart` from `car.startedAt()` as ISO without ms (as `snapshotStore` names files); `SweepStore` at `join(dataDir, "sweep.json")`.
- Tool schemas:
  - `ediabas_sweep`: `details?: boolean`, `includeInfoMemory?: boolean`, `restart?: boolean`, `budgetSeconds?: int 10–40`. Description (≤ 6 sentences): reads each expected module's fault memory one at a time, never the whole-car job; run `ediabas_vehicle_status` first; stops at the time budget, 10 min of car session, low battery (`STAT_UBATT_IBS_WERT` below `battery.sweepStopBelowVolts`) or any latch/refusal of the cable; call again to continue; a final stop needs `restart: true` after the cause is dealt with; full tables in `ediabas_session_report`. Order in the handler: `dataDir`/`sweepStopBelowVolts`/non-empty list checks (`config_error`, nothing sent) → `readVehicleOrder` → `decide` (`differs` → `invalid_arguments` listing added/removed, "call with restart: true to start over") → `preflight()` → `sweepCall` → `store.save` → if `finished`, append `moduleCheck(...)` over the snapshots of `state.sessions`. A low-voltage warning via `lowVoltageWarning(reads, warnBelowVolts)` goes first, as in `ediabas_watch`.
  - `ediabas_fault_history`: `ecu?: Name`, `code?: string /^(0x)?[0-9A-Fa-f]{1,6}$/`, `includeInfoMemory?: boolean`. No car traffic, no preflight.
  - `ediabas_module_check`: `session?: string` (as `ediabas_changes`). Reads `fa.trc` (agent, `/logs/read`) — no EDIABAS, so no preflight; snapshots = the sweep's `sessions` when `session` is absent and a sweep file exists, else that session's `sameRead` group via `loadRead`.
- `INSTRUCTIONS`: one added sentence: `ediabas_sweep reads every module's faults one by one after ediabas_vehicle_status (call again until done); ediabas_fault_history and ediabas_module_check send nothing to the car.` Keep the existing word cap test passing.

- [ ] **Step 1: Failing tests** in `tools.test.ts`: tool list includes the three; `ediabas_sweep` refuses with `config_error` without `sweepStopBelowVolts` and sends nothing; refuses with no car session (no `/ediabas/job` sent); one happy call against the fake agent (fa.trc via `/logs/read` from `test/data/fa.trc`, two modules, voltage 12.4) prints `Swept 2 of 2` and the module check; after a call that stops final on `job_timeout`, a plain second call starts a new sweep and sends `FS_LESEN` for both modules again (Review Focus 1); `ediabas_fault_history` with no args → `invalid_arguments`; `ediabas_module_check` sends only `/logs/read`; audit lines `\tediabas_sweep\tok\t…`.
- [ ] **Step 2:** `npx vitest run test/tools.test.ts` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm run typecheck && npm test` → all PASS.
- [ ] **Step 5:** Commit `server: ediabas_sweep, ediabas_fault_history, ediabas_module_check`.

### Task 8: Docs, skill, version 0.13.0

**Files:**
- Modify: `docs/tools.md` (three table rows; the sweep's stop rules under "Rules the server enforces"; the config keys), `docs/at-the-car.md` (after the clear-down: `ediabas_vehicle_status`, then `ediabas_sweep` until done; before: load the car in NCS Expert so `fa.trc` is current), `docs/install.md` (new keys), `skills/bimmer-bridge/SKILL.md` (when to use each tool; never `FS_LESEN_FUNKTIONAL`; a final sweep stop is never retried by Claude), `skills/bimmer-bridge/references/changelog.md`, `docs/history/changes.md`, `VERSION`, `mac-mcp/package.json` + `package-lock.json` version, `skills/dist/*.skill` (rebuild as the repo does — see `skills/README.md`).
- Test: `mac-mcp/test/errorCodesDoc.test.ts`, `mac-mcp/test/versions.test.ts` (existing; must pass)

- [ ] **Step 1:** Write the docs. **Step 2:** `npm run typecheck && npm test && npm run build` → PASS. **Step 3:** Commit `0.13.0: docs and skill for the sweep, fault history and module check`.

### Task 9: One-off — the fault-history seed (owner-reviewed, not code)

- [ ] **Step 1:** Read the open-faults rows in the owner's "my e61" docs project (Claude Docs). Write `~/Library/Application Support/ediabas-bridge/fault-history-seed.json` (`version: 1`, `source` naming the doc and date) with one entry per dated observation; ECU names as SGBD names from `ecu-map.md`; codes hex without `0x`; never invent a field the row does not give.
- [ ] **Step 2:** Show the owner the file (entry count per code, any row skipped and why) and save only after they approve. Not committed (it lives in the data folder).
- [ ] **Step 3:** With the owner, fill `expectedModules` in their `config.local.json` and set `battery.sweepStopBelowVolts: 11.8` (owner's decision, 2026-12-02). Run `ediabas_fault_history` with `code: "9317"` and `ediabas_module_check` at the desk to see both print.
