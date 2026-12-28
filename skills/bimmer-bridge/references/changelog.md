# bimmer-bridge changelog (short)

For "what changed" questions in a session without the repo. One to four lines per version; the
full notes are `CHANGELOG.md` in the repo.
`bridge_health` shows which version the MCP server and the engine run.

- **0.19.0** (update the bridge, engine and server together; three more exact telegrams and one more job
  are allowed). New things to ask for, on the N62 engine computer (`N62_TUE`): the oil level and temperature
  (`STATUS_MESSWERTE_OEL`), the rear O2 sensor voltages (`STATUS_L_SONDE_H`, `STATUS_L_SONDE_2_H`) and the
  battery sensor's part number (`IDENT_IBS`). The bridge had not run these four at the car when it was
  released. `bimmer-bridge-setup`, run by the user in a terminal, writes the engine's config on a new
  install; with `--check` it tests an install.

- **0.18.0** (update the bridge; the job policy, version 8, is unchanged). **With a Bluetooth OBD
  reader, 0.17.0 must be updated before the `obd_*` tools are used again:** after a request timed out
  it could write to a reader still at work, which could turn a read into "clear codes". New things to
  ask for: a visit to the car as one HTML file for a mechanic (`ediabas_visit_report`); a live page of
  a log in the browser; a log as CSV (`bimmer-bridge-obdlog export`) or as a table to chart
  (`obd_log_read` with `pids`); the idents in the same pass as the sweep (`ediabas_sweep` with
  `census: true`). `obd_read_dtcs` now names the module each answer came from; 0.17.0 could give the
  gearbox's as the engine's. A stopped log leaves the reader open for the next call.

- **0.17.0** (update the bridge; the job policy, version 8, is unchanged). New things to ask for:
  log a drive with a Bluetooth OBD reader (`obd_*`, only with `obdReader` in the settings; a log
  outlives Claude), including a 10-minute cold-start log (`preset: "coldstart"`) and the fuel trims of two logs side by side (`obd_log_compare`); keep a dated car
  log of what was done to the car, such as a fuse pulled (`car_log_add`, `car_log_list`,
  `car_log_remove`); the daily drain read in one tool (`ediabas_drain_read`); and wake-up rows
  with clock times (`about …`, `no later than …`) in the cluster's history.

- **0.16.0** (update the Mac server only; the agent in the VM needs no update). One
  backend: the `ediabas_*` tools reach the car only through the engine (`ediabasd`) and the cable
  on the user's computer. The VM backend is removed: `"backend": "vm"`, `EDIABAS_BACKEND=vm` and
  `EDIABAS_AGENT_URL` (without `"backend": "native"`) answer `config_error` until removed, and
  release v0.15.0 is the one to keep for it. The `vm_*` tools come only from the optional
  `bimmer-vm-watch` server, whose agent in the VM runs no EDIABAS job. An installed bridge
  (`bimmer-bridge-mcp`) reads its settings from `bridge.json` and its engine is not pinned
  (`Engine pin: not pinned`). Also: a call the client cancelled sends nothing more
  (`cancelled`); a second sweep or census while one runs is `ediabas_busy`; `bridge_health`
  warns when the engine could not check who holds the cable; a fresh engine process is checked
  before its first job; the audit line records the frames sent (`frames=`, `framesSha=`,
  `framesFailed=`). The engine and the MCP server build on Linux; no Linux machine has been on a
  cable.

