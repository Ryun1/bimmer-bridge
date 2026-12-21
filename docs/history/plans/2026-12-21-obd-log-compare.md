# OBD log comparison Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A tool and a CLI command that compare the fuel trims of two OBD logs by operating cell, and presets that log what that comparison needs.

**Architecture:** A new pure module, `server/src/obd/compare.ts`, takes two parsed sessions and returns text; `ObdActions.logCompare` finds the two files by listed name (as `logRead` does) and the tool and the CLI print its text. The presets gain PIDs in `presets.ts`; the two committed fixture logs keep their own PID lists so their files do not change.

**Tech Stack:** TypeScript, zod, vitest (`server/`).

**Spec:** [docs/history/specs/2026-12-21-obd-log-compare-design.md](../specs/2026-12-21-obd-log-compare-design.md)

## Global Constraints

- Contracts first: `docs/tools.md` changes before the code (CLAUDE.md).
- Files only: `obd_log_compare` never opens a connection to the reader and never starts a recorder; it asks a running recorder for `logStatus` only when a session has no end line.
- A session is named exactly as `obd_log_list` gives it; anything else, a path included, is `invalid_arguments`.
- Readings only: no verdict word ("leaner", "richer", "fixed", "better", "worse") in the answer.
- Hold times: RPM and load 5 s; fuel system status 15 s; coolant and long-term trim 60 s. A join never crosses a gap line.
- Warm is coolant at or above 80 °C. Closed loop is fuel system status 2.
- RPM bands: under 1000, 1000 to 1999, 2000 to 2999, 3000 and over. Load bands: under 30, 30 to 59, 60 and over.
- Fewer than 10 samples in a cell in either log: `too few` in place of the difference.
- The difference is `b − a`.
- `policy/obd.json` does not change.
- Suites: `(cd server && npm run typecheck && npm test)` and `(cd server && npm run typecheck:tools && npm run test:tools)`.

## Review Focus

1. A long log (hours, tens of thousands of samples): the join finds the nearest sample by binary search, never by scanning every sample for every sample. Test in Task 3.
2. No sample passes the filters in one or both logs (a log that never got warm): the answer says so in a line and prints no empty table and no `NaN`. Test in Task 3.
3. A log with no end line (still recording, or the recorder killed) or a torn last line: compared up to its last whole line. Test in Task 4.
4. A header whose label holds control characters or is very long: cleaned and cut as `obd_log_read` does. Test in Task 3.
5. A sample whose `v` is not a number, and a line in the middle that does not parse: skipped. Test in Task 3.

---

### Task 1: The contract

