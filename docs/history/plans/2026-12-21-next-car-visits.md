# The next visits to the car: the cable's owed reads, then the reader over Bluetooth LE

> **For agentic workers:** this is a visit plan, not a build plan. Ryan runs every step at the car, in Claude Desktop. Claude Code runs nothing against the car and is closed for the visits. No engine, cable-layer, gate, policy or server code changes in this plan. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run at the car everything that was merged or held since the session of 2026-12-20 and has not met the car, in an order that keeps each ignition window short: the cable's reads first (the drain read, the one-pass sweep with the census, the purge check for draft PR #173), then the reader's Bluetooth LE side, then a cold-start log on a later morning.

**This plan adds no procedure of its own where a checklist already has one.** It puts the existing ones in order, says what each window holds, and names what to write down. Where a step below and its checklist differ, the checklist wins.

**Sources:**

- the standing checklist, [at-the-car/README.md](../../at-the-car/README.md), and the reader's, [at-the-car/obd-checklist.md](../../at-the-car/obd-checklist.md#bluetooth-le-not-yet-run);
- "Check: purge only when pending", which is on draft PR #173's branch only (`perf/purge-when-pending`, in its `docs/at-the-car/README.md`), decision D11 of [2026-12-21-sweep-one-pass.md](2026-12-21-sweep-one-pass.md);
- [CHANGELOG.md](../../../CHANGELOG.md), "Unreleased" and "What changed in 0.17.0", which say what has not been at the car;
- [the car log and drain design, section 11](../specs/2026-12-21-car-log-drain-design.md#11-what-only-the-car-can-show);
- [the late first echo spike](../spikes/2026-12-11-late-first-echo.md#summary);
- [tools.md](../../tools.md) for each tool, [obd.md](../../obd.md) for the reader.

## What is owed at the car

| # | What | Where its steps are | Visit |
|---|---|---|---|
| 1 | The first `ediabas_drain_read`: its three steps inside the budget, and the comparison it prints | [tools.md](../../tools.md#ediabas_drain_read); the checklist's "daily drain read" item | 1, window 1 |
| 2 | Wake-up dating on a third read: does the note under the block 3 table still say `checked against the read of …`, and how far apart | [tools.md, "Wake-up row times"](../../tools.md#ediabas_changes) | 1, window 1 |
| 3 | The sleep-cycle and wake-up pairing in `ediabas_changes` (on the 2026-12-20 data block 3 had wrapped, so it printed no pairing) | [tools.md](../../tools.md#ediabas_changes), `Sleep cycles` | 1, window 1 |
| 4 | The sweep sending modules in groups, and `census: true` in the same pass | [tools.md](../../tools.md#the-sweep) | 1, both windows |
| 5 | The purge check: the same reads on main's build and on the draft's | PR #173's branch, "Check: purge only when pending" | 1, both windows |
| 6 | The first exchange after the cable is plugged in: on time or late | [the spike](../spikes/2026-12-11-late-first-echo.md#summary) | 1, window 1 (observed only) |
| 7 | The reader over Bluetooth LE, steps L1 to L4, L5 if there is time | [obd-checklist.md](../../at-the-car/obd-checklist.md#bluetooth-le-not-yet-run) | 2 |
| 8 | Whether the engine answers PID 03 (fuel system status), and the presets' real rates | a `trims` log, step 2.6 below | 2 |
| 9 | A cold-start log | [obd.md](../../obd.md#a-cold-start-log) | 3 |

Not in this plan: the first reader run's unanswered items (A7, A8 and step 4 in [the record](../results/2026-12-20-obd-first-run.md)), the reader's standby draw, and anything in the VM.

## Open before visit 1 (Ryan)

1. **D75, `startWithinSeconds`**, is still "proposed, to be confirmed by Ryan" in [DIFFERENCES.md](../../../ediabasd/DIFFERENCES.md). The sweep and the census send it with every group, so visit 1 runs it at the car either way. Confirm it before the visit, or say that the visit's result decides it.
2. **The module that is known not to answer**, for the purge check's `ediabas_read_faults` of three modules. The sweep of 2026-12-20 had two silent modules. Pick one of them and two that answer, at the desk, from `ediabas_module_check` (it sends nothing to the car), and write the three names in the table at the end. A module in `expectedSilent` is not sent at all, so it does not serve.
3. **One day or two.** Visit 2 can follow visit 1 on the same day only after visit 1's last step (back to main, Claude restarted). Recommended: two days, visit 1 first, so that a stop in visit 1 costs nothing of visit 2.

## Choices made in this plan (say if you want them otherwise)

- **The drain read goes in window 1, before the purge check's reads, on main's build.** Block 3's newest row is the wake-up the read itself caused, so the drain read should be the first module read of the visit; and the daily read is not made on a draft build. It adds reads to run 1 that run 2 does not have. The purge check compares errors and purge times, not counts, so this does not weaken it.
- **Both purge runs sweep with `census: true`.** Window 1's is the first one-pass run. Window 2's is the same so that the two runs are the same reads; it costs one `IDENT` per answering module more (about 0.15 s each on 2026-12-20's timing) and its census should report no change against window 1's, which is a check in itself.
- **Window 2's sweep is called with `restart: true`**, so it reads the whole list on the draft whatever state window 1's sweep was left in.
- **The cable's USB end stays in the Mac between the two windows**, and both windows start with `ediabas_vehicle_status`. A late first echo is an `IFH-0003` on the first send after a plug-in into the Mac (late 3 of 3 when that first open sent a frame, on time 2 of 2 when `ediabas_vehicle_status` came first). The purge check fails the draft on an `IFH-0003` that run 1 did not have, so a replug before run 2 could fail the draft for a reason that is not the draft's.

## Before visit 1, at the desk

- [ ] The checklist's ["Before going to the car"](../../at-the-car/README.md#before-going-to-the-car), every item. Close every Claude Code session.
- [ ] The engine's config names `recordDir` ([install.md](../../install.md#the-engines-config)): both windows must leave a cable recording. Recordings hold the VIN and stay on this Mac.
- [ ] In the checkout Claude Desktop runs the bridge from: `git fetch origin perf/purge-when-pending` (so the switch at the car needs no network), `git switch main`, `git pull`, `scripts/update-mac.sh`, then quit Claude Desktop (Cmd+Q) and open it again. The engine and the server must be from the same build: a server that sends `startWithinSeconds` to an older engine gets `bad_request`, which stops the sweep for good.
- [ ] `bridge_health`: no `WARNING` line, and the versions it prints are the build just made.
- [ ] Warm the pre-flight cache (the checklist's item; a new engine version empties it).
- [ ] The sweep's settings are in place: `expectedModules`, `battery.sweepStopBelowVolts`, `vehicleOrder` ([install.md](../../install.md#the-bridges-settings)).
- [ ] `car_log_list`: the past events are in it (fuses out and in, the battery registration). The pairing lines of item 3 name the fuses out from this log; an empty log gives none.
- [ ] If `skills/` changed since the last upload, upload the `.skill` files on claude.ai.
- [ ] The three module names of open point 2 are written down.

## Visit 1: the cable

Reader out of the socket. Charger on the car for the whole visit. The checklist's ["At the car, ignition still off"](../../at-the-car/README.md#at-the-car-ignition-still-off) first, then `bridge_health`: `cable: free`, no `WARNING`.

### Window 1: main's build

Expected ignition time: about 4 minutes, most of it Claude's turns between calls. The limit is 10.

- [ ] 1.1 Ignition on. Note the time. Log the charger with `car_log_add`.
- [ ] 1.2 `ediabas_vehicle_status`. It is the first call after the plug-in on purpose. Write down whether it and the next read came back without `IFH-0003` (item 6).
- [ ] 1.3 `ediabas_drain_read`, called again while it says `Steps left: …`, until `Drain read complete`. Write down: how many calls it took, each step's line, and any `not stored` line (item 1). From the comparison it prints: the note under the block 3 table, whole (item 2), and the lines under `Sleep cycles`, whole: either `estimate, paired in order …` or `not paired with wake-ups: …` with its reason (item 3).
- [ ] 1.4 One `ediabas_read_faults` of the three modules of open point 2.
- [ ] 1.5 `ediabas_sweep` with `census: true`, called again until it says it is done. Write down: the number of calls, the time of each (the audit log has it), the silent modules, any `IDENT owed: …` line, and the census's `Stored:` line (item 4).
- [ ] 1.6 Ignition off. Note the total ignition-on time, any `IFH-0003`, and any `IFH-0009` from a module other than the silent one.

Leave the cable in the Mac. The cable's OBD end may stay in the car for the switch (the charger is on); take it out if the switch is put off to another day.

### The switch to the draft (ignition off)

- [ ] 1.7 In the same checkout: `git switch perf/purge-when-pending`, then `scripts/update-mac.sh --no-pull`. It runs the suites, several minutes, and ends with `Built: <repo>/server/dist/index.js` and the versions.
- [ ] 1.8 Quit Claude Desktop (Cmd+Q), open it again. `bridge_health`: no `WARNING` line.

### Window 2: the draft's build

- [ ] 1.9 Ignition on. Note the time.
- [ ] 1.10 `ediabas_vehicle_status`.
- [ ] 1.11 `ediabas_read_faults` of the same three modules.
- [ ] 1.12 `ediabas_sweep` with `census: true` and `restart: true` on its first call, then called again without `restart` until it says it is done.
- [ ] 1.13 Ignition off, whatever the results. Note the total, as in 1.6.
- [ ] 1.14 Cable out of the car's socket, then the charger off. `car_log_add` for the charger and the lock.

No drain read in window 2: its steps would be skipped only inside the same car session, and window 2 is a new one (a car session ends after 5 minutes without a module read).

### Stops

The checklist's rules hold as written ([Ignition on](../../at-the-car/README.md#ignition-on)): `frame_refused`, `telegram_not_allowed`, `telegram_check_unavailable` and `ediabas_request_lost` end the visit with the ignition off; no refusal is retried; nothing is unlatched at the car. For this visit also:

- A stop of that kind in window 1 ends the visit. Window 2 is not run; the purge check waits for another day, both runs together.
- A sweep that stops for good in window 1 for another reason (a timeout, `cable_in_use`) is not restarted at the car. Window 2 still needs a full run 1 to compare with, so it waits too.
- A failure in window 2 is the check's result, not a reason to repeat. Ignition off, keep both recordings.
- No step runs twice to see if it works.

### Afterwards, at the desk

- [ ] 1.15 Back to main: `git switch main`, `scripts/update-mac.sh`, restart Claude Desktop, `bridge_health`. Do this before anything else reads the car: the Mac must not stay on the draft.
- [ ] 1.16 The purge check's two comparisons, as its section says: errors (pass: run 2 has no `IFH-0003`, and no `IFH-0009` from a module that answered in run 1, that run 1 did not have), and the purge times from both recordings (run 1 mostly about 4 ms, run 2 mostly well under 1 ms; if run 2's are still about 4 ms the change was not tested and it is not a pass).
- [ ] 1.17 The verdict on PR #173: pass and the skip shown, merge on Ryan's word; fail, it is not merged and both recordings are kept.
- [ ] 1.18 `ediabas_session_report` with `save: true` for window 1's session; `ediabas_trend` for the new row.
- [ ] 1.19 Write the results up (below).

## Visit 2: the reader over Bluetooth LE

Cable out of the socket, reader in. The Mac on main (step 1.15 done).

- [ ] 2.1 The five desk steps of ["Before the visit, at the desk"](../../at-the-car/obd-checklist.md#bluetooth-le-not-yet-run): the `ble` setting, `scripts/update-mac.sh` (it prints `Built: <repo>/obd-ble/out/obd-ble`), Claude Desktop restarted, the `VEEPEAK` pairing forgotten, the phone's Bluetooth off.
- [ ] 2.2 L1, the probe. **If the reader does not connect over LE from this Mac, stop here**: copy the probe's output; the rest cannot run.
- [ ] 2.3 L2, through the bridge, in Claude Desktop: `obd_health`, `obd_read` with `rpm` and `coolant`, `obd_read_dtcs`. Note whether macOS asked to allow Bluetooth.
- [ ] 2.4 L3, a log with the reader pulled out for 10 seconds in the middle.
- [ ] 2.5 L4, the phone holding the link.
- [ ] 2.6 Only if L2 and L3 passed: engine idling, `obd_log_start` with `preset: "trims"` for about 3 minutes, then `obd_log_stop`. Write down whether PID 03 has values or `NO DATA`, and the rate of each PID from the summary (item 8). This step is this plan's, not the checklist's.
- [ ] 2.7 L5, the Classic pairing, if there is time. Forget the pairing again after it.
- [ ] 2.8 Reader out. It does not stay in the car.
- [ ] 2.9 Fill the "Results (Bluetooth LE)" table of the checklist from what was copied.

## Visit 3: a cold-start log

Only after visit 2 showed a log starts and survives over LE. On a morning before the first start, the six steps of [obd.md, "A cold-start log"](../../obd.md#a-cold-start-log): reader in, `obd_log_start` with `preset: "coldstart"`, start the engine, idle 10 minutes, `obd_log_stop`, reader out. Keep the summary's `Cold start (readings only):` section. The cable is not used.

## Writing it up

- [ ] A result file in `docs/history/results/`, named by the visit's date, with what each numbered step returned and the answers to items 1 to 9, and a row for it in [history/README.md](../README.md#find-it). Never the VIN.
- [ ] [CHANGELOG.md](../../../CHANGELOG.md), "Unreleased": the two "Not yet run at the car" sentences changed to what the visit showed.
- [ ] The skill's reference entries that waited for the car, from what the session returned and nothing else.
- [ ] D75's line in `DIFFERENCES.md`, once Ryan has confirmed or rejected it.

## To fill in

| | |
|---|---|
| The three modules of the purge check (two that answer, one silent) | |
| D75: confirmed before the visit, or decided by it | |
| Visit 1 date; visit 2 date | |
