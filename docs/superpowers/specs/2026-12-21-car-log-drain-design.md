# Car log, drain accounting, dated wake-ups, drain read, cold-start log: design

2026-12-21. From Claude Desktop's feedback on the car session of 2026-12-20 (six points), Ryan's
"build all 5" of the same night, and a desk check of the stored reads.

## 1. Why

The session of 20/12 was handed off with two mistakes a tool could have prevented: `DWA_E65` and
`PGS_65_2` were reported as silent modules, though their fuses (F51, F36) were out on purpose. The
drain figures (new sleep cycles, average discharge) were worked out by hand. The wake-up rows
could not be tied to what Ryan did to the car. No drive or cold start could be logged.

The bridge already stores every read (`<dataDir>/sessions/`), counts new sleep cycles
(`formatBattery.ts` `cyclesShift`) and compares two sessions (`sessionDiff.ts`). What it lacks is
what happened to the car between reads, and a few derived figures.

## 2. Goals, non-goals, anti-goals

Goals:

1. A **car log**: dated events the owner or Claude records (fuse out/in, locked, a drive, battery
   registered, faults cleared). The bridge's views use it.
2. **Drain accounting**: a numbered list of the new sleep cycles with totals, and the average
   discharge between two reads from the DME's charge counters.
3. **Dated wake-up rows**: an approximate clock time on each KGM wake-up row.
4. **One drain read**: a single tool for the standard read, compared with the last one.
5. **Cold-start log**: a reader preset and a summary for the first 10 minutes from key-on.

Non-goals:

- The Bluetooth LE helper (its own design, `2026-12-20-obd-ble-helper-design.md`, another session).
- The fixes to `ediabas_changes` "new" for a fault that has not occurred, the battery filler days,
  the sweep's second try and the VVT fault read (another session, branches
  `fix/changes-not-occurred-battery-filler`, `fix/sweep-no-job-second-try`).
- A version bump, tag or release (Ryan's).
- Any conclusion about the drain. The tools print readings, counts and calculated figures marked
  as calculated; what they mean is the owner's call, as everywhere in the bridge.

Anti-goals:

- **Nothing may watch the car overnight.** No tool leaves the reader or the cable in the car to
  observe the drain: it would keep the car awake and spoil the test. The cold-start steps say to
  plug the reader in that morning; a log's stop summary says to unplug it.
- **No new send to the car** beyond jobs and PIDs the policies already allow. No policy file gains
  an allowance; `policy/obd.json` loses one (response counts).
- No figure printed as a module's reading when the bridge calculated it.

## 3. Constraints

- TypeScript in `mac-mcp/` only (plus `policy/obd.json`, docs and the skill). No engine change.
- The stores never fail a tool call: a file error is logged and the view prints without the extra.
- Times print in the Mac's local zone as the other views do (`localTime`, `storedTime`).
- Two other sessions have open branches in `mac-mcp/src/sessionDiff.ts`, `formatBattery.ts`,
  `sweep.ts`, `obd/` and `config.ts`. Each part below is its own PR from current `main`; a PR's
  branch is updated with `main` after another PR lands and CI reruns before it merges.

## 4. Approaches

**Car log entry.** (a) A hand-kept JSON file like `trend-seed.json`; (b) tools that write a file
on the Mac; (c) the bridge inferring events from the car (CAS lock ring buffer). Chosen: **(b)**,
with the file still hand-editable. Claude Desktop cannot edit a file on the Mac, and the session of
20/12 ran from Claude Code, so both need a tool. (c) fails because the ring buffer has no times.
Cable sessions and reader logs are not written to the log: `car_log_list` reads them from the
stores that already hold them.

**Dating wake-up rows.** (a) Read the cluster's counter now: no allowed job does (checked in
KGM_60, KOMB60, CAS, N62_TUE on 2026-12-21; `CAS STATUS_WAKEUP_HISTORY` is refused, it starts a
routine). (b) Anchor on the newest block-3 row, which is the wake-up the read itself caused.
Chosen: **(b)**. Desk evidence from the stored reads: between the reads of 04/12 20:13 and 20/12
22:29 the newest row's counter advanced 1,390,436 s (386.23 h) against 386.27 h on the clock, and
the three PGS rows of 20/12 date to 15/12 21:36, 15/12 22:41 and 16/12 07:37, inside the window in
which F36 was in (15/12 21:26 to 16/12 12:46). The counter restarts (the read of 04/12 holds rows
at 5 s and at 860,075 s), so rows older than a restart are not dated.

**Drain read.** (a) One long call; (b) a call with a time budget that reads what the car session
does not hold yet and is repeated until done, as `ediabas_sweep` is. Chosen: **(b)**: the whole
read took 37 s on 2026-11-30, over the 25 s the sweep allows a call.

**Cold-start log.** (a) A new tool; (b) a fourth preset of `obd_log_start` and a section in the
log's summary. Chosen: **(b)**: the recorder, the engine-off rule and the session files stay as
they are.

## 5. Part 1: the car log

File `<dataDir>/car-log.json`: a JSON list, at most 2,000 events, written whole through a
temporary file and a rename.

