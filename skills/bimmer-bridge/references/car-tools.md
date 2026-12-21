# The car tools in detail

How to run the tools that take more than one call (`ediabas_sweep`, `ediabas_drain_read`,
`ediabas_census`), and what `ediabas_describe` shows. The session routine in `../SKILL.md`
applies to each; so do its sections "The vehicle order" and "The car-session clock".

## `ediabas_describe`

An SGBD's jobs and whether each is runnable; or one job's arguments and results. By default the
engine reads the `.prg` itself: no cable, nothing sent, the same verdicts. It also lists the
file's tables, and `table` reads one (fault texts `FORTTEXTE`, environment conditions and units
`FUMWELTMATRIX`/`FUMWELTTEXTE`). Each job also shows what its code sends, and a `!` line means the
code shows more than a read (`../SKILL.md`, "Refusals and errors"). `fromFile: false` asks the
engine's own describe, which sends nothing either and shows no sends lines; it is how a group file
is described, and the tool uses it by itself for one.

## `ediabas_sweep`: sweeping the whole car

Use it for "read every module", after the clear-down or the recall work. It reads `FS_LESEN` of
every module in the owner's expected list, one module at a time (never `FS_LESEN_FUNKTIONAL`), in
calls of about 25 s. It needs `expectedModules` and `battery.sweepStopBelowVolts` in the bridge's
settings (the owner's; never guess the list).

- Run `ediabas_vehicle_status` first (the sweep starts only in a car session), then call
  `ediabas_sweep` again while it says "call again", until it says it is done. When done it prints
  the module check.
- With `vehicleOrder.ecu` set, the first job of a fresh run is the vehicle order read from that
  module (`Vehicle order stored: …` or `Vehicle order not refreshed: …`; `../SKILL.md`, "The
  vehicle order").
- It stops at its time budget, at 10 min of car session or on a low battery: call again, or, at a
  low-battery or 10-minute stop, tell the user and suggest ignition off and the charger.
- `[ediabas_busy] Another ediabas_sweep call is still running` (or `ediabas_census`: the two never
  run at once) means the last call has not finished: wait, then call again.
- After a **final** stop (a latch, `cable_in_use`, a timeout such as `job_timeout`,
  `ediabas_request_lost`, …) do not retry: it refuses until `restart: true`. Tell the user the
  cause, and that `restart: true` starts over once it is dealt with.

For a narrower read (the modules behind one symptom) see `playbooks/full-fault-sweep.md`.

## `ediabas_drain_read`: the daily drain read

The daily battery-drain read in one tool, up to three steps through the same checks as
`ediabas_jobs` and `ediabas_read_faults`:

1. `KGM_60` history blocks 1 and 3 and `N62_TUE` `PM_INFO_1`, `PM_INFO_2`, `STATUS_IBS_MESSWERTE`;
2. fault memory with details of `N62_TUE` and up to 5 modules in `ecus`;
3. `KGM_60` fault and info memory with details.

How to run it:

- After `ediabas_vehicle_status`, call it, and again while it says
  `Steps left: … Call ediabas_drain_read again.`, until it says `Drain read complete`. A step the car session already
  holds (fault lists with their details) or that already ran in it is skipped.
- Pass `ecus` only for the modules the user names.
- The complete answer carries `ediabas_changes`' comparison with the previous read, so there is
  no separate call. The comparison states differences, not causes.
- `Not stored in step N: …` names a read a step did not get; that step is not run again in the
  car session, and the end reads `Drain read done, with reads missing`: report the missing reads,
  do not retry them.
- After `Stopped: step N ended with [code]` do not call it again: report the code.
- `ediabas_session_report` with `save: true` files the session.

A read made by hand (other tools) is followed by `ediabas_changes`, once the reads are done (not
during the ignition-on time if the clock is near 10 minutes). The steps and what each read shows
on the E61: `playbooks/battery-drain.md`.

## `ediabas_census`: which modules, which part numbers

`IDENT` of every module in the expected list (after the vehicle order read of a fresh run, as the
sweep), one module at a time, on the sweep's loop and rules (budget, 10 min, low battery, final
stops need `restart: true`). Use it once after the clear-down or the recall work, not every
session.

- Like the sweep, `ediabas_vehicle_status` first, then call it again until done.
- When done: part number, HW, SW and date per module, then what changed since the previous
  census.
- While a sweep runs a census is refused, and the other way round: finish one first.
- A module with `no answer` is **not "absent"**: it may be asleep, unpowered or slow; say "did
  not answer".
- A `label … (<settings file>)` beside an ident (`config.local.json`, or an installed bridge's
  `bridge.json`) is the owner's sticker number, a different numbering scheme: never compare them.
