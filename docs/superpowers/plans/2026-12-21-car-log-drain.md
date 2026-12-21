# Car log, drain accounting, dated wake-ups, drain read, cold-start log: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give the bridge a car log, exact drain figures, dated wake-up rows, a one-tool drain read and a cold-start log preset, so a car session's hand-off needs no hand work.

**Architecture:** All in the MCP server (`mac-mcp/`). Three new pure modules (`carLog.ts`, `wakeDating.ts`, `chargeAccounting.ts`) and one orchestration module (`drainRead.ts`); the existing views (`formatHistory.ts`, `formatBattery.ts`, `sessionDiff.ts`, `trend.ts`) call them. The reader part adds a preset and summary sections under `mac-mcp/src/obd/` and tightens `policy/obd.json`. Nothing new is sent to the car.

**Tech Stack:** TypeScript (Node 24), vitest, zod, the MCP SDK already in `mac-mcp/`.

**Spec:** `docs/superpowers/specs/2026-12-21-car-log-drain-design.md`

## Global Constraints

- One task is one branch from current `origin/main` and one pull request. Work in your own git worktree (`git worktree add .worktrees/<name> -b <branch> origin/main` from `/Users/ryan/projects/bimmer-bridge`), never in the shared checkout; never switch branches there.
- In a new worktree, once: `git submodule update --init --reference ../../third_party/ediabaslib third_party/ediabaslib`, `(cd mac-mcp && npm ci)`, `npm --prefix vm-watch ci`.
- Before pushing: `(cd mac-mcp && npm run typecheck && npm test && npm run typecheck:dev && npm run test:dev)` all pass. The pre-push hook runs these too; do not use `--no-verify`.
- `dev/skips.json` pins skipped tests by `file:line`. If you add lines above a pinned `skip` in a test file, update its pin.
- A new tool name goes in every list: `mac-mcp/test/server.test.ts`, `mac-mcp/test/nativeTools.test.ts`, `dev/check-staged-server.mjs`, `dev/test/check-staged-server.test.ts`, `docs/tools.md`, `README.md`, `mac-mcp/README.md`, `skills/bimmer-bridge/SKILL.md`.
- No policy file gains an allowance. No engine (`ediabasd/`, `kline/`, `gate/`) change. No `VERSION` change, no changelog entry, no tag.
- Times print with `localTime` / `storedTime` (`formatCommon.ts`): `2026-12-16 12:46`.
- A figure the bridge calculates is printed with the word `calculated`; a time it estimates with `about` or `no later than`. No line states a cause of the drain.
- A store never fails a tool call: a file error is logged through the server's `log` and the view prints without the extra.
- Commit messages follow the repo's style (`feat(car-log): …`, `docs(…): …`). Open the PR with `gh pr create`; do not merge it.

## Review Focus

1. `car-log.json` hand-edited into invalid JSON or a non-list: `car_log_add` refuses and leaves the file untouched; every view prints as if the log were empty. (Task 1)
2. A `fuse_in` with no earlier `fuse_out`, two `fuse_out` of one fuse in a row, a removed event: state derivation takes the latest live event per fuse and never throws. (Task 1)
3. A local time that does not exist or is ambiguous at a clock change (`2026-03-29 01:30`), a day-only event, a time 6 minutes ahead: refused or placed by the stated rule, never an `Invalid Date` in a view. (Task 1)
4. Block 3 with a counter restart inside it, placeholder counters (`0xFFFFFFFF`), one row, or no row: nothing older than the restart is dated, no `NaN` time prints. (Task 2)
5. Charge counters lower than in the earlier read, a counter missing in one read, reads under 6 h apart: no mA line, and the line says why. (Task 3)

---

## File Structure

| File | Responsibility |
|---|---|
| `mac-mcp/src/carLog.ts` (new) | The car log's file, validation, and pure state functions |
| `mac-mcp/src/wakeDating.ts` (new) | Clock times for KGM wake-up rows; sleeps between wake-ups |
| `mac-mcp/src/chargeAccounting.ts` (new) | Charge counters between two reads and the calculated average |
| `mac-mcp/src/drainRead.ts` (new) | The drain read's steps and what a car session already holds |
| `mac-mcp/src/formatHistory.ts`, `formatBattery.ts`, `sessionDiff.ts`, `trend.ts` | Call the modules above from the existing views |
| `mac-mcp/src/server.ts` | Tool registration and wiring only |
| `mac-mcp/src/obd/presets.ts`, `summary.ts`, `session.ts`, `tools.ts`, `format.ts`, `policy/obd.json` | The cold-start preset and the reader items |

