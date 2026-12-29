# bimmer-bridge

A read-only bridge that lets Claude read diagnostics from a BMW through EDIABAS's SGBD files. A
local MCP server (`server/`, TypeScript) gives Claude Code and the Claude desktop app twenty-four
tools: the eighteen `ediabas_*` tools (`ediabas_drain_read` is the daily battery-drain read in
one tool); `bridge_health`, `bridge_logs_list` and `bridge_logs_read`; and `car_log_add`,
`car_log_list` and `car_log_remove`, the owner's dated log of what was done to the car (a file on
the Mac). Setting `obdReader` adds nine `obd_*` tools for a Bluetooth OBD reader
([docs/obd.md](docs/obd.md)).

The server starts the project's own engine, `ediabasd` (`ediabasd/`, Zig), as its child process.
The engine reads the SGBD files in a folder on your machine and talks to the car over a K+DCAN
cable plugged into it, through the cable layer `libkline` (`kline/`), whose frame gate judges
every telegram before it is sent. Skills in `skills/` teach Claude how to run a diagnostic
session.

A second, optional MCP server, `bimmer-vm-watch` (`watch/server/`), offers five `vm_*` tools that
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
  Claude["Claude"] -- "MCP, stdio" --> MCP["MCP server<br/>server/"]
  MCP -- "JSON lines, stdio" --> Engine["ediabasd<br/>ediabasd/"]
  Engine --> Kline["libkline<br/>kline/: cable layer + frame gate"]
  Kline -- "K+DCAN cable" --> Car["BMW"]
  Claude -. "optional, MCP" .-> Watch["bimmer-vm-watch<br/>watch/server/"]
  Watch -. "HTTP, six read-only paths" .-> Agent["watch agent<br/>watch/agent/, in the Windows VM"]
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
| System | macOS on Apple Silicon, with the Zig engine that ships | | Windows. Linux (x86_64 and aarch64) has never been on a cable. The suites pass on Linux x86_64 in CI, and the Zig suites on Linux aarch64 in a Docker container at the desk. CI builds and checks both Linux tarballs on every change. The udev rule and group are written from documentation and have never been tried on a machine |

Claude finds a car's modules and jobs with `ediabas_list_ecus` and `ediabas_describe`, and most
tools work on any module. A few are written for the E60/E61's modules and need them:
`ediabas_sweep` and `ediabas_census` stop on the battery voltage read from `N62_TUE`
`STATUS_IBS_MESSWERTE`; `ediabas_drain_read` reads `KGM_60` and `N62_TUE`; and the stored
history, mileage and battery views of `ediabas_changes`, `ediabas_trend` and
`ediabas_session_report` come from `KGM_60`, `N62_TUE` and `CAS` reads. Whole-car jobs
(`IDENT_FUNKTIONAL`, `FS_LESEN_FUNKTIONAL`) are refused (the gate latches on them;
[policy/README.md](policy/README.md)): Claude reads each module instead.

**At the car so far:** one car, a 2005 E61 550i, with the K+DCAN cable on a Mac. The Zig engine
that ships has read it through the MCP server (identification, module reads and fault reads, with
nothing refused); earlier sessions read it through EDIABAS in a Windows VM, from 2026-11-23, and
through the .NET reference engine over libkline. The record of each session at the car is in
[docs/history/](docs/history/README.md).

## Quick start

On a Mac or Linux machine with the K+DCAN cable and your car's SGBD files in a folder. Full
steps: [docs/install.md](docs/install.md).

