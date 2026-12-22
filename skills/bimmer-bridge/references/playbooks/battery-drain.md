# Playbook: battery-drain evidence

*Recorded on a 2005 E61 550i: other cars' ECUs and jobs differ, so check yours with
`ediabas_list_ecus` and `ediabas_describe`.*

The E61 this was written for has a recurring battery drain. The aim is to gather evidence in
one short session, not to diagnose from the readings alone: interpretation belongs to the user
(and to their car-specific skill, if they have one, such as a `bmw-e61` skill). The session routine in `../../SKILL.md` applies; this file adds only what is specific.

**What the bridge can and cannot show** (general knowledge, not from this car): no bridge read
measures the parasitic current. Reading the car keeps its buses awake, so the car is not
asleep while it is being read. The bridge's evidence is history: wake-up reasons, fault and
info memory, and battery history where a module keeps it. The current itself is measured with
a meter or clamp with the car asleep, which is the user's to do.

**Status: run on the E61 on 2026-11-23.** The jobs below were found at the desk on 2026-11-21/22
and tried at the car on 2026-11-23. Descriptions, results and what each returned are in
`../job-cookbook.md`; modules are in `../ecu-map.md`. On the E61 (2026-11-23):

| File | Job | Result at the car |
|---|---|---|
| `E60` | `IDENT_FUNKTIONAL`, `FS_LESEN_FUNKTIONAL` | answered, about 4 s each; refused by the policy since 0.9.1 (see `../../SKILL.md` step 3) |
| `KGM_60` | `STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1`, `_2`, `_3` | answered (see the cookbook) |
| `D_MOTOR` (resolves to `N62_TUE`) | `FS_LESEN` | answered: `2EF4`, and `2DED` (quiescent-current violation, stored) |
| `CAS` | `STATUS_WUP` | answered; its approval is pinned in `reviewedJobs` in the engine's config (without it the job is `job_needs_review`) |
| `CAS` | `STATUS_WAKEUP_HISTORY`, `STATUS_KLEMMENVERHINDERER`, `STATUS_KL15_ABSCHALTUNG` | not supported by this car's CAS (2026-11-23); their approvals were removed from `reviewedJobs` |
| `MPM_60` | any | not on this car's bus (2026-11-23): `IFH-0009`; its `STATUS_AD_WERTE_LESEN` approval was removed |
| `CAS` | `STATUS_PA_WUP` | answered |
| `KOMB60` | `STATUS_KL30_H_ZAEHLER` | answered (hours counter) |
| `IHKA60` | `STATUS_VERBRAUCHERREDUZIERUNG` | answered (minute counters) |

An approval by name approves nothing: each must be the pinned `ECU:JOB@<hash>` line
`ediabas_describe` prints. What each job returns is whatever the car sends; do not describe it
from the name.

The engine file on this car is `N62_TUE` (reached through `D_MOTOR`; `../ecu-map.md`).

## Before the ignition goes on

- Ask the user what they have seen: flat after how many days, warnings, recent work, and whether the
  battery is on a charger. This decides which reads matter.
- Check the chosen jobs with `ediabas_describe` and `job`. Drop any refused or "needs review"
  job; show the user its description, but do not hold the session for it.
- Pick a short list: the `KGM_60` history blocks and the fault memory of the modules involved
  (names from `../ecu-map.md`).

## With the ignition on

On the E61, in this order:

1. `KGM_60` history blocks 1 to 3 in one `ediabas_jobs` call. Block 1 gives a `STAT_VERURSACHER`
   address per record, block 3 `STAT_WECKER_SG_ID` addresses (2026-11-23, recording 0016; 0x27
   is PGS by the addresses in `../ecu-map.md`). What they mean for the drain is the user's call.
   Pass `results` to trim them.
2. `ediabas_read_faults` on the modules the history names, and `D_MOTOR` (it held the
   quiescent-current code `2DED` on 2026-11-23).
3. Fault detail (`FS_LESEN_DETAIL`) for a quiescent-current code such as `2DED`: use
   `ediabas_read_faults` with `details: true` on `N62_TUE`. The detail holds the minutes the
   closed-circuit current spent at 80-200 mA, 200-1000 mA and over 1000 mA, and the operating
   time (`F_CODE` is sent as the decimal, 11757; confirmed at the car 2026-11-29). Its mileage is
   on the DME's own odometer, about 4,800 mi above the dash on this car (`../job-cookbook.md`).
