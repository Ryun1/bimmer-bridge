# Car Session Fixes (2026-12-20) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Four things the bridge printed wrongly or left undone at the car on 2026-12-20 are fixed in the Mac server.

**Architecture:** All four are in `mac-mcp/src` (TypeScript, vitest). Tasks 1 and 2 change the module loop the sweep and the census share (`carLoop.ts` `runModules`). Tasks 3 and 4 change two formatters. No engine, policy, config key or tool argument changes.

**Tech Stack:** TypeScript 7, vitest 5, Node 20+.

**Spec:** there is no separate design doc. The owner approved this list in chat on 2026-12-20; it is the spec:

1. `VVT_B1_0` and `VVT_B2_0` have no `FS_LESEN` job in their SGBD (EDIABAS `SYS-0008: JOB NOT FOUND`), so every sweep showed them as an error. They are not errors.
2. `DWA_E65` and `PGS_65_2` gave no answer and got no second try.
3. `ediabas_changes` printed an entry as `new:` though the module's own state for it was "has not occurred".
4. The battery history printed two days whose fields are all ones as real readings (a charge of 99.6 %, a mileage of 655,350 km).

Two PRs: Tasks 1 and 2 on `fix/sweep-no-job-second-try` (worktree `.worktrees/sweep-loop`), Tasks 3 and 4 on `fix/changes-not-occurred-battery-filler` (worktree `.worktrees/changes-battery`). One commit per task.

## Global Constraints

- `/Users/ryan/projects/bimmer-bridge/.superpowers/sdd-common/house-rules.md` binds every implementer and reviewer, with one change: add no `Claude-Session:` trailer to commits.
- Every suite and typecheck starts through `/Users/ryan/projects/bimmer-bridge/.superpowers/sdd-common/gated.sh`, one at a time, in the foreground.
- Before a task's commit, all of these pass: `npm --prefix mac-mcp run typecheck`, `npm --prefix mac-mcp test`, `npm --prefix mac-mcp run typecheck:dev`, `npm --prefix mac-mcp run test:dev`, `python3 -m unittest dev/test_serve.py`, `dev/check-no-bmw-files.sh`.
- Tests use made-up module names, fault codes and mileages (`M1`, `0x1111`, 100000 km). The only car-derived numbers allowed are the all-ones constants this plan names (655350; 99.6081; 1188.386139).
- `dev/skips.json` pins skips as `file:line`. If a file you edit is pinned there and your edit moves a pinned line, update the pin.
- Strings in quotes or code blocks in this plan are exact: tool output is read by Claude at the car, and tests pin it.
- Docs: `docs/tools.md` describes each tool's output. Change a sentence there, in a tool description in `mac-mcp/src/server.ts`, or under `skills/`, only where this plan's change makes it false or where the task names it.
- No new error code, config key, tool or tool argument.

## Review Focus

1. A sweep state file written before this change (no `tries`, a module `silent`, stopped not final) is resumed: the silent module gets its second try. (Task 2 test.)
2. The budget or the car-session limit is reached before a second try: the module stays `silent` without `tries` and the next call tries it. (Task 2 test.)
3. A day when the battery really was at 99.6 % (only the charge field at its top value) prints as a number. (Task 4 test.)
4. `ediabas_error` with `resultsUnread: true` whose text names `SYS-0008` is not "no such job": the job ran. (Task 1 test.)
5. An entry that was "has not occurred" in the earlier read and is present in the later one prints under `still:` with the transition. (Task 3 test.)

---

### Task 1: a module with no such job is not an error

