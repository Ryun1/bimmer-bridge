# bimmer-bridge

A read-only bridge that lets Claude read diagnostics from a BMW through EDIABAS. The car is
reached through a Windows VM in UTM on a Mac, where BMW Standard Tools (INPA, Tool32, NCS
Expert, WinKFP) and EDIABAS talk to the car over a K+DCAN cable. A small agent in the VM
(`vm-agent/`, C#) runs allowlisted read-only EDIABAS jobs; a local MCP server on the Mac
(`mac-mcp/`, TypeScript) offers eleven tools to Claude Code and the Claude desktop app; skills in
`skills/` teach Claude how to run a diagnostic session.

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
> are their owners' trademarks. See also the [MIT license](LICENSE).

```mermaid
flowchart LR
  Claude["Claude"] -- "MCP, stdio" --> MCP["MCP server<br/>mac-mcp/, on the Mac"]
  MCP -- "HTTP + token<br/>UTM shared network" --> Agent["agent<br/>vm-agent/, in the Windows VM"]
  Agent --> Ediabas["EDIABAS<br/>+ write gate, gate/"]
  Ediabas -- "K+DCAN cable" --> Car["BMW"]
```

How the pieces fit, with the request path and trust boundaries drawn out:
[docs/architecture.md](docs/architecture.md).

## What it does and does not do

It reads fault memory and runs allowlisted read-only jobs (identification, `STATUS_` reads) on
up to 20 ECUs in one call, describes an SGBD's jobs, reports ignition and voltages, lists and
screenshots the VM's windows, and reads EDIABAS and NCS Expert trace files.

It has no endpoint, tool, flag or setting that could click or type in the VM, clear faults, code,
flash, run activations or adaptations, send raw telegrams, change the EDIABAS configuration, or
use the cable while a BMW tool is open in the VM. Anything that writes to the car is done by the
owner, by hand, in INPA or NCS Expert. How each limit is enforced: [docs/safety.md](docs/safety.md).

No BMW software, SGBD files or headers are stored in this repo.

## Which cars

Any BMW that EDIABAS and the SGBD files installed in the VM support: in practice the E-series
over a K+DCAN cable, and possibly F-series cars over ENET or an ICOM. Nothing in the code is
chassis-specific; Claude finds a car's modules and jobs with `ediabas_list_ecus` and
`ediabas_describe`. Whole-car jobs (`IDENT_FUNKTIONAL`, `FS_LESEN_FUNKTIONAL`) are refused
since 0.9.1 (the gate latches on them; [policy/README.md](policy/README.md)): Claude reads
each module instead.

**Tested:** one 2005 E61 550i, K+DCAN USB cable, EDIABAS 7.3.0, Windows 11 on ARM in UTM on an
Apple Silicon Mac. One session at the car (2026-11-23, 0.6.2, ignition on): fault reads,
identification, vehicle status and the `E60` whole-car reads
([results](docs/history/changes.md#phase-6-at-the-car-2026-11-23)). ENET, ICOM and F-series cars
are untested.

## Quick start

On a Mac with [UTM](https://mac.getutm.app/) and a Windows VM in which BMW Standard Tools
already talk to the car. Full steps: [docs/install.md](docs/install.md#setup-from-scratch).

1. `brew install node dotnet@10`, then `(cd mac-mcp && npm ci)` and `./release.sh` (or
   [use a GitHub release's agent zip](docs/install.md#2-build-and-test)).
2. If the VM is not named `Windows` in UTM, `cp config.local.example.json config.local.json`
   and set `vmName`.
3. Start the VM and log in. On the Mac run `python3 dev/serve.py --accept-token` and paste the
   **Install** line it prints into **Windows PowerShell** run as administrator in the VM.
4. Register the MCP server from the repo root:
   `claude mcp add --scope user bimmer-bridge -- /opt/homebrew/bin/node "$PWD/mac-mcp/dist/index.js"`
   (desktop app: [install.md step 4](docs/install.md#4-register-the-mcp-server)).
5. Install the skills: `skills/install.sh`.
6. In a new Claude session, ask "is the BMW VM up?".

<!-- STATUS: maintained by the coordinator -->
## Status

Version 0.13.0, job policy version 6, telegram rule version 2, nineteen MCP tools. The first session
at the car was on 2026-11-23 with 0.6.2: the acceptance results are in
[docs/history/changes.md](docs/history/changes.md#phase-6-at-the-car-2026-11-23).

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
  ([install.md](docs/install.md#optional-keys-in-configlocaljson-0120-0130)).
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

### What changed in 0.11.0

Follow-ups from the drain-test read of 2026-11-30 (the day-1 read on the E61). **Deploy the Mac
server and the agent together** (policy version 6 changes both the version and the file's hash):
the Update line, then restart Claude ([install.md "Updating"](docs/install.md#updating)). If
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
- The 0.10.0 notes are in [docs/history/changes.md](docs/history/changes.md#what-changed-in-0100).

Evals run 2026-11-23 against the Phase 6 fixtures: 03 passes; 01 and 06 fail with the skill because Claude takes names from the skill's references instead of `ediabas_list_ecus`/`ediabas_describe` (rubric vs skill: owner to decide). See [docs/history/evals-2026-11-23.md](docs/history/evals-2026-11-23.md).

Open: a run without the skills that does worse for evals 07 and 08. Earlier versions and the phase results: [docs/history/changes.md](docs/history/changes.md).
<!-- /STATUS -->

## Docs

| Doc | What it holds |
|---|---|
| [docs/install.md](docs/install.md) | setup, updating, uninstalling, troubleshooting, logs |
| [docs/safety.md](docs/safety.md) | the layers a call passes (diagram), each read-only guarantee and what enforces it; approving one job |
| [docs/architecture.md](docs/architecture.md) | diagrams and text: components, the request path, trust boundaries, the planned native engine |
| [docs/tools.md](docs/tools.md) | the eleven MCP tools and every error code |
| [docs/at-the-car.md](docs/at-the-car.md) | checklist for a session at the car |
| [docs/development.md](docs/development.md) | building and testing without the car, fixtures, releasing |
| [docs/api.md](docs/api.md), [docs/deploy.md](docs/deploy.md) | the agent's HTTP contract; the Mac-to-VM deploy contract |
| [skills/README.md](skills/README.md) | the skills, their evals and how to install them |
| [docs/history/](docs/history/) | the build plans, phase results and earlier release notes, kept as written |

Personal settings stay out of the repo: the VM's name or MAC go in the git-ignored
`config.local.json`.

## License

[MIT](LICENSE). It covers this repo's code and docs only, not BMW's software or SGBD files.