4. Battery history from the engine module: `N62_TUE` `STATUS_SYSTEMCHECK_PM_INFO_1`,
   `STATUS_SYSTEMCHECK_PM_INFO_2` and `STATUS_IBS_MESSWERTE` in one `ediabas_jobs` batch. The result
   comes as sections: battery capacity, health and charge with a five-day history; the mileage of
   the last four battery registrations (and a fifth field that is not one); mileage history; charge balance; time in charge and
   temperature bands; the closed-circuit current of the last 32 sleep cycles, decoded with the
   SGBD's `STAT_RUHESTROM` table and grouped; the battery sensor's temperature, voltage and
   current; sensor error counters. Confirmed at the car 2026-11-29, with `STATUS_UBATT` and
   `STATUS_BATTERIEINTEGRATOR`: any field the view does not place appears on its `other:` line,
   and `raw: true` shows everything (`../job-cookbook.md`, "At the car, 2026-11-29"). A battery registration resets SOH, the charge
   counters and the band histograms, but not the 32-cycle record or the IBS counters: read before
   registering. What the closed-circuit values mean for the drain is the user's call.
   The car's voltage is `STATUS_IBS_MESSWERTE` / `STATUS_UBATT` (or `NVE_65`
   `STATUS_BORDNETZSPANNUNG`), never the cable's KL30, which reads 12.000 V whatever the car does.
5. If the history names PGS (0x27): `PGS_65_2` `FS_LESEN_DETAIL` for its fault, `IS_LESEN`,
   `STATUS_PGS_WUP` and `STATUS_TAGE_WUP` for each door handle. Described at the desk
   (2026-11-23): see "Desk, 2026-11-23" in `../job-cookbook.md`. `FS_LESEN_DETAIL` (`details:
   true`) ran at the car on 2026-11-29, the rest not yet; PGS fault mileage is on the DME's scale.

## The daily read (drain test, from 2026-11-30)

When the user reads the car once a day to see whether the drain, the wake-ups and the clock
resets stop, the read is one tool: after `ediabas_vehicle_status`, call `ediabas_drain_read`, and
again while it says `Steps left: … Call ediabas_drain_read again.`, until it says `Drain read
complete`. It runs the read done by hand on 2026-11-30 (five calls in about 37 s, no latch) in up
to three steps of at most about 12 s each, within its time budget (25 s by default):

1. One request: `KGM_60` `STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1` and `_BLOCK_3` (block 3 names the
   modules; block 1 takes its names from it), `N62_TUE` `STATUS_SYSTEMCHECK_PM_INFO_1`,
   `_PM_INFO_2` and `STATUS_IBS_MESSWERTE`.
2. The fault memory with details of `N62_TUE` (the detail of `2DED`) and of the modules the user
   names (`ecus`, up to five).
3. `KGM_60` fault and info memory with details, in its own request, so its info details never
   compete with the other modules' fault details for the 20-detail cap.

A step the car session already holds is skipped (a fault list counts only with the details of its
codes, so a sweep's lists do not), and so is a step the tool already ran in it, so a call after a
pause in the same car session does only what is left. A step that is refused ends the call with the
refusal: report it and do not call again with the same `ecus` (never retry a refusal). A cancelled
call, or an error the user has dealt with, is done again by the next call. A step whose read did not come back says `Not stored in
step N: …`, is not run again in that car session, and the end reads `Drain read done, with reads
missing` with those lines: report them, do not retry. After `Stopped: step N
ended with [code]` (a latch, `cable_in_use`, a timeout) do not call it again: report it. When
complete, the answer is `ediabas_changes`' comparison with the previous read (or its text when
there is nothing to compare); the full views are in `ediabas_session_report`. Add block 2, when the
user wants the per-period counts, with `ediabas_jobs` after it. Nothing stays plugged into the car overnight: the
cable comes out of the OBD port after every read (`../../SKILL.md`, step 6).

Do not add `STATUS_GWSZ_ANZEIGE` or any job not yet shown allowed (`../job-cookbook.md`): a refusal
must not stop the day's batch.

