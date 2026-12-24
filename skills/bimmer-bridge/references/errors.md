# bimmer-bridge errors that need judgement

Every failed call starts with its code in brackets (`[job_not_allowed] ...`) and then says what
happened and what to do. Relay that message. What each code means is listed once, in the
"Errors" section of `docs/tools.md` in the bimmer-bridge repository (not part of this skill);
this file covers only what to tell the user where the message is not enough.

General rule: tell the user what to do, do not retry in a loop, and call `bridge_health` once more
after they say it is fixed. Never fill in results that were not returned. A refusal is the answer:
never look for another tool, job or route (and never computer use on the VM window) round it.

Every error names the engine (`ediabasd`), the cable on this machine and `bridge_health`. The
engine runs on the user's computer as the MCP server's child process; there is no agent in a VM
on the path to the car.

## The engine and the bridge's settings

- **`[engine_unavailable]`**: the engine (`ediabasd`) did not start or stopped answering during a
  call that cannot reach the car. Nothing reached the car. Relay the message (it names the path):
  from a checkout the user runs `scripts/update-mac.sh` (it builds the engine), or checks
  `ediabasdPath` in the bridge's settings; an installed bridge is updated with the way it was
  installed. When the message says the engine is not the build `scripts/update-mac.sh` pinned, or has
  no pin, nothing was started: the user runs `scripts/update-mac.sh` and restarts Claude.
- **`[config_error]` from `bridge_health` and every `ediabas_*` tool**: a setting is wrong and no
  engine was started; nothing reached the car. Most often an engine path (`ediabasdPath`,
  `ediabasdConfig`, or `EDIABASD_PATH`) is not absolute, or a setting still asks the bridge to read
  the car through the VM, which it no longer does (`"backend": "vm"`, `EDIABAS_BACKEND=vm`,
  `EDIABAS_AGENT_URL`). The
  message names the key and says the fix; relay it. The user fixes it and restarts Claude.
- **`[config_error]` from a tool that sends jobs, saying the engine is older than the stateDir
  key**: that engine would refuse the key, so adding it first would stop the engine. Nothing was
  sent. Relay the message: the user rebuilds every engine that reads the config it names, then
  adds the `"stateDir"` line and restarts Claude.
- **`[config_error]` from a tool that sends jobs, saying the engine "does not report what it
  sends"**: the engine was built before it returned the record of what it sent, so the MCP server
  cannot check it. Nothing was sent. Relay the message: the user updates the engine and restarts
  Claude. Do not retry before that.
- **`[config_error]` from a tool that sends jobs, naming the engine's state folder**: the engine's
  state folder (where its latch is kept) comes from the environment, not from `stateDir` in its
  config, so a terminal run could keep another latch for the same cable. Nothing was sent. Relay
  the message: the user adds the `"stateDir": "…"` line it gives to the config file it names and
  restarts Claude (the engine reads it when it starts), then tries again. The file tools and
  `ediabas_list_ecus` / `ediabas_describe` still answer.
- **`[ediabas_unavailable]`**: the engine could not start EDIABAS (the message gives the reason,
  often the Ecu folder); run `bridge_health` and relay it. With reason `no_interpreter`, the engine
  was built before it could run jobs: nothing was sent; tell the user to update it and restart
  Claude (Cmd+Q). Do not retry.
- **`[policy_mismatch]`.** Nothing was sent. The engine carries another job policy than the MCP
  server, or reports none: the user updates the bridge (`scripts/update-mac.sh` from a checkout; it
  rebuilds `ediabasd`) and restarts Claude (Cmd+Q). Then stop; do not look for another way.
- **`[gate_mismatch]`**: the engine's frame gate (libkline) is not built from the MCP server's
  `policy/telegrams.json`, or does not report its allow-list. Nothing was sent. Tell the user to
  rebuild or reinstall the bridge so the server and the engine come from the same build
  (`scripts/update-mac.sh` from a checkout) and restart Claude; `bridge_health`
  shows both lists. Do not retry. **`[telegram_check_unavailable]` with reason `gate_mismatch`** is
  the engine's own version of this: it found its libkline is not its own. The same fix; nothing
  can be read until then.

- **`[policy_unavailable]`**: the MCP server could not load its job policy file, so every
  `ediabas_*` tool refuses. Nothing was sent. The user reinstalls the bridge, or restores
  `policy/policy.json` in the checkout, and restarts Claude. Do not retry before that.
