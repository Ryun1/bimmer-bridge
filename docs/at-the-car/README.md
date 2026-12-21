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
([install.md](../install.md#register-the-mcp-server)). Each item below is the action and the one
thing to watch for; what each tool does, answers and refuses is in [tools.md](../tools.md). For
the Bluetooth OBD reader: [obd-checklist.md](obd-checklist.md). The records of earlier sessions
at the car: [history/](../history/README.md).

## Before going to the car

- [ ] The bridge is the build meant for the session, and Claude runs it. Installed (Homebrew,
      tarball, or a source install staged into `<prefix>`): updated as
      [install.md](../install.md#updating) says, a staged one staged again after
      `scripts/update-mac.sh`. The checkout's own server
      ([development.md](../development.md#running-the-bridge-from-a-checkout)): `scripts/update-mac.sh` on the
      commit for the session, which builds the engine and the MCP server and pins the engine
      (`Pinned: <path> (sha256 …)`). Then quit Claude Desktop with Cmd+Q and open it again.
      Watch for:
      `WARNING: this Mac server is running …, but the server files on disk are …: quit Claude completely (Cmd+Q) and open it again.`
      Deploy nothing between this check and the session.
- [ ] With the cable plugged into the computer (not the car), ask Claude "is the bridge up?".
      Watch for: every line of [install.md's First check](../install.md#first-check), and **no
      `WARNING` line at all**. If it answers an error instead (`[config_error]`,
      `[engine_unavailable]`), the message says the fix.
- [ ] No latch from an earlier session. Watch for: `WARNING: LATCHED at …: the frame gate
      refused a … Every job is refused until the owner runs "<command>" in a terminal.` Clear it
      here, not at the car: note what was refused, then run that command in a terminal; it prints
      `ediabasd: removed <path>` ([install.md](../install.md#the-latch-and-ediabasd-unlatch)).
- [ ] Nothing else holds the cable or can reach it: close every Claude Code session and any
      terminal running `ediabasd` or a `kline` command, so only Claude Desktop uses the cable (any
      process of the owner's user goes around every rule:
      [safety.md](../safety.md#the-rules-and-what-enforces-them), rule 1). Watch for:
      `WARNING: <name> (pid <n>) has the cable open. Close it before a session.`,
      `cable: locked (…)`, or the warning that it could not check who has the cable open
      (`cable.holdersFailed`; a job's own check then refuses with `cable_in_use` too). On a Mac
      with the Windows VM, the cable must not be ticked for the VM in UTM's USB menu: take it
      back only as [install.md](../install.md#the-cable) says.
- [ ] From a checkout only: warm the pre-flight cache after any update (a new engine version
      empties it), `node --import ./tools/ts-resolve.mjs tools/preflight-check.ts warm` from the
      repo root. It reads SGBD files and opens no cable: the modules of the skill's `ecu-map.md`
      × `FS_LESEN`, `IS_LESEN`, `FS_LESEN_DETAIL`, `IS_LESEN_DETAIL` and `IDENT`, with the
      verdicts saved in `<data dir>/preflight-cache.json`, so the car pays nothing for them.
      Other jobs planned for the session are warmed by describing them, or cost one file read
      each at the car ([safety.md](../safety.md#the-pre-flight-telegram-check)).
- [ ] A steady internet link at the car: a phone hotspot close to the computer, or Wi-Fi. Watch
      for: the tools disappearing (mobile data has dropped the Claude Desktop link for 3
      minutes); switch the ignition off until they return.
- [ ] The server's per-call audit log answers "was that call sent?" after a drop:
      `~/Library/Logs/ediabas-bridge/audit.log` on a Mac, `$XDG_STATE_HOME/ediabas-bridge/audit.log`
      (else `~/.local/state/ediabas-bridge/audit.log`) on Linux (time, tool, outcome,
      milliseconds, ECU, job, and `frames=` for what was sent). To keep the cable's bytes, set
      `recordDir` in the engine's config; recordings hold the VIN.

## At the car, ignition still off

- [ ] Put a battery charger or support unit on the car for the whole session (general
      knowledge, not something recorded on this car): it takes away most of the time pressure
      and avoids communication errors from low voltage.
- [ ] If an OBD reader is in the OBD socket, take it out first: the reader and the cable never
      share the socket ([obd.md](../obd.md#one-obd-socket)).
- [ ] Plug the K+DCAN cable into the computer and the car, its switch on K-line. Watch for:
      `cable: absent …` in `bridge_health` (every read then fails with `[cable_not_found]`).
- [ ] Keep the computer awake for the whole session: on power, lid open, and the Claude app open.
      The MCP server holds `caffeinate -i` on a Mac while a car session is open, which stops idle
      sleep but not sleep when the lid is closed.
- [ ] Ask Claude "is the bridge up?". Watch for: `cable: free` and no `WARNING` line.
- [ ] Look up names now, without the ignition: `ediabas_list_ecus` with a `filter`, then
      `ediabas_describe`. The engine reads the SGBD file, and `fromFile: false` sends nothing
      either (it is how a group file is described), so describing is safe with the ignition off.
- [ ] For a whole-car sweep, the settings are in place
      ([install.md](../install.md#the-bridges-settings)): `expectedModules`,
      `battery.sweepStopBelowVolts`, and the vehicle order from `vehicleOrder.ecu` (read from the
      car on the sweep's fresh run, once, with the ignition on) or else from the copy
      `vehicleOrder.file` names (copy it again after any coding).
- [ ] Agree the plan: which ECUs and jobs, in how many calls, and a rough time.
- [ ] Log what is done to the car with `car_log_add`: a fuse out or in, the car locked or
      unlocked, the charger on or off, a drive. Watch for: the `Out now:` line, which lists the
      fuses still out ([tools.md](../tools.md#car-log)).

## Ignition on

- [ ] Switch the ignition on and note the time.
- [ ] `ediabas_vehicle_status` first. E60/E61, ignition on: `UTILITY` `STAT_ZUENDUNG` = 1;
      `NVE_65` `STATUS_BORDNETZSPANNUNG` gives whole volts on a car with night vision, and a
      voltage from a module needs `voltageSources` in the bridge's settings, set before Claude
      starts. Watch for: `UTILITY` `STAT_UBATT` and the cable's KL30 do **not** show the car is
      awake: they are the cable's own lines.
- [ ] No whole-car read: `E60` `IDENT_FUNKTIONAL` and `FS_LESEN_FUNKTIONAL` are refused
      (`ecu_restricted`; why: [api.md](../api.md#job-policy)). Read each module instead, with the
      module list from the skill's `ecu-map.md` or `ediabas_list_ecus`. `C_FA_LESEN` on `CAS` or
      `LM_60` reads the vehicle order.
- [ ] The reads, batched: one `ediabas_read_faults` for the ECUs wanted and the status jobs in
      one `ediabas_jobs` call. Name only modules known to answer (the skill's `ecu-map.md`).
      Watch for: items that come back `not_run` (a silent module used the call's one 60 s limit,
      `maxJobTimeoutSeconds`): read those in a second call. A `job_timeout` is not retried. A job
      that does not stop within 10 s of being broken off ends the engine process, which latches.
- [ ] Watch the line at the end of each result: "Car session: … since the first read from the
      car (aim to finish within 10 min)." It counts from the first read, not from the
      ignition. At about 8 minutes Claude wraps up; at 10 it stops and asks before any further
      read. Stop even if reads are left; continue another day.
- [ ] The daily drain read: `ediabas_vehicle_status` (it starts only in a car session), then
      `ediabas_drain_read`, called again while it says `Steps left: …` until it says
      `Drain read complete`. Watch for: a refusal, or `Stopped: step N ended with [code]`:
      Claude reports it and does not call again until the cause is dealt with.
- [ ] After the clear-down, to read every module: `ediabas_vehicle_status`, then
      `ediabas_sweep`, again until it says it is done; it then prints the module check. Watch
      for: a final stop (a latch, `cable_in_use`, a timeout) needs `restart: true` after the
      cause is dealt with, and Claude does not retry it.
- [ ] Once after the clear-down (not every session; idents rarely change), the census: start
      that sweep with `census: true`, which reads each module's `IDENT` in the same pass and ends
      with the census table, or, for a census alone, `ediabas_census`, called again until it says
      it is done. Watch for: a sweep and a census never run at once (`ediabas_busy`); a module
      with `no answer` is not "absent": it may be asleep, unpowered or slow; a sweep started
      without `census: true` keeps that choice until `restart: true`.
- [ ] Battery guard: with `battery.warnBelowVolts` set, a read that carries the battery voltage
      starts with a WARNING when it is below that. Treat it as a reason to put the charger on or
      stop, not as a diagnosis.
- [ ] To see a status change while the user presses a key or button, `ediabas_watch` (one status
      job every 1 to 10 s for at most 45 s, printing only the changes). It counts toward
      ignition time; ask the user to press when it starts. Watch for: after any refusal, latch or
      error it stops: do not run it again.
- [ ] After a read by hand, `ediabas_changes` compares this car session with the one at least
      6 h before it (it sends nothing to the car), and `ediabas_session_report` writes the
      session as markdown (`save: true` into `capturesDir`).
- [ ] `job_needs_review`: note the quoted description. Approving it is the owner's decision and
      never routine: `ediabas_describe` on the job prints the line to add to `reviewedJobs` in
      the engine's config ([safety.md](../safety.md#approving-one-job)). Decide away from the
      clock if in doubt.
- [ ] `job_would_latch`: nothing was sent. Do not retry it or look for another job; go on with
      the rest. Whether it is a false alarm is decided at the desk afterwards
      (`preflightExceptions`); `"preflight": "warn"` is only for a confirmed false positive.
- [ ] `frame_refused`: stop. Switch the ignition off at once; the session is over. Note the
      `WARNING: LATCHED` line (what was refused, the reason, ECU, job and frame). Clear it at the
      desk afterwards with `ediabasd unlatch` (the command `bridge_health` prints), never at the
      car and never by Claude. Whether that telegram should ever be allowed is a reviewed policy
      change ([api.md](../api.md#telegram-rule)), never decided at the car.
- [ ] `telegram_not_allowed` or `telegram_check_unavailable` after a job: the MCP server's own
      check of what the engine says it sent. The call's result is not shown and the bridge is
      latched the same way: ignition off, note the message, clear it at the desk as above.
- [ ] `ediabas_request_lost`: the job may have run, and the bridge latched, as what reached the
      car is unknown. Do not repeat it unless the user asks.
- [ ] **Ignition off.** Note the total ignition-on time.
- [ ] Unplug the cable from the car's OBD port (general knowledge: a connected interface can
      keep the car's buses from going to sleep), then take the charger off. Nothing stays
      plugged into the car overnight. Log it with `car_log_add` (the charger off, the car locked,
      a fuse back in).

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

- [ ] `bridge_health` at the desk. Watch for: a `WARNING: LATCHED` line; if there is one, decide
      on what it refused before running the unlatch command it prints.
- [ ] `bridge_logs_list` and `bridge_logs_read` read the engine's own files: its `audit.log`, the
      traces in `traceDir` and the cable recordings in `recordDir`. Traces and recordings hold the
      VIN. `ediabas_fault_history`, `ediabas_module_check`, `ediabas_fault_text`,
      `ediabas_find_jobs` and `ediabas_trend` send nothing to the car and can be run at the desk.
- [ ] `car_log_list` shows what was logged, with the bridge's own cable sessions between the
      events; `car_log_remove` takes out a wrong entry.
- [ ] Fill the skill reference entries that waited for the car from what the session returned.