- **Compare with yesterday from the views, not by hand.** The `KGM_60` blocks mark rows `*` that
  were not in the read from the last earlier car session; the battery view says how many sleep
  cycles are new, and prints `PM_INFO_2` beside the previous read. A trimmed (`results`) read is
  not compared, and each view says when and why it did not compare ("Not compared with an earlier
  read: …"). A second MCP
  server on the store starts its own car session and can shift the stored earlier read. KGM block 2 record 0 is the open period: its counts grow during the day, so
  it shows as new on most reads.
- **`PM_INFO_2`'s day history did not shift between 29/11 and 30/11** (only "now" changed). Seen on
  this car; the cause is not known. Do not explain it.
- **A sleep-cycle count needs 8 of the 31 completed cycles to overlap** (`AKTUELL`, the cycle in
  progress, is not compared), so at most 23 new cycles can be counted. The
  record can repeat (for example all 0); the view then says "N or more"; a different-length read is not
  compared. A count lists the new cycles, numbered newest first, and totals them per code. Report it
  as printed.
- **The engine-off average between two reads is the bridge's calculation.** `ediabas_changes`
  prints the DME's charge counters (`PM_INFO_1`: total charge, total discharge, discharge with the
  engine running) old → new, then `calculated: discharge with the engine off … = N mA on average`:
  the counters are the DME's, the division is the bridge's, and the hours include any time the
  engine ran. Report it as calculated, never as a measured current. It is left out, with the reason,
  when a battery was registered between the reads, a counter or the last registration is missing, a
  counter went down (a battery registration resets them), the reads are less than 6 h apart, or the
  engine-running counter rose more than total discharge. `ediabas_trend` shows the same figure per
  row (`Off-drain mA (calc)`) and the new cycles (`New cycles`). An average does not say what drew
  the current.
- **The info memory read** (`KGM_60`, with details) prints a frequency and two timers per code, not
  necessarily a mileage. Location texts 9445 to 944C are known; 944D, 944E and 9450 print
  `(no text in KGM_60.prg)`: the SGBD has no row for them, so that is not a decoding error
  (`../job-cookbook.md`, "Drain-test read, 2026-11-30").
- **A module the user has unpowered** (F36 out, `PGS_65_2`) answers `IFH-0009`: report it as
  expected and do not ask for a retry.
- **Clock resets (the owner's reference, BMW SI B 62 02 10, as summarised in the 2026-11-30
  session notes; not confirmed by the bridge).** A lost clock together with KOMBI fault `A559`
  (Klemme30g_f_Abschaltung) means the KGM switched terminal 30g-f off. The SI names as triggers: the
  car not asleep 60 min after terminal R off, more than 30 wake-ups, the battery at its start
  limit. `KGM_60` info memory 9448 and 9449 (MPM AUS CTR_CBR, MPM AUS KLR) are the 30g-f switch-off
  records, 9445 and 9446 the corresponding RES records (same notes). `KOMB60` `A559` shows
  "frequency: not counted" and keeps its old stamp (the KOMB does not count repeats), so its stamp
  does not date the latest cut (same notes). The bridge reads no clock: "Rel. time" in the KGM tables is the
  instrument cluster's seconds counter, and the SGBD does not say what it counts from. The `When`
  column dates the wake-up rows from that counter, anchored on the read's own wake-up (`about …`
  when checked against the earlier read, `no later than …` otherwise; `–` before a counter
  restart): see `wake-cause.md`.
- **The fuse-pull pattern.** Per the owner's 2026-11-30 session notes (read through the bridge on
  29/11 and 30/11; the raw reads are not in this repo), with F36 = PGS out: `PM_INFO_1`'s newest
  sleep cycles read 0, `2DED` (the DME's quiescent-current fault, CDKPMRUHV; see the cookbook) did not come back, PGS no longer appears among block 3's wakers, and
  `PGS_65_2` answers `IFH-0009` (expected).

## After

- Log what is done to the car as it happens (`car_log_add`: a fuse out with the modules it powers,
  locked, the charger), so the views can use it: `ediabas_changes` lists the events between the
  reads and the fuses out at each, a module the log has unpowered is expected silent, and a dated
  wake-up row names the fuses out at its time.
- The complete `ediabas_drain_read` answer is `ediabas_changes`' text (after a read by hand, run
  `ediabas_changes`): new and gone faults, new wake-ups and sleep
  cycles, battery and mileage against the previous session. It states differences, not causes.
  A drain job the previous session lacks (a fault sweep in between) is compared with the newest
  earlier session that has it, and the line says which. When the wake-up rows and the new sleep
  cycles agree in number it pairs them in order, an estimate of when each sleep was; report it as
  that, with the fuses out it names.
  `ediabas_session_report` with `save: true` files the session as markdown.
- Report readings and faults as returned, and what could not be read and why. Do not claim a
  cause the readings do not show.
- Tell the user which names and result fields were confirmed, for `../ecu-map.md` and
  `../job-cookbook.md`.