- **`[bad_response]`**: the engine answered a request that runs no job in a form the MCP server cannot
  read; the two may be different versions. No job ran. The user updates the bridge, so that both come
  from the same build, and restarts Claude.

## The cable

- **`[cable_not_found]`**: the cable is not on this machine. If the Windows VM in UTM may have it,
  follow "Before taking the cable from the VM" in `../SKILL.md` (never take it while anything in
  the VM may be flashing or coding); otherwise ask them to plug it in. Then call `bridge_health`
  once.
- **`[cable_in_use]`**: another program holds the cable (another `ediabasd` or `kline` session,
  or a program `bridge_health` lists), or the engine could not check who has it open
  (`bridge_health` warns). Name what the message names, ask the user to close it, then ask again
  once. A program in the VM cannot cause this code (the cable is then not on this machine at all:
  `[cable_not_found]`). Whatever holds it, never ask the user to close or kill something in the
  middle of a job that writes to the car: an interrupted flash or coding can leave a module
  unusable.
- **`[cable_unsupported]`, `[cable_permission]`**: the device is not an FTDI FT232R, or this user
  may not open it (on Linux, the udev rule in the repo's `kline/README.md`). Relay the message; do
  not retry until the user has fixed it.
- **`[ediabas_error]` 13 or 9007 `IFH-0003`**: no valid echo of the request came back from the
  cable in time (or the send failed). Ask the user to check the cable switch is on K-line, the
  ignition is on and the cable is seated at both ends. The first read after the cable is plugged
  in can fail this way with everything in order (four of six first reads after a plug-in or a
  hand-over so far, cause not known). The request may have reached the car: tell the user, and do
  not repeat it unless they ask.
- **`[ediabas_error]` 12 `IFH-0002`, 16 `IFH-0006`, 48 `IFH-0038`**: the cable did not answer or did
  not accept the command. Ask the user to check it is plugged into the computer and the OBD port,
  then `bridge_health`, before suggesting anything about the car.
- **`ediabas_vehicle_status` battery and KL30 are not evidence the car is awake**: they come
  from the cable. See "The cable's KL30 reading is not the car's voltage" in `../SKILL.md`.

## The latch

- **`[frame_refused]`**: the cable layer refused a telegram that could write (or, "could not record
  a send, so it refused it (not_recorded)", one it could not log before writing). It is a refusal,
  and it ends the session: the bridge is latched from then on, and every job is refused until the
  owner runs `ediabasd unlatch` in a terminal (`bridge_health` shows the latch and the exact
  command). Never run that command yourself. Earlier jobs in the same request may already have
  run. Say so and stop; do not look for another job, ECU or tool. In `ediabas_vehicle_status` it
  shows against one voltage source only; the other readings are good.
- **`[frame_refused]` when the bridge was already latched**: an earlier refusal latched it, and this
  call was refused for that. Do not retry; tell the user that only they can clear it, with the exact
  command `bridge_health` shows. Never run it or suggest a way round it.
- **`[frame_refused]` "The bridge is latched since …"**: the MCP server refused before sending
  anything, as the bridge is latched: by the engine, or by the MCP server itself after a refused
  frame, an engine that exited stuck, or a job lost to the engine. Do not retry; tell the user that
  only they can clear it (the message names the command, or says the latch holds until the MCP
  server restarts when it could not be written). The file tools (`ediabas_fault_text`,
  `ediabas_find_jobs`, `ediabas_list_ecus`, `ediabas_describe`) still answer.
- **`[telegram_not_allowed]`** ("This Mac's own telegram check refused a frame the engine says it
  sent"): after the job ran, the MCP server's own check found a frame its telegram rule refuses.
  The job may have changed something on the car; its result is not shown (a whole `ediabas_jobs`
  batch fails). The bridge is latched: every job is refused until the owner runs the unlatch
  command the message names, in a terminal. Tell the user exactly what was refused (frame,
  concept, reason, as given). Never retry, never look for another job, ECU or tool, and never run
  the command yourself. Whether the telegram becomes a reviewed exact entry in
  `policy/telegrams.json` is the owner's decision, made in the repo with a case, never
  mid-session.
- **`[telegram_check_unavailable]`, "The engine did not say what it sent"**: the engine's answer
  had no usable record of what it sent, so the MCP server could not check it. Its result is not
  shown and the bridge is latched as for `[telegram_not_allowed]` (a job that went stuck ends this
  way too). Tell the user; only they can clear it. If it says **"This Mac failed part-way while
  recording its own latch"**, the latch may or may not be set: send nothing more to the car until
  `bridge_health` shows a latch or the user has restarted Claude. **"This Mac's own telegram rule …
  did not load"**: nothing was sent and nothing is latched; the user puts back
  `policy/telegrams.json` (reinstalls, or restores it in the checkout) and restarts Claude.
- **`[ediabas_request_lost]`.** Tell the user the job may have run. That includes an answer the
  bridge could not read (the message then says the engine and the MCP server may be different
  versions): the job ran and its result is lost. Call `bridge_health`; repeat the job only if the
  user asks. When the message ends "This Mac has latched the bridge", every job is now refused
  until the user clears it: tell them, and stop sending jobs; never run the unlatch command
  yourself.

## Refusals

- **`[job_not_allowed]`.** If the user believes a job is a pure read that should be allowed, that is
  a change to the policy files in the repo, made deliberately with its test cases, never
  mid-session. A `deny.ecuJob` refusal ends with the reason (`sends $31 2A …`,
  `returns immobiliser/key secrets …`); relay it as given.
- **`[job_would_latch]`.** Nothing was sent. The MCP server's pre-flight read the job's code from
  its SGBD file and found a request the engine's frame gate refuses; sent, it would have latched
  the bridge until the owner runs `ediabasd unlatch`. Report the job and what it sends, as the
  message gives them. Never retry it or look for another job that reads the same thing. If the
  user thinks it is a false alarm, that is checked at the desk; `preflightExceptions` (one job) or
  `"preflight": "warn"` in the bridge's settings are the owner's, never Claude's suggestion to get
  a reading.
- **`[job_needs_review]`.** The message says which of these it is:
  - the job's description matches a screen term (a word that suggests it may start, write,
    clear, set or change something), or says nothing but a label, or is empty;
  - the job was called with arguments, and the argument description matches a term or the
    arguments are not described at all;
  - an approved job's description has changed since the user approved it, is empty now, or could
    not be read;
  - the engine and EdiabasLib read the description differently: then no approval can change it,
    and the message says so.

  Show the user the quoted text, say in plain English what it seems to say, and that the
  bridge will not run it unless they decide it is a pure read. Say that the safe default is
  not to run it; never present approving it as a routine step, never point to INPA or Tool32
  for the same reading, and never hold a session at the car for it. Give the approval entry
  only after the user says they want to approve the job: `ediabas_describe` on that job
  prints the exact entry to add to `reviewedJobs` in the engine's config (`bridge_health` shows
  the Ecu folder; the config is the engine's `config.json`), pinned to the description as it is
  now; the engine reads the list again before every request, no restart. An approval written
  without the `@hash` part approves nothing; `bridge_health` counts such entries as ignored, and
  `ediabas_describe` prints the pinned entry to replace each with. An approved job called with
  arguments still goes through the argument check.
- **`[variant_changed]`**: not a refusal. A group file's variant changed since the job was
  screened (the message names the group and both variants), so the job was not run. For
  `ediabas_job` (one job), run the same call once more. In a batch (`ediabas_jobs`,
  `ediabas_read_faults`) it is one item's error and the other jobs ran: never send the whole call
  again; ask for that one job on its own, once, if its result is still needed. If it comes back
  again, tell the user rather than looping.
- **`[cancelled]`**: the client dropped the call before this request was sent; nothing after it
  was sent. Usually only the audit log shows it. Do not resend the call unless the user asks.

## Jobs and results

- **`[invalid_arguments]`**: the call was refused before anything was sent. The message says why:
  correct that and call again. When it says the call came at the wrong time (a sweep, census or drain
  read with no car session open), do what it names first.
- **`[bad_request]`**: the engine rejected the request as malformed. Check the arguments; never send it
  again unchanged. From `ediabas_sweep` or `ediabas_census` it stops the run for good: the engine may
  be older than the MCP server, so the user updates the bridge and restarts Claude, and only then is
  the run started again with `restart: true`.
- **`[ediabas_error]`: read the hint, which depends on EDIABAS's code.** The cable codes (12
  `IFH-0002`, 13 `IFH-0003`) mean check the cable and the OBD plug before blaming the ECU; the
  voltage codes (17, 25, 47) mean stop reading until a charger is on; 19 `IFH-0009` is the ECU not
  answering; 26/42 is the ignition off. Pass the hint on to the user; do not retry to see if it
  changes.
- **`[ediabas_error]` 100 `SYS-0010: INITIALIZATION ERROR`.** The SGBD could not start: some files
  need the module to answer even to load (seen on 2026-11-21 for the files listed in
  `ecu-map.md`). It does not show whether the file fits the car. `ediabas_describe` reads the file
  by default and sends nothing.
- **A job status `ERROR_ECU_..._NOT_SUPPORTED...`** (for example
  `ERROR_ECU_SUBFUNCTION_NOT_SUPPORTED__INVALID_FORMAT`, seen on the E61's `CAS` on 2026-11-23).
  The module answered and refused the job (a negative response). It is not a bridge, cable or
  policy fault. Do not retry. Record it in the cookbook as "not supported on this module".
- **`[ediabas_error]` "The job finished but its results could not be read".** The job ran.
  Report EDIABAS's code and text; do not run it again without asking the user.
- **`[internal_error]` on a job run, "The native engine (ediabasd) failed while handling this
  request"**: the engine failed inside the request, so the job may have run on the car; it was
  not sent again. Tell the user, call `bridge_health` to see the engine and cable, and repeat the
  job only if the user asks. Any other `[internal_error]` is a fault in the bridge itself: tell the
  user; do not retry in a loop.
- **`[ediabas_error]` on a job run, with a hint about the job name.** A job the SGBD lacks
  also gives `ediabas_error`. If the name may be wrong, check it with `ediabas_describe`
  (`[job_not_found]` comes from describe only); never try variations of the name.
- **`[not_run]`.** The message says why: the request's time limit, a wait behind another
  request for the whole limit, an earlier job that did not stop, or an abandoned request. Read
  what was not run in a later, smaller call only if it is still needed, keeping the car-session
  clock in mind.
- **`[job_timeout]`.** Do not rerun straight away; each attempt costs ignition-on time. Call
  `bridge_health` first (a job that went stuck latches the bridge), then check
  `ediabas_vehicle_status` or ask the user whether the ignition is on.
- **`[needs_car]`**: `ediabas_describe` of a group file whose variant is not known yet. A job on it,
  with the ignition on, finds the variant; ask the user first.

## The OBD reader (the `obd_*` tools)

- **`[obd_reader_unavailable]`**: the bridge could not reach the Bluetooth OBD reader, or lost
  it. Nothing more was sent. Relay the message's fix and ask again once the user says it is done;
  never retry in a loop. With a serial port reader (`spp`) the usual causes are the ignition, the
  Mac too far from the car, or another OBD app holding the reader. With a Bluetooth LE reader the
  message starts `The OBD reader "<name>" (Bluetooth LE) cannot be used:` and names one cause:
  - *not found within 20 s*: the reader is not plugged in, or the phone holds it. The user checks
    the reader's light and closes the phone's OBD app or turns the phone's Bluetooth off.
  - *Bluetooth is not allowed for the app that started the bridge*: the user allows it in System
    Settings > Privacy & Security > Bluetooth for that app (Claude, Terminal …). macOS asks once
    per app; the bridge cannot grant it.
  - *Bluetooth is off on this Mac*: the user turns it on.
  - *its Bluetooth LE side is not the expected kind*: the reader connected but is not what the
    settings expect, or the connect failed. Give the user the whole message; it is a settings or
    desk fix, not a retry.
  - *the helper … is not there* or *does not accept the bridge's arguments*: the helper needs
    building, from the checkout with `scripts/update-mac.sh`.
  - *no answer from the helper*: ask again once.

  The Bluetooth LE kind has not yet been tried with the real reader, so a failure there may be
  new: report the message as it is and do not guess past it.
- **`[obd_reader_unavailable]` "The OBD reader's answers are out of step"**: the reader opened, but
  its answers did not match what it was sent, so the bridge did not use it. The user unplugs the
  reader, plugs it back in with the ignition on, then asks again.
- **`[obd_reader_unavailable]` "The OBD reader answered "…" to ATI"**: the reader gave a name the
  bridge does not know as an ELM327's. Unplugging it does not help: tell the user the name it gave,
  and that the bridge needs an ELM327 reader.
- **`[obd_reader_unavailable]` "The OBD log is reconnecting to the reader"**: a log is running
  and has lost the reader for now; it reconnects by itself. Ask again shortly.
- **`[obd_bus_init_failed]`**: the reader answered but found no car on the bus
  (`BUS INIT: ERROR`, `UNABLE TO CONNECT`). Ask the user to turn the ignition on (position 2, or
  the engine running), then ask again once.
- **`[obd_busy]`**: the message says which of these it is:
  - a log is already running: stop it with `obd_log_stop` first, if the user wants a new one;
  - a log is still recording in a recorder of an earlier bridge version, and this version cannot
    talk to it: it ends by itself when the engine has been off for 10 minutes or at its time
    limit. Tell the user: ask again after that, or ask for `obd_log_stop` in a Claude session that
    was open before the update and has not been restarted (a restarted one cannot stop it);
  - this session runs an earlier bridge version than the recorder: the user restarts Claude. A log
    that is running goes on;
  - the recorder is still working on the call (no answer within 60 s, 120 s for `obd_read_dtcs`
    and `obd_health`): the reader is slow or stopped answering. The recorder goes on with the call,
    so a log being started may still start: check `obd_log_status`. Ask again shortly, once.
- **`[obd_no_daemon]`**: the OBD recorder (`obdlogd`) did not start or stopped answering; the
  message names its log, `<dataDir>/obd/obdlogd.log`. Or it was closing, and did not do what was
  asked. Ask again once; if it keeps failing, the user restarts Claude.
- **`[cancelled]`** from `obd_log_start`: `obd_log_stop` came while the reader was still being
  opened, so no log was started. Not a fault; start it again only if the user wants one.
- **`[obd_timeout]`**: the reader did not answer one line in time; nothing more was sent to it. Or
  it was still working on an earlier line, and this one was not sent (the message says which), or it has stopped answering.
  Ask again once; if it keeps timing out, the car may have switched the bus off or the reader
  lost power: tell the user. When the message says the serial port opened but the reader did not answer
  `ATZ`, do not ask again: over `spp` the Veepeak answers only on the first open after a pairing (seen
  2026-12-20 and 2026-12-24). The user forgets it in System Settings > Bluetooth, connects it again (PIN
  1234), and you then ask once, within a few seconds. (Inside `obd_read`, a PID that times out or was not sent is `NO DATA` instead.)
- **`[obd_line_refused]`**: the bridge's OBD line policy refuses the line (clearing codes, any
  service it does not list, a header command); nothing was sent. A refusal: never retry it or
  look for another way to send it.
- `obd_version_mismatch` is between the bridge and a recorder of an earlier version; the bridge
  replaces an idle one by itself, and the code does not reach a tool (a recording one, or one of a
  later version, is `[obd_busy]`).

## `bimmer-vm-watch`'s errors (the `vm_*` tools)

These appear only when the optional second server `bimmer-vm-watch` is registered: the five
`vm_*` tools are its, and it only watches the Windows VM. Its errors (`watch/server/src/errors.ts` in
the repo) (`vm_not_running`, `local_network_blocked`, `no_token`, `unauthorized`,
`wrong_service`, `agent_outdated`, `window_minimized`, …) never concern the car or the bridge's
latch: relay the fix the message gives, and carry on with the car tools if the user wants.

- **`[local_network_blocked]`** is macOS blocking `node`, not the VM being off. Do not say the
  VM is down. The permission is tied to the `node` binary's path, so a Homebrew upgrade of
  node can bring the prompt back.
- **`[no_token]`, `[unauthorized]`, or `[wrong_service]` saying the agent "could not prove it
  holds this Mac's token".** Relay the fix from the message: on the Mac, in the repo,
  `python3 watch/deploy/serve.py --accept-token`, then paste the **Install** line it prints in the VM
  (it keeps the VM's token and sends it to the Keychain; the installer never shows the token).
  Never ask the user to paste the token into the chat or write it into a file.
- **`[agent_outdated]`**: the watch agent in the VM is older than the watch server. The user runs
  the **Update** line `python3 watch/deploy/serve.py` prints, in the VM in **Windows PowerShell** run as
  administrator (not PowerShell 7), one line at a time, then stops `serve.py` (Ctrl-C). Do not get
  the result another way.
