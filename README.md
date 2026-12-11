# bimmer-bridge

A read-only bridge that lets Claude read diagnostics from a BMW through EDIABAS's SGBD files. A
local MCP server on the Mac (`mac-mcp/`, TypeScript) offers the tools to Claude Code and the
Claude desktop app; skills in `skills/` teach Claude how to run a diagnostic session. The server
has two backends:

- **native** (the default): the project's own engine, `ediabasd` (`ediabasd/`, Zig), runs as a
  child process of the Mac server, reads the SGBD files in a folder on the Mac and talks to the
  car over a K+DCAN cable plugged into the Mac. Nineteen tools: the sixteen `ediabas_*` tools,
  `bridge_health`, `bridge_logs_list` and `bridge_logs_read`.
- **vm**: a Windows VM in UTM, where BMW Standard Tools (INPA, Tool32, NCS Expert, WinKFP) and
  EDIABAS talk to the car over the cable. A small agent in the VM (`vm-agent/`, C#) runs
  allowlisted read-only EDIABAS jobs. Twenty-one tools: the sixteen `ediabas_*` tools and five
  `vm_*` tools.

On the native backend a second, small MCP server (`vm-watch/`, TypeScript) offers the five
`vm_*` tools that only watch the VM, for a VM kept beside the bridge.

> [!WARNING]
> **Disclaimer: use at your own risk.** This is a personal project, provided as is, with no
> warranty of any kind. It talks to a real car's control units through software and a cable
> that are not made for it, and it has been tested on one car, in one session at the car. Its
> read-only limits reduce the risk but cannot remove it: a fault in the code, the cable,
> EDIABAS, an SGBD file or the car could still leave a module, the battery or the car in a bad
> state. You are responsible for your car, for what you run on it and for checking any result
> before you act on it. It is not a substitute for a qualified mechanic or for BMW's own tools.
> The authors accept no liability for damage, loss or cost of any kind from using it. This
> project is not affiliated with or endorsed by BMW AG; BMW, EDIABAS, INPA and the other names
> are their owners' trademarks. See also the [licence](LICENSE) (GPL-3.0).

```mermaid
flowchart LR
  Claude["Claude"] -- "MCP, stdio" --> MCP["MCP server<br/>mac-mcp/, on the Mac"]
  MCP -- "native (default)<br/>JSON lines, stdio" --> Engine["ediabasd<br/>ediabasd/, on the Mac<br/>+ frame gate, kline/"]
  Engine -- "K+DCAN cable<br/>on the Mac" --> Car["BMW"]
  MCP -- "vm<br/>HTTP + token<br/>UTM shared network" --> Agent["agent<br/>vm-agent/, in the Windows VM"]
  Agent --> Ediabas["EDIABAS<br/>+ write gate, gate/"]
  Ediabas -- "K+DCAN cable<br/>passed to the VM" --> Car
```

How the pieces fit, with the request path and trust boundaries drawn out:
[docs/architecture.md](docs/architecture.md).

## What it does and does not do

It reads fault memory and runs allowlisted read-only jobs (identification, `STATUS_` reads) on
up to 20 ECUs in one call, describes an SGBD's jobs, and reports ignition and voltages. On the
native backend it reads the engine's own audit log, traces and cable recordings on the Mac. On
the VM backend it lists and screenshots the VM's windows and reads EDIABAS and NCS Expert trace
files in the VM; on native, `vm-watch/` offers those.

It has no endpoint, tool, flag or setting that could click or type in the VM, clear faults, code,
flash, run activations or adaptations, send raw telegrams, change the EDIABAS or engine
configuration, or use the cable while another program holds it (a BMW tool open in the VM, or
another process on the Mac). On both backends a gate judges every telegram against one rule
before it is sent: `XGate32.dll` in the VM, `libkline`'s frame gate natively. Anything that
writes to the car is done by the owner, by hand, in INPA or NCS Expert. How each limit is
enforced: [docs/safety.md](docs/safety.md).

No BMW software, SGBD files or headers are stored in this repo.

## Which cars

On the VM backend, any BMW that EDIABAS and the SGBD files installed in the VM support: in
practice the E-series over a K+DCAN cable, and possibly F-series cars over ENET or an ICOM. On
the native backend, an FTDI FT232R K+DCAN cable (USB 0403:6001) only, and only SGBDs whose
concept is BMW-FAST, KWP2000\* or D-CAN: the frame gate refuses DS2 and KWP2000 BMW
([safety.md](docs/safety.md#native-engine)). Nothing in the code is
chassis-specific; Claude finds a car's modules and jobs with `ediabas_list_ecus` and
`ediabas_describe`. Whole-car jobs (`IDENT_FUNKTIONAL`, `FS_LESEN_FUNKTIONAL`) are refused
since 0.9.1 (the gate latches on them; [policy/README.md](policy/README.md)): Claude reads
each module instead.

**Tested:** one 2005 E61 550i, K+DCAN USB cable, EDIABAS 7.3.0, Windows 11 on ARM in UTM on an
Apple Silicon Mac. One session at the car (2026-11-23, 0.6.2, ignition on): fault reads,
identification, vehicle status and the `E60` whole-car reads
([results](docs/history/changes.md#phase-6-at-the-car-2026-11-23)). The native engine on the
same car, the cable on the Mac (2026-12-11, trip E): two `IDENT` reads, 20 module reads and one
fault read through the MCP server, run from a script ([results](docs/native/m3-results.md#60-result)).
ENET, ICOM and F-series cars are untested.

## Quick start

**Native (the default).** On a Mac with the K+DCAN cable and your car's SGBD files in a folder.
Full steps: [development.md](docs/development.md#the-native-backend).

1. `brew install node zig` (Zig 0.16.0), then `dev/update-mac.sh`: it builds the engine and the
   Mac server, and pins the engine it built.
2. Give the engine a config, `~/.config/bimmer-bridge/config.json`, with at least `"ecuPath"`
   (the SGBD folder) and `"stateDir"` (an absolute folder for the latch and audit log), and check
   it with `ediabasd/zig-out/bin/ediabasd health`.
3. Plug the cable into the Mac. If a VM in UTM has it, untick it in UTM's USB menu.
4. Register the MCP server and install the skills, as in steps 4 and 5 of the VM list below.
5. In a new Claude session, ask "is the bridge up?": Claude calls `bridge_health`.

**VM.** On a Mac with [UTM](https://mac.getutm.app/) and a Windows VM in which BMW Standard Tools
already talk to the car. Full steps: [docs/install.md](docs/install.md#setup-from-scratch).

1. `brew install node dotnet@10`, then `(cd mac-mcp && npm ci)` and `./release.sh` (or
   [use a GitHub release's agent zip](docs/install.md#2-build-and-test)).
2. `cp config.local.example.json config.local.json`, set `"backend": "vm"` (without it the
   server starts the native engine) and, if the VM is not named `Windows` in UTM, `vmName`.
3. Start the VM and log in. On the Mac run `python3 dev/serve.py --accept-token` and paste the
   **Install** line it prints into **Windows PowerShell** run as administrator in the VM.
4. Register the MCP server from the repo root:
   `claude mcp add --scope user bimmer-bridge -- /opt/homebrew/bin/node "$PWD/mac-mcp/dist/index.js"`
   (desktop app: [install.md step 4](docs/install.md#4-register-the-mcp-server)).
5. Install the skills: `skills/install.sh`.
6. In a new Claude session, ask "is the BMW VM up?".

<!-- STATUS: maintained by the coordinator -->
## Status

Version 0.14.0, job policy version 7, telegram rule version 2, twenty-one MCP tools on the VM backend, nineteen on native. The first session
at the car was on 2026-11-23 with 0.6.2: the acceptance results are in
[docs/history/changes.md](docs/history/changes.md#phase-6-at-the-car-2026-11-23).

### Engine switch-over

The native backend now starts the Zig `ediabasd` (`ediabasd/zig-out/bin/ediabasd`) in place of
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
Desktop and reopen; the Update line in the VM ([install.md "Updating"](docs/install.md#updating)).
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
  false alarm ([safety.md](docs/safety.md#the-pre-flight-telegram-check-mac-0140)).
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
  ([install.md](docs/install.md#optional-keys-in-configlocaljson-0120-to-0140)).

### What changed in 0.13.0

Whole-car sweep, fault history and expected-module check, plus the wake and fault-state reads
below. **Update the Mac server and the agent:** `dev/update-mac.sh` on the Mac, then quit Claude
Desktop and reopen; the Update line in the VM ([install.md "Updating"](docs/install.md#updating)).
The agent's code is unchanged, but its version is 0.13.0, so without the Update line `vm_health`
warns that the versions differ. The policy and the telegram rule are unchanged.

- **New tools:** `ediabas_sweep` (`FS_LESEN` of each expected module, one at a time, never
  `FS_LESEN_FUNKTIONAL`; stops at its time budget, at 10 min of car session, on a low battery or
  after a latch, and is called again to continue; a final stop needs `restart: true`),
  `ediabas_fault_history` (one timeline per fault code from the hand-kept seed and every car
  session) and `ediabas_module_check` (the modules the car should have, from `expectedModules`
  and `fa.trc`, against the ones that answered). The last two send nothing to the car.
- **Config:** `expectedModules` and `battery.sweepStopBelowVolts` in `config.local.json`
  ([install.md](docs/install.md#optional-keys-in-configlocaljson-0120-to-0140)).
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

### What changed in 0.12.0

Open-faults tooling, from the 2026-12-01 read. **Deploy the Mac server and the agent together**
(`ediabas_find_jobs` needs agent 0.12.0 for argument and result search): `dev/update-mac.sh` on the
Mac, then quit Claude Desktop and reopen; the Update line in the VM
([install.md "Updating"](docs/install.md#updating)). The policy and the telegram rule are unchanged.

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
- The 0.11.0 notes and earlier are in [docs/history/changes.md](docs/history/changes.md#what-changed-in-0110).

Evals run 2026-11-23 against the Phase 6 fixtures: 03 passes; 01 and 06 fail with the skill because Claude takes names from the skill's references instead of `ediabas_list_ecus`/`ediabas_describe` (rubric vs skill: owner to decide). See [docs/history/evals-2026-11-23.md](docs/history/evals-2026-11-23.md).

Open: a run without the skills that does worse for evals 07 and 08. Earlier versions and the phase results: [docs/history/changes.md](docs/history/changes.md).
<!-- /STATUS -->

## Docs

| Doc | What it holds |
|---|---|
| [docs/install.md](docs/install.md) | setup, updating, uninstalling, troubleshooting, logs |
| [docs/safety.md](docs/safety.md) | the layers a call passes (diagram), each read-only guarantee and what enforces it; approving one job |
| [docs/architecture.md](docs/architecture.md) | diagrams and text: components, the request path, trust boundaries, the native engine |
| [docs/tools.md](docs/tools.md) | the MCP tools (twenty-one on the VM backend, nineteen on native) and every error code |
| [docs/at-the-car.md](docs/at-the-car.md) | checklist for a session at the car |
| [docs/development.md](docs/development.md) | building and testing without the car, fixtures, releasing |
| [vm-watch/README.md](vm-watch/README.md) | the watch server for the native backend: the five `vm_*` tools, what it shares with the bridge, installing it |
| [docs/api.md](docs/api.md), [docs/deploy.md](docs/deploy.md) | the agent's HTTP contract; the Mac-to-VM deploy contract |
| [skills/README.md](skills/README.md) | the skills, their evals and how to install them |
| [docs/history/](docs/history/) | the build plans, phase results and earlier release notes, kept as written |

Personal settings stay out of the repo: the VM's name or MAC go in the git-ignored
`config.local.json`.

## License

[GPL-3.0](LICENSE) (GPL-3.0-only). It covers this repo's code and docs only, not BMW's software
or SGBD files. Versions up to 0.7.1, released from main, are under MIT, and those releases stay MIT. The
repo moved to GPL-3.0 because the native engine (`engine/`) links
[EdiabasLib](https://github.com/uholeschak/ediabaslib), which is GPL-3.0.
