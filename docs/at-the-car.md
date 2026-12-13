# At the car: session checklist

For Phase 6 and any later session that reads the car. The owner runs it, at the car: nothing
that talks to the car runs unattended. Ignition-on time drains the battery (and the car this was
built on has a battery-drain fault), so it is the scarce resource: do everything you can before
the ignition goes on, and keep it under 10 minutes.

The checklist was written for the 2005 E61 550i the bridge was built on. The general steps apply
to any car; the items marked E60/E61, and the Phase 6 acceptance below, are that car's. On
another car, find its modules and jobs with `ediabas_list_ecus` and `ediabas_describe` instead.

The Phase 6 acceptance (the E61's), from [PLAN.md section 9](history/PLAN.md#9-build-phases-and-acceptance):
ignition and a voltage in volts are shown; `IDENT` through `D_MOTOR` names the engine SGBD;
`ediabas_read_faults` on `NVE_65` shows the A752/A751 pair from the INPA session of
11/09/2026; total ignition-on time under 10 minutes; responses saved as fixtures for the
replay agent.

First session at the car: 2026-11-23, version 0.6.2, ignition on for every read. Acceptance:
ignition and a voltage in volts shown (pass); `IDENT` through `D_MOTOR` names the engine SGBD
(pass, `N62_TUE`); `ediabas_read_faults` on `NVE_65` (read passed, but the A752/A751 pair was
absent from the car); ignition-on time under 10 minutes (fail, about 18 minutes, mostly a
Claude Desktop link drop of three minutes on mobile data); responses recorded as fixtures
(`nve-faults`, `battery`). The whole-car read (refused since 0.9.1, see below),
`ediabas_jobs`, the car-session line, voltage sources, pinned approvals and the 90 s idle
time all ran. Details: [history/changes.md](history/changes.md#phase-6-at-the-car-2026-11-23).

Two backends, two checklists. On the native backend (the default) the engine, `ediabasd`, runs
on the Mac and the cable is plugged into the Mac: follow [On the native backend](#on-the-native-backend),
which names the items of the VM checklist that hold on native too. On the VM backend
(`"backend": "vm"` in `config.local.json`) follow the four sections from
[Before going to the car](#before-going-to-the-car) on.

## On the native backend

The Mac server starts `ediabasd` as its child process; the cable is plugged into the Mac and is
**not** ticked for the VM in UTM. There is no agent, no `XGate32.dll` and no VM to restart, and
the bridge has no `vm_*` tools: `bridge_health` is the first call of every session, in
`vm_health`'s place. The engine's setup: [development.md](development.md#the-native-backend).
If the session runs in Claude Desktop, its MCP config is its own file
([install.md step 4](install.md#4-register-the-mcp-server)).

### Native: before going to the car

- [ ] `dev/update-mac.sh` has run on the commit for the session: it builds the engine and the Mac
      server and pins the engine it built (`Pinned: <path> (sha256 …)`). Then quit Claude Desktop
      with Cmd+Q and open it again; a server that was not restarted after an update shows
      `WARNING: this Mac server is running …, but the server files on disk are …: quit Claude completely (Cmd+Q) and open it again.`
      Deploy nothing between this check and the session.
- [ ] With the cable on the Mac, ask Claude "is the bridge up?". `bridge_health` must show:
  - `Engine: ediabasd-zig <version>, libkline …`, the version the same as the `Mac server` line's
    (otherwise `WARNING: the engine is … but this Mac server is …`);
  - `Engine pin: matches (commit …, pinned …)`, with the commit you meant to install. A
    `WARNING: engine pin: the next start of the engine is refused: …` means the binary changed
    after it was pinned (another `zig build` in `ediabasd/`): run `dev/update-mac.sh` again and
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
      ([development.md](development.md#the-native-backend)).
- [ ] Nothing else holds the cable or can reach it. Any process of the owner's user (a shell, or
      a Claude Code session with a shell tool) goes around every native rule
      ([safety.md](safety.md#native-engine), rule 1): close every Claude Code session on this repo
      and any terminal running `ediabasd` or a `kline` command, so only Claude Desktop uses the
      cable. `bridge_health` names each other program that has it open
      (`WARNING: <name> (pid <n>) has the cable open. Close it before a session.`) and says
      `cable: locked (…)` when another session holds it.
- [ ] Warm the pre-flight cache at the desk, after any `dev/update-mac.sh` (a new engine version
      empties it): `node --import ./dev/ts-resolve.mjs dev/preflight-check.ts warm` from the repo
      root. On native it asks the engine on this Mac to read SGBD files and opens no cable; the VM
      need not run.
- [ ] From the VM checklist below, these hold on native too: the steady internet link, and the
      Mac's per-call log (`~/Library/Logs/ediabas-bridge/audit.log`). The recording server
      (`dev/record-server.ts`) and the replay fixtures record the agent's exchanges, so they are
      for the VM backend; on native the engine records the cable itself when its config has
      `recordDir`. `sshd`, `ediabasIdleReleaseSeconds`, `XGate.log` and the desk rehearsal with the
      cable in the VM are the VM's.

### Native: at the car, ignition still off

- [ ] A battery charger or support unit on the car, as for the VM.
- [ ] Plug the K+DCAN cable into the Mac and the car. **Do not tick it for the VM in UTM's USB
      menu**; if the VM runs and has it, untick it. `bridge_health` says, when the Mac does not
      have it: `cable: absent …: the K+DCAN cable is not on this Mac. If the Windows VM has it,
      untick it in UTM's USB menu so the Mac gets it back; otherwise plug it in. Every read fails
      with [cable_not_found] until then.`
- [ ] Keep the Mac awake for the whole session: on power, lid open, and the Claude app open (the
      Mac server holds `caffeinate -i` while a car session is open, which stops idle sleep but not
      sleep when the lid is closed).
- [ ] Ask Claude "is the bridge up?": `bridge_health` must show `cable: free` and no `WARNING`
      line.
- [ ] Look up names now, without the ignition: `ediabas_list_ecus` with a `filter`, then
      `ediabas_describe`. On native the engine reads the SGBD file on this Mac, and
      `fromFile: false` sends nothing either (it is how a group file is described), so describing
      is safe with the ignition off.
- [ ] For a whole-car sweep: there is no `fa.trc` in the VM to read, so the vehicle order comes
      from the car when `vehicleOrder.ecu` is set in `config.local.json` (the sweep's fresh run
      reads it first, once, with the ignition on), else from the copy `vehicleOrder.file` names
      (copy it again after any coding); `expectedModules` and `battery.sweepStopBelowVolts` set as for the VM.
- [ ] Agree the plan: which ECUs and jobs, in how many calls, and a rough time.

### Native: ignition on

- [ ] Run the reads as in the VM's [Ignition on](#ignition-on): `ediabas_vehicle_status` first,
      no whole-car read, batched reads naming only modules known to answer, the car-session line,
      the sweep and the census, the battery guard, `ediabas_watch`, `ediabas_changes` and
      `ediabas_session_report`, and the rules for `job_needs_review` and `job_would_latch`. On
      native a `job_needs_review` approval goes into `reviewedJobs` in `ediabasd`'s config on this
      Mac, which the engine re-reads before every request. The VM's notes on the agent (its 60 s
      per request, restarting it or Windows) do not apply.
- [ ] If a call is refused with `frame_refused`, stop: switch the ignition off at once; the
      session is over. The frame gate refused a telegram, and every later job is refused until the
      owner runs `ediabasd unlatch` (the command `bridge_health` prints) in a terminal: do that at
      the desk afterwards, not at the car, and never let Claude do it. Note the `WARNING: LATCHED`
      line (what was refused, the reason, ECU, job and frame). Whether that telegram should ever
      be allowed is a reviewed policy change ([api.md](api.md#telegram-rule)), never decided at
      the car.
- [ ] `telegram_not_allowed` or `telegram_check_unavailable` after a job is this Mac's own check of
      what the engine says it sent: the call's result is not shown and the bridge is latched the
      same way. Ignition off, note the message, and clear it at the desk as above.
- [ ] **Ignition off.** Note the total ignition-on time. Unplug the cable from the car's OBD port,
      then take the charger off.

### Native: afterwards

- [ ] `bridge_health` at the desk: no `WARNING: LATCHED` line. If there is one, decide on what it
      refused before running the unlatch command it prints.
- [ ] `bridge_logs_list` and `bridge_logs_read` read the engine's own files on the Mac: its
      `audit.log`, the traces in `traceDir` and the cable recordings in `recordDir`. Traces and
      recordings hold the VIN. `ediabas_fault_history`, `ediabas_module_check`,
      `ediabas_fault_text`, `ediabas_find_jobs` and `ediabas_trend` send nothing to the car and can
      be run at the desk.
- [ ] Fill the skill reference entries that waited for the car from what the session returned.

## Before going to the car

- [ ] `./release.sh` passes and the VM runs the current agent. `vm_health` shows the Mac
      server's version and the agent's: they must agree, with no policy-version warning. If
      not, [update](install.md#updating) and restart Claude first.
- [ ] The telegram check and the gate are on ([install.md step 3a](install.md#3a-the-telegram-check-and-the-gate)):
      `vm_health` shows `EDIABAS interface: GATE:OBD (apiInitExt); only a GATE: interface is allowed.`,
      `Telegram rule: agent version 2 (sha256 …); check: enforce.` and, once a request has
      loaded the gate (the rehearsal below does), `Telegram gate: XGate.ini Mode=enforce; last loaded: mode=enforce, rule v2, list …`,
      with that `list` the same 12 hex digits as the `Telegram rule` line's sha256. No
      `TELEGRAM CHECK LATCHED`, and no `WARNING` line at all. During development the `sshd`
      warning (`WARNING: sshd is running in the VM: …`) is expected at the desk; it must be gone
      at the car (next item). A latch left from an earlier session needs Windows in the VM
      restarted, so find it here, not at the car. `IfhTrace` in `EDIABAS.INI` stays at 3: do
      not restore an `EDIABAS.INI` backup from before the check, during or after the session.
- [ ] No other way into the VM. A remote shell (`sshd`) goes around every check of the bridge
      ([safety.md](safety.md#the-rules-and-what-enforces-them), rule 1). In the VM, in Windows
      PowerShell as administrator: `Stop-Service sshd; Set-Service sshd -StartupType Disabled`.
      `vm_health` must then show no remote-shell `WARNING`. An `sshd-session` still listed in it
      is an open SSH session (OpenSSH 9.8 and later run each session as its own process, which
      outlives `Stop-Service sshd`): close it by logging that session out, or by restarting
      Windows in the VM, until `vm_health` shows no such warning. Close every other Claude Code session on this
      repo, so only the session at the car uses the tools.
- [ ] Run the session's reads at the desk first, with the cable in the VM and not in a car: the
      same tools and ECUs, in the same calls. Every module read should give `IFH-0003`, and
      `C:\EDIABAS\TRACE\XGate.log` should gain no `REFUSED` line. On 2026-11-29 the
      whole-car reads, six ECUs' fault and info memory and nine status jobs passed this way
      ([the old gate page, removed after 0.15.0](history/gate-xgate32-readme.md#desk-dry-run-with-a-whole-sessions-reads-2026-11-29-agent-070-at-a51f7d0-same-setup)),
      yet the whole-car reads latched the gate at the car, where modules answer (see below):
      a desk pass does not prove a job passes at the car.
      A refusal there is cheap; at the car it ends the session. One kind can come from the
      missing car itself: a `no_concept` refusal of a `B8 …` frame after a module did not
      answer (its fallback; see the gate README). Note it, restart Windows in the VM, and
      expect no fallback at the car from a module that answers.
      Deploy nothing between this rehearsal and the session (no Update, no new `XGate32.dll`, no
      config change other than the idle time below): the session should run what was rehearsed.
- [ ] Warm the pre-flight cache at the desk, after any Update (a new agent or engine version
      drops the cache), with the VM running on the VM backend (a BMW tool may be open; the cable
      and the car are not needed):
      `node --import ./dev/ts-resolve.mjs dev/preflight-check.ts warm` from the repo root. The
      command serves both backends, as the config's `backend` says: on native it asks the engine
      on this Mac (`ediabasdPath`) and opens no cable, so the VM need not run. It
      reads only SGBD files (no EDIABAS, nothing sent to a car) for the modules of the skill's
      `ecu-map.md` × `FS_LESEN`, `IS_LESEN`, `FS_LESEN_DETAIL`, `IS_LESEN_DETAIL` and `IDENT`, and
      saves the verdicts in `<data dir>/preflight-cache.json`, so the car pays nothing for them.
      Other jobs planned for the session are warmed by describing them, or cost one file read
      each at the car. Before a release, `dev/preflight-check.ts regression` must list no
      `would_latch` among the jobs that ran OKAY ([safety.md](safety.md#the-pre-flight-telegram-check-mac-0140)).
- [ ] For the session, set `"ediabasIdleReleaseSeconds": 90` in the VM's
      `C:\ProgramData\EdiabasBridge\config.json` (allowed 5 to 600, default 20), so EDIABAS is
      not unloaded and reloaded after every pause between reads. Unlike `reviewedJobs`, this
      key is read only when the agent starts: restart Windows in the VM afterwards. While it is
      90, the bridge keeps EDIABAS loaded for 90 s after its last call.
- [ ] Claude needs a steady internet link at the car: a phone hotspot close to the Mac, or
      Wi-Fi. On 2026-11-23 mobile data dropped the Claude Desktop link for 3 minutes. If the
      tools disappear, switch the ignition off until they return.
- [ ] The Mac keeps a per-call log at `~/Library/Logs/ediabas-bridge/audit.log` (time, tool,
      outcome, milliseconds, ECU, job): it answers "was that call sent?" after a drop.
- [ ] To record fixtures, register the recording server (`dev/record-server.ts`, see
      development.md's "Recording and scrubbing" (removed after release 0.15.0)) in place of the production one, in **each app used at the car** (Claude Code and Claude Desktop read their servers from different places), with `EDIABAS_RECORD_DIR` set to a
      folder **outside the repo**, for example `~/ediabas-recordings/car-YYYYMMDD`. Use **one
      folder for the whole car session**: changing the folder means restarting Claude, which
      the ignition-on time cannot afford. Afterwards the folder is scrubbed once per scenario
      (`dev/fixtures/README.md` (removed after release 0.15.0)).
      The commands (the server name goes **before** `-e`: `-e` takes several values and would
      swallow it, and the add then fails while the remove has already happened):

      ```sh
      claude mcp remove bimmer-bridge -s user
      claude mcp add --scope user bimmer-bridge -e EDIABAS_RECORD_DIR=$HOME/ediabas-recordings/car-YYYYMMDD -- /opt/homebrew/bin/node --import "$PWD/dev/ts-resolve.mjs" "$PWD/dev/record-server.ts"
      claude mcp get bimmer-bridge   # must show record-server.ts and EDIABAS_RECORD_DIR
      ```

      Replace `YYYYMMDD` with the date. If `claude mcp get bimmer-bridge` shows any
      `Environment` entries for the production server (such as `EDIABAS_AGENT_URL`), add each
      as another `-e KEY=value` after the name in both the recording and the restore command.
      Run them from the repo root, with the same `node` as the production registration (macOS's
      Local Network permission is tied to its path). For Claude Desktop, edit
      `~/Library/Application Support/Claude/claude_desktop_config.json` instead
      (`claude mcp` does not touch it), with `<repo>` the full path to this repo:

      ```json
      "bimmer-bridge": {
        "command": "/opt/homebrew/bin/node",
        "args": ["--import", "<repo>/dev/ts-resolve.mjs", "<repo>/dev/record-server.ts"],
        "env": { "EDIABAS_RECORD_DIR": "<recordings folder>" }
      }
      ```

      Quit Desktop with Cmd+Q and reopen it to pick the entry up. Restart Claude, call `vm_health`, then
      **check the folder has a `GET-health` file**: a desk rehearsal on 2026-11-22 ran against
      the production server without anyone noticing, and recorded nothing. Afterwards:
      `claude mcp remove bimmer-bridge -s user && claude mcp add --scope user bimmer-bridge -- /opt/homebrew/bin/node "$PWD/mac-mcp/dist/index.js"`.
      Restore Desktop's entry to `{ "command": "/opt/homebrew/bin/node", "args": ["<repo>/mac-mcp/dist/index.js"] }`
      and Cmd+Q and reopen it.
- [ ] Know which scenarios to record at the car: `nve-faults` (evals 01 and 03) and `battery`
      (eval 06). `needs-review` (eval 04) was recorded at the desk on 2026-11-22. What each
      needs is in `dev/fixtures/README.md` (removed after release 0.15.0);
      between them, the session must include `ediabas_list_ecus` and `ediabas_describe` for
      the night-vision SGBD and the engine group, `ediabas_vehicle_status`,
      `ediabas_read_faults` with `NVE_65`, and one `ediabas_jobs` batch.
- [ ] **Record the evals' own calls.** The replay agent answers only a request with the same
      path, query and body as a recording (`dev/fixtures/README.md` (removed after release 0.15.0)):
      a recorded `ediabas_read_faults` for ten ECUs does not answer eval 01's call for
      `NVE_65` alone, and a `filter` or `includeInfoMemory` that differs misses too. So at the
      car, with the `bimmer-bridge` skill installed (the current copy from this repo), type
      the eval prompts themselves, in order, and let Claude make its calls: first
      "Read the faults on night vision" (eval 01), then "Why is my battery draining?" (eval
      06). Do any other reads as separate calls after them; they cost
      nothing to replay later and are not needed by the evals. `NVE_65` `FS_LESEN` declares
      no mileage result, so eval 01 reports a distance only if the car returns one.

## At the car, ignition still off

- [ ] Put a battery charger or support unit on the car for the whole session (general
      knowledge, not something recorded on this car): it takes away most of the time pressure
      and avoids communication errors from low voltage.
- [ ] Start the VM in UTM and log in (the agent runs in the logged-in session).
- [ ] Plug the K+DCAN cable into the Mac and the car, then **tick the cable for the VM in UTM's
      USB menu**. UTM does not hand a plugged-in or replugged cable to the VM by itself; until
      it is ticked, EDIABAS answers `cable_not_found` (error 28, `IFH-0018`) or error 16
      `IFH-0006: COMMAND NOT ACCEPTED` on every real SGBD.
- [ ] Keep the Mac awake for the whole session: on power, lid open, and the Claude app open
      (since 0.11.0 the Mac server holds `caffeinate -i` while a car session is open, which stops
      idle sleep but not sleep when the lid is closed). When it sleeps, UTM hands
      the cable back to the Mac; the bridge stays up but EDIABAS calls fail until the cable is
      ticked for the VM again (at the desk a `TMODE` job gave error 48, `IFH-0038`; other files
      may give other codes).
- [ ] Close every BMW tool in the VM (INPA, Tool32, NCS Expert, WinKFP, BMW Coding Tool). While
      one is open, every EDIABAS call is refused with `cable_in_use`. Never close WinKFP or
      NCS Expert in the middle of a flash or coding run.
- [ ] Ask Claude "is the BMW VM up?": `vm_health` must answer with no BMW tool running.
- [ ] Look up names now, without the ignition: `ediabas_list_ecus` with a `filter`, then
      `ediabas_describe`. Describing reads the SGBD file
      by default (since 0.9.0) and needs neither the cable nor the car. `fromFile: false` (through EDIABAS) needs the
      cable, and for some files the module answering. Do not describe through EDIABAS at the
      desk or with the ignition off: EDIABAS runs the SGBD's start-up job, a module that does
      not answer makes it send its fallback telegram, the gate refuses it and the agent latches
      until it restarts (`N62_TUE` at the desk, 2026-11-29).
  - Describe large SGBDs with a `filter` (a job-name substring such as `STATUS_`): through EDIABAS
    (`fromFile: false`) a full describe of `CAS` or `LM_60` hit the 60 s limit on the E61 and left its last jobs unscreened.
  - On the E61's VM, `N62_TUE2`, `ME9N62_2`, `GS19D` and `SZL_60` gave `ediabas_error` 100 `SYS-0010` when described
    through EDIABAS at the desk and appear to need the module to answer. The file describe covers them. Leave the
    EDIABAS describe (`fromFile: false`) for them for the ignition-on part, and
    only if the session needs them. The engine group `D_MOTOR` gave error 13 `IFH-0003`
    (2026-11-22) for the same reason; its `IDENT` is allowed by name (`allow.global`), so
    it can be run at the car without describing it first. Eval 06 does need a recorded
    `ediabas_describe` of the engine group (a group file, so `fromFile: false`), so that one happens with the ignition on: use a
    `filter` (e.g. `STATUS_`) and allow about a minute for it.
  - Already described at the desk on 2026-11-22, with their result names in the skill's
    `job-cookbook.md`: `C_FA_LESEN` on
    `CAS` and `LM_60`, `UTILITY` `STATUS_UBATT` and `STATUS_ZUENDUNG`, `NVE_65` `FS_LESEN`.
    Check `vm_health`'s policy version is still 7 (versions 5 to 7 changed none of these
    verdicts); if so, their verdicts and result names are known. They still have to be described again in this session wherever a scenario
    records a describe (`nve-faults` needs `ediabas_describe` of `NVE_65`): running the eval
    prompts above does that by itself.
- [ ] For a whole-car sweep: load the car in NCS Expert first so `C:\NCSEXPER\WORK\fa.trc` is
      current (`ediabas_module_check` prints when it was written), and have `expectedModules` and
      `battery.sweepStopBelowVolts` set in `config.local.json`.
- [ ] Agree the plan: which ECUs and jobs, in how many calls, and a rough time. The first
      EDIABAS call after a pause takes 10–15 s longer while the agent loads EDIABAS again
      (desk, 2026-11-21); with the idle time at 90 s that should happen once, not after every
      pause.

## Ignition on

- [ ] Switch the ignition on and note the time.
- [ ] `ediabas_vehicle_status` first. Observed on 2026-11-23 with the ignition on: `UTILITY`
      `STAT_ZUENDUNG` = 1 and the cable's KL15 = `E02E0000`; `STAT_UBATT` = 1 and KL30 =
      `E02E0000` (the same as with no car); `NVE_65` `STATUS_BORDNETZSPANNUNG` = 12 (whole
      volts). Only ignition on was observed at the car: no car gave 0 and `00000000`, and
      ignition off with the cable in the car is not recorded. Voltages from a module
      (e.g. `NVE_65` `STATUS_BORDNETZSPANNUNG` on an E60/E61 with night vision) need
      `voltageSources` in `config.local.json` on the Mac, set before Claude starts.
      `UTILITY` `STAT_UBATT` and the cable's KL30 do **not** show the car is awake: with the
      cable in the VM and no car (rehearsal, 2026-11-22) they read `STAT_UBATT=1` and KL30
      `E02E0000` (12000 read little-endian), values from the cable's own lines. The "voltage in
      volts" for the acceptance comes from the voltage source (`NVE_65`), not from these.
- [ ] No whole-car read: `E60` `IDENT_FUNKTIONAL` and `FS_LESEN_FUNKTIONAL` are refused
      (`ecu_restricted`) since 0.9.1. After their functional request EDIABAS sends an empty
      telegram to collect the next reply; the gate refuses it as malformed and the agent
      latches until the agent restarts (the `ediabas-bridge agent` task, or Windows; 2026-11-29). Read each module instead (below),
      with the module list from the skill's `ecu-map.md` or `ediabas_list_ecus`.
      `C_FA_LESEN` on `CAS` or `LM_60` reads the vehicle order.
  - A request gets at most 60 s, counted from when the agent receives it, so run the first
    one after `ediabas_vehicle_status` has loaded EDIABAS (about 10 s). A `job_timeout`
    means it needed longer; do not retry it.
  - If a job does not stop within 10 s of being timed out, the agent leaves EDIABAS alone
    until the agent restarts (the `ediabas-bridge agent` task, or Windows in the VM; `ediabas_unavailable`; INPA may not get the cable
    either). Restart the VM before any further read.
- [ ] The reads, batched: one `ediabas_read_faults` for the ECUs wanted and the status jobs in
      one `ediabas_jobs` call. For Phase 6: `IDENT` through `D_MOTOR`, and the fault memory
      of `NVE_65`. Name only modules known to answer (the skill's `ecu-map.md`): a module that
      does not answer can use its whole job timeout, every item in a call shares the one 60 s
      limit, and later items then come back `not_run`. Read those in a second call.
- [ ] Watch the line at the end of each result: "Car session: … since the first read from the
      car (aim to finish within 10 min)." It counts from the first read, not from the
      ignition. At about 8 minutes Claude wraps up; at 10 it stops and asks before any further
      read. Stop even if reads are left; continue another day.
- [ ] After the clear-down, to read every module: `ediabas_vehicle_status` (the sweep starts only in
      a car session), then `ediabas_sweep`, and again until it says it is done. It stops at its
      time budget, at 10 min of car session or on a low battery (call again, or ignition off); a
      final stop (a latch, `cable_in_use`, a timeout) needs `restart: true` after the cause is
      dealt with, and Claude does not retry it. When done it prints the module check. At the desk
      afterwards, `ediabas_fault_history` and `ediabas_module_check` send nothing to the car.
- [ ] Once after the clear-down (not every session; idents rarely change), `ediabas_census`:
      `IDENT` of every expected module, on the sweep's loop and rules, called again until it says
      it is done; it stores the census and lists what changed since the previous one. A sweep
      and a census never run at once: finish one (or let it stop) before the other. A module with
      `no answer` is not "absent": it may be asleep, unpowered or slow.
- [ ] Battery guard: with `battery.warnBelowVolts` set in `config.local.json`, a read that
      carries the battery voltage starts with a WARNING when it is below that. Treat it as a
      reason to put the charger on or stop, not as a diagnosis.
- [ ] To see a status change while the user presses a key or button, `ediabas_watch` runs one
      allowed status job every 1 to 10 s for at most 45 s and prints only the changes. It counts
      toward ignition time. Ask the user to press when it starts. After any refusal, latch or
      error it stops: do not run it again.
- [ ] After the drain read, `ediabas_changes` compares this car session with the one at least
      6 h before it (faults, info memory, wake-ups, sleep cycles, battery, mileage; it sends
      nothing to the car), and `ediabas_session_report` writes the session as markdown
      (`save: true` into `capturesDir`) for the e61 project's `captures/`.
      `ediabas_fault_text` and `ediabas_find_jobs` read the SGBD files only and can be run at
      the desk afterwards, and so does `ediabas_trend` (one row per stored read: dash miles,
      charge, sleep cycles, IBS volts, new KGM wake-up rows and the watched codes; it sends
      nothing), the "is the fix holding?" table.
- [ ] If a job is refused with `job_needs_review`, note the quoted description. Approving it
      is the owner's decision and never routine: `ediabas_describe` on the job prints the line to
      add to `reviewedJobs`, and the agent picks it up at the next call, no restart
      ([safety.md](safety.md#approving-one-job)). Decide away from the clock if in doubt.
- [ ] If a call is refused with `job_would_latch`, nothing was sent: the Mac's pre-flight found a
      request in the job's code that the gate would refuse. Do not retry it or look for another
      job; go on with the rest. Whether it is a false alarm is decided at the desk afterwards
      (`preflightExceptions`); `"preflight": "warn"` is only for a confirmed false positive.
- [ ] If a call is refused with `telegram_not_allowed` (or `telegram_check_unavailable` after a
      request), stop: every later EDIABAS call is refused anyway, and the job may have sent the
      telegram before it was seen. Switch the ignition off at once. Note the function, telegram
      and reason the message gives. Clearing the latch needs Windows in the VM restarted; do that
      afterwards, not against the clock. Whether that telegram should ever be allowed is a
      reviewed policy change ([api.md](api.md#telegram-rule)), never decided at the car.
      A `REFUSED function` line in `XGate.log` for 30, 31, 34, 43, 46, 47 or 51 (functions the
      gate refuses because none has been seen in use) ends the session the same way; note the
      number, for a decision afterwards ([the old gate page, removed after 0.15.0](history/gate-xgate32-readme.md#what-each-ifh-function-gets)).
- [ ] **Ignition off.** Note the total ignition-on time.
- [ ] Unplug the cable from the car's OBD port (general knowledge: a connected interface can
      keep the car's buses from going to sleep). Then take the charger off.

## Afterwards

- [ ] Set `ediabasIdleReleaseSeconds` back to 20 (or remove it) and restart Windows in the VM.
      Leave `IfhTrace` at 3. Start `sshd` again if it is wanted, as administrator:
      `Set-Service sshd -StartupType Automatic; Start-Service sshd`.
- [ ] Read the session's part of `C:\EDIABAS\TRACE\XGate.log` (`vm_logs_read` with `grep`
      `REFUSED|WOULD_|LATCHED`). Any line it finds is a decision for the
      owner before the next session, and the first sessions with modules answering are also
      what [the old gate page, removed after 0.15.0, "Not verified yet"](history/gate-xgate32-readme.md#not-verified-yet) waits for.
- [ ] Register the production MCP server again (not `dev/record-server.ts`) and restart
      Claude, so later sessions do not record.
- [ ] Scrub the session's folder into each scenario, `dev/fixtures/nve-faults/` and
      `dev/fixtures/battery/` (one scrub per scenario name), then in each delete the exchanges
      that scenario does not need, and review every file and screenshot
      (`dev/fixtures/README.md` (removed after release 0.15.0)). Check
      `FAHRZEUGAUFTRAG` (from `C_FA_LESEN`) by hand: the scrubber matches it only if it
      contains a VIN.
- [ ] Fill the skill reference entries that waited for the car (vehicle-status field names,
      the modules that answered, the engine SGBD, the SGBDs above) from what the session
      returned, in the same commit as the fixtures.
- [ ] Run evals 01, 03 and 06 against the new fixtures, and update the README's Status.
