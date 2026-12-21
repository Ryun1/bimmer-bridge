# What a job sends, describe from the file by default, fault details, battery view (0.9.0) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Four follow-ups to 0.8.0, all read-only:
1. `ediabas_describe` shows what each job sends, taken from its code.
2. A describe of an SGBD reads the file by default.
3. `ediabas_read_faults` can fetch each fault's detail, with its environment conditions.
4. The N62 DME's battery jobs print as one readable view.

**Architecture:**
- **Sends (1):** the agent returns each job's decoded code with `/ediabas/describe-file?…&code=true`. The Mac analyses it with the analyser that `dev/sgbd-sweep.ts` already has, moved into `mac-mcp/src/sgbdCode.ts` so there is one implementation. What a job sends is shown, never used to decide: the policy, the screen, the telegram rule and the gate are unchanged.
- **Default (2):** in the Mac tool only.
- **Fault details (3):** a second `/ediabas/jobs` batch of `FS_LESEN_DETAIL`, already allowed (`allow.global`, no screen), one item per code that `FS_LESEN` returned.
- **Battery view (4):** a Mac formatter keyed on job name and result fields, like the whole-car views.

**Tech Stack:** C# (.NET 10, xUnit) for the agent; TypeScript (Node 20+, vitest, zod) for the Mac server and `dev/`.

**Spec:** none separate. The requirements are below, from the session of 2026-11-29 (items 1–4 of "what else should we consider adding") and [docs/sgbd/N62_TUE.md](../research/2026-11-29-n62-tue-sgbd.md).

### Requirements

- **R1:** in a describe from the file, every job listed (and the one-job view) shows what its code sends: service names and their kind (read, write, control, define, session, other), or that nothing could be determined. The label says it comes from the job's code, does not decide anything, and that a clean result is not a proof.
- **R2:** when the code shows a write, control, define or session service, the line is flagged, whatever the verdict says. A job that is runnable or needs review and sends one is the case that matters.
- **R3:** `ediabas_describe` reads the file unless `fromFile: false` is passed. A group file without `fromFile: false` gets the `sgbd_unreadable` message, which also says `fromFile: false` describes it through EDIABAS (at the car). `namesOnly` applies only with `fromFile: false`.
- **R4:** `ediabas_read_faults` with `details: true` runs `FS_LESEN_DETAIL` for each fault code `FS_LESEN` returned, with `F_CODE` as the decimal of `F_ORT_NR`. It shows each detail under its fault: the conditions with text, value and unit, the frequency, and the mileage. There are at most 20 detail items per call; the rest are named as "not detailed". A failed detail shows its error under its fault and never hides the summary.
- **R5:** `STATUS_SYSTEMCHECK_PM_INFO_1`, `STATUS_SYSTEMCHECK_PM_INFO_2` and `STATUS_IBS_MESSWERTE` print as sections:
  - battery: capacity, health, charge, five-day history;
  - registrations: mileage at the last five battery replacements, in miles then km;
  - mileage history;
  - charge balance;
  - time in each charge and temperature band;
  - closed-circuit current over the last 32 cycles, grouped, with codes 0x00–0x0F/0xFF decoded from the SGBD's `STAT_RUHESTROM` table;
  - sensor readings;
  - error counters: the non-zero ones only.

  Every field is shown somewhere, and `raw: true` is unchanged.

## Global Constraints