- **0.15.0** (update the Mac server **and the agent**: the agent's version is 0.15.0, its SGBD
  reader changed slightly and it embeds job policy 8, so run the Update line in the VM too, or
  `vm_health` warns the versions differ and every `ediabas_*` call on the VM backend is refused
  with `policy_mismatch`; the telegram rule, version 2, is unchanged). **The native
  backend is new and is the default:** the `ediabas_*` tools go to `ediabasd`, an engine on the
  Mac with the cable plugged into the Mac, and `bridge_health`, `bridge_logs_list` and
  `bridge_logs_read` take the place of the `vm_*` tools. **A VM setup must add `"backend": "vm"`
  to `config.local.json`** (or `EDIABAS_BACKEND=vm`) before restarting, and updates with
  `dev/update-mac.sh --no-engine`. On native a refused frame is `frame_refused` and latches
  until the user runs `ediabasd unlatch`; the Mac checks every frame the engine sent
  (`telegram_not_allowed`, `telegram_check_unavailable`); the engine runs only while it matches
  `engine-pin.json`, which `dev/update-mac.sh` writes (`engine_unavailable` otherwise); the
  engine's config needs `stateDir` (`config_error` names the line). `fa.trc` reads are fixed on
  the VM backend, and `vehicleOrder.file` names a copy of it on the Mac. Job policy 8 adds one
  thing: with `vehicleOrder.ecu` set (`CAS`), a `C_FA_LESEN` read on that module is decoded by
  BMW's offline `FA FA_STREAM2STRUCT` and the order is stored (`Vehicle order stored: …`); set
  it only after the update is on both sides. `vm_logs_read` and `bridge_logs_read` fence the
  file's text. Known, cause open: the first read after the cable is moved has twice answered
  IFH-0003 with the next read normal; the error's advice now says so, and says to tell the user
  and not repeat the read unasked.
  Coming from the .NET engine of a checkout after 0.14.0: the Mac server starts the Zig
  `ediabasd` in place of the .NET engine. The user runs `dev/update-mac.sh` (Zig 0.16.0), removes
  `dotnetRoot` and `describeEnginePath` from `config.local.json` and unsets `EDIABASD_DESCRIBE_PATH`
  (each is now a warning), removes an `ediabasdPath` / `EDIABASD_PATH` that names the .NET build
  (`engine/ediabasd-net/bin/Release/net10.0/ediabasd`: without `DOTNET_ROOT`, which the server no
  longer passes, it gives `engine_unavailable`; `dev/reference-engine.sh` there keeps .NET), makes
  the `ediabasdConfig` file strict JSON (a comment or trailing comma makes the Zig engine exit 78,
  and `engine_unavailable` carries its message) and restarts Claude; `bridge_health` shows `Engine: ediabasd-zig`, a `Note:` line when another
  engine is chosen, and a `WARNING` when the engine's version is not the Mac server's.
  `ediabas_describe` on native shows what each job sends and reads tables.
- **0.14.0** (update the Mac server **and the agent**: the agent's code is unchanged, but it
  embeds policy version 7, so the Update line in the VM is needed or `vm_health` warns that the
  policy versions differ). Policy 7 refuses the CAS jobs that would latch the gate (`$31`, `$30`:
  `STATUS_WAKEUP_HISTORY`, `STATUS_CAS_DIAGNOSE`, …), the CAS key-material jobs (`STATUS_EWS4_SK`,
  `STATUS_ISN`, …) and `NVE_65` `STATUS_PAIRING`, each with a reason in the refusal. A Mac
  pre-flight checks each job's code against the telegram rule before sending
  (`[job_would_latch]`, nothing sent; `preflight`, `preflightExceptions`). New tools
  `ediabas_trend` (one row per stored read, plus hand rows from `trend-seed.json`; nothing sent)
  and `ediabas_census` (`IDENT` per module, stored and compared). Value meanings from the SGBD
  (`(= …; SGBD)`), the KGM block 3 wrap warning, `no stamp` mileages and the dash-scale label,
  fault-text fallbacks, a list-vs-detail note, and `optionChecks` (vehicle order: "not in it" means
  not ordered, not "not fitted"). Config keys `preflight`, `preflightExceptions`, `trend`,
  `moduleLabels`, `optionChecks`.