```json
{ "id": "e7", "at": "2026-12-16T12:46:00Z", "day": false, "kind": "fuse_out", "item": "F36",
  "modules": ["PGS_65_2"], "note": "drain test", "added": "2026-12-21T00:40:11Z" }
```

- `kind`: `fuse_out`, `fuse_in`, `locked`, `unlocked`, `drive`, `battery_registered`,
  `faults_cleared`, `charger_on`, `charger_off`, `note`.
- `item`: required for the fuse kinds (`F` and 1 to 3 digits, upper-cased), absent otherwise.
- `modules`: only with `fuse_out`: the SGBD names the fuse powers (0 to 8). A later `fuse_out` of
  the same item without `modules` keeps the last ones given.
- `at`: ISO 8601 UTC to the second. `day: true` when only the date was given: `at` is then the
  date itself (`YYYY-MM-DD`), the event is placed at 12:00 local of that date, or at the time it
  was added when that is earlier (an event cannot happen after it is recorded), and it prints as
  a date with "(time not given)".
- `removed`: set by `car_log_remove`; a removed event is kept in the file and used nowhere.
- `id`: `e<n>`, n one more than the highest ever used.

Tools (all write or read only the file; nothing is sent to the car, no engine is started):

| Tool | Arguments | Does |
|---|---|---|
| `car_log_add` | `kind`, `at?` (ISO with zone, `YYYY-MM-DD HH:MM` local, or `YYYY-MM-DD`; default now), `item?`, `modules?`, `note?` (≤ 200) | Appends one event; refuses a time more than 5 minutes ahead, a fuse kind without `item`, `modules` on another kind. Prints the event and what is open now. |
| `car_log_list` | `last?` (1–200, default 30), `since?` (date) | The events oldest first with ids, between them the bridge's own cable sessions (first to last stored read) and reader logs (from `<dataDir>/obd-logs`), marked `bridge`; then what is open now. |
| `car_log_remove` | `id` | Marks the event removed. |

Derived state (`carLog.ts`, pure functions over the events):

- `fusesOut(events, t)`: each fuse out at time `t`, with the time it went out and its modules.
- `unpowered(events, t)`: `{ ecu, reason }[]`, reason `F51 out since 2026-12-16 (car log)`.
- `eventsBetween(events, from, to)`.

Use in the views (part 4 of the build order, after the other session's fixes are on `main`):

- **A silent module.** `ediabas_read_faults`, `ediabas_jobs`, `ediabas_sweep`, `ediabas_census`
  and the module check take `expectedSilent` from the settings plus `unpowered(events, now)`, so
  `DWA_E65` prints "no answer, expected: F51 out since 2026-12-16 (car log)".
- **`ediabas_changes`** gains a "Car log" section: the events between the two reads and the fuses
  out at each read; a module read in one session only carries the fuse that explains it.
- **`ediabas_trend`** fills its Notes column (today "session notes are not stored yet") with the
  events since the previous row.
- **Dated wake-up rows** (part 3) carry the fuses out at their time.

## 6. Part 2: drain accounting

**New sleep cycles.** `cycleShiftText` prints, for N new cycles, a numbered list newest first and
the totals per code:

```
10 new (count exact: 21 cycles overlap)
  1 no violation, no standing consumer
  2 80–200 mA, no standing consumer
  …
  totals: 8× no violation, no standing consumer; 2× 80–200 mA, no standing consumer
```

The ambiguous and not-comparable cases keep their present wording.

**Charge between two reads** (`ediabas_changes`, new "Charge" lines in the Battery section; values
from `N62_TUE STATUS_SYSTEMCHECK_PM_INFO_1`): total charge, total discharge and discharge with the
engine running, each `old → new Ah (delta)`; then

```
calculated: discharge with the engine off 82.4 Ah over 386.3 h between the reads = 213 mA on average
(the hours include any time the engine ran; counters from the DME, the division is the bridge's)
```

Not printed when a counter is missing in either read, went down (a registration resets them), or
the reads are less than 6 h apart; the line then says why.

**`ediabas_trend`** gains two columns: "New cycles" (count, then the non-zero codes with counts)
and "Off-drain mA (calc)", each against the previous bridge row.

**The read each line compares with.** `ediabas_changes` compares with the previous car session,
and prints "not read in the previous session" for a job that session lacks. On 20/12 that hid the
whole drain comparison: the session before it (13/12) was a fault sweep, and the last drain read
was on 04/12. Every line of `ediabas_changes` (faults, info memory, wake-ups, sleep cycles,
battery, charge, mileage) therefore falls back, for a job the previous session lacks, to the
newest earlier session that holds it. Each line already prints the two reads' times, so the line
says which read it used; a line that fell back adds "(not read in the session of <previous>)".

## 7. Part 3: dated wake-up rows

`wakeDating.ts`: `dateRows(records, readAt, check?)` for block 3.

- Rows are newest first. The anchor is row 1; a row's time is `readAt − (rel₁ − relᵢ)`.
- Going from newer to older, the first row whose counter is higher than the row before it marks a
  restart: that row and every older one are not dated ("before the counter restarted").
- `check` is the previous stored read's block 3 (the history store's baseline). When no restart
  lies between and `|Δrel − Δclock| ≤ 15 min`, times print as "about 2026-12-16 07:37"; the view names the
  check ("counter checked against the read of 2026-12-04 20:13: 2 min apart over 16.1 days").
  Otherwise times print as "no later than 2026-12-16 07:37" and the view says why.
