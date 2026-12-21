# bimmer-bridge

A read-only bridge that lets Claude read diagnostics from a BMW through EDIABAS's SGBD files. A
local MCP server (`mac-mcp/`, TypeScript) offers twenty-three tools to Claude Code and the Claude
desktop app: the seventeen `ediabas_*` tools (`ediabas_drain_read` is the daily battery-drain read in one tool), `bridge_health`, `bridge_logs_list`,
`bridge_logs_read`, and `car_log_add`, `car_log_list` and `car_log_remove` (the owner's dated
log of what was done to the car, a file on the Mac), plus eight `obd_*` tools when `obdReader` is set (a Bluetooth OBD reader,
[docs/obd.md](docs/obd.md)). It starts the project's own engine, `ediabasd` (`ediabasd/`,
Zig), as its child process; the engine reads the SGBD files in a folder on your machine and talks to the car
over a K+DCAN cable plugged into it, through the cable layer `libkline` (`kline/`), whose frame
gate judges every telegram before it is sent. Skills in `skills/` teach Claude how to run a
diagnostic session.

A second, optional MCP server, `bimmer-vm-watch` (`vm-watch/`), offers five `vm_*` tools that
only watch a Windows VM kept beside the bridge: screenshots of INPA while you press the keys, and
the VM's trace files. It reads no car.

> [!WARNING]
> **Disclaimer: use at your own risk.** This is a personal project, provided as is, with no
> warranty of any kind. It talks to a real car's control units through software and a cable
> that are not made for it, and it has been tested on one car only. Its
> read-only limits reduce the risk but cannot remove it: a fault in the code, the cable,
> an SGBD file or the car could still leave a module, the battery or the car in a bad
> state. You are responsible for your car, for what you run on it and for checking any result
> before you act on it. It is not a substitute for a qualified mechanic or for BMW's own tools.
> The authors accept no liability for damage, loss or cost of any kind from using it. This
> project is not affiliated with or endorsed by BMW AG; BMW, EDIABAS, INPA and the other names
> are their owners' trademarks. See also the [licence](LICENSE) (GPL-3.0).

```mermaid
flowchart LR
  Claude["Claude"] -- "MCP, stdio" --> MCP["MCP server<br/>mac-mcp/"]
  MCP -- "JSON lines, stdio" --> Engine["ediabasd<br/>ediabasd/"]
  Engine --> Kline["libkline<br/>kline/: cable layer + frame gate"]
  Kline -- "K+DCAN cable" --> Car["BMW"]
  Claude -. "optional, MCP" .-> Watch["bimmer-vm-watch<br/>vm-watch/"]
  Watch -. "HTTP, six read-only paths" .-> Agent["watch agent<br/>vm-agent/, in the Windows VM"]
```

How the pieces fit, with the request path and trust boundaries drawn out:
[docs/architecture.md](docs/architecture.md).

## What it does and does not do

It reads fault memory and runs allowlisted read-only jobs (identification, `STATUS_` reads) on
up to 20 ECUs in one call, describes an SGBD's jobs from the file, and reports ignition and
voltages. It reads the engine's own audit log, traces and cable recordings.

It has no tool, method, flag or setting that could clear faults, code, flash, run activations or
adaptations, send raw telegrams, change the engine's configuration, or use the cable while
another program holds it. A frame gate judges every telegram against one rule before it is sent,
the MCP server checks a job's code before sending it and every frame after, and the first refusal
latches the bridge until you clear it. Anything that writes to the car is done by the owner, by
hand, in INPA or NCS Expert. How each limit is enforced: [docs/safety.md](docs/safety.md).

No BMW software, SGBD files or headers are stored in this repo: you need your own Ecu folder.

## Which cars

