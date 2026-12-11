# What changed in 0.3.0 to 0.14.0

> Historical record: the release notes of earlier versions, moved from the README. For the current state, see the [README's Status](../../README.md#status).

## What changed in 0.14.0

Safety for the CAS reads, a pre-flight telegram check, and better reading of stored sessions.
**Update the Mac server and the agent:** `dev/update-mac.sh` on the Mac, then quit Claude
Desktop and reopen; the Update line in the VM ([install.md "Updating"](../install.md#updating)).
The agent's code is unchanged, but it embeds the job policy, which is now version 7: without
the Update line `vm_health` warns that the policy versions differ and every `ediabas_*` call is
refused (`policy_mismatch`). The telegram rule and the gate are unchanged. After the update, warm
the pre-flight cache at the desk ([at-the-car.md](../at-the-car.md#before-going-to-the-car)).

- **Policy version 7:** the CAS jobs whose code sends `$31` or `$30` (they would latch the gate:
  `STATUS_WAKEUP_HISTORY`, `STATUS_KL15_ABSCHALTUNG`, `STATUS_CC_DATEN_ARG`,
  `STATUS_FNDCOM_FUNKTION`, `STATUS_CAS_DIAGNOSE`), the CAS jobs that return key material
  (`STATUS_EWS4_SK`, `STATUS_ISN`, `STATUS_SCHLUESSEL_DATEN`, `STATUS_MECHANISCHER_SCHLUESSELCODE`,
  `STATUS_TRANSPONDER_PAGE`, `STATUS_XTRSP_TEST_DATA`) and `NVE_65` `STATUS_PAIRING` are refused by
  name. A refusal by `deny.ecuJob` says why (Mac-only `policy/deny-reasons.json`). The audit:
  [safety.md](../safety.md#policy-version-7-the-cas-jobs-refused-and-why-0140).
- **Pre-flight telegram check (Mac):** before any job is sent, the Mac reads its code from the
  SGBD file and judges each request with a TypeScript port of the telegram rule; a job the gate
  would refuse is not sent (`job_would_latch`). Cached in `<data dir>/preflight-cache.json`;
  `dev/preflight-check.ts warm` fills it at the desk and `regression` checks it against every job
  that has run. `preflight` / `preflightExceptions` in `config.local.json` are for a confirmed
  false alarm ([safety.md](../safety.md#the-pre-flight-telegram-check-mac-0140)).
- **New tools:** `ediabas_trend` (one row per stored read: dash miles, `Q SOC (Ah)`, SOC fit,
  sleep cycles, IBS volts, new KGM wake-up rows, watched codes; hand-kept rows from
  `trend-seed.json`; nothing sent) and `ediabas_census` (`IDENT` of every expected module on the
  sweep's loop, stored and compared with the previous census; a sweep and a census never run at
  once).
- **Value meanings:** a numeric result prints the SGBD's own meaning beside it
  (`KEY3=0 (= freigeschaltet; SGBD)`, or `(not in the SGBD's list)`), and ten or more numbered
  results of one shape print as one table.
- **Stored sessions:** KGM block 3 says when the buffer wrapped and that rows cannot be dated;
  all-ones mileages print `no stamp`, and a stamp above the dash is labelled not on the dash
  scale (`odometerOffsets` `km: 0` declares a dash-scale module); `ediabas_fault_text` tries the
  other text table and sibling SGBDs before "no text"; a code whose list and detail disagree says
  so.
- **Vehicle order:** `optionChecks` in `config.local.json` makes `ediabas_module_check` say
  whether each option is in `fa.trc`'s order ("not in the vehicle order" means not ordered, not
  "not fitted").
- **Config:** `preflight`, `preflightExceptions`, `trend`, `moduleLabels`, `optionChecks`
  ([install.md](../install.md#optional-keys-in-configlocaljson-0120-to-0150)).

## What changed in 0.13.0

Whole-car sweep, fault history and expected-module check, plus the wake and fault-state reads
below. **Update the Mac server and the agent:** `dev/update-mac.sh` on the Mac, then quit Claude
Desktop and reopen; the Update line in the VM ([install.md "Updating"](../install.md#updating)).
The agent's code is unchanged, but its version is 0.13.0, so without the Update line `vm_health`
warns that the versions differ. The policy and the telegram rule are unchanged.

- **New tools:** `ediabas_sweep` (`FS_LESEN` of each expected module, one at a time, never
  `FS_LESEN_FUNKTIONAL`; stops at its time budget, at 10 min of car session, on a low battery or
  after a latch, and is called again to continue; a final stop needs `restart: true`),
  `ediabas_fault_history` (one timeline per fault code from the hand-kept seed and every car
  session) and `ediabas_module_check` (the modules the car should have, from `expectedModules`
  and `fa.trc`, against the ones that answered). The last two send nothing to the car.
- **Config:** `expectedModules` and `battery.sweepStopBelowVolts` in `config.local.json`
  ([install.md](../install.md#optional-keys-in-configlocaljson-0120-to-0150)).
- **Fault state from the module's own fields:** each fault says present now or stored (or still
  debouncing), whether its test conditions were met, and the warning lamp, read from the module's
  `F_VORHANDEN`/`F_READY`/`F_WARNUNG` texts (the numbers differ between modules, so they are not
  used). `ediabas_changes` shows a fault that moved between present and stored. The whole-car
  `FS_LESEN_FUNKTIONAL` view prints the raw status byte and no longer guesses.
- **`CAS` `STATUS_ZVFH_RINGBUFFER`** (the lock, window and Comfort Access log): 32 entries newest
  first, compared with the last stored read even in the same car session, so a read before the
  car sleeps and one after a wake show whether the CAS logged the remote. The codes are not
  decoded (`CAS.PRG` has no table for them). `ediabas_watch` may watch it.
- **`KGM_60` block 3** names the row with the highest relative time.
- Skill: `playbooks/wake-cause.md`, the read to run straight after a wake.

## What changed in 0.12.0

Open-faults tooling, from the 2026-12-01 read. **Deploy the Mac server and the agent together**
(`ediabas_find_jobs` needs agent 0.12.0 for argument and result search): `dev/update-mac.sh` on the
Mac, then quit Claude Desktop and reopen; the Update line in the VM
([install.md "Updating"](../install.md#updating)). The policy and the telegram rule are unchanged.

- **New tools:** `ediabas_fault_text` (fault and info texts from the SGBD files), `ediabas_find_jobs`
  (keyword search over job names, arguments and results), `ediabas_changes` (this car session
  against the one before), `ediabas_session_report` (a session as markdown, saved on request) and
  `ediabas_watch` (one allowed status job every 1 to 10 s for at most 45 s, changes only).
- **Config keys** in `config.local.json`: `odometerOffsets`, `battery`, `expectedSilent`,
  `pinNotes`, `capturesDir`; `EDIABAS_DATA_DIR` moves the data directory.
- **Mileage** prints the dash scale first with the module's own scale beside it. **Battery guard:**
  a WARNING on reads below `battery.warnBelowVolts`.
- **`vm_health`:** version warnings name the older side; pin notes; a notice of approvals added
  or removed. `update.ps1` lists the pins it kept.

## What changed in 0.11.0

Follow-ups from the drain-test read of 2026-11-30 (the day-1 read on the E61). **Deploy the Mac
server and the agent together** (policy version 6 changes both the version and the file's hash):
the Update line, then restart Claude ([install.md "Updating"](../install.md#updating)). If
0.10.0's gate DLL has not been installed at the desk yet, that comes first: 0.11.0 needs it, as
0.10.0 did. The telegram rule and the gate are unchanged.

- **Wake-up view for `KGM_60` history blocks 1 to 3.** One table per block (block 3: a row per
  record with the module names, diag id, CAN id, km on the dash scale and the cluster's relative
  time, then a count per module; block 1 names its address from block 3 when both are in the
  call), and rows marked `*` that were not in the read from the last earlier car session.
- **The Mac keeps the last car read of the history jobs** (`KGM_60` blocks 1 to 3, `N62_TUE`
  `PM_INFO_1`/`PM_INFO_2`) in `last-reads.json` (`EDIABAS_HISTORY_FILE`). "New" compares with a
  read from an earlier car session; a trimmed (`results`) read is not compared.
- **Battery view:** the sleep cycles that are new since the last car session (a count needs 8
  overlapping cycles), and `PM_INFO_2` beside the previous read's "now" values.
- **`ediabas_read_faults` details:** every environment set of a detail prints ("set i of n"),
  `details: true` with info memory also reads `IS_LESEN_DETAIL` for each info code (same cap of
  20), `KGM_60` and `N62_TUE` mileage says "8 km steps", and a fault text the SGBD does not have
  prints `(no text in <SGBD>.prg)`.
- **`IFH-0009`** says the module may be unpowered (fuse pulled or supply fault).
- **The Mac holds `caffeinate -i` while a car session is open**, so idle sleep does not cut the
  session. It cannot stop lid-close sleep.
- **Policy version 6:** `CAS` `STATUS_FBD_DATEN` and `STATUS_HS_DATEN` are refused (they return
  key secrets); `vm_health` prints the policy's `revision` line.
- New skill playbook `remote-locking.md`; the battery-drain playbook has the two-call routine.
- The 0.10.0 notes are [below](#what-changed-in-0100).

## What changed in 0.10.0

Hardens the "never writes to the car" guarantee. **Deploy the gate, the agent and the Mac server
together**, the gate first: copy the new `XGate32.dll` in while EDIABAS is not loaded, then the
Update line, then restart Claude ([install.md "Updating"](../install.md#updating)). The job
policy stays at version 5; the telegram list's hash changes.

- **Telegram rule version 2.** KWP2000 BMW (concept `010C`) is refused; a frame that the other
  framing reads as something refused is refused even when padded; `57` / `31 FA` (`NVE_65`
  `STATUS_PAIRING`) is off the allow-list.
- **`XGate32.dll`:** function 27 is forwarded only for `010F`, `010D` and `0110`; 30, 31, 34,
  43, 46, 47 and 51 are refused. `CHECK` and `LOAD` lines report the mode, rule version and
  the list's hash ([gate/README.md](../../gate/README.md#the-log)). A new agent needs this DLL
  installed first.
- **Agent:** `requireGate` needs `XGate.ini` at enforce (else refused before EDIABAS opens) and a
  loaded gate that reports enforce with the agent's own list (else `gate_not_enforcing`, which
  latches). A config key given twice, in any case, is an error. `/health` has `ediabas.gate`
  and `remoteShells` ([api.md](../api.md#get-health-additions)).
- **`vm_health` warns** when EDIABAS is opened without the gate, `requireGate` is off, the
  telegram check only reports, `XGate.ini` says `Mode=log`, the loaded `XGate32.dll` is another
  build, or `sshd` runs in the VM. The checklist stops `sshd` for a session at the car
  ([docs/at-the-car.md](../at-the-car.md#before-going-to-the-car)).
- The 0.9.1 notes are [below](#what-changed-in-091).

## What changed in 0.9.1

Follow-ups from the 0.9.0 test at the car (2026-11-29). **Deploy the Mac server and the agent
together** (`./release.sh`, the Update line, restart Claude): the policy's hash changed. The
policy stays at version 5; the telegram rule and the gate are unchanged.

- **`IDENT_FUNKTIONAL` and `FS_LESEN_FUNKTIONAL` are refused** (`ecu_restricted`) on every
  chassis SGBD. After the functional request, EDIABAS sends an empty telegram to collect the next
  reply; the gate refuses it as `malformed` and the agent latches. Claude reads each module instead.
- **`ediabas_describe` names `$30` parameter 01** ("report current state", as `NVE_65`
  `STATUS_BORDNETZSPANNUNG` sends). The job is still flagged `!`: the flag is about the service.
- **Text results that hold bytes print as hex** (`(not text; hex, up to the first 00 byte) …`), such as CAS `C_FA_LESEN`
  `FAHRZEUGAUFTRAG`.
- **Fault details say `logged at (module odometer)`**: each module stamps its own mileage, and on
  the E61 the DME and PGS read about 4,800 mi above the dash.
- **Battery view: `FUENFTLETZTER` is no longer shown as a registration.** The DME keeps four; the
  fifth field counted up between reads and went to 0 at a registration (2026-11-29).
- **Latch messages name the task restart first** (`Stop-ScheduledTask` /
  `Start-ScheduledTask "ediabas-bridge agent"` as administrator), then restarting Windows.
- **`vm_health` says `Last cable use (bridge agent only; BMW tools are not counted)`**: Tool32,
  NCS Expert and INPA bypass the agent.
- Confirmed at the car: `details: true` with the decimal `F_CODE` on six modules, and the battery
  view. The 0.9.0 notes are [below](#what-changed-in-090).

## What changed in 0.9.0

Four read-only follow-ups to 0.8.0. **Deploy the Mac server and the agent together**
(`./release.sh`, the Update line, restart Claude): a 0.8.0 agent refuses the Mac's new `code`
query parameter with `bad_request`, so a 0.9.0 Mac server cannot describe from the file until the
agent is 0.9.0. The job policy, the telegram rule and the latch are unchanged.

- **`ediabas_describe` shows what each job's code sends.** The agent's `/ediabas/describe-file`
  returns each job's code (`code=true`), and the Mac lists the services it sends and their kind
  (read, write, control, define, session, other). Write, control, define and session services
  get a `!` flag, whatever the verdict says. It is read from the job's code, decides nothing,
  and a clean result is not a proof.
- **`ediabas_describe` reads the `.prg` file by default.** `fromFile: false` asks EDIABAS (at the
  car). A group file gets `sgbd_unreadable`, which says so. `namesOnly` applies only with
  `fromFile: false`.
- **`ediabas_read_faults` with `details: true`** runs `FS_LESEN_DETAIL` for each fault code (up
  to 20 per call; the rest are named as not detailed) and shows the conditions under each fault.
  It sends `F_CODE` as the decimal of `F_ORT_NR`, which is not yet confirmed at the car.
- **Battery view** for the N62 DME's `STATUS_SYSTEMCHECK_PM_INFO_1`, `STATUS_SYSTEMCHECK_PM_INFO_2`
  and `STATUS_IBS_MESSWERTE`: battery, registrations, mileage history, charge balance, charge
  and temperature bands, closed-circuit current, sensors and error counters. It is built from the
  SGBD's declared result names and has not yet been run at the car. `raw: true` is unchanged.

## What changed in 0.8.0

Describing an SGBD without EDIABAS, after `ediabas_describe` `N62_TUE` latched the agent at the
desk (2026-11-29). **Deploy the Mac server and the agent together** (`./release.sh`, the Update
line, restart Claude). The policy and the telegram rule are unchanged.

- **`ediabas_describe` with `fromFile: true`** (`GET /ediabas/describe-file`) has the agent read
  the `.prg` itself. It does not load EDIABAS, send anything or need the cable or the car, and
  gives the same verdicts (every description, argument, result and approval hash in the
  recorded describe fixtures matched). It works while a BMW tool holds the cable. The latch and
  the policy still apply. It also lists the file's tables, and `table` reads one (fault texts,
  environment conditions with units). It cannot read a group file (`sgbd_unreadable`). New
  errors: `sgbd_unreadable`, `table_not_found`.
- [docs/sgbd/N62_TUE.md](../sgbd/N62_TUE.md): the DME's battery and power-management jobs and
  fault `2DED`'s environment conditions, read from the file.

## What changed in 0.7.1

Write protection by the bytes sent, not the job's name, from a review after the first session
at the car. **Deploy the Mac server and the agent together** (`./release.sh`, the Update line,
restart Claude): the policy's hash changed.

- **Job policy version 5** (#20, #24): `deny.ecuJobs` refuses `STATUS_` jobs that send write
  services or start routines whatever their name says (rule `deny.ecuJob`; 152 module-and-job
  entries, group names included), found by replaying each allowed job's code
  (`dev/sgbd-sweep.ts`). The Mac and the agent need the same version.
- **Telegram rule and the agent's check** (#21): after each request the agent reads what
  EDIABAS wrote to `IFH.trc` and judges every telegram against `policy/telegrams.json`. Anything
  it refuses, or cannot check, fails the request and shuts EDIABAS off until the agent restarts
  (`telegram_not_allowed`, `telegram_check_unavailable`). It needs `IfhTrace = 3` in
  `EDIABAS.INI`, for good. `vm_health` shows the check and its latch.
- **The telegram gate, `XGate32.dll`** (#21, #25, `gate/`): an EDIABAS interface in front of the
  cable's that refuses a disallowed telegram before it is sent. Optional, recommended; with
  `"ediabasInterface": "GATE:OBD", "requireGate": true` the agent uses nothing else. Not in the
  release zip: built with Zig ([install step 3a](../install.md)).
- **The check follows the trace across its restart:** at `TraceSize` EDIABAS renames `IFH.trc`
  to `ifhold.trc`, possibly inside one call. Before 0.7.1 the check then read only the new file
  and latched on a read (desk, 2026-11-29, `KGM_60` history blocks); it also missed the
  request's part in `ifhold.trc`. It now reads both.

## What changed in 0.7.0

Formatter fixes and whole-car views, from the first session at the car (Phase 6).

- **Trip counts are not distances** (A1): `STAT_ANZAHL_FAHRTEN_*` and similar counts in the
  `KGM_60` history blocks are shown as counts, not as kilometres or miles.
- **Vehicle status labels** (A2, A3): the battery and KL30 values are labelled as cable
  readings, and the ignition values are shown as seen at the car.
- **"Not supported" answers** (C1): when a module answers that it does not support a job (for
  example `CAS` `STATUS_WAKEUP_HISTORY`), the result says it is a negative response from the
  module, not a bridge, cable or policy fault.
- **Whole-car views** (B1): `ediabas_job` on `E60` `FS_LESEN_FUNKTIONAL` gives one line per module
  with faults (name, address, code, present now or stored, inferred from `F_ART`) and a summary count;
  `IDENT_FUNKTIONAL` lists the modules that answered, with their SGBD and group. Both fit the
  text budget. A replay test over the real recordings (`dev/fixtures/battery`) checks the counts.

## Phase 6 at the car (2026-11-23)

First session at the car, with 0.6.2, ignition on for every read. Acceptance (PLAN.md section 9):

- Ignition and a voltage in volts shown: **pass** (`STAT_ZUENDUNG` = 1; `NVE_65` `STATUS_BORDNETZSPANNUNG` = 12).
- `IDENT` through `D_MOTOR` names the engine SGBD: **pass** (`N62_TUE`).
- `ediabas_read_faults` on `NVE_65` shows A752/A751: **read passed, pair absent** from the car (not a bridge fault).
- Ignition-on under 10 minutes: **fail**, about 18 minutes, mostly a Claude Desktop link drop (mobile data).
- Responses saved as fixtures: **recorded** (`dev/fixtures/nve-faults`, `dev/fixtures/battery`).

Also seen: `E60` `IDENT_FUNKTIONAL` and `FS_LESEN_FUNKTIONAL` took about 4 s each; the DME
holds `2EF4` and `2DED`; three pinned `CAS` approvals gave a negative response. Afterwards the
owner removed those approvals and the `MPM_60` one from the VM's `reviewedJobs` and set
`ediabasIdleReleaseSeconds` back to 20. Claude Desktop reads its servers from
`claude_desktop_config.json`, not from `claude mcp`. Details:
[the feedback response](specs/2026-11-23-phase6-feedback-response.md).

Evals run 2026-11-23 against the Phase 6 fixtures: 03 passes; 01 and 06 fail with the skill because Claude takes names from the skill's references instead of `ediabas_list_ecus`/`ediabas_describe` (rubric vs skill: owner to decide). See [docs/history/evals-2026-11-23.md](evals-2026-11-23.md).

## What changed in 0.6.2

From a review of the EDIABAS path ahead of the first session at the car (Phase 6).

- **A job gets 10 s to stop after `apiBreak`** (was 2 s) before the agent treats EDIABAS as
  stuck until a restart. A job on the car's line may act on a break only between steps; 60 s
  plus 10 s still ends inside the Mac's 75 s.
- **A pinned approval whose description cannot be read is the EDIABAS error** (for example
  `IFH-0009`, a module that does not answer), as for an unpinned job, not `job_needs_review`.
  The job is still not run.
- `docs/at-the-car.md`: record the evals' own calls by typing their prompts at the car (the
  replay agent needs an exact match); describe the engine group with the ignition on; run each
  functional job on its own with `timeoutSeconds: 60` once EDIABAS is loaded; name only modules
  that answered in `ediabas_read_faults`. The skill says the same for functional jobs.
- Eval 01 no longer needs a fault with a mileage: `NVE_65` `FS_LESEN` declares none.

## What changed in 0.6.1

Hardening for the first session at the car, from a desk rehearsal of the at-the-car sequence
(2026-11-22, cable in the VM, not in the car). Only the Mac server changed; the agent is
rebuilt for the version number.

- **`ediabas_error` advice by EDIABAS code** (code table from EdiabasLib, checked against every
  code seen at the desk): the cable codes (`IFH-0002`, `IFH-0003`), low or wrong battery voltage,
  a module that did not answer (`IFH-0009`), a disturbed answer, ignition off and `SYS-0010` each
  say what to check. Cable, voltage and ignition codes no longer send Claude to
  `ediabas_vehicle_status`, and no `IFH-` code suggests a wrong job name.
- **`ediabas_vehicle_status` says its battery and KL30 readings come from the cable**: with no
  car connected they read `STAT_UBATT=1` and KL30 12000. Only a voltage source (a module) shows
  the car is awake. Fixture `dev/fixtures/no-car`.
- **The recording server runs on Node 26**, which removed `--experimental-transform-types`:
  `mac-mcp/src` and `dev/` now use only syntax Node can strip (`erasableSyntaxOnly`).
- `docs/at-the-car.md` has the tested commands to register the recording server (the name goes
  before `-e`) and a check that the folder fills.

## What changed in 0.6.0

- **The project is now bimmer-bridge** (it was ediabas-bridge). The MCP server registers as
  `bimmer-bridge`, so its tools are `mcp__bimmer-bridge__*`, and the skill is `bimmer-bridge`.
  Re-register the server and reinstall the skills: see
  [docs/install.md](../install.md#upgrading-to-060).
- Names an existing install depends on keep the old name, so the VM agent needs no reinstall:
  `C:\ProgramData\EdiabasBridge`, the task and firewall rule, the Keychain service, the Mac audit
  log folder and the agent's handshake.
- The README is shorter and starts with a use-at-your-own-risk disclaimer.
- Licensed under MIT ([LICENSE](../../LICENSE)).

## Checks of 0.5.0 in the VM and the phase table

0.5.0 in the VM, 2026-11-22 (cable in the VM, not in the car):
- Approvals pinned before the update; `vm_health` then showed 5 pinned, 0 ignored, and policy
  version 4 with the same SHA-256 on both sides.
- `update.ps1` under Windows PowerShell 5.1: the first Update added `WINKFP` and `ISTAGUI` and
  recorded `conflictDefaultsOffered`, with `reviewedJobs` and the other keys unchanged; a second
  Update changed nothing; a default removed by hand stayed removed after a third.
  `vm-setup/*.ps1` also parse under `pwsh` 7.7 on the Mac.
- `--selftest`: PASS (after the self-test's own 8.3 check was fixed, PR #2).
- Desk checks: `TMODE INFO`; `ediabas_vehicle_status` (TMODE lines; `NVE_65` voltage from the
  Mac's `config.local.json`); INPA open gives `cable_in_use`; an INPA screenshot is readable;
  `ediabas_describe E60` shows `IDENT_FUNKTIONAL` and `FS_LESEN_FUNKTIONAL` runnable; a
  `reviewedJobs` edit shows `[approvals changed]` first on a result and after the `[code]` on an
  error; with the car absent, the info memory line gives the real no-response error. Stopping a
  running job when a BMW tool opens mid-job (`apiBreak`) is covered by the agent's tests only: a
  desk-side describe is too short to open INPA during it.
- Restart checks: after a VM reboot the agent came back by itself at log-on, and the running
  Mac server reconnected without a restart. After the Mac slept, the agent and the bridge stayed
  up, but the cable was handed back to the Mac: a `TMODE` job then failed with error 48 until the
  cable was ticked for the VM again in UTM. The error hint for 48 now says so.

| Phase | State |
|---|---|
| 0 Discovery | done (2026-11-21) |
| 1 Agent skeleton | done (2026-11-21): installed in the VM, self-test passes, came back after a Windows restart |
| 2 EDIABAS at the desk | done (2026-11-21, agent 0.2.0): every desk check passes. Agent 0.2.2 deployed and used at the desk on 2026-11-22 |
| 3 Mac MCP | done: the ten tools of 0.2.x (`ediabas_jobs`, the eleventh, came in 0.3.0). Checked in Claude Code and in the desktop app (`ediabas_describe` on `NVE_65`, 2026-11-21) |
| 4 Screenshots | done (2026-11-21): INPA screenshot readable, locked screen refused |
| 5 Logs | done (2026-11-21): listing, reading and every path refusal pass, in the VM self-test too |
| 6 At the car | built (vehicle status, fault tables). **Not run: this is the owner's, at the car** |
| 7 Skills | both skills installed; replay agent with `idle` and `inpa-open` fixtures; evals 02, 05, 07 and 08 passed with the skills (2026-11-21), but for 07 and 08 the run without the skills was not shown to do worse, so PLAN.md's acceptance is not met for them; eval 04 passed 3 of 3 with the skills and failed 3 of 3 without them (2026-11-22, `needs-review` fixture); skill references filled from the desk recordings of 2026-11-21/22 |
| 8 Hardening | built: `VERSION`, `release.sh`, the docs. The plan's acceptance check (reinstalling from this README alone) has not been run; updates from the README's lines have |

Open:
- **Phase 6 at the car**, the owner's: [docs/at-the-car.md](../at-the-car.md).
- **Evals 01, 03 and 06** wait for the `nve-faults` and `battery` fixtures, recorded at the car
  ([dev/fixtures/README.md](../../dev/fixtures/README.md)).
- **Eval acceptance**: 07 and 08 still need a run without the skills that does worse.
- **Skill reference entries that need car recordings**: the vehicle-status field names, the
  engine SGBD, and the SGBDs that can only be described with the control unit answering.

## What changed in 0.5.1

- After the Mac sleeps, UTM hands the cable back to the Mac. `ediabas_error` 48
  (`IFH-0038`) now says the cable may not be attached to the VM, as error 16 does after a replug,
  instead of only blaming the ECU. Mac server only.
- `global.json` pins the .NET SDK to 10.0.x, and `release.sh` / `vm-agent/build.sh` prefer the
  `dotnet@10` keg and check the version, so a newer `dotnet` on `PATH` is refused, not used.
- The agent's code is unchanged since 0.5.0; its version moves with the others, so the Update
  line brings it to 0.5.1. Skill references: job verdicts under policy version 4.

## What changed in 0.5.0

- **Pin your approvals before updating.** Only pinned entries (`ECU:JOB@hash`) approve anything;
  unpinned ones are ignored. `ediabas_describe` prints the line to paste. Steps:
  [Upgrading to 0.5.0](../install.md#upgrading-to-050).
- Approvals are listed in `vm_health`; a change prints `[approvals changed]`; tools refuse with
  `[policy_mismatch]` if the Mac's and the VM's policy files differ.
- Policy version 4: `E65`, `E70`, `E89X`, `F01`, `R56` restricted like `E60`; switching and
  triggering words added to the description screen.
- The agent stops a running job (`apiBreak`) within about 250 ms if a BMW tool starts, and checks
  again just before `apiInit`. `WINKFP` and `ISTAGUI` join the default conflict list (Update adds
  the defaults a `config.json` was never offered, records them in `conflictDefaultsOffered` so
  one you remove stays removed, and keeps `config.json.bak`).
- The Mac sends the token only to an address that proves itself with `GET /hello` in the same
  call; the VM is found from its newest DHCP lease on UTM's network only.
- A job the SGBD lacks is `ediabas_error` again (`job_not_found` only comes from
  `ediabas_describe` now). This reverses a 0.3.0 item.
- `ediabas_vehicle_status` runs as one jobs batch from the Mac. Move `voltageSources` from the
  VM's `config.json` to the Mac's `config.local.json` and delete the VM key (the agent warns
  while it is there).
- `/logs/read` refuses a log file that is itself a link; a failed `apiEnd` shows in `vm_health`;
  screenshots fall back to the screen copy for a window that does not answer in 500 ms.
- Update: backs up the exe and rolls back on failure; the firewall rule is re-pinned to the
  current gateway.
- The recorder moved to `dev/` (`dev/record-server.ts`).
- A 0.5.0 Mac server needs a 0.5.0 agent: `vm_health` warns on a version difference, and a 0.4.0
  agent answers `/hello` with 401, which shows as `[agent_outdated]`.

## What changed in 0.4.0

- Usable by anyone with an EDIABAS-supported BMW: no owner name in messages, docs or skills;
  see [Which cars](../../README.md#which-cars).
- The VM's MAC has no built-in default: it is read from UTM's config for the VM named
  `Windows` (or `vmName`), with an optional git-ignored `config.local.json` (`vmName`, `vmMac`,
  `agentPort`) and the `EDIABAS_VM_*` environment variables as overrides.
- The agent's `voltageSources` default is empty (it was the E60/E61 night-vision module);
  existing `config.json` files are unchanged.
- `discover.ps1` no longer checks for E61-specific SGBD files.

## What changed in 0.3.0

From the review round recorded in [plan-review-fixes.md](plan-review-fixes.md):

- Policy version 3: `E60` `IDENT_FUNKTIONAL` and `FS_LESEN_FUNKTIONAL` (whole-car ident and
  faults), `C_FA_LESEN` (vehicle order), more description-screen terms, stricter parse rules.
- New tool `ediabas_jobs`: up to 20 read jobs in one call.
- Every error starts with its `[code]`; new codes `ediabas_request_lost` and `ediabas_busy`.
- EDIABAS calls leave the Mac one at a time; a connect timeout counts as never sent.
- Car-facing results end with a car-session line (time since the first read from the car).
- `vm_health` shows the Mac server's version beside the agent's, and warns when they differ.
- Approvals in `reviewedJobs` can be pinned to the job's description (`ECU:JOB@hash`);
  `ediabas_describe` prints the line, and the agent re-reads them without a restart.
- Job arguments go through the description screen; a job the SGBD lacks is `job_not_found`.
- Queue time counts against a request's time limit; unreadable results get their own message.
- Screenshot errors `capture_busy` and `capture_failed`; one 5 s limit per log grep; one set of
  log roots for listing and reading.
- No tool result exceeds 60 000 characters.
- Deploy: the token is never printed; uninstall keeps data unless `$Purge=$true`;
  `release.sh` refuses a dirty tree and the zip carries `commit.txt`.