- Block 1 rows are dated from the same call's block 3 anchor, and only when the row's mileage is at
  or above the oldest dated block-3 row's (older rows may predate a restart).

Shown in the KGM block 3 and block 1 views (a "When" column), in `ediabas_changes` (new rows with
their times, in place of the "rows cannot be dated" note) and, with the car log, the fuses out at
each row's time.

**Sleep windows (an estimate, marked so).** Wake-up rows less than 60 minutes apart are one
wake-up; the gaps between wake-ups are sleeps. When block 3 has not wrapped since the previous
read and the number of sleeps since it equals the number of new sleep cycles, `ediabas_changes`
pairs them in order: "cycle 3 (80–200 mA): about 2026-12-16 07:37 → 12:47; F36 in". When the counts
differ it prints both counts and pairs nothing.

## 8. Part 4: the drain read

`ediabas_drain_read`, arguments `ecus?` (0 to 5 more modules for the fault read),
`budgetSeconds?` (10–30, default 25). It needs a running car session (`ediabas_vehicle_status`
first), as the sweep does.

Steps, each skipped when the current car session already holds its reads:

1. One batch: `KGM_60` history blocks 1 and 3, `N62_TUE` `PM_INFO_1`, `PM_INFO_2`,
   `STATUS_IBS_MESSWERTE`.
2. Fault memory with details of `N62_TUE` (this is where 0x2DED's detail comes from) and of `ecus`.
3. `KGM_60` fault and info memory with details, in its own request.

Every request goes through the checks `ediabas_jobs` and `ediabas_read_faults` use (policy,
pre-flight, the telegram check); a refusal stops the call as it does there. After a step, if the
budget is spent, the call ends with "call ediabas_drain_read again". When all three are held it
prints the comparison with the previous read (`ediabas_changes`' text) first, then one line per
step; the full views stay in `ediabas_session_report`.

## 9. Part 5: the cold-start log and the reader

- Preset `coldstart` for `obd_log_start`: rpm 4, stft_b1 3, stft_b2 3, load 2, coolant 1, iat 1,
  ltft_b1 1, ltft_b2 1, throttle 1; default time limit 10 minutes. At about 250 ms a request, rpm
  comes about every second and the short-term trims every 1.5 s; the slow values every 4 to 5 s.
- The summary of a `coldstart` log gains three sections, each a table of readings, no verdict:
  idle speed per 10 s for the first 2 minutes (mean, min, max); coolant per minute with the rise
  in °C per minute and the time to 80 °C or the value at the end; trims per bank per minute.
- `policy/obd.json`: `responseCount` false for services 01 and 02, with its cases: a request with
  a response count is refused. (On this car the gearbox answers first, so a count of 1 returns its
  refusal and hides the engine's value. The bridge never sent one; the at-car script did.)
- `ElmSession.init` waits for the reader's first reply (`ATZ`) as long as for the first car reply
  (12 s, not 3 s): on 20/12 it came after 5 to 7 s.
- PIDs 06 to 09 and 11 are already in the PID table and are read whether or not the car's
  supported list names them; `obd_health` says so under its list.

This part starts when the LE helper is on `main`, and is proven at the car.

## 10. Build order

| PR | Part | Files (main ones) | Waits for |
|---|---|---|---|
| 1 | Car log store and tools | `carLog.ts` (new), `server.ts` | – |
| 2 | Dated wake-up rows | `wakeDating.ts` (new), `formatHistory.ts`, `sessionDiff.ts` | – |
| 3 | Drain accounting | `formatBattery.ts`, `sessionDiff.ts`, `trend.ts` | the other session's `fix/changes-…` PR |
| 4 | Car log in the views, sleep windows | `sessionDiff.ts`, `server.ts`, `trend.ts` | 1, 2, 3 |
| 5 | Drain read | `drainRead.ts` (new), `server.ts` | 4 |
| 6 | Cold-start preset, reader items | `obd/presets.ts`, `obd/summary.ts`, `obd/session.ts`, `policy/obd.json` | the LE helper PRs |

Each PR carries its tests, `docs/tools.md`, the README's tool list, the skill's tool table, and the
tool-name lists (`mac-mcp/test/server.test.ts`, `mac-mcp/test/nativeTools.test.ts`,
`dev/check-staged-server.mjs`, `dev/test/check-staged-server.test.ts`).

## 11. What only the car can show

- The first drain read through the tool (its three steps inside the budget, the comparison).
- A cold-start log (needs the LE helper working at the car).
- Whether the dating check holds on a third read (it is printed on every read, so a drift shows).

## 12. Left to the builder

File-internal names, the exact wording of lines not quoted above, table layout of the cold-start
sections, and how `car_log_list` finds the reader logs' start and end.