---

### Task 1: Car log store and tools (PR 1)

Branch `feat/car-log`. Spec §5 (the store, the three tools, the derived state; not its "Use in the views").

**Files:**
- Create: `mac-mcp/src/carLog.ts`, `mac-mcp/test/carLog.test.ts`
- Modify: `mac-mcp/src/server.ts` (parts, three `registerTool` calls after `ediabas_trend`, one instructions line), the tool-name lists and docs in Global Constraints
- Test: `mac-mcp/test/carLog.test.ts`, `mac-mcp/test/tools.test.ts` (a `car_log` describe block)

**Interfaces — Produces:**

```ts
export const CAR_LOG_FILE = "car-log.json";
export const CAR_LOG_MAX = 2000;
export const CAR_EVENT_KINDS = ["fuse_out", "fuse_in", "locked", "unlocked", "drive", "battery_registered", "faults_cleared", "charger_on", "charger_off", "note"] as const;
export type CarEventKind = (typeof CAR_EVENT_KINDS)[number];
export interface CarEvent { id: string; at: string; day: boolean; kind: CarEventKind; item?: string; modules?: string[]; note?: string; added: string; removed?: string }
export interface NewCarEvent { kind: CarEventKind; at?: string; item?: string; modules?: string[]; note?: string }
/** `at` as given by a tool: ISO 8601 with a zone, `YYYY-MM-DD HH:MM` local, or `YYYY-MM-DD`; undefined = now. Throws invalidArguments. */
export function parseWhen(text: string | undefined, now: number): { at: string; day: boolean };
/** The event's time in ms; a `day` event is 12:00 local of its date. */
export function eventTime(e: CarEvent): number;
export class CarLogStore {
  constructor(path: string, now?: () => number, log?: (m: string) => void);
  /** Live (not removed) events, oldest first by eventTime; [] when the file is missing or unusable (logged once). */
  events(): CarEvent[];
  /** Appends; throws invalidArguments for a bad event, configError when the file exists but is unusable or full. */
  add(e: NewCarEvent): CarEvent;
  /** Marks removed; throws invalidArguments for an unknown or already removed id. */
  remove(id: string): CarEvent;
}
export function fusesOut(events: CarEvent[], t: number): { item: string; since: CarEvent; modules: string[] }[];
export function unpowered(events: CarEvent[], t: number): { ecu: string; reason: string }[];
export function eventsBetween(events: CarEvent[], from: number, to: number): CarEvent[];
/** `2026-12-16 12:46  fuse out F36 (PGS_65_2); drain test  [e7]`; a day event prints `2026-12-16 (time not given)`. */
export function eventLine(e: CarEvent): string;
/** `Out now: F36 since 2026-12-16 12:46 (PGS_65_2); F51 since 2026-12-16 (time not given) (DWA_E65).` or `No fuse is logged as out.` */
export function openLine(events: CarEvent[], t: number): string;
export interface BridgeSpan { from: string; to: string; what: "cable session" | "reader log" }
export function carLogList(events: CarEvent[], spans: BridgeSpan[], opts: { last: number; since?: string }, now: number): string;
```

Rules the tests pin: `item` matches `/^F\d{1,3}$/i` and is stored upper-case; `modules` are 1–64 characters of `[A-Za-z0-9_]`, stored upper-case, at most 8; `note` at most 200 characters, trimmed; a time more than 5 minutes after `now` is refused; `reason` is `F51 out since 2026-12-16 (car log)` for a day event and `F36 out since 2026-12-16 12:46 (car log)` otherwise; the file is written through a temporary file and `renameSync` in the same folder.