1. Install, one of three ways ([install.md](docs/install.md#install)); each gives the same
   folder, `<prefix>`.
   - Homebrew, on a Mac: `brew tap ryun1/bimmer-bridge https://github.com/Ryun1/bimmer-bridge && brew install bimmer-bridge`.
   - A Linux release tarball, unpacked anywhere.
   - From source: Zig 0.16.0 and Node 24, and on a Mac the Xcode Command Line Tools
     (`xcode-select --install`); then build and stage into a folder of your choice:
     `git clone https://github.com/Ryun1/bimmer-bridge && cd bimmer-bridge && scripts/update-mac.sh --no-pull && skills/install.sh --no-link && scripts/stage-install.sh --prefix <prefix> --node "$(command -v node)"`.

   If you already ran a checkout's own server, see
   [Coming from an older checkout](docs/install.md#coming-from-an-older-checkout).
2. Run `<prefix>/bin/bimmer-bridge-setup` (from release 0.19.0): it asks for the SGBD folder,
   writes the engine's config, checks the install and prints the lines for step 4
   ([install.md](docs/install.md#first-run-setup)). With an older release, write the config by hand:
   `~/.config/bimmer-bridge/config.json`, with at least `"ecuPath"` (the SGBD folder) and
   `"stateDir"` (an absolute folder for the latch and audit log), and check it with
   `<prefix>/bin/ediabasd health` ([install.md](docs/install.md#the-engines-config)).
3. Plug the cable in, its switch on K-line. If a UTM virtual machine has the cable, take it back
   only as [install.md](docs/install.md#the-cable) says: nothing in the VM may be flashing or
   coding with it.
4. Register the launcher `<prefix>/bin/bimmer-bridge-mcp` with Claude Code or the desktop app,
   and install the skills ([install.md](docs/install.md#register-the-mcp-server)).
5. In a new Claude session, ask "is the bridge up?": Claude calls `bridge_health`.

<!-- STATUS: maintained by the coordinator -->
## Status

Release 0.19.0 is the latest: job policy version 8, telegram rule version 2, OBD line policy
version 1, and one backend, the bridge's own engine on this machine. New in it: a first-run setup
command, and reads of the engine's oil values, rear O2 sensors and battery sensor, which the bridge has not
run at the car yet ([CHANGELOG.md](CHANGELOG.md#what-changed-in-0190)). **If you use a Bluetooth OBD
reader with 0.17.0, update:** that release could clear the car's fault codes by accident after a
request times out ([CHANGELOG.md](CHANGELOG.md#what-changed-in-0180)). Release 0.18.0
ran at the car on 2026-12-26, engine off
([the record](docs/history/results/2026-12-26-car-session.md)): over the cable the drain read and the
sweep with the idents each finished in one call, and over Bluetooth Classic the reader answered
after a log that had reached its time limit. The first module read after the cable was plugged in
failed with `IFH-0003`, and the same read 19 s later was clean
([install.md](docs/install.md#troubleshooting)). Bluetooth LE has not been run at the car.

The VM backend is removed, and a setting that asks for it is refused
([install.md](docs/install.md#if-you-used-the-vm-backend)); to keep using the VM backend,
install release v0.15.0, the last that has it.

Every release's notes, newest first, are in [CHANGELOG.md](CHANGELOG.md).
<!-- /STATUS -->

## Docs

| Doc | What it holds |
|---|---|
| [docs/install.md](docs/install.md) | installing, the engine's config, registering, updating, the latch, uninstalling, troubleshooting, logs |
| [docs/safety.md](docs/safety.md) | the layers a call passes (diagram), each read-only guarantee and what enforces it; the latch; approving one job |
| [docs/architecture.md](docs/architecture.md) | diagrams and text: components, the request path, logs, trust boundaries, the watch server |
| [docs/tools.md](docs/tools.md) | every MCP tool and every error code |
| [docs/api.md](docs/api.md) | the engine's stdio contract, the job policy and the telegram rule |
| [docs/at-the-car/](docs/at-the-car/README.md) | checklist for a session at the car |
| [docs/obd.md](docs/obd.md) | the optional Bluetooth OBD reader: generic engine data and drive logs (`obd_*` tools, `bimmer-bridge-obdlog`), and a live page of a running log on this Mac; a first-run checklist is [docs/at-the-car/obd-checklist.md](docs/at-the-car/obd-checklist.md) |
| [docs/development.md](docs/development.md) | building and testing without the car, CI, releasing |
| [watch/server/README.md](watch/server/README.md), [watch/agent/README.md](watch/agent/README.md) | the optional watch server and the agent in the VM: the five `vm_*` tools, installing and updating them; the agent's contract is [watch/agent/api.md](watch/agent/api.md), its deploy contract [watch/agent/deploy.md](watch/agent/deploy.md) |
| [skills/README.md](skills/README.md) | the skills, their evals and how to install them |
| [CHANGELOG.md](CHANGELOG.md) | every release's notes, newest first |
| [docs/history/](docs/history/README.md) | the build plans, specs, results, spikes, research and older records, kept as written |

Personal settings stay out of the repo: they go in the git-ignored `config.local.json` (a
checkout) or `bridge.json` (an installed bridge), and the engine's own `config.json`
([install.md](docs/install.md#the-bridges-settings)).

## Repo layout

| Folder | What | In a release |
|---|---|---|
| `server/` | the MCP server ([README](server/README.md)) | ships |
| `ediabasd/` | the Zig engine ([README](ediabasd/README.md)) | ships |
| `kline/` | the cable layer `libkline`, its frame gate and the `kline` CLI ([README](kline/README.md)) | ships |
| `obd-ble/` | the OBD reader's Bluetooth LE helper, macOS only (Swift; [README](obd-ble/README.md)) | ships on macOS (installed as `libexec/bimmer-bridge/obd-ble`) |
| `gate/` | the telegram rule's generator, from which `kline/` builds its gate ([README](gate/README.md)) | built from, not installed |
| `policy/` | the four rule files; `cases/`: the shared case files and golden files ([README](policy/README.md)) | the rule files ship; `cases/` is for tests |
| `skills/` | the skills and their evals ([README](skills/README.md)) | ships, one `.skill` file per skill |
| `Formula/` | the Homebrew formula | how a release is installed |
| `scripts/` | build, install, release and check scripts ([README](scripts/README.md)) | used to build and stage a release |
| `tools/` | desk tools, every vitest test outside a package (`tools/test/`), the job lists of car sessions (`tools/sessions/`) ([README](tools/README.md)) | development only |
| `reference/` | the .NET reference engine and the parity harness ([README](reference/README.md)) | reference only |
| `watch/` | the optional watch side: watch server, agent, VM scripts, deploy server ([README](watch/README.md)) | optional, not in a release |
| `docs/` | the docs above; `docs/history/`: the records | docs |
| `third_party/` | upstream EdiabasLib (git submodule), for the reference and the tests | not in a release |

For working in the repo (where a new file goes, the suites, the rules): [CLAUDE.md](CLAUDE.md)
and [docs/development.md](docs/development.md).

## License

[GPL-3.0](LICENSE) (GPL-3.0-only). It covers this repo's code and docs only, not BMW's software
or SGBD files. Versions up to 0.7.1, released from main, are under MIT, and those releases stay MIT. The
repo moved to GPL-3.0 because the .NET reference engine (`reference/engine/`) links
[EdiabasLib](https://github.com/uholeschak/ediabaslib), which is GPL-3.0.
[NOTICE.md](NOTICE.md) says what the Zig engine is ported from, and gives the licences of the Node
packages an installed bridge carries.