| | Tested on a car | Tested by replay only | Not supported |
|---|---|---|---|
| Car | one 2005 E61 550i | | every other car is untested |
| Protocol | BMW-FAST (concept `0x010F`) | KWP2000\* (`0x010D`): tried at the car by one SGBD, no module answered it | DS2 (`0x0006`) and KWP2000 BMW (`0x010C`) are refused by the gate; D-CAN (`0x0110`) answers `IFH-0014` |
| Cable | FTDI FT232R K+DCAN (`0403:6001`) | | any other adapter, ENET, ICOM, Bluetooth |
| System | macOS on Apple Silicon (trips BC and D with the .NET reference engine over libkline; trips E and F with the Zig engine that ships) | | Windows. Linux (x86_64 and aarch64) has never been on a cable: the suites pass on Linux x86_64 in CI, and the Zig suites on Linux aarch64 in a Docker container at the desk, CI builds and checks the x86_64 and the aarch64 tarball on every change, and the udev rule and group are written from documentation and have never been tried on a machine |

Nothing in the code is chassis-specific; Claude finds a car's modules and jobs with
`ediabas_list_ecus` and `ediabas_describe`. Whole-car jobs (`IDENT_FUNKTIONAL`,
`FS_LESEN_FUNKTIONAL`) are refused since 0.9.1 (the gate latches on them;
[policy/README.md](policy/README.md)): Claude reads each module instead.