Server: `car_log_add` and `car_log_remove` carry annotations `{ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }`; `car_log_list` uses `READ_ONLY`. All three run through `run(...)` so they are audited; none calls `preflight` or `policy.require()`. `car_log_list` builds its cable-session spans from `parts.snapshots` (a session's first and last stored read) and its reader-log spans from `listSessions` in `obd/summary.ts` when `<dataDir>/obd-logs` exists. Add to the server instructions: `car_log_add records what the user did to the car (a fuse out or in, locked, a drive); it writes a file on this Mac and sends nothing.`

- [ ] **Step 1: Write the failing tests** in `mac-mcp/test/carLog.test.ts`:

```ts
it("adds an event with the next id and reads it back oldest first", () => {
  const store = new CarLogStore(path, () => Date.parse("2026-12-21T00:40:11Z"));
  const a = store.add({ kind: "fuse_out", at: "2026-12-16T12:46:00Z", item: "f36", modules: ["pgs_65_2"], note: " drain test " });
  expect(a).toMatchObject({ id: "e1", at: "2026-12-16T12:46:00Z", day: false, item: "F36", modules: ["PGS_65_2"], note: "drain test", added: "2026-12-21T00:40:11Z" });
  store.add({ kind: "fuse_out", at: "2026-11-30", item: "F51", modules: ["DWA_E65"] });
  expect(store.events().map((e) => e.id)).toEqual(["e2", "e1"]);
});
it("says which fuses are out and which modules that unpowers", () => {
  // F36 out 30/11, in 15/12 21:26, out 16/12 12:46; F51 out 16/12 (day only)
  expect(fusesOut(events, Date.parse("2026-12-16T00:00:00Z")).map((f) => f.item)).toEqual([]);
  expect(unpowered(events, Date.parse("2026-12-20T22:29:00Z"))).toEqual([
    { ecu: "PGS_65_2", reason: expect.stringMatching(/^F36 out since 2026-12-16 \d\d:46 \(car log\)$/) },
    { ecu: "DWA_E65", reason: "F51 out since 2026-12-16 (car log)" },
  ]);
});
it("keeps a fuse's modules from its last fuse_out that named them", ...);
it("refuses: a fuse kind without item, modules on locked, a time 6 minutes ahead, 2026-13-01, an unknown id", ...);
it("leaves an unusable file untouched: add throws config_error, events() is []", () => {
  writeFileSync(path, "{ not json");
  expect(() => store.add({ kind: "locked" })).toThrow(/car-log\.json/);
  expect(readFileSync(path, "utf8")).toBe("{ not json");
  expect(store.events()).toEqual([]);
});
it("a fuse_in with no fuse_out, two fuse_out in a row and a removed event do not throw", ...);
it("refuses a local time that does not exist (2026-03-29 01:30 in Europe/London)", ...); // run with TZ set in the test, as other tests in this suite do; skip the assertion when the zone has no such gap
```

And in `tools.test.ts`: `car_log_add` then `car_log_list` shows the event, a cable-session span marked `bridge`, and the `Out now:` line; `car_log_remove` then `car_log_list` no longer shows it; each call's audit line ends ok; none of the three sends a job (the stub backend records no call).

- [ ] **Step 2: Run** `(cd mac-mcp && npx vitest run test/carLog.test.ts)` — expected: fails, module not found.
- [ ] **Step 3: Implement `carLog.ts`** to the interface above.
- [ ] **Step 4: Register the three tools in `server.ts`** (`parts.carLog: CarLogStore`, built in the server's start-up beside `snapshots` with `join(config.dataDir, CAR_LOG_FILE)`), update the name lists and the docs (a "Car log" section in `docs/tools.md` with the file format; one row per tool in the skill's table).
- [ ] **Step 5: Run the four suites** of Global Constraints — expected: all pass.
- [ ] **Step 6: Commit, push, open the PR** titled `car log: dated events the owner records, and three tools (car_log_add, car_log_list, car_log_remove)`.

---

### Task 2: Dated wake-up rows (PR 2)

Branch `feat/wake-row-dating`. Spec §7 without "Sleep windows" pairing and without the car-log annotation (Task 4).

**Files:**
- Create: `mac-mcp/src/wakeDating.ts`, `mac-mcp/test/wakeDating.test.ts`
- Modify: `mac-mcp/src/formatHistory.ts` (export what the dating needs from a `Rec`: its counter and its km; a "When" column in the block 3 and block 1 tables; replace `DATING_NOTE`), `mac-mcp/src/historyStore.ts` (`ViewContext.readAt?: number`, ms), `mac-mcp/src/faults.ts` (set `readAt` where the context is built), `mac-mcp/src/sessionDiff.ts` (`wakeUpSection`: new rows with times), `mac-mcp/src/sessionReport.ts` (pass the stored read's `at`), `docs/tools.md`, the skill's `references/playbooks/wake-cause.md` and `battery-drain.md`
- Test: `mac-mcp/test/wakeDating.test.ts`, the existing `formatHistory` and `sessionDiff` tests

**Interfaces — Produces:**

```ts
export const ANCHOR_TOLERANCE_MS = 15 * 60_000;
export const WAKE_CLUSTER_GAP_MS = 60 * 60_000;
export interface DatedRow { rec: Rec; /** ms, or null when not dated. */ at: number | null; /** Why not dated. */ why?: "restart" | "no counter" | "mileage below the dated rows" }
export interface Dating { rows: DatedRow[]; quality: "checked" | "upper-bound"; /** One line for the view: the check and its result, or why there is none. */ note: string }
/** `records` newest first, as parseBlock gives block 3. `check`: an earlier read's block 3 and its time. */
export function dateBlock3(records: Rec[], readAt: number, check?: { records: Rec[]; readAt: number }): Dating;
/** Block 1 rows from block 3's anchor: dated only when the row's km is at or above the oldest dated block-3 row's. */
export function dateBlock1(records: Rec[], block3: Dating): DatedRow[];
/** `about 2026-12-16 07:37`, `no later than 2026-12-16 07:37`, or `–`. */
export function whenText(row: DatedRow, quality: Dating["quality"]): string;
/** The sleeps (gaps between wake-ups; rows under WAKE_CLUSTER_GAP_MS apart are one wake-up) that end after `since`, newest first. */
export function sleepsSince(rows: DatedRow[], since: number): { from: number; to: number }[];
```

`quality` is `checked` when `check` is given, both reads have a newest row with a counter, and `|(rel₁ now − rel₁ then) − (readAt now − readAt then)| ≤ ANCHOR_TOLERANCE_MS` (a restart between the reads fails this by itself); the note then reads `Times: the cluster's counter, anchored on the newest row as this read's own wake-up; checked against the read of 2026-12-04 20:13: 2 min apart over 16.1 days.` Otherwise `upper-bound`, and the note says which condition failed.

- [ ] **Step 1: Write the failing tests** with the values measured from the stored reads (build `Rec`s through `parseBlock` on a synthetic block-3 result):

```ts
const READ_20 = Date.parse("2026-12-20T22:29:03Z"), READ_04 = Date.parse("2026-12-04T20:13:03Z");
// now: 1759936, 1493916, 1360857, 1328692, 1324758, 1139615   then: 369500, 368945, 5, 1558, 860075
it("dates rows from the newest row and checks the counter against the earlier read", () => {
  const d = dateBlock3(now, READ_20, { records: then, readAt: READ_04 });
  expect(d.quality).toBe("checked");
  expect(d.note).toMatch(/2 min apart over 16\.1 days/);
  expect(new Date(d.rows[0]!.at!).toISOString()).toBe("2026-12-20T22:29:03.000Z");
  expect(new Date(d.rows[2]!.at!).toISOString()).toBe("2026-12-16T07:37:44.000Z"); // 1360857
  expect(new Date(d.rows[3]!.at!).toISOString()).toBe("2026-12-15T22:41:39.000Z"); // 1328692
  expect(new Date(d.rows[4]!.at!).toISOString()).toBe("2026-12-15T21:36:05.000Z"); // 1324758
});
it("dates nothing at or beyond a counter restart", () => {
  const d = dateBlock3(then, READ_04); // 369500, 368945, 5, 1558, 860075
  expect(d.rows.map((r) => r.at === null)).toEqual([false, false, false, true, true]);
  expect(d.rows[3]!.why).toBe("restart");
  expect(d.quality).toBe("upper-bound");
});
it("is upper-bound when the check is 20 minutes out, and says so", ...);
it("placeholder counters, one row and no rows give no NaN time", ...);
it("block 1 rows below the oldest dated block-3 row's km are not dated", ...);
it("groups rows under an hour apart into one wake-up and lists the sleeps between", () => {
  // rows at 22:24, 20:40, 20:15 and the day before 12:00 → sleeps [20:40→22:24], [12:00→20:15]
});
```

Plus: the block-3 view prints a `When` column and the note; `ediabas_changes`' wake-up section lists each new row as `    about 2026-12-16 07:37  PGS` and no longer prints "rows cannot be dated".

- [ ] **Step 2: Run** `(cd mac-mcp && npx vitest run test/wakeDating.test.ts)` — expected: fails, module not found.
- [ ] **Step 3: Implement `wakeDating.ts`**, then the view changes. The view's check is `ctx.previous` (the history store's baseline, with its `at`); block 1 takes block 3 from `ctx.batch`. With no `readAt` in the context a view prints no times.
- [ ] **Step 4: Run the four suites** — expected: all pass (update existing snapshots of the block views deliberately, reading each diff).
- [ ] **Step 5: Commit, push, open the PR** titled `wake-up rows get clock times: the cluster's counter anchored on the read's own wake-up`. Put the desk evidence of spec §4 in the PR body.

---

### Task 3: Drain accounting (PR 3)

Branch `feat/drain-accounting`. Spec §6. Starts once the other session's PR from `fix/changes-not-occurred-battery-filler` is on `main` (it edits the same two files).

**Files:**
- Create: `mac-mcp/src/chargeAccounting.ts`, `mac-mcp/test/chargeAccounting.test.ts`
- Modify: `mac-mcp/src/formatBattery.ts` (`cycleShiftText`), `mac-mcp/src/sessionDiff.ts` (Battery section), `mac-mcp/src/trend.ts` (two columns and their source lines), `docs/tools.md`, the skill's `battery-drain.md`
- Test: `mac-mcp/test/chargeAccounting.test.ts`, the existing `formatBattery`, `sessionDiff` and `trend` tests

**Interfaces — Produces:**

```ts
/** Reads less than this apart give no average. */
export const MIN_CHARGE_SPAN_MS = 6 * 3_600_000;
export interface ChargeDelta {
  /** `    total discharge: 25.632 → 111.266 Ah (+85.634)` and so on, one per counter read in both. */
  lines: string[];
  /** Engine-off discharge in Ah and the average in mA; undefined with `why` when it cannot be calculated. */
  off?: { ah: number; hours: number; mA: number };
  why?: string;
}
/** `prev` and `cur` are the stored N62_TUE STATUS_SYSTEMCHECK_PM_INFO_1 reads. */
export function chargeBetween(prev: SnapshotRead, cur: SnapshotRead): ChargeDelta;
/** `calculated: discharge with the engine off 82.434 Ah over 386.3 h between the reads = 213 mA on average (…)`. */
export function chargeText(d: ChargeDelta): string[];
```

Counters: `STAT_BATTERIELADUNG_GESAMT_WERT`, `STAT_BATTERIEENTLADUNG_GESAMT_WERT`, `STAT_BATTENTLADUNG_GESAMT_BEI_MOTOR_LAEUFT_WERT`. `off.ah = Δdischarge − Δrunning`; `hours` from the two reads' `at`; `mA` rounded to a whole number.

`cycleShiftText(before, cur)` returns the spec's block for N > 0 (first line `N new (count exact: K cycles overlap)`, K = `cur.length − N`; then one numbered line per cycle, newest first; then `totals:` with counts, largest first); `0 new` and the two not-countable texts are unchanged.

- [ ] **Step 1: Write the failing tests:**

```ts
it("calculates the engine-off average between two reads", () => {
  const d = chargeBetween(read("2026-12-04T20:13:03Z", { charge: 832.744, discharge: 25.632, running: 0.878 }), read("2026-12-20T22:29:03Z", { charge: 936.437, discharge: 111.266, running: 4.078 }));
  expect(d.off).toEqual({ ah: expect.closeTo(82.434, 3), hours: expect.closeTo(386.267, 2), mA: 213 });
  expect(chargeText(d).at(-1)).toMatch(/^ *calculated: discharge with the engine off 82\.434 Ah over 386\.3 h between the reads = 213 mA on average/);
});
it("gives no average and says why: a counter lower than before, a counter missing, reads 5 h apart", ...);
it("numbers the new cycles newest first and totals them", () => {
  expect(cycleShiftText(before, cur)).toBe(["2 new (count exact: 29 cycles overlap)", "  1 no violation, no standing consumer", "  2 80–200 mA, no standing consumer", "  totals: 1× no violation, no standing consumer; 1× 80–200 mA, no standing consumer"].join("\n"));
});
```

Plus: `ediabas_changes` prints the charge lines under Battery; `ediabas_trend` has the columns `New cycles` (`2: 1× 80–200 mA`, `0`, or `?` without a previous row) and `Off-drain mA (calc)` and names their sources under the table.

- [ ] **Step 2: Run** `(cd mac-mcp && npx vitest run test/chargeAccounting.test.ts)` — expected: fails.
- [ ] **Step 3: Implement**, then wire the views.
- [ ] **Step 4: Run the four suites** — expected: all pass.
- [ ] **Step 5: Commit, push, open the PR** titled `drain accounting: numbered new sleep cycles with totals, and the average discharge between reads`.

---

### Task 4: The car log in the views, and sleep windows (PR 4)

Branch `feat/car-log-views`. Spec §5 "Use in the views" and §7 "Sleep windows". Starts when tasks 1, 2 and 3 are on `main`.

**Files:**
- Modify: `mac-mcp/src/server.ts` (the effective silent list), `mac-mcp/src/sessionDiff.ts`, `mac-mcp/src/trend.ts`, `mac-mcp/src/formatHistory.ts` (fuses out on a dated row), docs and the skill's playbooks
- Test: the existing `tools`, `sessionDiff`, `trend` tests

**Interfaces — Consumes:** Task 1's `CarLogStore`, `fusesOut`, `unpowered`, `eventsBetween`, `eventLine`; Task 2's `dateBlock3`, `sleepsSince`, `whenText`; Task 3's `cycleShiftText`, `completedCycleValues`.

**Produces:**

```ts
// sessionDiff.ts
export interface DiffExtras { carLog?: CarEvent[]; earlier?: (ecu: string, job: string, args: string) => SnapshotRead | undefined }
export function diffSessions(cur: MergedSnapshot, prev: MergedSnapshot, offsets: OdometerOffsets, extras?: DiffExtras): string;
// trend.ts: TrendOptions gains `carLog?: CarEvent[]`
// historyStore.ts: ViewContext gains `carLog?: CarEvent[]`
```

Behaviour:

- **The read each line compares with** (spec §6, last paragraph): `DiffExtras` gains `earlier?: (ecu: string, job: string, args: string) => SnapshotRead | undefined`, which the server builds over the stored sessions older than the previous one, newest first. `pairOf` and every other place that takes the previous session's read use it when the previous session lacks the read; such a line ends ` (not read in the session of 2026-12-13 19:09)`. `ediabas_changes` and `ediabas_session_report` pass it. Test with the shape of the owner's reads: a session with the drain jobs, then a sweep-only session, then a session with both: the sleep-cycle, charge and wake-up lines compare the third with the first and say so; the fault lines compare the third with the second.
- `server.ts`: one function gives the silent list for a call: the settings' `expectedSilent`, then `unpowered(carLog.events(), now)` for modules the settings do not name. Every place that passes `expectedSilent` today uses it.
- `ediabas_changes`: a `Car log` section after the first line: `between the reads:` with `eventLine` per event (or `no event logged`), then `out at <earlier read>:` and `out at <later read>:` lists. In the fault and info sections, a `not compared: … not read in this session` line for a module unpowered at that read gains ` (F51 out since 2026-12-16, car log)`.
- Sleep windows: under `Sleep cycles`, when block 3 was read in both sessions, did not wrap (`wrapLines` is empty) and the number of sleeps since the earlier read equals the number of new cycles: `  estimate, paired in order (wake-up rows under 60 min apart are one wake-up):` then per cycle `    1 no violation…: about 2026-12-17 20:37 → 2026-12-20 22:24; out: F36, F51`. Otherwise one line: `  not paired with wake-ups: N new cycles, M sleeps between dated wake-ups` (or the reason there are no dated rows).
- `ediabas_trend`: the Notes cell of a bridge row lists the events since the previous row (`eventLine` without the id, `; ` between, cut at 200 characters with `…`); the "session notes are not stored yet" line goes.
- A dated row in the block views and in `ediabas_changes` gains `; out: F36` when the log has a fuse out at its time.

- [ ] **Step 1: Write the failing tests:** `ediabas_read_faults` on a module the log unpowers prints `expected: F51 out since 2026-12-16 (car log)` and a settings entry for the same module wins; `diffSessions` with a log prints the three `Car log` parts; pairing prints for 3 new cycles and 3 sleeps and does not for 3 and 2, and not when the block wrapped; the trend's Notes cell; with an empty or unusable log every view prints exactly as before this task (assert equality with the output without `extras`).
- [ ] **Step 2: Run them** — expected: fail.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the four suites** — expected: all pass.
- [ ] **Step 5: Commit, push, open the PR** titled `the car log in the views: expected silence from a pulled fuse, events between reads, sleep cycles paired with wake-ups`.

---

### Task 5: The drain read (PR 5)

Branch `feat/drain-read`. Spec §8. Starts when task 4 is on `main`.

**Files:**
- Create: `mac-mcp/src/drainRead.ts`, `mac-mcp/test/drainRead.test.ts`
- Modify: `mac-mcp/src/server.ts` (`ediabas_drain_read`, in `CAR_TOOLS` and `ONE_CALL_TOOLS`, `NARROW_HINT`), the tool-name lists, `docs/tools.md`, `docs/at-the-car.md`, the skill (`SKILL.md`, `battery-drain.md`: the daily read becomes this tool)
- Test: `mac-mcp/test/drainRead.test.ts`, `mac-mcp/test/tools.test.ts`

**Interfaces — Produces:**

```ts
export const DRAIN_STEP_SECONDS = 12; // a step's worst case, from the read of 2026-11-30
export const DRAIN_BATCH: readonly { ecu: string; job: string }[]; // KGM_60 BLOCK_1, BLOCK_3; N62_TUE PM_INFO_1, PM_INFO_2, STATUS_IBS_MESSWERTE
export const DRAIN_MAX_EXTRA = 5;
export type DrainStep = 1 | 2 | 3;
/** The steps the car session's stored reads do not cover yet, in order. `session` null = nothing held. */
export function drainStepsLeft(session: SessionSnapshot | null, extraEcus: string[]): DrainStep[];
/** True when a step may start `elapsedMs` into a call with this budget; the call's first step always may. */
export function mayStart(elapsedMs: number, budgetSeconds: number, first: boolean): boolean; // elapsed + DRAIN_STEP_SECONDS*1000 <= budget*1000
```

A step is held when the session has: step 1, every read of `DRAIN_BATCH`; step 2, `N62_TUE:FS_LESEN` and `<ECU>:FS_LESEN` for each extra; step 3, `KGM_60:FS_LESEN` and `KGM_60:IS_LESEN`.

The tool: no car session running → the sweep's "run ediabas_vehicle_status first" refusal, nothing sent. Each step calls the same functions the existing tools call (`runJobBatch` for step 1; `readFaults` with `details: true` for step 2 on `["N62_TUE", ...ecus]`; `readFaults` with `includeInfoMemory: true, details: true` for step 3 on `["KGM_60"]`) with the same dependencies those tools pass, so policy, pre-flight, the telegram check, the silent list and the stores apply unchanged. A step that throws ends the call with that error; its reads are then not held, so the next call repeats it. Output when steps remain: one line per step done in this call, then `Steps left: 3. Call ediabas_drain_read again.` Output when none remain: `Drain read complete (car session of <start>).`, the comparison (`diffSessions` with the car log, as `ediabas_changes` builds it, or its "nothing to compare" text), then `Full views: ediabas_session_report.`

- [ ] **Step 1: Write the failing tests:** `drainStepsLeft` for an empty session, one holding step 1, one holding all, and with an extra module; `mayStart(0, 25, true)`, `(12_000, 25, false)` true, `(24_000, 25, false)` false; through the server with the stub backend: no car session → refusal and no job sent; a first call runs steps 1 and 2 (stub clock advances 12 s per step) and says step 3 is left; the second call runs step 3 and prints the comparison; a third call sends nothing and prints the comparison; a refused job in step 2 leaves step 2 to do; a second concurrent call is `ediabas_busy`.
- [ ] **Step 2: Run** `(cd mac-mcp && npx vitest run test/drainRead.test.ts)` — expected: fails.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the four suites** — expected: all pass.
- [ ] **Step 5: Commit, push, open the PR** titled `ediabas_drain_read: the standard drain read in one tool, compared with the last read`.

---

### Task 6: Cold-start preset and the reader items (PR 6)

Branch `feat/obd-coldstart`. Spec §9. Starts when the LE helper's pull requests are on `main` (they edit `obd/tools.ts`, `obd/daemon.ts` and the reader settings).

**Files:**
- Modify: `mac-mcp/src/obd/presets.ts`, `obd/tools.ts` (`LogStartInput`, the 10-minute default for `coldstart`), `obd/summary.ts` and `obd/format.ts` (the three sections; the `obd_health` line), `obd/session.ts` (`init`), `policy/obd.json`, `policy/obd-cases.json`, `docs/obd.md`, `docs/tools.md`, the skill's OBD section
- Test: `mac-mcp/test/obd/` (presets, summary, session, policy), a new fixture `mac-mcp/test/data/obd/coldstart-10min.jsonl` generated by a short script in the test's own folder (rpm 1,100 falling to 750 by 60 s; coolant 10 °C rising 2 °C a minute; trims per bank differing by 3 %)

**Interfaces — Produces:**

```ts
// presets.ts
export type PresetName = "drive" | "warmup" | "trims" | "coldstart";
PRESETS.coldstart = rpm 4, stft_b1 3, stft_b2 3, load 2, coolant 1, iat 1, ltft_b1 1, ltft_b2 1, throttle 1
export const COLDSTART_MAX_MINUTES = 10;
// summary.ts
export interface ColdStart { idle: { fromSec: number; mean: number; min: number; max: number; n: number }[]; coolant: { minute: number; mean: number; risePerMin: number | null }[]; to80: { sec: number } | { lastC: number; atSec: number }; trims: { minute: number; stftB1: number | null; stftB2: number | null; ltftB1: number | null; ltftB2: number | null }[] }
export function coldStart(lines: SessionLine[]): ColdStart | null; // null when the log has no rpm or coolant sample
```

Behaviour: a log whose session header names the preset `coldstart` gets the three tables in `obd_log_stop` and `obd_log_read`, headed `Cold start (readings only):`; the stop summary of every log ends with `Unplug the reader when you are done: it keeps the engine and gearbox modules answering with the key out.` `policy/obd.json`: `"responseCount": false` for `01` and `02`; the cases gain `010C1` and `0200001` refused (`shape`). `ElmSession.init` sends `ATZ` with `firstTimeoutMs`. `obd_health` adds under the supported list: `PIDs the car does not list are still read when asked: on this car the engine answers 06 to 09 and 11 though its list omits them.` only when one of those is absent from the list.

- [ ] **Step 1: Write the failing tests:** the preset's weights and that `obd_log_start { preset: "coldstart" }` asks the recorder for a 10-minute limit while an explicit `maxMinutes: 5` wins; `coldStart` on the fixture gives 12 idle buckets with the first mean near 1,100 and the last near 750, a coolant rise of about 2 °C a minute, `to80` as `{ lastC, atSec }`, and bank trims 3 % apart; a `drive` log has no cold-start section; `buildRequest({ service: 1, pid: 0x0c, responses: 1 })` is refused with the shipped policy; a fake reader that answers `ATZ` after 6 s passes `init`.
- [ ] **Step 2: Run them** — expected: fail.
- [ ] **Step 3: Implement.** Check every reader of `policy/obd.json` (`grep -rn "obd.json\|obd-cases"`): a pinned hash or a second parser of the cases must follow the change.
- [ ] **Step 4: Run the four suites**, plus `(cd ediabasd && zig build test -Drequire_test_ecu=true --summary all)` only if step 3 found a Zig reader of the policy — expected: all pass.
- [ ] **Step 5: Commit, push, open the PR** titled `obd: cold-start preset and summary; response counts refused; the reader's first reply gets 12 s`. In `docs/obd.md` add the cold-start steps: plug the reader in that morning before the first start, start the log, start the engine, let it idle 10 minutes, stop the log, unplug the reader.

---

## Not in this plan

- The LE helper, the sweep and `ediabas_changes` fixes (other sessions).
- A version bump and release notes (Ryan's, at the release).
- At-car proof of the drain read, the cold-start log and a third dating check (spec §11).
