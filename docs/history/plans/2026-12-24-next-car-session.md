# The next session at the car: cable reads, INPA's pages for the trace, then the reader

Ryan runs every step. Claude Desktop reads the car through the bridge; Claude Code is closed until the
cable is out of the car. It takes parts of [2026-12-21-next-car-visits.md](2026-12-21-next-car-visits.md),
none of which has been run, and adds the INPA pages. Where a step and the
[standing checklist](../../at-the-car/README.md) differ, the checklist wins.

**Goal:** one visit, about 45 minutes, that gives: the drain data; a trace of INPA's own bytes for the reads
of draft PR #201 and for the next ones; and the check that the reader answers after a log.

## Order, and why

1. **Cable on the Mac first, engine off.** The drain read must be the first module read after the car has
   rested: every wake-up adds rows to the history it reads.
2. **Then INPA in the VM, engine running.** The body pages while the engine warms, the engine pages once it is warm.
3. **Then the reader**, on the same warm engine.

## At the desk

- [ ] In the VM, INPA closed: `TraceSize = 32767`, `TraceHistory = 20`, `IfhTrace = 3` in `EDIABAS.INI`.
      INPA wrote about 100 KB of trace a second on 2026-12-24, so one 16 MB file lasts under 3 minutes.
- [ ] `bridge_health` in Claude Desktop, restarted since the last `scripts/update-mac.sh`: no `WARNING` line.
      The Mac stays on main's build; PR #201 is not on it.
- [ ] Warm the pre-flight cache (the checklist's item).
- [ ] D75 (`startWithinSeconds`): confirm it, or let this visit's sweep decide.
- [ ] Close every Claude Code session.

## Part 1: the cable on the Mac (ignition on, engine off, about 4 minutes)

Car rested, charger on, reader out of the socket.

- [ ] 1.1 Cable into the Mac and the car. `bridge_health`: `cable: free`.
- [ ] 1.2 Ignition on, note the time. `ediabas_vehicle_status` first: it is also the known way round a late
      first echo.
- [ ] 1.3 `ediabas_drain_read` until `Drain read complete`. Keep its comparison whole.
- [ ] 1.4 `ediabas_sweep` with `census: true` until it says it is done. Expected silent: `DWA_E65` (F51 out) and
      `PGS_65_2` (F36 out).
- [ ] 1.5 Ignition off. Charger off the car before the engine is started.

**Stop:** `frame_refused`, `telegram_not_allowed`, `telegram_check_unavailable` or `ediabas_request_lost` ends
the bridge's part: ignition off, nothing retried or unlatched at the car. Part 2 can still be done.

## Part 2: INPA in the VM (engine running, about 15 minutes)

Outdoors, car level, in Park, handbrake on. Pass the cable to the VM in UTM's USB menu, then start the engine.

**Only `F5` (Read status) from each module's first menu. Never `F6` (Activate), and nothing named clear, delete,
write, reset or set.** Wait about 5 seconds on each page and take a photo. `F10` goes back.

| # | Module in INPA (E60 menu) | Keys | What the trace gives | Expected request |
|---|---|---|---|---|
| 2.1 | Body → *Chassi Gateway Module* | `F5`, `F7` MPM | the micro power module: its relay, the timers to switch standing loads off, what woke it | `30 20 01` |
| 2.2 | same | `F5` ZV / Door locks | the lock state of each door | `30 27 01`, `30 28 01` |
| 2.3 | same | `F4` Light | entry and puddle lights | `30 21 01`, `30 22 01` |
| 2.4 | Body → *Light Switch Module With AHL* | `F5`, `F1` inputs and outputs | switch inputs and their voltages | `30 06 01`, `30 07 01` |
| 2.5 | same | `F5` Hour meter read | the module's and the lights' hours | `30 03 01`, `30 04 01` |
| 2.6 | Body → *Air-Conditioning Control* | `F5`, `F1` analog input | cabin and evaporator temperatures | `30 05 01`, `30 01 01` |
| 2.7 | same | `F5` I/O-Status | which outputs are on, such as the water pump | `30 05 01`, `30 04 01` |
| 2.8 | Engine → *ME 9 For N62*, **engine warm** | `F5`, `Shift`+`F4` Oil values | PR #201: the oil values | `30 0E 01` |
| 2.9 | same | `F5` analog value 3 | PR #201: the rear O2 voltages | `30 48 01`, `30 45 01` |
| 2.10 | same, only if a menu with *disa values* is offered | *disa values* | throttle angle and pedal voltages | `30 4E 01`, `30 4C 01`, `30 46 01`, `30 47 01` |

- If time is short: 2.8, 2.9 and 2.1, in that order.
- The keys are from INPA's script files, except the engine's, which were also seen on 2026-12-24. **If a screen
  shows something else, the screen wins:** photograph it and go on.
- An empty page or an error is a result: the car may not have that part, the micro power module for one.
- [ ] Close INPA. Engine left idling for part 3. Cable out of the car.

**Do not open the engine's Powermanagement page (`Shift`+`F2`).** On it `F5` registers a battery replacement and `F6`
resets the histogram (`F7` and `F8` start and stop a measuring mode): a wrong key changes the battery data the drain work rests on. The bridge reads the same values.

Checked in INPA's script files on 2026-12-24: the jobs of the pages in the table only read, and each expected request is
the one in that job's SGBD file.

**Also not opened, on purpose:** the air suspension (its status menu has two write keys, `F4` and `F7`) and the light
module's energy saving mode (INPA shows it on an Activate page). Both are plain reads that need no trace.

## Part 3: the reader (engine warm, idling, about 8 minutes)

- [ ] 3.1 Reader into the socket. `obd_health`.
- [ ] 3.2 `obd_log_start` with `preset: "warmidle"` and `maxMinutes: 4`, let it reach its limit.
- [ ] 3.3 A minute later, `obd_read` of `rpm` and `coolant`, **with no new pairing**. This is the check of PR #200:
      before it, the reader stopped answering after a log.
- [ ] 3.4 `obd_log_start` with `preset: "trims"`, stopped by hand after about 2 minutes with `obd_log_stop`; a
      minute later `obd_read` again. Note whether PID 03 has values.
- [ ] 3.5 Engine off, reader out. `car_log_add` for the charger, the lock and any fuse put back.

## Afterwards, at the desk

- [ ] In the VM `Start-Service sshd` if it was restarted. Claude Code copies `C:\EDIABAS\TRACE\ifh*` to this Mac.
      Traces and photos can hold the VIN: never into the repo.
- [ ] Each page's requests against the table. **PR #201** can be merged, on Ryan's word, when 2.8 and 2.9 show
      exactly the expected bytes. Another `$30` request there: its entry is reviewed again first.
- [ ] The trace's oil reply against the photo; it also settles whether `STATUS_MESSWERTE` holds the two mean levels at
      bytes 45 and 46.
- [ ] A second PR for what 2.1 to 2.7 and 2.10 confirm, one reviewed telegram at a time, each checked in the
      SGBD files as PR #201's were. Ryan picks which.
- [ ] Results in `docs/history/results/`; then update the Mac, and the new jobs' own first run at the next visit.

## Left for other days

- The purge check for draft PR #173: it needs two builds in one visit.
- The reader over Bluetooth LE, and a cold-start log before the first start of a morning.
- The history memories of `DWA_E65` and `PGS_65_2`: silent while their fuses are out.