**At the car so far:** the first session was 2026-11-23 (0.6.2, through EDIABAS in a Windows VM:
fault reads, identification, vehicle status;
[results](docs/history/changes.md#phase-6-at-the-car-2026-11-23)). The Zig engine that ships has read the same
car with the cable on the Mac on two trips, E (2026-12-11: two `IDENT` reads, 20 module reads and
one fault read through the MCP server, run from a script;
[results](docs/native/m3-results.md#60-result)) and F (2026-12-13, the same reads again with
nothing refused; [results](docs/native/m3-results.md#part-8-trip-f)). Before it, trips BC and D
(2026-12-04) read the car through the same cable layer, libkline, with the .NET reference engine
([results](docs/native/m2-results.md)).

## Quick start

On a Mac or Linux machine with the K+DCAN cable and your car's SGBD files in a folder. Full
steps: [docs/install.md](docs/install.md).

1. Install. Today that means from source: Zig 0.16.0 and Node 24, then build and stage into a
   folder of your choice, `<prefix>`:
   `git clone https://github.com/Ryun1/bimmer-bridge && cd bimmer-bridge && dev/update-mac.sh --no-pull && skills/install.sh --no-link && dev/stage-install.sh --prefix <prefix> --node "$(command -v node)"`.
   Homebrew (once the formula has the release's checksum) and the Linux tarballs are there from release 0.16.0
   ([install.md](docs/install.md#install)). If you already ran the checkout's own server, copy its
   `config.local.json` to `~/.config/bimmer-bridge/bridge.json`: an install reads only that file
   ([install.md](docs/install.md#from-source)).
2. Give the engine a config, `~/.config/bimmer-bridge/config.json`, with at least `"ecuPath"`
   (the SGBD folder) and `"stateDir"` (an absolute folder for the latch and audit log), and check
   it with `<prefix>/bin/ediabasd health` ([install.md](docs/install.md#the-engines-config)).
3. Plug the cable in, its switch on K-line. On a Mac that runs the VM, if the VM has the cable,
   first make sure nothing there is flashing or coding with it (WinKFP, NCS Expert): interrupting
   a flash can leave a module unusable. Then untick it in UTM's USB menu.
4. Register the launcher `<prefix>/bin/bimmer-bridge-mcp` with Claude Code or the desktop app,
   and install the skills ([install.md](docs/install.md#register-the-mcp-server)).
5. In a new Claude session, ask "is the bridge up?": Claude calls `bridge_health`.

<!-- STATUS: maintained by the coordinator -->
## Status

Release 0.16.0 is the latest: job policy version 8, telegram rule version 2, and one backend,
the bridge's own engine on this machine. The VM backend is removed, and a setting that asks for
it is refused ([install.md](docs/install.md#if-you-used-the-vm-backend)); to keep using the VM
backend, install release v0.15.0, the last that has it.

### What changed in 0.16.0

The first release with one backend (reading through EDIABAS in the Windows VM is gone), and the
first that can be installed without a checkout.
The job policy (version 8), the telegram rule (version 2) and the frame gate's list are unchanged
from 0.15.0. Nothing in this release was run at the car: the last car session was trip F, on
0.15.0's engine, and the engine's source has changed since (review follow-ups; a review of the
changes, which read them and ran nothing, found none that changes what is sent or when).
**Update the Mac server**, in this order:

1. Remove `"backend": "vm"`, `EDIABAS_BACKEND=vm` and `EDIABAS_AGENT_URL` if you set one: each
   is refused with `config_error` until it is gone.
2. `dev/update-mac.sh` in the checkout (it builds and pins the engine, then the server).
3. Quit Claude Desktop (Cmd+Q) and reopen it, then warm the pre-flight cache at the desk
   ([at-the-car.md](docs/at-the-car.md#before-going-to-the-car)): a new version empties it.
4. Skills: run `skills/install.sh` again and upload the new `.skill` files on claude.ai.

The agent in the VM needs no update for this release: the `ediabas_*` tools no longer reach it.
Only `bimmer-vm-watch` talks to it, and the agent of 0.14.0 or 0.15.0 goes on serving that
([vm-agent/README.md](vm-agent/README.md#updating) for its own Update, when you want it).

- **One backend.** The `ediabas_*` tools reach the car only through the engine and the cable on
  this machine. `"backend": "vm"`, `EDIABAS_BACKEND=vm` and an `EDIABAS_AGENT_URL` without
  `"backend": "native"` answer `config_error` until they are removed; nothing is sent.
- **The watch side is apart.** The five `vm_*` tools come from `bimmer-vm-watch` only. The agent in
  the VM (its own version 0.16.0) has no EDIABAS path: it never loads `api32.dll` and runs no job
  ([vm-agent/README.md](vm-agent/README.md)). Its suites run in CI's "VM watch" job, not in a
  release.
- **Installing.** A layout an installer can use (`bimmer-bridge-mcp`, `ediabasd`, `kline`), a
  Homebrew formula and Linux tarballs; an installed bridge reads its settings from `bridge.json`
  ([install.md](docs/install.md)). The formula is tapped from this repository by its URL; it gets
  a release's checksum in a commit after that release is published.
- **Linux.** The engine and the MCP server build on Linux (XDG paths, `systemd-inhibit`, a udev
  rule for the cable). The suites pass on Linux x86_64 in CI, and the Zig suites on Linux aarch64 in a Docker container at
  the desk (`dev/linux-suite.sh`); CI builds and checks both Linux tarballs (x86_64 and aarch64) on every
  change; no Linux machine has ever been on a cable.
- **Checks.** A fresh engine process is checked before its first job, as at the start of each
  tool; `bridge_health` warns when the engine could not check who holds the cable
  (`cable.holdersFailed`); a second sweep or census while one runs answers `ediabas_busy`; a call
  the client cancelled sends no further job (`cancelled`); the audit line records what was sent
  (`frames=`, `framesSha=`, `framesFailed=`) ([tools.md](docs/tools.md)).

### What changed in 0.15.0 (released)

The native backend: the bridge's own engine on the Mac, with the cable plugged into the Mac
and no VM in the path. It is new in this release, it is the default, and it runs on the Zig
`ediabasd`. Reading through EDIABAS in the VM is still there and unchanged in what it does. The job policy is
now version 8 (one addition, for reading the vehicle order from the car; "Vehicle order"
below). The telegram rule (version 2) is unchanged.
**Update the Mac server and the agent**, in this order:

1. **A VM setup: add `"backend": "vm"` to `config.local.json` first** (or set
   `EDIABAS_BACKEND=vm`). Without it the server starts on the native backend: the `vm_*` tools
   are gone and the `ediabas_*` tools answer an error instead of reaching the VM. A setup that
   names its agent with `EDIABAS_AGENT_URL` stays on the VM without the key.
2. `dev/update-mac.sh` on the Mac. It now builds the native engine too and needs Zig 0.16.0
   (`brew install zig`); a VM-only setup runs `dev/update-mac.sh --no-engine` and needs no Zig.
3. The Update line in the VM (release v0.15.0's `docs/install.md`, "Updating"). The agent's
   code changed a little (an SGBD file with no info section now reads as jobs without
   descriptions instead of failing), its version is 0.15.0 and it embeds job policy 8, so
   without the Update line `vm_health` warns that the versions differ and every `ediabas_*`
   call that goes to the VM is refused (`policy_mismatch`).
4. Quit Claude Desktop (Cmd+Q) and reopen it, then warm the pre-flight cache at the desk
   ([at-the-car.md](docs/at-the-car.md#before-going-to-the-car)): a new version empties it.
5. Skills: run `skills/install.sh` again and upload the new `.skill` files on claude.ai.

To use the native backend, see [development.md](docs/development.md#the-native-backend): the
engine's own config (`~/.config/bimmer-bridge/config.json`, strict JSON, with `ecuPath` and
`stateDir`), and the cable on the Mac: first make sure nothing in the VM is flashing or coding with
it (if something is, or you are not sure, leave the cable and the VM alone until it has finished),
then untick it in UTM so that the Mac has it.

- **Native backend, the default.** With no `backend` key the `ediabas_*` tools go to
  `ediabasd`, a child process of the Mac server that reads the SGBD files and drives the K+DCAN
  cable itself. `"backend": "vm"` or `EDIABAS_BACKEND=vm` chooses the VM
  ([tools.md](docs/tools.md), "Backends"). On native there are nineteen tools (plus eight
  `obd_*` when `obdReader` is set): the sixteen `ediabas_*` tools and `bridge_health`,
  `bridge_logs_list` and `bridge_logs_read` in place of the five `vm_*` tools. `bridge_health` is the first call of a session, as `vm_health` is on
  the VM. The log tools read the engine's audit log, traces and recordings; a trace or a
  recording starts with a note that it holds the VIN.
- **The same telegram rule, enforced on the Mac.** The cable layer (`libkline`) has its own
  frame gate built from `policy/telegrams.json`, and it sets only the line a concept asks for
  (BMW-FAST and D-CAN 115200 8N1, KWP2000\* 9600 8E1). A refusal is `frame_refused`: it latches
  the bridge until the owner runs `ediabasd unlatch`. The Mac server checks every frame the
  engine says it sent against its own copy of the rule (`telegram_not_allowed`,
  `telegram_check_unavailable`) and writes its own latch when the engine cannot (a stuck or
  killed engine, Claude quitting mid-job). The engine opens no cable when its latch folder
  cannot be written ([safety.md](docs/safety.md#the-latch)).
- **The engine is a deliberate install.** `dev/update-mac.sh` builds `kline/` and `ediabasd/`
  (their tests run first), writes `engine-pin.json` with the binary's SHA-256, then builds the
  Mac server. The server starts the checkout's engine only while it matches the pin
  (`engine_unavailable` otherwise), so any other `zig build` in `ediabasd/` stops the bridge
  until `dev/update-mac.sh` runs again. New flags: `--no-pull`, `--no-engine`, `--engine-only`
  ([install.md](docs/install.md#updating)).
- **Engine config.** `stateDir` is required: without it the native car tools answer
  `config_error` naming the line to add. Group files: one saved as `.prg` is refused, and the
  per-ECU policy applies to the variant a group resolves to.
- **`ediabas_describe` and `ediabas_find_jobs` on native** read the SGBD file through the
  engine: `ediabas_describe` shows what each job sends and the file's tables, and
  `ediabas_find_jobs` searches arguments and results.
- **Vehicle order.** Reading through the VM, the Mac's read of `fa.trc` always failed, so
  `ediabas_sweep`, `ediabas_census` and `ediabas_module_check` used only the `always` modules
  and the option checks said there was no `fa.trc`; that is fixed. New key `vehicleOrder`
  (`{ "file": "~/car/fa.trc" }`): a copy of the order on the Mac, used after the VM's own when
  reading through the VM and, on native, the source when no order read from the car is in use (below)
  ([install.md](docs/install.md#optional-keys-in-configlocaljson-0120-to-0150)).
- **Vehicle order from the car (job policy 8).** With `"vehicleOrder": { "ecu": "CAS" }` a
  `C_FA_LESEN` read on that module (`ediabas_job`, `ediabas_jobs`, or the first job of a fresh
  `ediabas_sweep` or `ediabas_census`) is decoded on the Mac by BMW's offline
  `FA FA_STREAM2STRUCT` and the decoded order is kept in the data folder (never the raw
  stream); the answer says `Vehicle order stored: …` or why not. Policy 8 adds only this: `FA`
  as a restricted ECU whose decoder may take a byte argument of up to 400 characters
  ([safety.md](docs/safety.md), [install.md](docs/install.md#optional-keys-in-configlocaljson-0120-to-0150)).
  Set `ecu` only after the update is on both sides. It passed its desk check on the Zig engine
  and was read at the car on 2026-12-13, on the native backend
  ([m3-results.md, section 73](docs/native/m3-results.md#73-vehicle-order-from-the-car-plan-8-task-18)).
- **Log reads are fenced.** `vm_logs_read` and `bridge_logs_read` put a file's text between an
  opening line and `[end of file text <tag>]`, with a new tag on each call.
- **Errors.** New on native: `engine_unavailable`, `frame_refused`, `cable_unsupported`,
  `cable_permission`, `needs_car`, `variant_changed`. On both backends an answer that cannot be
  read is `ediabas_request_lost`, `ediabas_read_faults` sends no detail request after a request
  that failed, and the tools that send a job are no longer marked idempotent
  ([tools.md](docs/tools.md#errors)).
- **The watch server.** `vm-watch/` is a second MCP server with only the five `vm_*` tools, for
  looking into the VM while the bridge runs on native. It is built and registered on its own
  ([vm-watch/README.md](vm-watch/README.md#install)); `dev/update-mac.sh` does not build
  it.
- **Licence:** GPL-3.0-only (it was MIT).
- **At the car.** The Zig engine first read the car on 2026-12-11 (trip E): two `IDENT`s that
  are the .NET engine's call for call, twenty reads whose sends and results are the .NET
  engine's, and a fault read through the MCP server
  ([m3-results.md, part 7](docs/native/m3-results.md#part-7-trip-e)). **Known, cause open:**
  twice (2026-12-04 and 2026-12-11) the first read after the cable was moved answered IFH-0003,
  its echo late and the module's answer good; the read after it was normal
  ([the investigation](docs/spikes/2026-12-11-late-first-echo.md)). The error's advice now says
  so: check the cable switch, the ignition and the cable's seating, the first read after the
  cable is plugged in can fail this way with everything in order, and Claude tells you and does
  not repeat the read unasked. Nothing about the engine's timing changed. A cable recording now
  also notes when each read returned and the tty's queue counts, to find the cause the next
  time it happens. What was merged after that trip's build (the line settings check, the Mac's
  latch, the pin, the Mac's second check) was at the car on 2026-12-13 (trip F): the same reads
  again with nothing refused, on this release's build but for documents
  ([m3-results.md, part 8](docs/native/m3-results.md#part-8-trip-f)). The read through Claude
  Desktop planned for that trip was not run. The first read after each of two USB plug-ins was
  late again (four of six first reads after a plug-in or a hand-over so far); the recording
  shows the echo and the module's answer arriving together about 230 ms after the request,
  which points at the Mac's receive path. What holds them there is not known.
- **Linux.** Not in 0.15.0; see [What changed in 0.16.0](#what-changed-in-0160).

**Coming from the .NET engine** (a checkout of `main` between 0.14.0 and this release):
the native backend now starts the Zig `ediabasd` (`ediabasd/zig-out/bin/ediabasd`) in place of
the .NET engine. To move over: run `dev/update-mac.sh` (it builds the engine and the Mac server;
it needs Zig 0.16.0), remove `dotnetRoot` and `describeEnginePath` from `config.local.json` and
unset `EDIABASD_DESCRIBE_PATH` if it is set (each is now a start-up warning). If `ediabasdPath`
or `EDIABASD_PATH` names the .NET build (`engine/ediabasd-net/bin/Release/net10.0/ediabasd`),
remove it to use the Zig engine, or point it at `dev/reference-engine.sh` to stay on .NET: the
server no longer passes `DOTNET_ROOT`, so that build does not start and every call answers
`engine_unavailable`. The file `ediabasdConfig` names must be strict JSON (no comments, no
trailing commas): otherwise the Zig engine exits 78 and `engine_unavailable` carries its line
`ediabasd: config: invalid JSON: comments and trailing commas are not read by this engine`.
Then quit Claude Desktop (Cmd+Q) and reopen it. `bridge_health` shows
`Engine: ediabasd-zig`. `ediabas_describe` on native now shows what each job sends and reads
the file's tables. The way back to the .NET engine is in
[docs/development.md](docs/development.md#the-native-backend).

### What changed in 0.14.0

Safety for the CAS reads, a pre-flight telegram check, and better reading of stored sessions.
**Update the Mac server and the agent:** `dev/update-mac.sh` on the Mac, then quit Claude
Desktop and reopen; the Update line in the VM (release v0.15.0's `docs/install.md`, "Updating"; today's watch agent: [vm-agent/README.md](vm-agent/README.md#updating)).
The agent's code is unchanged, but it embeds the job policy, which is now version 7: without
the Update line `vm_health` warns that the policy versions differ and every `ediabas_*` call is
refused (`policy_mismatch`). The telegram rule and the gate are unchanged. After the update, warm
the pre-flight cache at the desk ([at-the-car.md](docs/at-the-car.md#before-going-to-the-car)).

- **Policy version 7:** the CAS jobs whose code sends `$31` or `$30` (they would latch the gate:
  `STATUS_WAKEUP_HISTORY`, `STATUS_KL15_ABSCHALTUNG`, `STATUS_CC_DATEN_ARG`,
  `STATUS_FNDCOM_FUNKTION`, `STATUS_CAS_DIAGNOSE`), the CAS jobs that return key material
  (`STATUS_EWS4_SK`, `STATUS_ISN`, `STATUS_SCHLUESSEL_DATEN`, `STATUS_MECHANISCHER_SCHLUESSELCODE`,
  `STATUS_TRANSPONDER_PAGE`, `STATUS_XTRSP_TEST_DATA`) and `NVE_65` `STATUS_PAIRING` are refused by
  name. A refusal by `deny.ecuJob` says why (Mac-only `policy/deny-reasons.json`). The audit:
  [safety.md](docs/safety.md#policy-version-7-the-cas-jobs-refused-and-why-0140).
- **Pre-flight telegram check (Mac):** before any job is sent, the Mac reads its code from the
  SGBD file and judges each request with a TypeScript port of the telegram rule; a job the gate
  would refuse is not sent (`job_would_latch`). Cached in `<data dir>/preflight-cache.json`;
  `dev/preflight-check.ts warm` fills it at the desk and `regression` checks it against every job
  that has run. `preflight` / `preflightExceptions` in `config.local.json` are for a confirmed
  false alarm ([safety.md](docs/safety.md#the-pre-flight-telegram-check)).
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
  ([install.md](docs/install.md#optional-keys-in-configlocaljson-0120-to-0150)).

### What changed in 0.13.0

Whole-car sweep, fault history and expected-module check, plus the wake and fault-state reads
below. **Update the Mac server and the agent:** `dev/update-mac.sh` on the Mac, then quit Claude
Desktop and reopen; the Update line in the VM (release v0.15.0's `docs/install.md`, "Updating"; today's watch agent: [vm-agent/README.md](vm-agent/README.md#updating)).
The agent's code is unchanged, but its version is 0.13.0, so without the Update line `vm_health`
warns that the versions differ. The policy and the telegram rule are unchanged.

- **New tools:** `ediabas_sweep` (`FS_LESEN` of each expected module, one at a time, never
  `FS_LESEN_FUNKTIONAL`; stops at its time budget, at 10 min of car session, on a low battery or
  after a latch, and is called again to continue; a final stop needs `restart: true`),
  `ediabas_fault_history` (one timeline per fault code from the hand-kept seed and every car
  session) and `ediabas_module_check` (the modules the car should have, from `expectedModules`
  and `fa.trc`, against the ones that answered). The last two send nothing to the car.
- **Config:** `expectedModules` and `battery.sweepStopBelowVolts` in `config.local.json`
  ([install.md](docs/install.md#optional-keys-in-configlocaljson-0120-to-0150)).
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

The 0.12.0 notes and earlier are in [docs/history/changes.md](docs/history/changes.md#what-changed-in-0120).

Evals run 2026-11-23 against the Phase 6 fixtures: 03 passes; 01 and 06 fail with the skill because Claude takes names from the skill's references instead of `ediabas_list_ecus`/`ediabas_describe` (rubric vs skill: owner to decide). See [docs/history/evals-2026-11-23.md](docs/history/evals-2026-11-23.md).

Open: a run without the skills that does worse for evals 07 and 08. Earlier versions and the phase results: [docs/history/changes.md](docs/history/changes.md).
<!-- /STATUS -->

## Docs

| Doc | What it holds |
|---|---|
| [docs/install.md](docs/install.md) | installing, the engine's config, registering, updating, the latch, uninstalling, troubleshooting, logs |
| [docs/safety.md](docs/safety.md) | the layers a call passes (diagram), each read-only guarantee and what enforces it; the latch; approving one job |
| [docs/architecture.md](docs/architecture.md) | diagrams and text: components, the request path, logs, trust boundaries, the watch server |
| [docs/tools.md](docs/tools.md) | the twenty-two MCP tools (plus eight `obd_*` when `obdReader` is set) and every error code |
| [docs/api.md](docs/api.md) | the engine's stdio contract, the job policy and the telegram rule |
| [docs/at-the-car.md](docs/at-the-car.md) | checklist for a session at the car |
| [docs/obd.md](docs/obd.md) | the optional Bluetooth OBD reader: generic engine data and drive logs (`obd_*` tools, `bimmer-bridge-obdlog`); its first run at the car is [docs/obd-at-car-checklist.md](docs/obd-at-car-checklist.md) |
| [docs/development.md](docs/development.md) | building and testing without the car, CI, releasing |
| [vm-watch/README.md](vm-watch/README.md), [vm-agent/README.md](vm-agent/README.md) | the optional watch server and the agent in the VM: the five `vm_*` tools, installing and updating them; the agent's contract is [vm-agent/api.md](vm-agent/api.md), its deploy contract [vm-agent/deploy.md](vm-agent/deploy.md) |
| [skills/README.md](skills/README.md) | the skills, their evals and how to install them |
| [docs/history/](docs/history/) | the build plans, phase results and earlier release notes, kept as written |

Personal settings stay out of the repo: they go in the git-ignored `config.local.json` (a
checkout) or `bridge.json` (an installed bridge), and the engine's own `config.json`.

## License

[GPL-3.0](LICENSE) (GPL-3.0-only). It covers this repo's code and docs only, not BMW's software
or SGBD files. Versions up to 0.7.1, released from main, are under MIT, and those releases stay MIT. The
repo moved to GPL-3.0 because the .NET reference engine (`engine/`) links
[EdiabasLib](https://github.com/uholeschak/ediabaslib), which is GPL-3.0.
[NOTICE.md](NOTICE.md) says what the Zig engine is ported from, and gives the licences of the Node
packages an installed bridge carries.