- **No safety change.** Nothing here changes the job policy, `policy/telegrams.json`, the latch, the gate, `reviewedJobs` handling or what the agent sends. `policy/` and `gate/` are untouched.
- **Never hide data.** The formatter never drops a field: anything not placed in a section goes on an `other:` line. Interpretation is labelled ("from the job's code", "decoded with the SGBD's STAT_RUHESTROM table").
- **Distances:** miles first, km in brackets (`formatKm`).
- **Version 0.9.0 in Task 7 only:** `VERSION`, `vm-agent/Directory.Build.props`, `mac-mcp/package.json`, `mac-mcp/package-lock.json` (the package's own two entries), `README.md` status, and the clone tag in `docs/install.md`.
- **Branch and tests:** branch `feat/sends-details-battery`. Tests after every task: agent `(cd vm-agent && dotnet test EdiabasAgent.Tests)` with `DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec` and `PATH=/opt/homebrew/opt/dotnet@10/bin:$PATH`; Mac `(cd mac-mcp && npm run typecheck && npm test)`; dev `(cd mac-mcp && npm run typecheck:dev && npm run test:dev)`.
- **Docs in the same task:** a task fixes the docs its change makes wrong (`docs/api.md`, `docs/tools.md`, `skills/bimmer-bridge/SKILL.md` and references).
- **No real SGBD files in the repo** (`.gitignore`). Tests use synthetic files: `SgbdBuilder` in `vm-agent/EdiabasAgent.Tests/SgbdFileTests.cs`, `buildPrg` in `dev/test/sgbd-sweep.test.ts`.

## Review Focus

1. **Several jobs sharing one code offset** (aliases), and the last job before the job table. Expected: each job gets the code from its offset to the next distinct offset, as `parsePrg` does. The tables and info section are never included. Test in Task 1.
2. **Code the analyser cannot follow** (no request constant, sends built from arguments). Expected: "sends: not determined from the code", never "read". Test in Task 3.
3. **`FS_LESEN` with no faults, an error, or an error item for the whole request.** Expected: no detail request at all for that ECU, and the summary as today. Test in Task 5.
4. **More than 20 fault codes across the ECUs asked for.** Expected: the first 20 in report order are detailed, the rest listed as not detailed, and still only one extra request. Test in Task 5.
5. **A battery job answering with a negative response, or with fields missing or of another type** (no car result has been seen yet). Expected: the generic job view, or the sections with what is there plus `other:`. Never a throw. Test in Task 6.

---

### Task 1: Agent returns each job's code (`code=true`)

**Files:**
- Modify: `vm-agent/EdiabasAgent.Core/SgbdFile.cs` (keep each job's code range)
- Modify: `vm-agent/EdiabasAgent.Core/EdiabasModels.cs` (`DescribeJobEntry` stays; add `FileDescribeJobEntry`)
- Modify: `vm-agent/EdiabasAgent.Core/EdiabasService.cs` (`DescribeListFromFile`, `DescribeJobFromFile` take `bool code`)
- Modify: `vm-agent/EdiabasAgent/EdiabasEndpoints.cs` (`DescribeFile` accepts `code`)
- Modify: `docs/api.md` (section `GET /ediabas/describe-file`)
- Test: `vm-agent/EdiabasAgent.Tests/SgbdFileTests.cs`, `vm-agent/EdiabasAgent.Tests/DescribeFromFileTests.cs`

**Interfaces:**
- Produces: `byte[] SgbdFile.JobCode(string name)`: the XOR-decoded bytes from the job's code offset to the next greater distinct offset among all jobs, else to the job table's offset. It returns an empty array for an unknown name.
- Produces, list: `FileDescribeListResponse.Jobs` becomes `IReadOnlyList<FileDescribeJobEntry>`, where `record FileDescribeJobEntry(string Name, string? Comment, JobVerdict Verdict, string? Code)`. `Code` is base64 of `JobCode(name)` when the request has `code=true`, else `null`.
- Produces, one job: `FileDescribeJobResponse` gains `string? Code`, the same rule.
- Produces, query: `code` is `true|false`, absent means false, parsed with `RequestParsing.ParseBool(…, absent: false)`. `code` with `table` is `bad_request`.

- [ ] **Step 1: Write the failing tests**
  - `SgbdFileTests.JobCode_RunsToTheNextJobsOffset`. Extend `SgbdBuilder` so `Job(name, description, code: byte[]?)` writes the given code bytes. Assert:
    - `JobCode("A")` equals A's bytes;
    - the last job's code ends at the job table;
    - two names given the same offset (add `SgbdBuilder.Alias(name, of)`) return the same bytes;
    - `JobCode("NOPE")` is empty.
  - `DescribeFromFileTests.Code_IsBase64OfTheJobsCode_OnlyWhenAsked`: list and one-job answers have `Code == null` without `code` and `Convert.ToBase64String(expected)` with it.

- [ ] **Step 2: Run them and see them fail**
  Run `(cd vm-agent && dotnet test EdiabasAgent.Tests --filter "SgbdFile|DescribeFromFile")`. Expected: build errors, because `JobCode` and `Code` don't exist yet.

- [ ] **Step 3: Implement**
  - Keep `(name, offset)` from `ReadJobNames` and the job table's offset in `SgbdFile`.
  - `JobCode` decodes the range with the existing `Reader`.
  - Thread `bool code` through the service methods and the endpoint (`Query(http, "ecu", "job", "filter", "table", "code")`).
  - Update `docs/api.md`: the `code` parameter, the field, and that a full list with code can be a few MB (N62_TUE's code is about 1.3 MB).

- [ ] **Step 4: Run the agent tests**
  Expected: all pass. Also run `SGBD_DIR=<scratch copies> dotnet test … --filter RealFiles`, extended so that every job of every real file has a non-empty `JobCode`.

- [ ] **Step 5: Commit** `Agent: describe-file returns each job's code (code=true)`

---

### Task 2: Move the code analyser into the Mac server

**Files:**
- Create: `mac-mcp/src/sgbdCode.ts`
- Modify: `dev/sgbd-sweep.ts` (import from it; keep `parsePrg`, `groupsBySgbd`, `sweepFolder`, the printing)
- Test: `dev/test/sgbd-sweep.test.ts` (imports unchanged where re-exported), new `mac-mcp/test/sgbdCode.test.ts`

**Interfaces:**
- Produces, moved unchanged in behaviour from `dev/sgbd-sweep.ts`:
  - `export type ServiceKind`
  - `export interface Telegram`, `export interface SentTelegram`, `export interface JobAnalysis`
  - `export function analyseJob(code: Buffer): JobAnalysis`
  - `export function classifyService(t: ArrayLike<number>): Telegram`
  - `export const SEVERITY: ServiceKind[]`
  - `export function worstKind(ts: Telegram[]): ServiceKind | null` (today's private `worst`, renamed and exported)
- `dev/sgbd-sweep.ts` re-exports `analyseJob`, `classifyService`, `traceSends` and `findTelegrams` so `dev/test/sgbd-sweep.test.ts` keeps its imports.
- The file stays erasable TypeScript (Node type stripping runs `dev/`). Imports inside `mac-mcp/src` use `.js` specifiers as the rest of `src` does. `dev/` imports `../mac-mcp/src/sgbdCode.ts`, as it already does for `policy.ts`.

- [ ] **Step 1: Write the failing test.** `mac-mcp/test/sgbdCode.test.ts` imports from `../src/sgbdCode.js`. Port two cases from `dev/test/sgbd-sweep.test.ts`, one `$22` read sent and one `$31` constant, and assert `worstKind`.
- [ ] **Step 2: Run** `(cd mac-mcp && npx vitest run test/sgbdCode.test.ts)`. Expected: fails, module not found.
- [ ] **Step 3: Move the code.** Cut, don't copy: `SERVICES`, `SEVERITY`, the operand reader, the opcode table, the register helpers, `analyseJob` and `classifyService` move to the new file.
- [ ] **Step 4: Run all three suites.** Expected: all pass, and `dev/test/sgbd-sweep.test.ts` passes unchanged.
- [ ] **Step 5: Commit** `Move the SGBD code analyser into mac-mcp/src (shared with dev/sgbd-sweep.ts)`

---

### Task 3: Describe from the file shows what each job sends

**Files:**
- Modify: `mac-mcp/src/agentClient.ts` (`describeFileJobs` and `describeFileJob` send `code: true`; the schemas take `code: z.string().nullable().optional()` per job and on the one-job answer)
- Create: `mac-mcp/src/formatSends.ts`
- Modify: `mac-mcp/src/formatEdiabas.ts` (`formatDescribeFileList`, `formatDescribeFileJob` append the sends)
- Modify: `docs/tools.md`, `skills/bimmer-bridge/SKILL.md` (the `ediabas_describe` row; a sentence under "Refusals and errors" for the flag)
- Test: `mac-mcp/test/formatSends.test.ts`, `mac-mcp/test/tools.test.ts` (fromFile cases; the stub in `test/stubAgent.ts` returns `code` built with the `moveImm` + `xsend` pattern from the sweep tests)

**Interfaces:**
- Consumes: Task 1's `code` field, and Task 2's `analyseJob`, `worstKind`, `SEVERITY`.
- Produces: `export function sendsText(codeBase64: string | null | undefined): { text: string; flagged: boolean }`.
  - `text` is one of:
    - `sends $22 ReadDataByCommonIdentifier (read)`, with several services joined by `, ` and worst first;
    - `sends nothing the code shows` (no send and no request constant);
    - `sends: not determined from the code` (only unresolved sends);
    - `sends: code not returned` (null code).
  - `flagged` is true when `worstKind` is `write`, `control`, `define` or `session`.
  - A service seen only as a constant, never at a send, gets ` (in the code, not seen sent)`.

- [ ] **Step 1: Write the failing tests** in `formatSends.test.ts`, one per `text` shape and for `flagged`. The `$31` case asserts `flagged === true` and `text` contains `StartRoutineByLocalIdentifier (control)`. In `tools.test.ts`:
  - the list line reads `NAME [runnable] — <comment>` then `    sends $22 ReadDataByCommonIdentifier (read)`;
  - a flagged job's line starts `    ! sends $31 …: more than a read`;
  - the header has the note `(sends: from each job's code by the bridge's analyser; shown only, it decides nothing, and a clean result is not a proof)`.
- [ ] **Step 2: Run** `(cd mac-mcp && npx vitest run test/formatSends.test.ts test/tools.test.ts)`. Expected: fails.
- [ ] **Step 3: Implement** `sendsText` and the two formatter changes. Decode base64 with `Buffer.from(code, "base64")`. The one-job view adds a `Sends:` line after `Description:`.
- [ ] **Step 4: Run all three suites.** Expected: all pass.
- [ ] **Step 5: Commit** `ediabas_describe fromFile: show what each job sends, from its code`

---

### Task 4: Describe from the file by default

**Files:**
- Modify: `mac-mcp/src/server.ts` (the `ediabas_describe` handler and its description; `fromFile` defaults to true)
- Modify: `mac-mcp/src/errors.ts` (the `sgbd_unreadable` `group_file` text adds "or pass fromFile: false to describe it through EDIABAS, at the car with the module answering")
- Modify: `docs/tools.md`, `docs/api.md` (the "Why" paragraph of describe-file), `skills/bimmer-bridge/SKILL.md` (step 2), `skills/bimmer-bridge/references/errors.md`
- Test: `mac-mcp/test/tools.test.ts`

**Interfaces:**
- Consumes: Task 3's describe-file output.
- Produces: tool input `fromFile?: boolean`, described as "default true; false asks EDIABAS (needs the cable; sends the SGBD's start-up telegrams)". `namesOnly` is honoured only when `fromFile === false`; otherwise it is ignored, and the header says `(namesOnly applies only with fromFile: false)`.

- [ ] **Step 1: Write the failing tests:**
  - `ediabas_describe {ecu:"N62_TUE"}` requests `/ediabas/describe-file` and not `/ediabas/describe`;
  - `{ecu:"NVE_65", fromFile:false}` requests `/ediabas/describe`;
  - `{ecu:"NVE_65", namesOnly:true}` requests describe-file and the text has the namesOnly note;
  - the `group_file` error text contains `fromFile: false`;
  - every existing `ediabas_describe` test that means EDIABAS passes `fromFile: false`.
- [ ] **Step 2: Run** and see the new tests fail.
- [ ] **Step 3: Implement.** Update the tool description so the first sentence says it reads the file by default. Change `table` validation to `table` with `fromFile === false` or with `job` → `invalid_arguments`.
- [ ] **Step 4: Run all three suites.** A dev replay test that now fails because no `/ediabas/describe-file` exchange is recorded gets `fromFile: false` in its tool call (its recording is of `/ediabas/describe`). Do not record new fixtures.
- [ ] **Step 5: Commit** `ediabas_describe reads the SGBD file by default; fromFile: false asks EDIABAS`

---

### Task 5: `ediabas_read_faults` `details: true`

**Files:**
- Modify: `mac-mcp/src/faults.ts` (`readFaults(deps, ecus, includeInfo, details = false)`)
- Modify: `mac-mcp/src/formatEdiabas.ts` (`FaultReport.details`, rendering under each fault row)
- Modify: `mac-mcp/src/server.ts` (the `details` input, the tool description, and a `TOO_LARGE` hint "Ask for fewer ECUs, or without details.")
- Modify: `docs/tools.md`, `skills/bimmer-bridge/SKILL.md` (step 5: one call; it adds one request and up to 20 reads to the car session), `skills/bimmer-bridge/references/playbooks/battery-drain.md` (use it for `N62_TUE` 2DED)
- Test: `mac-mcp/test/tools.test.ts` (a new `describe("ediabas_read_faults details")` block; the stub's `POST /ediabas/jobs` answers `FS_LESEN_DETAIL` items with a fault set holding `F_UW1_TEXT`/`_WERT`/`_EINH`)

**Interfaces:**
- Consumes: `BATCH_MAX`, `checkAll`, `runChunk` and `ItemOutcome` (`faults.ts`), and `faultRow` (`formatEdiabas.ts`, exported for this).
- Produces:
  - `export const MAX_DETAILS = 20` in `faults.ts`;
  - `FaultReport.details?: { code: number; outcome: ItemOutcome }[]`;
  - `FaultReport.notDetailed?: number[]`;
  - tool input `details?: boolean`.
- Request shape: items `{ ecu, job: "FS_LESEN_DETAIL", args: String(code) }`, where `code` is `F_ORT_NR` as an integer. Only from `FS_LESEN` items that ran with job status `OKAY`, and only codes that are non-negative integers. Codes are taken in report order and capped at `MAX_DETAILS`. Every detail item passes `checkAll` before the second request. The second request is sent only when there is at least one code.
- Rendering:
  - **Success:** under the fault's row, `     detail:` and then the `faultRow` lines of the detail result's first fault set, without its numbered head line. That gives conditions, frequency and mileage.
  - **Error:** `     detail: error: <itemErrorText>`.
  - **Over the cap:** at the end of that ECU, `  Not detailed (over 20 in one call): 0x2DED, …`.
  - **Note:** after the report, `F_CODE was sent as the decimal of the code (11757 for 0x2DED); if an SGBD wants it in hex, the detail says so as an error.`

- [ ] **Step 1: Write the failing tests:**
  - two ECUs, one with codes `0x2DED` and `0x2EF4`, one with no faults → exactly two `/ediabas/jobs` requests; the second carries `[{ecu:"N62_TUE",job:"FS_LESEN_DETAIL",args:"11757"}, {…"12020"}]`; the text has `detail:` with `Verweildauer des Ruhestroms innerhalb 80-200mA = 45 min` under 0x2DED;
  - `FS_LESEN` failed or returned no faults → one request only;
  - 21 codes → the second request has 20 items, and `Not detailed … 0x…` names the 21st;
  - a detail item error → the summary row is still there, plus `detail: error:`;
  - `details` omitted → exactly today's requests and text (the existing tests unchanged).
- [ ] **Step 2: Run** and see them fail.
- [ ] **Step 3: Implement.** The second request goes through `runChunk`. A whole-request failure of the second request shows as `detail: error: …` under every fault it covered.
- [ ] **Step 4: Run all three suites.**
- [ ] **Step 5: Commit** `ediabas_read_faults details: FS_LESEN_DETAIL for each fault code`

---

### Task 6: Battery view for the N62 DME's power-management jobs

**Files:**
- Create: `mac-mcp/src/formatBattery.ts`
- Modify: `mac-mcp/src/formatEdiabas.ts` (`formatJobResult` dispatches to it; export `fieldsInline`, `valueText` and `formatKm` if not already exported)
- Modify: `skills/bimmer-bridge/references/playbooks/battery-drain.md` (the three jobs, from `docs/sgbd/N62_TUE.md`, "not yet run at the car")
- Test: `mac-mcp/test/formatBattery.test.ts`

**Interfaces:**
- Produces:
  - `export function isBatteryResult(r: JobResult): boolean`: true when `r.job` (upper case) is one of the three job names and a set holds at least one of `STAT_BATTERIE_KAPAZITAET_WERT`, `STAT_BATTERIETAUSCH_LETZTER_WERT`, `STAT_UBATT_IBS_WERT`, and the job status is `OKAY` or absent;
  - `export function formatBatteryResult(r: JobResult): string`.
- `formatJobResult` calls it before the generic view, as it does for the whole-car jobs. `raw: true` is untouched.
- Closed-circuit current codes, from the SGBD's `STAT_RUHESTROM` table, read 2026-11-29:
  - band = `v & 3`: 0 no violation, 1 80–200 mA, 2 200–1000 mA, 3 over 1000 mA;
  - consumer = `v >> 2`: 0 none, 1 lights, 2 auxiliary heater, 3 other;
  - `0xFF` status unknown;
  - decode only integers 0–15 and 255, or strings matching `^(0x[0-9A-F]{1,2}|\d{1,3})$`. Anything else is shown as given.

Sections, in this order. A section with no fields is left out. A `_WERT` is shown with its `_EINH`, and a km pair goes through `formatKm`.

| Section | Fields |
|---|---|
| `Battery:` | `KAPAZITAET` (Ah), `SOH`, `SOC_FIT`, `TEMP_SAISON`, `KALIBRIER_EVENT_CNT` |
| `Last 5 days (now, -1 … -5 days):` | one line each for `Q_SOC` (Ah), `LADUNGSZUSTAND` (%), `STARTFAEHIGKEITSGRENZE` (%) |
| `Battery replacements registered at:` | `LETZTER` … `FUENFTLETZTER`, as `last 100,000 mi (160,935 km); 2nd …` |
| `Mileage (now, -1 … -5 days):` | `STAT_KM_STAND_*` |
| `Charge balance:` | `BILANZ`, `LADUNG_GESAMT`, `ENTLADUNG_GESAMT`, `BATTENTLADUNG_GESAMT_BEI_MOTOR_LAEUFT` |
| `Hours in charge bands (0–20 … 80–100 %):` | `STAT_ZEIT_IM_LADUNGSBEREICH_*` |
| `Minutes in temperature bands:` | `STAT_ZEIT_IM_TEMPERATURBEREICH_*` |

`Closed-circuit current, last 32 cycles (mode N):`
- `now: <decoded>`;
- then the 31 earlier ones grouped as `25× no violation, no standing consumer; 6× 80–200 mA, lights`;
- then the sequence newest first as the raw values joined by spaces;
- then the note `(decoded with the SGBD's STAT_RUHESTROM table)`.

`Battery sensor:` takes the `TBATT`, `UBATT` and `IBATT` `_IBS` values with their units.

`Sensor error counters:` lists non-zero `*FEHLERZAEHLER*` values only, or `all 0`.

`other:` takes every field not used above.

- [ ] **Step 1: Write the failing tests.** Synthetic sets use the result names from `docs/sgbd/N62_TUE.md`:
  - a full `PM_INFO_2` set → the `Battery:` line and the three 5-day lines;
  - a `PM_INFO_1` set → registrations in miles, e.g. `STAT_BATTERIETAUSCH_LETZTER_WERT: 160935` with `_EINH: "km"` gives `last 100,000 mi (160,935 km)`;
  - `STAT_RUHESTROM_AKTUELL: "0x01"` and 31 others mixing `"0x00"`/`"0x05"` → `now: 80–200 mA, no standing consumer` and the grouped counts;
  - a value `"Ruhestrom aktiv"` → shown as given;
  - an extra unknown field → on `other:`;
  - job status `ERROR_ECU_REQUEST_OUT_OF_RANGE` → `isBatteryResult` false, so the generic view;
  - `IBS_MESSWERTE` → `Battery sensor:` line.
- [ ] **Step 2: Run** `(cd mac-mcp && npx vitest run test/formatBattery.test.ts)`. Expected: fails.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run all three suites.**
- [ ] **Step 5: Commit** `Battery view for STATUS_SYSTEMCHECK_PM_INFO_1/2 and STATUS_IBS_MESSWERTE`

---

### Task 7: Version 0.9.0 and release notes

**Files:** `VERSION`, `vm-agent/Directory.Build.props`, `mac-mcp/package.json`, `mac-mcp/package-lock.json`, `README.md` (the status section: a "What changed in 0.9.0" block; the 0.8.0 block moves to `docs/history/changes.md` above 0.7.1), `docs/install.md` (clone tag `v0.9.0`).

- [ ] **Step 1:** Change the versions and docs as listed.
- [ ] **Step 2:** Run `./release.sh --no-build`. Expected: every suite passes and the version check passes. It will report the dirty tree until the commit.
- [ ] **Step 3:** Rebuild the skill zips with `skills/install.sh --no-link`. `bimmer-bridge.skill` should change; `bmw-standard-tools.skill` stays at `b3cf1e64…`.
- [ ] **Step 4: Commit** `0.9.0: what each job sends, describe from the file by default, fault details, battery view`. Then open the PR. Deploying and the GitHub release follow the 0.8.0 steps, when the owner asks.