**Files:**
- Modify: `docs/tools.md` (the tool count sentence near line 14, the recorder paragraph, the table, the CLI paragraph)
- Modify: `README.md` (lines 7 and 122: eight → nine), `docs/obd.md` (the tools table, the presets' text)

- [ ] **Step 1:** In `docs/tools.md`: 31 → 32 and "the eight" → "the nine"; add `obd_log_compare` to the tools that never start a recorder; add the row below after `obd_log_read`; add `| compare <a> <b>` to the CLI line.

| Tool | Arguments | Recorder op | Returns |
|---|---|---|---|
| `obd_log_compare` | `a`, `b` (two session names as `obd_log_list` gives them; anything else, a path included, and the same name twice are `invalid_arguments`) | — (reads the files; `logStatus` only for a session with no end line) | the fuel trims of the two logs by operating cell, readings only: a line per log (name, label, preset, start, length, the filters applied: warm, coolant at or above 80 °C; closed loop, fuel system status 2; each only when the log holds that PID, and said when not), the short-term trim samples each log had and how many were used and why the others were not, then one table per bank: per cell (RPM band under 1000, 1000 to 1999, 2000 to 2999, 3000 and over; load band under 30, 30 to 59, 60 and over; RPM band alone when either log has no load) and per log n, mean short-term, mean long-term and mean total trim, and the difference of the totals, `b − a` (`too few` when a cell has fewer than 10 samples in either log). Each short-term sample is joined to the nearest RPM and load within 5 s, fuel system status within 15 s, coolant and long-term trim within 60 s, never across a gap. A log with no short-term trim: one line saying so and no table |

- [ ] **Step 2:** In `docs/tools.md`'s `obd_log_start` row and in `docs/obd.md`, the presets as the spec's §5 gives them; `docs/obd.md`'s table gains the `obd_log_compare` row and a short "Comparing two logs" paragraph after the summary's.
- [ ] **Step 3:** Commit: `docs(obd): the contract for obd_log_compare and the widened presets`.

### Task 2: The presets

**Files:**
- Modify: `server/src/obd/presets.ts`
- Modify: `server/test/obd/presets.test.ts`, `server/test/obd/scheduler.test.ts:39-41`, `server/test/obd/logger.test.ts:471,487`, `server/test/obd/driveFixture.ts`, `server/test/obd/coldstartFixture.ts`

**Interfaces:**
- Produces: `PRESETS.trims` = stft_b1 3, stft_b2 3, o2_b1s1 3, o2_b2s1 3, maf 2, load 2, rpm 2, ltft_b1 1, ltft_b2 1, coolant 1, fuel_status 1. `PRESETS.warmup` = rpm 2, coolant 1, iat 1, stft_b1 2, stft_b2 2, ltft_b1 1, ltft_b2 1, load 2, fuel_status 1. `PRESETS.coldstart` = its nine as now, then fuel_status 1.

- [ ] **Step 1:** Change the three `toEqual` expectations (presets.test.ts, scheduler.test.ts) to the lists above; run `npx vitest run test/obd/presets.test.ts test/obd/scheduler.test.ts`; expect FAIL.
- [ ] **Step 2:** Change `presets.ts`. Run the same; expect PASS.
- [ ] **Step 3:** The fixtures are inputs for the summariser, not tests of the presets: `driveFixture.ts` and `coldstartFixture.ts` each get their own `const FIXTURE_PIDS: { key: string; weight: number }[]` with the list the preset had before this change, used for the header and the weights in place of `PRESETS.*` / `presetWeights(*)`. The committed `.jsonl` files must not change: `git status --short server/test/data` is empty after `npx vitest run test/obd/summary.test.ts` passes.
- [ ] **Step 4:** `logger.test.ts:471,487` test the RPM watch that runs when RPM is not in the weights: give them the old `trims` weights as a literal (no `rpm`). Run `npx vitest run test/obd`; expect PASS.
- [ ] **Step 5:** Commit: `obd: the trims, warmup and coldstart presets log what a comparison needs`.

### Task 3: `compare.ts`

**Files:**
- Create: `server/src/obd/compare.ts`, `server/test/obd/compare.test.ts`
- Modify: `server/src/obd/summary.ts` (export what `compare.ts` reuses: the line guards, `startWall`, `lastM`, `clock`, `columns`; no behaviour change)

**Interfaces:**
- Produces: `export function compareSessions(a: Session, b: Session): string` (`Session` from `summary.ts`; the name printed is `header.session`), and the constants `HOLD_MS = { rpm: 5000, load: 5000, fuel_status: 15000, coolant: 60000, ltft: 60000 }`, `WARM_C = 80`, `CLOSED_LOOP = 2`, `MIN_CELL_SAMPLES = 10`.

The answer's shape, exactly (tests pin it):

```
OBD log comparison: fuel trims by operating cell (readings only). Difference = b − a.
a: <session> "<label>" (preset <p>), started <local time>, <clock> long; filters: warm (coolant ≥ 80 °C); closed loop (fuel status 2).
b: <session> "<label>" (preset <p>), started <local time>, <clock> long; filters: warm (coolant ≥ 80 °C); closed loop not known (no fuel status in this log).
Short-term trim samples used: a <used> of <all> (<n> cold, <n> open loop, <n> no RPM near); b <used> of <all>.
Cells: RPM band and load band.
Total = short-term + long-term trim.

Bank 1 (%):
cell                    n a  STFT a  LTFT a  total a  n b  STFT b  LTFT b  total b  diff
idle <1000, load <30    120     1.2     3.4      4.6  110    -0.5     3.0      2.5  -2.1
3000+, load 60+           4     2.0     3.0      5.0   12     1.0     3.0      4.0  too few
```

The band labels use an en dash: `1000–1999`, `load 30–59`.

- No coolant in a log: `not by temperature (no coolant in this log)` in place of the warm filter. Filter lines that differ between a and b add the line `Note: the two logs are not filtered alike.`
- No load in either log: `Cells: RPM band only (no load in <a|b|a and b>).` and labels without the load part.
- No long-term trim in a log: the line `<a|b> has no long-term trim: its total is the short-term trim.` after the `Total =` line, and `-` in its LTFT column.
- Not-used reasons, printed only when not zero, in this order: `no RPM near`, `no load near`, `no coolant near`, `cold`, `no fuel status near`, `open loop`, `no long-term trim near`.
- A side with n 0 in a cell prints `-` for its three means.
- Numbers: one decimal; the difference with its sign (`+1.3`, `-2.1`, `0.0`).
- A log with no short-term trim sample: after the two log lines, `No fuel trims to compare: <a|b> holds no short-term fuel trim.` and nothing more.
- No sample used in either log for a bank: `Bank <n>: no sample passed the filters.` in place of its table.

- [ ] **Step 1: Write the failing tests** in `compare.test.ts`, building sessions in memory with a helper `log(opts)` that emits samples at fixed steps (no files). One test per bullet above and per Review Focus line 1, 2, 4, 5, plus: the difference is `b − a` (a total 4.6, b total 2.5 → `-2.1`); a join does not cross a gap (an RPM sample 2 s away on the other side of a gap is not used: `no RPM near`); the nearest sample wins over an earlier one; a cell with 9 samples in one log is `too few`, with 10 it prints the difference; no verdict word in any answer (`/lean|rich|fixed|better|worse/i` does not match). The long-log test builds 40 000 samples per log and must finish inside vitest's default 5 s.
- [ ] **Step 2:** `npx vitest run test/obd/compare.test.ts`; expect FAIL (no module).
- [ ] **Step 3: Implement `compareSessions`.** Per log: split samples by PID into arrays sorted by `m`; `nearest(list, m, holdMs, gaps)` by binary search, rejecting a candidate when a gap lies between the two times (`g.m0 < max && g.m1 > min`); walk each bank's short-term samples through the checks in the reason order above; accumulate per cell.
- [ ] **Step 4:** Run the test file; expect PASS. `npm run typecheck`.
- [ ] **Step 5:** Commit: `obd: compare the fuel trims of two logs by operating cell`.

### Task 4: The tool and the CLI

**Files:**
- Modify: `server/src/obd/tools.ts` (the input, the action, the registration), `server/src/obd/cli.ts` (`compare`, the usage)
- Modify: `server/test/obd/tools.test.ts`

**Interfaces:**
- Consumes: `compareSessions(a, b)` from Task 3.
- Produces: `LogCompareInput = { a, b }` (each `z.string().min(1).max(200)`), `ObdActions.logCompare(args: { a: string; b: string }): Promise<string>`, tool `obd_log_compare` (read-only annotations, audit `job` = `"<a> vs <b>"`, each cleaned to 80), CLI `compare <a> <b>`.

- [ ] **Step 1: Failing tests** in `tools.test.ts`: `OBD_TOOLS` has nine names and `props("obd_log_compare")` is `["a", "b"]`; two session files written to the temp data folder compare with no recorder running and none started; a path, an unknown name and the same name twice are each `[invalid_arguments]`; a session with no end line while a recorder records it starts with `Log <name> is still recording; it is compared up to now.`; a session with no end line and a torn last line compares (Review Focus 3); the CLI's `compare a b` prints the tool's text, and `compare a` exits 2.
- [ ] **Step 2:** Run; expect FAIL.
- [ ] **Step 3:** Implement. `logCompare` resolves both names through `listSessions(dir)` exactly as `logRead` does (one shared private helper), throws `invalidArguments("Give two different OBD logs.")` for the same name, and asks `recording()` only when a listed session has not ended.
- [ ] **Step 4:** `(cd server && npm run typecheck && npm test)`; expect PASS.
- [ ] **Step 5:** Commit: `obd: obd_log_compare and the CLI's compare`.

### Task 5: The skill, the changelog, the suites

**Files:**
- Modify: `skills/bimmer-bridge/SKILL.md` (the OBD section: nine tools, the list, one bullet on when to compare), `CHANGELOG.md` (Unreleased)

- [ ] **Step 1:** The skill's bullet: compare two logs of the same preset with `obd_log_compare`; say which filters applied and treat `too few` cells as no reading.
- [ ] **Step 2:** `CHANGELOG.md`, Unreleased: the tool, the CLI command, the preset changes, and that only a log at the car shows whether the engine answers PID 03.
- [ ] **Step 3:** Run `(cd server && npm run typecheck && npm test)`, `(cd ediabasd && zig build replay fixtures)` then `(cd server && npm run typecheck:tools && npm run test:tools)`, and `scripts/check-no-bmw-files.sh && scripts/check-public-tree.sh`; all pass.
- [ ] **Step 4:** Commit: `docs(obd): the skill and the changelog for obd_log_compare`.
