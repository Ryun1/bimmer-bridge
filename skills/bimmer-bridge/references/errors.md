# bimmer-bridge errors that need judgement

Every failed call starts with its code in brackets (`[job_not_allowed] ...`) and then says what
happened and what to do. Relay that message. What each code means is listed once, in the
"Errors" section of `docs/tools.md` in the bimmer-bridge repository (not part of this skill);
this file covers only what to tell the user where the message is not enough.

General rule: tell the user what to do, do not retry in a loop, and call `vm_health` once more
after they say it is fixed. Never fill in results that were not returned. A refusal is the answer:
never look for another tool, job or route (and never computer use on the VM window) round it.

## Reaching the VM

- **`[local_network_blocked]`** is macOS blocking `node`, not the VM being off. Do not say the
  VM is down. The permission is tied to the `node` binary's path, so a Homebrew upgrade of
  node can bring the prompt back.
- **`[no_token]`, `[unauthorized]`, or `[wrong_service]` saying the agent "could not prove it
  holds this Mac's token".** Relay the fix from the message: on the Mac,
  `python3 dev/serve.py --accept-token`, then paste the **Install** line it prints in the VM
  (it keeps the VM's token and sends it to the Keychain; the installer never shows the token).
  Never ask the user to paste the token into the chat or write it into a file.
- **`[agent_outdated]`, `[bad_response]`, or a version warning in `vm_health`.** `vm_health`
  shows the Mac server's version and the agent's. If the Mac server is the older one, Claude
  is running a server from before an update: the user restarts Claude. If the agent is older, it
  needs the Update line (Deploy steps below). Then stop: do not get the result another way.
  A `[bad_response]` that names an HTTP status is different: the agent's address answered with
  an HTTP error that is not in the agent's format. Run `vm_health`, then ask again once if the
  result is still needed.

## The native backend (`bridge_health` in place of `vm_health`)

- **`[engine_unavailable]`**: the engine on the Mac (`ediabasd`) did not start or stopped
  answering during a call that cannot reach the car. Nothing reached the car. Relay the message
  (it names the path): the user runs `dev/update-mac.sh` (it builds the engine), or checks
  `ediabasdPath` in `config.local.json`. When the message says the engine is not the build
  `dev/update-mac.sh` pinned, or has no pin, nothing was started: the user runs
  `dev/update-mac.sh` and restarts Claude.
- **`[config_error]` from `bridge_health` and every `ediabas_*` tool on native**: an engine path
  (`ediabasdPath`, `ediabasdConfig`, or `EDIABASD_PATH`) is not absolute; the message names it. No engine was started and
  nothing reached the car. The user writes the full path (or one starting `~/`) and restarts Claude.
- **`[config_error]` from a tool that sends jobs on native, saying the engine is older than the
  stateDir key**: that engine would refuse the key, so adding it first would stop the engine.
  Nothing was sent. Relay the message: the user rebuilds every engine that reads the config it
  names, then adds the `"stateDir"` line and restarts Claude.
- **`[config_error]` from a tool that sends jobs on native, saying the engine "does not report
  what it sends"**: the engine was built before it returned the record of what it sent, so this
  Mac cannot check it. Nothing was sent. Relay the message: the user updates the engine
  (`dev/update-mac.sh`) and restarts Claude. Do not retry before that.
- **`[config_error]` from a tool that sends jobs on native, naming the engine's state folder**:
  the engine's state folder (where its latch is kept) comes from the environment, not from
  `stateDir` in its config, so a terminal run could keep another latch for the same cable.
  Nothing was sent. Relay the message: the user adds the `"stateDir": "…"` line it gives to the
  config file it names and restarts Claude (the engine reads it when it starts), then tries again. The file tools and
  `ediabas_list_ecus` / `ediabas_describe` still answer.
- **Every error on native names the engine (`ediabasd`), the cable on this Mac and
  `bridge_health`.** The VM advice further down (ticking the cable for the VM in UTM, restarting
  Windows, `vm_health`) is for the VM backend only; on native relay the message as given.
- **`[ediabas_unavailable]` on native**: the engine could not start EDIABAS (the message gives
  the reason); run `bridge_health` and relay it. With reason `no_interpreter`, the engine was
  built before it could run jobs: nothing was sent; tell the user to run `dev/update-mac.sh` and
  restart Claude (Cmd+Q). Do not retry.
- **`[ediabas_error]` 13 or 9007 `IFH-0003` on native**: no valid echo of the request came back
  from the cable in time (or the send failed). Ask the user to check the cable switch is on
  K-line, the ignition is on and the cable is seated at both ends. The first read after the cable
  is plugged in can fail this way with everything in order (twice at the car, cause not known).
  The request may have reached the car: tell the user, and do not repeat it unless they ask.
- **`[cable_not_found]`** on native: the cable is not on the Mac. Most often UTM still passes it
  to the VM: ask the user to untick it in UTM's USB menu, then call `bridge_health` once.
- **`[gate_mismatch]`**: the engine's frame gate (libkline) is not built from this Mac's
  `policy/telegrams.json`, or does not report its allow-list. Nothing was sent. Tell the user to
  run `dev/update-mac.sh` (it rebuilds `ediabasd`) and restart Claude; `bridge_health` shows both lists. Do
  not retry. **`[telegram_check_unavailable]`** on native is the engine's own version of this: it
  found its libkline is not its own. Tell the user to run `dev/update-mac.sh` and restart Claude
  (Cmd+Q); nothing can be read until then.
- **`[frame_refused]`**: the cable layer refused a telegram that could write (or, "could not record a
  send, so it refused it (not_recorded)", one it could not log before writing). It is a refusal,
  and it ends the session: the bridge is latched from then on, and every job is refused until the
  owner runs `ediabasd unlatch` in a terminal (`bridge_health` shows the latch and the exact
  command). Never run that command yourself. Earlier jobs in the same request may already have
  run. Say so and stop; do not look for another job, ECU or tool. In `ediabas_vehicle_status` it shows against one voltage source
  only; the other readings are good.
- **`[frame_refused]` when the bridge was already latched** (the message starts "The bridge
  stopped using the cable"): an earlier refusal latched it, and this call was refused for that.
  Do not retry; tell the user that only they can clear it, with the exact command
  `bridge_health` shows. Never run it or suggest a way round it.
- **`[frame_refused]` "The bridge is latched since …"** (native): the Mac refused before sending
  anything, as the bridge is latched: by the engine, or by this Mac itself after a refused frame,
  an engine that exited stuck, or a job lost to the engine. Do not retry; tell the user that only
  they can clear it (the message names the command, or says the latch holds until the MCP server
  restarts when the Mac could not write it). The file tools (`ediabas_fault_text`,
  `ediabas_find_jobs`, `ediabas_list_ecus`, `ediabas_describe`) still answer.
- **`[telegram_not_allowed]` on native** ("This Mac's own telegram check refused a frame the
  engine says it sent"): after the job ran, this Mac's own check found a frame its telegram rule
  refuses. The job may have changed something on the car; its result is not shown (a whole
  `ediabas_jobs` batch fails). The bridge is latched: every job is refused until the owner runs
  the unlatch command the message names, in a terminal (no VM restart is involved). Tell the user
  exactly what was refused (frame, concept, reason, as given). Never retry, never look for
  another job, ECU or tool, and never run the command yourself.
- **`[telegram_check_unavailable]` on native, "The engine did not say what it sent"**: the
  engine's answer had no usable record of what it sent, so this Mac could not check it. Its
  result is not shown and the bridge is latched as for `[telegram_not_allowed]` (a job that went
  stuck ends this way too). Tell the user; only they can clear it. If it says **"This Mac failed
  part-way while recording its own latch"**, the latch may or may not be set: send nothing more to
  the car until bridge_health shows a latch or the user has restarted Claude. **"This Mac's own telegram
  rule … did not load"**: nothing was sent and nothing is latched; the user puts back
  `policy/telegrams.json` in the Mac server's checkout and restarts Claude.
- **`[variant_changed]`**: not a refusal. A group file's variant changed since the job was
  screened (the message names the group and both variants), so the job was not run. For
  `ediabas_job` (one job), run the same call once more. In a batch (`ediabas_jobs`,
  `ediabas_read_faults`) it is one item's error and the other jobs ran: never send the whole call
  again; ask for that one job on its own, once, if its result is still needed. If it comes back
  again, tell the user rather than looping.

## Refusals

- **`[policy_mismatch]`.** Nothing was sent. Tell the user the agent or the Mac server is out
  of date: they run the Update line and restart Claude. On native there is no agent: the engine
  carries another policy file, or reports none, and the user runs `dev/update-mac.sh` (it rebuilds
  `ediabasd`) and restarts Claude (Cmd+Q). Then stop; do not look for another way.
- **`[job_not_allowed]`.** If the user believes a job is a pure read that should be allowed, that is
  a change to the policy files in the repo, made deliberately with its test cases, never
  mid-session. Since 0.14.0 a `deny.ecuJob` refusal ends with the reason (`sends $31 2A …`,
  `returns immobiliser/key secrets …`); relay it as given.
- **`[job_would_latch]`.** Nothing was sent. The Mac's pre-flight read the job's code from its SGBD
  file and found a request the agent's telegram gate refuses; sent, it would have shut the agent
  until it restarts (on native, the engine's frame gate, until the owner runs `ediabasd unlatch`). Report the job and what it sends, as the message gives them. Never retry it
  or look for another job that reads the same thing. If the user thinks it is a false alarm, that
  is checked at the desk; `preflightExceptions` (one job) or `"preflight": "warn"` in
  `config.local.json` are the owner's, never Claude's suggestion to get a reading.
- **`[job_needs_review]`.** The message says which of these it is:
  - the job's description matches a screen term (a word that suggests it may start, write,
    clear, set or change something), or says nothing but a label, or is empty;
  - the job was called with arguments, and the argument description matches a term or the
    arguments are not described at all;
  - an approved job's description has changed since the user approved it, is empty now, or could
    not be read.

  Show the user the quoted text, say in plain English what it seems to say, and that the
  bridge will not run it unless they decide it is a pure read. Say that the safe default is
  not to run it; never present approving it as a routine step, never point to INPA or Tool32
  for the same reading, and never hold a session at the car for it. Give the approval entry
  only after the user says they want to approve the job: `ediabas_describe` on that job
  prints the exact entry to add to `reviewedJobs` in the VM's `config.json`, pinned to the
  description as it is now; the agent picks it up at the next EDIABAS call, no restart. An
  approval written without the `@hash` part approves nothing (since 0.5.0); `vm_health`
  counts such entries as ignored, and `ediabas_describe` prints the pinned entry to replace
  each with. An approved job called with arguments still goes through the argument check.
- **`[telegram_not_allowed]`, or `vm_health` says "TELEGRAM CHECK LATCHED".** After the
  request ran, the agent read EDIABAS's own interface trace and found a telegram the telegram
  rule refuses (for example a `$30` or `$31` that is not on the reviewed list, a clear or a
  write), an interface function it does not know, or a trace line it could not read. It may
  have reached the car: the check proves what was sent, it cannot stop it. From then on every
  `ediabas_*` call is refused until the agent restarts. Tell the user what the message names
  (function, telegram, concept, reason) and which job you had asked for; do not retry, do not
  try another job, ECU, group or tool, and do not restart anything yourself. To clear it, give
  the user the task restart first, in the VM in Windows PowerShell as administrator:
  `Stop-ScheduledTask "ediabas-bridge agent"; Start-ScheduledTask "ediabas-bridge agent"`
  (2026-11-29); otherwise restart Windows in the VM. Then `vm_health`. Whether the
  telegram becomes a reviewed exact entry in `policy/telegrams.json` is the owner's decision,
  made in the repo with a case, never mid-session.
- **`[telegram_check_unavailable]`.** The check cannot run. Before anything was sent: `IfhTrace`
  in `C:\EDIABAS\BIN\EDIABAS.INI` (section `[Configuration]`) is below 3 or `TracePath` is
  not a full path; the user sets `IfhTrace = 3`. That file is theirs; never edit it or suggest
  turning the check off. After a request: EDIABAS wrote no trace for it, so its telegrams went
  unchecked, and the agent refuses EDIABAS until it is restarted (the task restart above, or
  Windows); tell the user.

## EDIABAS

- **A full `ediabas_describe` runs out of time.** Not an error: the call succeeds, but the jobs
  at the end come back unscreened (`not_checked`, not runnable). Seen at the desk on 2026-11-21
  (E61) for `CAS` (150 jobs) and `LM_60` (134 jobs). Describe large files with a `filter` or one job
  at a time; do not repeat the full describe hoping it gets further.
- **`[cable_in_use]` with WinKFP or NCS Expert.** Say it must not be closed or killed mid-flash
  or mid-coding: an interrupted flash can brick an ECU. Wait for the user to say it is finished.
- **`[ediabas_error]` 100 `SYS-0010: INITIALIZATION ERROR` from `ediabas_describe`.** Seen at the
  desk on 2026-11-21 (on the E61's VM) for the files listed in `ecu-map.md`, which need the
  module to answer even to list their jobs through EDIABAS. It does not show whether the file
  fits the car. `ediabas_describe` now reads the file by default, so nothing is sent and this does not
  happen unless `fromFile: false` was passed; describe without it (no EDIABAS), and do not
  retry through EDIABAS at the desk.
- **`[telegram_not_allowed]` from `ediabas_describe` at the desk, reason `no_concept`, telegram
  `B8 12 F1 02 1A 80`.** Seen on 2026-11-29 (`N62_TUE`, no car): describing through EDIABAS runs
  the SGBD's start-up job, which with no module answering falls back from BMW-FAST to KWP2000\*;
  EDIABAS's interface rejected the switch, so the gate did not know the protocol and refused the
  next telegram (a `$1A` identification read) before it was sent. The agent is latched like any
  other `[telegram_not_allowed]`: relay it, stop using `ediabas_*`, and tell the user that
  nothing reached a car (none was connected). By default `ediabas_describe` reads the file and sends nothing, so this only happens with `fromFile: false`; leave it out.
- **After the cable is replugged: `[ediabas_error]` 16 `IFH-0006: COMMAND NOT ACCEPTED` on every
  real SGBD (with `TMODE` still answering), or `[cable_not_found]` after an agent restart.** Seen
  at the desk on 2026-11-21/22. Both cleared when the cable was ticked for the VM again in
  UTM's USB menu. Do not tell the user the ECU did not answer.
- **After the Mac slept: `[ediabas_error]` 48 `IFH-0038: INTERFACE COMMAND NOT IMPLEMENTED`.**
  Seen at the desk on 2026-11-22 on a `TMODE` job: sleeping hands the cable back to the Mac,
  while the agent and `vm_health` stay up. Other files may give other codes after a sleep. If
  the Mac may have slept since the cable last worked, ask the user to tick the cable for the VM
  again in UTM's USB menu before suggesting anything about the car.
- **`[ediabas_error]`: read the hint, which depends on EDIABAS's code.** The cable codes (12 `IFH-0002`,
  13 `IFH-0003`) mean check the OBD plug and UTM before blaming the ECU; the voltage codes (17, 25, 47)
  mean stop reading until a charger is on; 19 `IFH-0009` is the ECU not answering; 26/42 is the
  ignition off. Pass the hint on to the user; do not retry to see if it changes. With the cable
  in the VM but not in the car, every real SGBD and group file gave 13 `IFH-0003` (rehearsal,
  2026-11-22).
- **`ediabas_vehicle_status` battery and KL30 are not evidence the car is awake.** With no car
  connected they read `STAT_UBATT=1` and KL30 `E02E0000` (rehearsal, 2026-11-22): they come from
  the cable. Only a voltage source (a module's reading) shows the car answered. At the car on
  2026-11-29 KL30 read `E02E0000` (12.000 V) with the car at 11.6, 12.4 and 12.5 V: it never
  tracks the car. The car's voltage came from `NVE_65` `STATUS_BORDNETZSPANNUNG` (0.1 V steps)
  and `N62_TUE` `STATUS_IBS_MESSWERTE` / `STATUS_UBATT`.
- **A job status `ERROR_ECU_..._NOT_SUPPORTED...`** (for example
  `ERROR_ECU_SUBFUNCTION_NOT_SUPPORTED__INVALID_FORMAT`, seen on the E61's `CAS` on 2026-11-23).
  The module answered and refused the job (a negative response). It is not a bridge, cable or
  policy fault. Do not retry. Record it in the cookbook as "not supported on this module".
- **`[ediabas_error]` "The job finished but its results could not be read".** The job ran.
  Report EDIABAS's code and text; do not run it again without asking the user.
- **`[ediabas_request_lost]`.** Tell the user the job may have run. That includes an answer the
  bridge could not read (the message then says the engine or the agent and this server may be
  different versions): the job ran and its result is lost. Call `vm_health` (`bridge_health` on
  native); repeat the job only if the user asks. On native, when the message ends "This Mac has
  latched the bridge", every job is now refused until the user clears it: tell them, and stop
  sending jobs; never run the unlatch command yourself.
- **`[internal_error]` on a job run, "The native engine (ediabasd) failed while handling this
  request"**: the engine failed inside the request, so the job may have run on the car; it was
  not sent again. Tell the user, call `bridge_health` to see the engine and cable, and repeat the
  job only if the user asks. Any other `[internal_error]` is a fault in the bridge itself: tell the
  user; do not retry in a loop.
- **`[ediabas_error]` on a job run, with a hint about the job name.** A job the SGBD lacks
  also gives `ediabas_error`; the agent does not check. If the name may be wrong, check it with
  `ediabas_describe` (`[job_not_found]` comes from describe only); never try variations of the name.
- **`[not_run]`.** The message says why: the request's time limit, a wait behind another
  EDIABAS request for the whole limit, a BMW tool opened during the request, an earlier job
  that did not stop, or an abandoned request. Read what was not run in a later, smaller call
  only if it is still needed, keeping the car-session clock in mind.
- **`[job_timeout]`.** Do not rerun straight away; each attempt costs ignition-on time. Check
  `ediabas_vehicle_status` or ask the user whether the ignition is on. On the native backend,
  call `bridge_health` first: a job that timed out may have latched the bridge.
- **`[ediabas_unavailable]`, or `vm_health` says "EDIABAS: STUCK".** A job did not stop when
  asked, so the agent leaves EDIABAS alone until it restarts. The user restarts Windows in the VM.
  The bridge never changes EDIABAS's configuration.

## Deploy steps

Use these only when a fix above calls for them. The user runs everything in the VM; give them
one line at a time.

1. On the Mac, with the VM running: `python3 dev/serve.py` (add `--accept-token` to send the
   agent's token to the Keychain). It prints the **Install** and **Update** lines; copy the
   whole line from its output, never an old one. If it says `release/EdiabasAgent.zip` is not
   built, the release has to be built first (`./release.sh`).
2. In the VM, in **Windows PowerShell** run as administrator (not PowerShell 7), paste the
   **Install** line (first install, repair, re-sending the token) or the **Update** line (a
   new build of an installed agent).
3. Stop `serve.py` (Ctrl-C) afterwards. The user restarts Claude if the Mac server was rebuilt.
   Then call `vm_health`.
