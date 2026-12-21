# At the car: session checklist

For any session that reads the car. The owner runs it, at the car: nothing that talks to the car
runs unattended. Ignition-on time drains the battery (and the car this was built on has a
battery-drain fault), so it is the scarce resource: do everything you can before the ignition goes
on, and keep it under 10 minutes.

The checklist was written for the 2005 E61 550i the bridge was built on. The general steps apply
to any car; the items marked E60/E61 are that car's. On another car, find its modules and jobs
with `ediabas_list_ecus` and `ediabas_describe` instead.

The engine, `ediabasd`, runs on this machine as the MCP server's child process, and the K+DCAN
cable is plugged into this machine. `bridge_health` is the first call of every session. If the
session runs in Claude Desktop, its MCP config is its own file
([install.md](../install.md#register-the-mcp-server)).

The first session at the car was 2026-11-23 (version 0.6.2, through the VM). Trips BC and D
(2026-12-04) ran the .NET reference engine on the Mac over libkline; trips E (2026-12-11) and F
(2026-12-13) ran the Zig engine that ships. Details:
[CHANGELOG.md](../../CHANGELOG.md#phase-6-at-the-car-2026-11-23) and
[history/results/](../history/results/).

## Before going to the car

- [ ] The bridge is the build meant for the session, and Claude runs it. Installed (Homebrew,
      tarball, or a source install staged into `<prefix>`): the last update as
      [install.md](../install.md#updating) says, a staged one staged again after `scripts/update-mac.sh`.
      The checkout's own server ([development.md](../development.md#the-native-backend)):
      `scripts/update-mac.sh` on the commit for the session, which builds the engine and the MCP server
      and pins the engine it built (`Pinned: <path> (sha256 …)`). Then quit Claude Desktop with
      Cmd+Q and open it again; a server that was not restarted after an update shows
      `WARNING: this Mac server is running …, but the server files on disk are …: quit Claude completely (Cmd+Q) and open it again.`
      Deploy nothing between this check and the session.
- [ ] With the cable plugged in, ask Claude "is the bridge up?". `bridge_health` must show:
  - `Engine: ediabasd-zig <version>, libkline …`, the version the same as the `Mac server` line's
    (otherwise `WARNING: the engine is … but this Mac server is …`);
  - `Engine pin: matches (commit …, pinned …)` for the checkout's own server, with the commit you
    meant to install (`Engine pin: not pinned (…)` for an installed or staged bridge). A
    `WARNING: engine pin: the next start of the engine is refused: …` means the binary changed
    after it was pinned (another `zig build` in `ediabasd/`): run `scripts/update-mac.sh` again and
    restart Claude;
  - `Ecu folder:` the folder with the car's SGBD files;
  - `cable: free (<port>, …)`;
  - `Frame gate: rule v2, list <12 hex digits>; Mac list <the same 12 hex digits>.`;
  - `Job policy: engine version N (sha256 …); Mac version N (sha256 …).`, the same on both sides;
  - **no `WARNING` line at all.** If it answers an error instead (`[config_error]`,
    `[engine_unavailable]`), the message says the fix.
- [ ] No latch from an earlier session. A latch shows as `WARNING: LATCHED at …: the frame gate
      refused a … Every job is refused until the owner runs "<command>" in a terminal.`
      Find it here, not at the car: note what was refused, then run that command (the server's own
      `ediabasd` and `--config`) in a terminal. It prints `ediabasd: removed <path>`; `ediabasd:
      not latched (<path>)` means it looked at another state directory than the engine's
      ([install.md](../install.md#the-latch-and-ediabasd-unlatch)).
- [ ] Nothing else holds the cable or can reach it. Any process of the owner's user (a shell, or
      a Claude Code session with a shell tool) goes around every rule
      ([safety.md](../safety.md#the-rules-and-what-enforces-them), rule 1): close every Claude Code
      session and any terminal running `ediabasd` or a `kline` command, so only Claude Desktop uses
      the cable. `bridge_health` names each other program of this user that has it open
      (`WARNING: <name> (pid <n>) has the cable open. Close it before a session.`), says
      `cable: locked (…)` when another session holds it, and warns when it could not check who has
      the cable open (`cable.holdersFailed`): then a job's own check refuses with `cable_in_use`
      too. On a Mac that also runs the Windows VM, the cable must not be ticked for the VM in UTM's
      USB menu. If it is, first make sure nothing in the VM is flashing or coding with the cable (WinKFP, NCS Expert, any progress bar): if something is, or you are not sure, leave the cable and the VM alone until it has finished, since interrupting a flash can leave a module unusable; then untick it.
- [ ] Warm the pre-flight cache at the desk, after any update (a new engine version empties it):
      from a checkout, `node --import ./tools/ts-resolve.mjs tools/preflight-check.ts warm` from the
      repo root. It asks the engine to read SGBD files and opens no cable. It reads the modules of
      the skill's `ecu-map.md` × `FS_LESEN`, `IS_LESEN`, `FS_LESEN_DETAIL`, `IS_LESEN_DETAIL` and
      `IDENT`, and saves the verdicts in `<data dir>/preflight-cache.json`, so the car pays nothing
      for them. Other jobs planned for the session are warmed by describing them, or cost one file
      read each at the car. Before a release, `tools/preflight-check.ts regression` must list no
      `would_latch` among the jobs that ran OKAY ([safety.md](../safety.md#the-pre-flight-telegram-check)).
- [ ] Claude needs a steady internet link at the car: a phone hotspot close to the computer, or
      Wi-Fi. On 2026-11-23 mobile data dropped the Claude Desktop link for 3 minutes. If the
      tools disappear, switch the ignition off until they return.
- [ ] The MCP server keeps a per-call log (`~/Library/Logs/ediabas-bridge/audit.log` on a Mac;
      time, tool, outcome, milliseconds, ECU, job, and `frames=` for what was sent): it answers
      "was that call sent?" after a drop. To keep the cable's bytes, set `recordDir` in the
      engine's config; recordings hold the VIN.

## At the car, ignition still off

- [ ] Put a battery charger or support unit on the car for the whole session (general
      knowledge, not something recorded on this car): it takes away most of the time pressure
      and avoids communication errors from low voltage.
- [ ] Plug the K+DCAN cable into the computer and the car, its switch on K-line.
      `bridge_health` says, when the cable is not there: `cable: absent …`; every read then fails
      with `[cable_not_found]`. On a Mac that runs the VM, if the VM has the cable,
      first make sure nothing in the VM is flashing or coding with the cable (WinKFP, NCS Expert, any progress bar): if something is, or you are not sure, leave the cable and the VM alone until it has finished, since interrupting a flash can leave a module unusable; then untick the cable in UTM's USB menu so the Mac has it.
- [ ] Keep the computer awake for the whole session: on power, lid open, and the Claude app open
      (the MCP server holds `caffeinate -i` on a Mac while a car session is open, which stops idle
      sleep but not sleep when the lid is closed).
- [ ] Ask Claude "is the bridge up?": `bridge_health` must show `cable: free` and no `WARNING`
      line.
- [ ] Look up names now, without the ignition: `ediabas_list_ecus` with a `filter`, then
      `ediabas_describe`. The engine reads the SGBD file, and `fromFile: false` sends nothing
      either (it is how a group file is described), so describing is safe with the ignition off.
- [ ] For a whole-car sweep: the vehicle order comes from the car when `vehicleOrder.ecu` is set in
      the bridge's settings (the sweep's fresh run reads it first, once, with the ignition on), else
      from the copy `vehicleOrder.file` names (copy it again after any coding); `expectedModules`
      and `battery.sweepStopBelowVolts` set.
- [ ] Agree the plan: which ECUs and jobs, in how many calls, and a rough time.

## Ignition on

- [ ] Switch the ignition on and note the time.
- [ ] `ediabas_vehicle_status` first. On the E61 with the ignition on: `UTILITY`
      `STAT_ZUENDUNG` = 1; `NVE_65` `STATUS_BORDNETZSPANNUNG` gives whole volts. Voltages from a
      module (e.g. `NVE_65` `STATUS_BORDNETZSPANNUNG` on an E60/E61 with night vision) need
      `voltageSources` in the bridge's settings, set before Claude starts. `UTILITY` `STAT_UBATT`
      and the cable's KL30 do **not** show the car is awake: they are the cable's own lines.
- [ ] No whole-car read: `E60` `IDENT_FUNKTIONAL` and `FS_LESEN_FUNKTIONAL` are refused
      (`ecu_restricted`) since 0.9.1. After their functional request EDIABAS sends an empty
      telegram to collect the next reply, which the gate refuses as malformed and latches on
      (2026-11-29). Read each module instead (below), with the module list from the skill's
      `ecu-map.md` or `ediabas_list_ecus`. `C_FA_LESEN` on `CAS` or `LM_60` reads the vehicle
      order.
  - A request gets at most 60 s (`maxJobTimeoutSeconds`). A `job_timeout` means it needed longer;
    do not retry it.
  - A job that does not stop within 10 s of being broken off ends the engine process, which
    latches; the next request starts a fresh one, refused until the latch is cleared.
- [ ] The reads, batched: one `ediabas_read_faults` for the ECUs wanted and the status jobs in
      one `ediabas_jobs` call. Name only modules known to answer (the skill's `ecu-map.md`): a
      module that does not answer can use its whole job timeout, every item in a call shares the
      one 60 s limit, and later items then come back `not_run`. Read those in a second call.
- [ ] Watch the line at the end of each result: "Car session: … since the first read from the
      car (aim to finish within 10 min)." It counts from the first read, not from the
      ignition. At about 8 minutes Claude wraps up; at 10 it stops and asks before any further
      read. Stop even if reads are left; continue another day.
- [ ] The daily drain read is one tool: `ediabas_vehicle_status` (it starts only in a car session),
      then `ediabas_drain_read`, called again while it says `Steps left: …` until it says
      `Drain read complete`. It reads the `KGM_60` history blocks and the `N62_TUE` battery jobs,
      the fault memory with details of `N62_TUE` and of any modules named in `ecus`, then
      `KGM_60`'s fault and info memory with details, skipping what the car session already holds,
      and ends with `ediabas_changes`' comparison with the previous read. A step that is refused
      ends the call with the refusal: Claude reports it and does not call again with the same
      `ecus` (a refusal is not retried); a cancelled call, or an error the user has dealt with,
      is done again by the next call. A read a step did not get is listed
      (`Not stored in step N: …`) and not tried again in that car session; after `Stopped: step N ended with [code]`
      Claude does not call it again. Nothing stays plugged into the car overnight: the cable comes
      out after every read (below).
- [ ] After the clear-down, to read every module: `ediabas_vehicle_status` (the sweep starts only in
      a car session), then `ediabas_sweep`, and again until it says it is done. It stops at its
      time budget, at 10 min of car session or on a low battery (call again, or ignition off); a
      final stop (a latch, `cable_in_use`, a timeout) needs `restart: true` after the cause is
      dealt with, and Claude does not retry it. When done it prints the module check. At the desk
      afterwards, `ediabas_fault_history` and `ediabas_module_check` send nothing to the car.
- [ ] Once after the clear-down (not every session; idents rarely change), `ediabas_census`:
      `IDENT` of every expected module, on the sweep's loop and rules, called again until it says
      it is done; it stores the census and lists what changed since the previous one. A sweep
      and a census never run at once (`ediabas_busy`): finish one (or let it stop) before the
      other. A module with `no answer` is not "absent": it may be asleep, unpowered or slow.
- [ ] Battery guard: with `battery.warnBelowVolts` set in the bridge's settings, a read that
      carries the battery voltage starts with a WARNING when it is below that. Treat it as a
      reason to put the charger on or stop, not as a diagnosis.
- [ ] To see a status change while the user presses a key or button, `ediabas_watch` runs one
      allowed status job every 1 to 10 s for at most 45 s and prints only the changes. It counts
      toward ignition time. Ask the user to press when it starts. After any refusal, latch or
      error it stops: do not run it again.
- [ ] After a read by hand, `ediabas_changes` compares this car session with the one at least
      6 h before it (faults, info memory, wake-ups, sleep cycles, battery, mileage; it sends
      nothing to the car), and `ediabas_session_report` writes the session as markdown
      (`save: true` into `capturesDir`). `ediabas_fault_text`, `ediabas_find_jobs` and
      `ediabas_trend` read files only and can be run at the desk afterwards.
- [ ] If a job is refused with `job_needs_review`, note the quoted description. Approving it is
      the owner's decision and never routine: `ediabas_describe` on the job prints the line to add
      to `reviewedJobs` in the engine's config, which the engine re-reads before every request
      ([safety.md](../safety.md#approving-one-job)). Decide away from the clock if in doubt.
- [ ] If a call is refused with `job_would_latch`, nothing was sent: the pre-flight found a request
      in the job's code that the gate would refuse. Do not retry it or look for another job; go on
      with the rest. Whether it is a false alarm is decided at the desk afterwards
      (`preflightExceptions`); `"preflight": "warn"` is only for a confirmed false positive.
- [ ] If a call is refused with `frame_refused`, stop: switch the ignition off at once; the
      session is over. The frame gate refused a telegram, and every later job is refused until the
      owner runs `ediabasd unlatch` (the command `bridge_health` prints) in a terminal: do that at
      the desk afterwards, not at the car, and never let Claude do it. Note the `WARNING: LATCHED`
      line (what was refused, the reason, ECU, job and frame). Whether that telegram should ever
      be allowed is a reviewed policy change ([api.md](../api.md#telegram-rule)), never decided at
      the car.
- [ ] `telegram_not_allowed` or `telegram_check_unavailable` after a job is the MCP server's own
      check of what the engine says it sent: the call's result is not shown and the bridge is
      latched the same way. Ignition off, note the message, and clear it at the desk as above.
- [ ] `ediabas_request_lost`: the job may have run. Do not repeat it unless the user asks; the
      bridge latched, as what reached the car is unknown.
- [ ] **Ignition off.** Note the total ignition-on time.
- [ ] Unplug the cable from the car's OBD port (general knowledge: a connected interface can
      keep the car's buses from going to sleep). Then take the charger off.

## Check: purge only when pending

Once, before the draft change to libkline's purge is merged. Before every send the engine purges
the line; the draft skips the `tcflush` behind it (a USB request of about 4 ms on the FTDI driver)
when the tty reports nothing waiting in either direction. The same reads run twice in one visit,
first on main's build, then on the draft's, so the draft is compared with main on the same car,
cable and battery. Each run is its own ignition-on, under 10 minutes.

Before going to the car:

- [ ] The engine's config names `recordDir` ([install.md](../install.md#the-engines-config)), so
      both runs leave a cable recording. Recordings hold the VIN; they stay on this Mac.
- [ ] In the checkout Claude runs the bridge from (its registered `<repo>/server/dist/index.js`),
      fetch the draft's branch (`git fetch origin perf/purge-when-pending`), so the switch at the
      car needs no network. Then `git switch main` and `scripts/update-mac.sh`
      ([install.md](../install.md#updating)), restart Claude (Cmd+Q, open again) and check
      `bridge_health` has no WARNING line.

Run 1, main's build:

- [ ] Ignition on, then `ediabas_vehicle_status`.
- [ ] One `ediabas_read_faults` of three modules, one of them known not to answer (the skill's
      `ecu-map.md`). Note which one.
- [ ] One `ediabas_sweep`, called again until it says it is done.
- [ ] Ignition off. Note any `IFH-0003` (no valid echo) and any `IFH-0009` from a module other
      than the silent one: a reply with a bad checksum or header is reported as `IFH-0009`, the
      same code as no answer.

Switch to the draft (ignition off; the script runs the suites, several minutes):

- [ ] In the same checkout: `git switch perf/purge-when-pending`, then
      `scripts/update-mac.sh --no-pull`. It ends with `Built: <repo>/server/dist/index.js` and the
      engine's and server's versions. Restart Claude; `bridge_health`: no WARNING line.

Run 2, the draft's build:

- [ ] Ignition on, then the same three: `ediabas_vehicle_status`, `ediabas_read_faults` of the
      same three modules, `ediabas_sweep` until done.
- [ ] Ignition off, whatever the results.

Afterwards, at the desk:

- [ ] Errors: compare each run's tool results and the engine's `audit.log` (`<stateDir>/audit.log`,
      one line per request with its error code and duration; `bridge_logs_read` reads it). Pass:
      run 2 has no `IFH-0003`, and no `IFH-0009` from a module that answered in run 1, that run 1
      did not have.
- [ ] That the skip happened: have Claude read both runs' recordings with `bridge_logs_read` and
      give, for each `purge` event, the time (`t_us`) since the `interbyte` event just before it,
      which is how long the purge took. Run 1's are mostly about 4 ms (the `tcflush`; trip F's
      were 0.7 to 4.0 ms, most near 3.9). Run 2's should be mostly well under 1 ms. If run 2's
      are still about 4 ms, every purge still flushed (the driver refused `FIONREAD` or
      `TIOCOUTQ`, or always reports something waiting): the check has not tested the change, and
      is not a pass. The `recv` events' `outq_start`, `inq_end` and `outq_end` are those two
      queries; numbers there, not `null`, show this driver answers them (trip F's all did).
- [ ] On a fail, the change is not merged; keep both recordings. First suspect: a late stray byte
      before a send. The skipped `tcflush` probably also had the FTDI chip drop what it still
      held (bytes in its buffer or on USB, which neither count sees), so such a byte is no longer
      dropped and is read as the echo or the start of the reply.
- [ ] Back to main: `git switch main`, `scripts/update-mac.sh`, restart Claude, `bridge_health`.

## Afterwards

- [ ] `bridge_health` at the desk: no `WARNING: LATCHED` line. If there is one, decide on what it
      refused before running the unlatch command it prints.
- [ ] `bridge_logs_list` and `bridge_logs_read` read the engine's own files: its `audit.log`, the
      traces in `traceDir` and the cable recordings in `recordDir`. Traces and recordings hold the
      VIN. `ediabas_fault_history`, `ediabas_module_check`, `ediabas_fault_text`,
      `ediabas_find_jobs` and `ediabas_trend` send nothing to the car and can be run at the desk.
- [ ] Fill the skill reference entries that waited for the car from what the session returned.