- **0.13.0** (update the Mac server and the agent: the agent's code and the policy are unchanged,
  but its version is 0.13.0, so run the usual Update line in the VM too, or `vm_health` warns the
  versions differ). New tools `ediabas_sweep`
  (`FS_LESEN` of every expected module, one at a time, in calls of about 25 s, stopping on a low
  battery, at 10 min of car session or after a latch; a final stop needs `restart: true`),
  `ediabas_fault_history` (a code's timeline across car sessions and a hand-kept seed) and
  `ediabas_module_check` (expected modules, from `expectedModules` and `fa.trc`, against the ones
  that answered); the last two send nothing to the car. New config key `expectedModules` and
  `battery.sweepStopBelowVolts`. Fault tables give each
  fault's state from the module's own `F_VORHANDEN`/`F_READY`/`F_WARNUNG` texts (present now or
  stored, test conditions met, warning lamp), and `ediabas_changes` shows a present/stored change;
  the whole-car view no longer guesses from the status byte. `CAS` `STATUS_ZVFH_RINGBUFFER` prints
  newest first and compares with the last read (`playbooks/wake-cause.md`); `KGM_60` block 3 names
  the row with the highest relative time.
- **0.12.0** (from the open-faults read, 2026-12-01; deploy Mac server and agent together: the
  agent's `describe-file` job list carries arguments and results for `ediabas_find_jobs`; the
  policy is unchanged). New tools `ediabas_fault_text`, `ediabas_find_jobs` (search in German
  words), `ediabas_changes`, `ediabas_session_report` and `ediabas_watch` (one allowed status job
  every 1 to 10 s, at most 45 s, changes only). New `config.local.json` keys `odometerOffsets`,
  `battery`, `expectedSilent`, `pinNotes`, `capturesDir`. Mileage prints the dash scale first;
  a low-battery WARNING on reads that carry the voltage. Version warnings name the older side.
  `NVE_65` `STATUS_PAIRING` (`31 FA`) must never be pinned again.
- **0.11.0** (from the drain-test read, 2026-11-30; deploy Mac server and agent together: policy
  version 6 changes both the version and the file's hash; 0.10.0's gate DLL desk install comes
  first if it is not done). `ediabas_read_faults` `details` also covers info codes
  (`IS_LESEN_DETAIL`, same cap of 20) and prints every environment set; `KGM_60` and `N62_TUE`
  mileage says "8 km steps". `KGM_60` history blocks 1 to 3 print as tables with rows marked `*`
  that are new since the last car session; the battery view counts new sleep cycles and shows
  `PM_INFO_2` beside the previous read. `IFH-0009` says the module may be unpowered. The Mac holds
  `caffeinate -i` during a car session. `CAS` `STATUS_FBD_DATEN` and `STATUS_HS_DATEN` are refused
  (key secrets); `vm_health` prints the policy's revision line.
- **0.10.0** (deploy the gate DLL first, then agent and Mac server; policy stays version 5, the
  telegram list's hash changes). Telegram rule version 2: KWP2000 BMW (`010C`) refused, padded
  ambiguous frames refused, `NVE_65` `STATUS_PAIRING` (`31 FA`) off the list. The gate refuses
  functions 30, 31, 34, 43, 46, 47, 51 and reports its mode and list; `requireGate` needs it
  enforcing with the agent's list (`gate_not_enforcing` latches). `vm_health` warns when the
  bridge is ungated, not enforcing, on another gate build, or `sshd` runs in the VM.
- **0.9.1** (from the 0.9.0 test at the car, 2026-11-29; deploy Mac server and agent together,
  the policy hash changed; policy stays version 5). `E60` `IDENT_FUNKTIONAL` and
  `FS_LESEN_FUNKTIONAL` are refused (`ecu_restricted`): they latched the agent; read each module.
  Fault details say "logged at (module odometer)"; byte results print as hex; `ediabas_describe`
  names `$30` parameter 01. The latch message names the task restart; `vm_health` says "Last
  cable use (bridge agent only)"; the battery view labels `PM_INFO_1`'s fifth field as not a
  registration.
- **0.9.0** `ediabas_describe` reads the `.prg` by default (`fromFile: false` asks EDIABAS) and
  shows what each job's code sends (`!` for write, control, define, session).
  `ediabas_read_faults` `details: true` runs `FS_LESEN_DETAIL` per fault (decimal `F_CODE`).
  Battery view for the DME's `PM_INFO_1/2` and `STATUS_IBS_MESSWERTE`. All confirmed at the car
  2026-11-29.
- **0.8.0** `ediabas_describe` `fromFile: true`: the agent reads the `.prg` itself, nothing sent,
  works while a BMW tool holds the cable; lists and reads the file's tables. New errors
  `sgbd_unreadable`, `table_not_found`.
- **0.7.1** Job policy version 5: `STATUS_` jobs that send writes or start routines are refused
  (`deny.ecuJob`). The agent checks every telegram in `IFH.trc` after each request and latches on
  anything not allowed (needs `IfhTrace = 3`). Optional telegram gate `XGate32.dll` refuses a
  disallowed telegram before it is sent.
- **0.7.0** Trip counts shown as counts; vehicle-status battery and KL30 labelled as cable
  readings; "not supported" answers explained; whole-car views for `IDENT_FUNKTIONAL` and
  `FS_LESEN_FUNKTIONAL`.
- **0.6.2** A job gets 10 s to stop after a break before EDIABAS counts as stuck; an unreadable
  pinned description is the EDIABAS error, not `job_needs_review`.
- **0.6.1** `ediabas_error` advice by EDIABAS code; vehicle status says battery and KL30 come
  from the cable.
- **0.6.0** Renamed from ediabas-bridge to bimmer-bridge (tools `mcp__bimmer-bridge__*`, skill
  `bimmer-bridge`); the VM side keeps the old names (`ediabas-bridge agent` task). MIT licence.