**Files:**
- Modify: `mac-mcp/src/formatEdiabas.ts` (beside `isNoAnswerError`)
- Modify: `mac-mcp/src/carLoop.ts` (`ModuleRunSpec`, `runModules`, beside `isNoAnswer`)
- Modify: `mac-mcp/src/sweepState.ts` (`Outcome`)
- Modify: `mac-mcp/src/sweep.ts`, `mac-mcp/src/census.ts` (the spec's new text; `censusRecord`)
- Modify: `mac-mcp/src/moduleCheck.ts` (the not-read line)
- Modify: `docs/tools.md` (the `ediabas_sweep` and `ediabas_census` rows)
- Test: `mac-mcp/test/formatEdiabas.test.ts`, `mac-mcp/test/sweep.test.ts`, `mac-mcp/test/census.test.ts`, `mac-mcp/test/moduleCheck.test.ts`

**Interfaces:**
- Produces: `Outcome = "read" | "silent" | "error" | "skipped" | "no_job"`; `isNoSuchJobError(err: AgentErrorInfo | null | undefined): boolean` (formatEdiabas.ts); `isNoSuchJob(e: BridgeError): boolean` (carLoop.ts); `ModuleRunSpec.noJobText: string`.

- [ ] **Step 1: Write the failing tests**

`formatEdiabas.test.ts`, `isNoSuchJobError`:

```ts
expect(isNoSuchJobError({ code: "ediabas_error", message: "EDIABAS reported error 98", details: { errorCode: 98, errorText: "SYS-0008: JOB NOT FOUND" } })).toBe(true);
expect(isNoSuchJobError({ code: "ediabas_error", message: "EDIABAS reported error 98", details: { errorCode: 98 } })).toBe(true);
expect(isNoSuchJobError({ code: "job_not_found", message: "M1 has no job FS_LESEN." })).toBe(true);
expect(isNoSuchJobError({ code: "ediabas_error", message: "x", details: { errorCode: 98, errorText: "SYS-0008: JOB NOT FOUND", resultsUnread: true } })).toBe(false);
expect(isNoSuchJobError({ code: "ediabas_error", message: "x", details: { errorCode: 19, errorText: "IFH-0009: NO RESPONSE FROM CONTROLUNIT" } })).toBe(false);
expect(isNoSuchJobError(null)).toBe(false);
```

`sweep.test.ts`, after "IFH-0009 marks silent and continues":

```ts
const noJob = () => err("ediabas_error", "EDIABAS reported error 98", { errorCode: 98, errorText: "SYS-0008: JOB NOT FOUND" });

it("a module whose SGBD has no FS_LESEN is marked no_job, not error, and the sweep goes on", async () => {
  const r = rig({ "M2:FS_LESEN": noJob() });
  const res = await sweepCall(r.deps, fresh(), opts());
  expect(res.lines).toContain("M2: no fault memory read: the SGBD has no FS_LESEN job");
  expect(res.state.done.M2).toMatchObject({ outcome: "no_job", code: "ediabas_error" });
  expect(r.calls.filter((c) => c === "M3:FS_LESEN")).toHaveLength(1);
  expect(res.finished).toBe(true);
});
```

`census.test.ts`: the same error on `IDENT` gives the line `M2: no IDENT job in the SGBD`, outcome `no_job`, and `censusRecord` gives `{ error: "no IDENT job in the SGBD" }` for it.

`moduleCheck.test.ts`: a listed module that is not among the answering ones and whose sweep outcome is `no_job` is in the not-read list as `<its label> — no fault memory job in its SGBD`.

- [ ] **Step 2: Run them, expect failures**

Run: `(cd mac-mcp && /Users/ryan/projects/bimmer-bridge/.superpowers/sdd-common/gated.sh npx vitest run test/formatEdiabas.test.ts test/sweep.test.ts test/census.test.ts test/moduleCheck.test.ts)`
Expected: the new tests fail (`isNoSuchJobError` is not exported; the line reads `[ediabas_error] …`).

- [ ] **Step 3: Implement**

- `isNoSuchJobError`: true for code `job_not_found`; true for `ediabas_error` whose EDIABAS id is `SYS-0008`, the id found exactly as `isNoAnswerError` finds `IFH-0009` (share that lookup in one private helper; do not copy it); false when `details.resultsUnread === true`.
- `isNoSuchJob(e)` in carLoop.ts wraps it as `isNoAnswer` wraps `isNoAnswerError`.
- `runModules`, in the error branch after the no-answer case: push `` `${name}: ${spec.noJobText}` ``, mark `"no_job"` with `{ code: e.code }`, continue.
- `noJobText`: sweep `"no fault memory read: the SGBD has no FS_LESEN job"`; census `"no IDENT job in the SGBD"` (one constant, also used by `censusRecord`).
- `docs/tools.md`: one sentence in each of the two rows saying that a module whose SGBD lacks the job gets that line and is not counted as an error.

- [ ] **Step 4: Run the four files again, then the Global Constraints suites; all pass**

- [ ] **Step 5: Commit**

```bash
git add mac-mcp/src/formatEdiabas.ts mac-mcp/src/carLoop.ts mac-mcp/src/sweepState.ts mac-mcp/src/sweep.ts mac-mcp/src/census.ts mac-mcp/src/moduleCheck.ts mac-mcp/test/formatEdiabas.test.ts mac-mcp/test/sweep.test.ts mac-mcp/test/census.test.ts mac-mcp/test/moduleCheck.test.ts docs/tools.md
git commit -m "mac-mcp: a module whose SGBD has no FS_LESEN (or IDENT) is listed as having no such job, not as an error"
```

---

### Task 2: one second try for a module that gave no answer

**Files:**
- Modify: `mac-mcp/src/carLoop.ts` (`runModules`; new `modulesToRetry`)
- Modify: `mac-mcp/src/sweepState.ts` (`done[…].tries`)
- Modify: `docs/tools.md` (the `ediabas_sweep` and `ediabas_census` rows)
- Test: `mac-mcp/test/sweep.test.ts`, `mac-mcp/test/carLoop.test.ts`, `mac-mcp/test/census.test.ts`

**Interfaces:**
- Consumes: Task 1's `no_job` branch in `runModules` (a second try can end there too).
- Produces: `SweepState.done[ecu].tries?: number` (2 once the module had its second try; absent before); `modulesToRetry(state: SweepState, expectedSilent: readonly { ecu: string }[]): ExpectedModule[]`.

**Rules (the decisions):**
- A second try is owed to a module whose outcome is `silent`, whose `tries` is not 2, that is not in `state.previousSilent` (it was silent in the run this one replaced: two runs are its two tries) and not in `expectedSilent`. Each once, in list order.
- Second tries run after every module on the list has had its first, in the same call when no stop has fired, else in a later call.
- A second try goes through the same guarded `send`, the same voltage gate rule (`VOLTAGE_EVERY`) and the same handling of every answer as a first try. The first and second try share one code path; the module's line then reads `NAME: second try: <the first-try text>` and its mark carries `tries: 2`. Still no answer: `NAME: second try: <spec.noAnswerText>`, outcome `silent`, `tries: 2`.
- A stop before or instead of the second try (budget, car session, cancel, not sent) leaves the module as it was, so the next call tries it. The first voltage gate of a call runs when the call has a first try or a second try to send.
- The run is finished only when no first try and no second try is left.

- [ ] **Step 1: Write the failing tests** (`sweep.test.ts`, after Task 1's test)

```ts
it("tries a silent module once more after the rest of the list", async () => {
  const r = rig({ "M2:FS_LESEN": (n) => (n === 1 ? noAnswer() : noFaults("M2")) });
  const res = await sweepCall(r.deps, fresh(), opts());
  expect(r.calls.filter((c) => c.endsWith(":FS_LESEN"))).toEqual(["M1:FS_LESEN", "M2:FS_LESEN", "M3:FS_LESEN", "M2:FS_LESEN"]);
  expect(res.lines).toContain("M2: silent (no answer)");
  expect(res.lines).toContain("M2: second try: no faults");
  expect(res.state.done.M2).toMatchObject({ outcome: "read", tries: 2 });
  expect(res.finished).toBe(true);
});

it("a module silent on both tries stays silent and is not tried a third time", async () => {
  const r = rig({ "M2:FS_LESEN": noAnswer() });
  const res = await sweepCall(r.deps, fresh(), opts());
  expect(res.lines).toContain("M2: second try: silent (no answer)");
  expect(res.state.done.M2).toMatchObject({ outcome: "silent", tries: 2 });
  expect(r.calls.filter((c) => c === "M2:FS_LESEN")).toHaveLength(2);
  expect(res.finished).toBe(true);
});

it("gives no second try to a module that was silent in the run this one replaced", async () => {
  const r = rig({ "M2:FS_LESEN": noAnswer() });
  const res = await sweepCall(r.deps, fresh(mods(3), { previousSilent: ["M2"] }), opts());
  expect(r.calls.filter((c) => c === "M2:FS_LESEN")).toHaveLength(1);
  expect(res.state.done.M2!.tries).toBeUndefined();
  expect(res.finished).toBe(true);
});
```

Also, in the file's own style:
- A stop for the budget before the second try: the call is not finished, `done.M2` is `silent` with no `tries`; a second `sweepCall` on that state sends the voltage read, then `M2:FS_LESEN` only, and finishes. Build the second call's state by hand as an old file would hold it (no `tries` key anywhere, `stopped: { final: false }`): this is Review Focus 1 and 2.
- With 7 modules of which the first is silent, the voltage is read again before the second try when 6 modules were sent since the last read.
- `carLoop.test.ts`: `modulesToRetry` returns only modules that are `silent`, without `tries: 2`, not in `previousSilent`, not in `expectedSilent`, each once, in list order.
- `census.test.ts`: a module silent on `IDENT` once, then answering, ends `read` with `tries: 2` and the line `M2: second try: …`.

Existing tests that pin the calls or lines of a run with a silent module change with this task; list each in the report with the reason.

- [ ] **Step 2: Run, expect failures**

Run: `(cd mac-mcp && /Users/ryan/projects/bimmer-bridge/.superpowers/sdd-common/gated.sh npx vitest run test/sweep.test.ts test/carLoop.test.ts test/census.test.ts)`
Expected: the new tests fail (`M2:FS_LESEN` is sent once).

- [ ] **Step 3: Implement** in `runModules`: move the body that sends one module's job and handles its answer into one inner function used by both passes; add the second pass and `modulesToRetry`. `docs/tools.md`: one sentence in each of the two rows: a module that gives no answer is tried once more after the rest of the list (`NAME: second try: …`), unless it was also silent in the run this one replaced.

- [ ] **Step 4: Run the three files again, then the Global Constraints suites; all pass**

- [ ] **Step 5: Commit**

```bash
git add mac-mcp/src/carLoop.ts mac-mcp/src/sweepState.ts mac-mcp/test/sweep.test.ts mac-mcp/test/carLoop.test.ts mac-mcp/test/census.test.ts docs/tools.md
git commit -m "mac-mcp: the sweep and the census try a module that gave no answer once more, after the rest of the list"
```

---

### Task 3: an entry that "has not occurred" is not a new fault

**Files:**
- Modify: `mac-mcp/src/faultStatus.ts` (export the phrase)
- Modify: `mac-mcp/src/sessionDiff.ts` (`memorySection`)
- Modify: `mac-mcp/src/sweep.ts` (the summary at the end of `onRead` only)
- Modify: `docs/tools.md` (the `ediabas_changes` and `ediabas_sweep` rows)
- Test: `mac-mcp/test/sessionDiff.test.ts`, `mac-mcp/test/sweep.test.ts`

**Interfaces:**
- Produces: `export const NOT_OCCURRED = "has not occurred"` in faultStatus.ts, the value `presenceText` returns for "bisher nicht aufgetreten".

**Rules:**
- `ediabas_changes`, an entry in the later read that is not in the earlier one and whose presence is `NOT_OCCURRED`: its line is `    new entry, has not occurred: <id> <text>` (plus the list-vs-detail note as today) in place of `    new: …`. Any other new entry prints as today.
- When a section (Faults, Info memory) has at least one such line, its last line is:
  `  "has not occurred" is the module's own state for an entry in its list: the entry is new, but the module does not say the fault has happened.`
- `gone:` and `still:` lines do not change.
- The sweep's module line counts such entries apart from the faults. `mark.faults` keeps every code, as today.

- [ ] **Step 1: Write the failing tests**

`sweep.test.ts`, after "formats faults with their state and stores the codes":

```ts
it("lists an entry that has not occurred apart from the faults", async () => {
  const none = "Fehler bisher nicht aufgetreten";
  const r = rig({
    "M1:FS_LESEN": faults("M1", fault(0x1111), fault(0x2222, none)),
    "M2:FS_LESEN": faults("M2", fault(0x3333, none), fault(0x4444, none)),
  });
  const res = await sweepCall(r.deps, fresh(), opts());
  expect(res.lines).toContain("M1: 1 fault (0x1111 present now); 1 entry that has not occurred (0x2222)");
  expect(res.lines).toContain("M2: no faults; 2 entries that have not occurred (0x3333, 0x4444)");
  expect(res.state.done.M1!.faults).toEqual(["0x1111", "0x2222"]);
});
```

`sessionDiff.test.ts`, with the file's own helpers:
- an entry new in the later read with `F_VORHANDEN_TEXT: "Fehler bisher nicht aufgetreten"` gives the `new entry, has not occurred:` line and the section's note as its last line; no `    new: ` line for that code;
- a new entry with another state still gives `    new: …` and the section has no note;
- an entry "has not occurred" in the earlier read and present in the later one is under `still:` with `has not occurred → present now, stored` (Review Focus 5).

- [ ] **Step 2: Run, expect failures**

Run: `(cd mac-mcp && /Users/ryan/projects/bimmer-bridge/.superpowers/sdd-common/gated.sh npx vitest run test/sessionDiff.test.ts test/sweep.test.ts)`

- [ ] **Step 3: Implement.** `docs/tools.md`: one sentence in each of the two rows.

- [ ] **Step 4: Run the two files again, then the Global Constraints suites; all pass**

- [ ] **Step 5: Commit**

```bash
git add mac-mcp/src/faultStatus.ts mac-mcp/src/sessionDiff.ts mac-mcp/src/sweep.ts mac-mcp/test/sessionDiff.test.ts mac-mcp/test/sweep.test.ts docs/tools.md
git commit -m "mac-mcp: an entry the module says has not occurred is listed as that, not as a new fault"
```

---

### Task 4: the battery history's all-ones days are not readings

**Files:**
- Modify: `mac-mcp/src/formatBattery.ts` (`series`, `seriesLine`, the two places that print a day series)
- Test: `mac-mcp/test/formatBattery.test.ts`

**Background:** `STATUS_SYSTEMCHECK_PM_INFO_1` has a mileage per day (`STAT_KM_STAND_AKTUELL`, `_VOR_1_TAG` … `_VOR_5_TAG`), `STATUS_SYSTEMCHECK_PM_INFO_2` three series per day (`STAT_Q_SOC`, `STAT_LADUNGSZUSTAND`, `STAT_STARTFAEHIGKEITSGRENZE`). On a day the DME holds no data for, every byte is `FF`: the mileage reads 655350 km and the three series read 1188.386139 Ah, 99.6081 % and 99.6081 % (255 times each field's scale).

**Rules:**
- Mileage: a day whose number is a no-stamp value (`isNoStamp` in mileage.ts) prints `no value` in place of the distance.
- The three series: a day is all ones when at least two of the three series have a value for it and every one that has a value holds its all-ones value within 0.001: `STAT_Q_SOC` 1188.386139, `STAT_LADUNGSZUSTAND` 99.6081, `STAT_STARTFAEHIGKEITSGRENZE` 99.6081. On such a day each series prints `no value`. A day where only some of them hold the top value prints its numbers as today.
- Under the series lines (and under the mileage line) that have such days, one line: `  no value: the DME's fields for that day are all ones (<days>)`, the days as `now`, `day -1` … `day -5`, comma-separated.
- Units, the shared-unit header and absent days (`–`) print as today.

- [ ] **Step 1: Write the failing tests** (`formatBattery.test.ts`, the file's own helpers; pin these outputs)

- PM_INFO_2 with days -2 and -3 at 1188.386139, 99.60810000000001 and 99.60810000000001: each of the three series lines has `no value` in places 3 and 4, and the line `  no value: the DME's fields for that day are all ones (day -2, day -3)` follows them once.
- PM_INFO_2 where only `STAT_LADUNGSZUSTAND_VOR_1_TAG` is 99.6081 and the other two series are ordinary: the number prints; no `no value` line (Review Focus 3).
- PM_INFO_2 with only the `STAT_LADUNGSZUSTAND` series present, one day at 99.6081: the number prints.
- PM_INFO_1 with mileage days -2 and -3 at 655350 and the others at 100000: `no value` in places 3 and 4, the others as today, and the `no value:` line with `(day -2, day -3)` under it.
- PM_INFO_1 with no such day: the output is byte for byte what it was (an existing test may already hold this).

- [ ] **Step 2: Run, expect failures**

Run: `(cd mac-mcp && /Users/ryan/projects/bimmer-bridge/.superpowers/sdd-common/gated.sh npx vitest run test/formatBattery.test.ts)`

- [ ] **Step 3: Implement.** `series` keeps each day's raw value beside its text so the rule can test it; the constants sit in one table next to `SERIES`, with a comment giving where they come from (255 times the field's scale; seen on the E61's N62_TUE, 2026-12-20).

- [ ] **Step 4: Run the file again, then the Global Constraints suites; all pass**

- [ ] **Step 5: Commit**

```bash
git add mac-mcp/src/formatBattery.ts mac-mcp/test/formatBattery.test.ts
git commit -m "mac-mcp: the battery history prints a day whose fields are all ones as no value"
```
