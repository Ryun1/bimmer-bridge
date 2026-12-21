# bimmer-bridge MCP server (`server/`)

Local stdio MCP server for Claude Code and the Claude desktop app. It starts the engine,
`ediabasd` (`../ediabasd/`), as its child process and talks to it in JSON lines over stdio
([docs/api.md](../docs/api.md)); the engine reads the SGBD files and drives the K+DCAN cable on
this machine. Everything it offers is read-only: it has no way to clear faults, code or flash
anything. An installed bridge runs it through the launcher `bimmer-bridge-mcp`; a checkout runs
`dist/index.js`. From release 0.17.0 it also offers the `obd_*` tools of a Bluetooth OBD reader,
through its own recorder (below). The five `vm_*` tools are not here: they are the separate watch
server's, [`watch/server/`](../watch/server/README.md).

## Tools

The tools are all read-only (`readOnlyHint: true`) except `car_log_add` and `car_log_remove`,
which write the Mac's car log file and send nothing; the tools that send jobs to the car, the five
`obd_*` tools that talk to the reader, and those two are not marked idempotent. The `obd_*` tools
are there only when the settings file has `obdReader`. The contract, with every tool, argument and
error code and how many tools there are, is [docs/tools.md](../docs/tools.md).

| Tool | What it does |
|---|---|
| `bridge_health` | this server's version, the engine's (`ediabasd health`), the engine pin, the Ecu folder, the cable's state, the frame gate's list and the job policy on both sides, the approved jobs, and a `WARNING` line for anything that stops a read (a latch, another holder of the cable, a mismatch) |
| `bridge_logs_list` / `bridge_logs_read` | the engine's own files (its audit log, variants and latch; job traces; cable recordings) in the folders its `health` reports; read a tail or a range, optionally grep (a plain substring). Traces and recordings start with a note that they hold the VIN |
| `ediabas_list_ecus`, `ediabas_describe` | SGBD (`prg`) and group (`grp`) names; an SGBD's jobs with whether each is runnable, or one job's description, hash, arguments, results and what it sends |
| `ediabas_vehicle_status` | ignition, battery and cable voltage readings, and voltages from `voltageSources` in the settings when configured |
| `ediabas_job`, `ediabas_jobs` | one allowed job, or 1–20 in one request, result sets as text (or the engine's JSON with `raw: true`); `timeoutSeconds` 1–60 |
| `ediabas_read_faults`, `ediabas_watch`, `ediabas_sweep`, `ediabas_census` | fault memory of 1–20 ECUs; one status job watched for changes; `FS_LESEN` or `IDENT` of every expected module, one module at a time, over several calls |
| `ediabas_drain_read` | the daily battery-drain read (the `KGM_60` history blocks and `N62_TUE` battery jobs, `N62_TUE`'s fault memory and up to 5 more modules', `KGM_60`'s fault and info memory, with details) in up to three steps over several calls, skipping what the car session already holds; when complete, the comparison with the previous read |
| `ediabas_fault_text`, `ediabas_find_jobs`, `ediabas_changes`, `ediabas_session_report`, `ediabas_fault_history`, `ediabas_module_check`, `ediabas_trend` | read SGBD files or the stored sessions only; nothing is sent to the car |
| `car_log_add`, `car_log_list`, `car_log_remove` | the owner's dated car log (`<dataDir>/car-log.json`): fuses out and in, locked, drives; listed with the bridge's own sessions and the fuses out now. A file on the Mac only; nothing is sent to the car |
| `obd_health`, `obd_read`, `obd_read_dtcs`, `obd_log_start`, `obd_log_stop`, `obd_log_status`, `obd_log_list`, `obd_log_read`, `obd_log_compare` | only with `obdReader` set: the Bluetooth OBD reader's health, PIDs read once, the MIL with stored and pending codes and the freeze frame, and a drive log (start, stop, status, list, read, compare two logs); through the recorder, nothing is sent to the K+DCAN cable |

**The OBD reader.** The `obd_*` tools reach the reader (over the Mac's serial device for it, or
over Bluetooth LE through the `obd-ble` helper) through the recorder `obdlogd`
(`src/obdlogd.ts`, `src/obd/`), one per user, which the tools start detached when a command needs
the reader, so a log outlives Claude; it exits after five minutes with no log and no client. Every
line written to the reader is judged first by the read-only line policy `policy/obd.json`
(`src/obd/policy.ts`, loaded from the repo root, or `libexec/bimmer-bridge/policy/` in an install);
a refused line is `obd_line_refused`, never retried. `bimmer-bridge-obdlog` (`dist/obdlog.js`) runs
the same tools from a terminal. How it works:
[docs/tools.md](../docs/tools.md) and [obd-ble/README.md](../obd-ble/README.md).

**Job policy.** `src/policy.ts` loads `policy/policy.json` from the repo root (two levels above
`src/` and `dist/`; in an install, `libexec/bimmer-bridge/policy/`) once at start-up and evaluates it as
[docs/api.md "Job policy"](../docs/api.md#job-policy) says. Every job a tool would send is checked
before the request leaves this server, so a refused job never reaches the engine; the engine
checks it again. If the file is missing or invalid, every `ediabas_*` tool refuses with
`policy_unavailable` (fail closed); restore the file and restart Claude. `test/policy.test.ts` runs
every case in `policy/cases/policy-cases.json` and `policy/cases/policy-parse-cases.json`, as the engine's
tests do.

**Before and after a job.** The pre-flight (`src/preflight.ts`) reads a job's code from its SGBD
file and refuses one that would send a request the frame gate refuses (`job_would_latch`). After a
job, `src/sentCheck.ts` checks every frame the engine says it sent against this server's copy of
the telegram rule, and `src/macLatch.ts` writes the latch when the engine cannot. How each rule is
enforced: [docs/safety.md](../docs/safety.md).

**Errors and length.** Every error result starts with its code in brackets, e.g.
`[cable_in_use] …`. No result is longer than 60 000 characters; a longer one is cut at a line
end with a line saying how to narrow the call. [docs/tools.md](../docs/tools.md#errors) lists the
codes.

**Timeouts.** Requests to the engine are sent one at a time, in the order they were made. This
server waits 90 s for one answer (the longest job, 60 s, plus the engine's break and end grace and
a margin), then ends the engine process; a request that runs a job is then `ediabas_request_lost`
and is never sent a second time. A call that waits more than 120 s behind another one is not sent
(`ediabas_busy`), and a second call of the same car tool while one runs is refused the same way.

## Build and test

Node 20+ to run it; Node 24+ to build and test.

```sh
npm ci
npm run typecheck
npm test
npm run build        # -> dist/index.js, dist/obdlogd.js and dist/obdlog.js (executable, #!/usr/bin/env node)
```

stdout is the MCP channel. All logging goes to stderr. `npm test` runs against a stub engine
(`test/stubEngine.ts`); no test opens a cable.

## Environment (all optional)

| Variable | Default | Meaning |
|---|---|---|
| `EDIABAS_LOCAL_CONFIG` | a checkout's `config.local.json` at the repo root; the launcher sets `bridge.json` | the settings file to read; must be absolute (a relative one is `config_error`, no file read and no engine started) |
| `EDIABASD_PATH` | the launcher's `ediabasd`, or this checkout's `ediabasd/zig-out/bin/ediabasd` (built by `scripts/update-mac.sh`) | the `ediabasd` to start, over `ediabasdPath` in the settings. Must be absolute or start with `~/` |
| `EDIABAS_AUDIT_LOG` | `~/Library/Logs/ediabas-bridge/audit.log` on a Mac, `$XDG_STATE_HOME/ediabas-bridge/audit.log` (else `~/.local/state/…`) on Linux | this server's audit log |
| `EDIABAS_DATA_DIR` | `~/Library/Application Support/ediabas-bridge/` on a Mac, `$XDG_DATA_HOME/ediabas-bridge/` (else `~/.local/share/…`) on Linux | session snapshots, sweep and census state, captures, the pre-flight cache, the stored vehicle order |
| `EDIABAS_HISTORY_FILE` | `last-reads.json` in the data directory | the last car read of each history job, for "new since the last car session" ([tools.md](../docs/tools.md#output)) |
| `OBD_BLE_PATH` | this checkout's `obd-ble/out/obd-ble`; the launchers set `<prefix>/libexec/bimmer-bridge/obd-ble` on macOS | the `obd-ble` helper a `ble` reader is reached through. Must be absolute or start with `~/`: a relative one is a warning, and the default is used |

`EDIABAS_BACKEND=vm` and `EDIABAS_AGENT_URL` (without `"backend": "native"`) are refused with
`config_error` and start no engine: the bridge has no VM backend
([install.md](../docs/install.md#if-you-used-the-vm-backend)).

**The settings file.** In a checkout, `config.local.json` at the repo root (git-ignored; copy
`config.local.example.json`); in an install, `bridge.json` in the engine's config folder. It is
read once at start-up (restart Claude after changing it); keys starting with `_` are comments. An
environment variable wins over the file, and the file wins over the defaults. A file that is not
valid JSON, an unknown key or a bad value is a warning on stderr and is ignored; the server still
starts. Every key: [install.md](../docs/install.md#the-bridges-settings). Keys an older file may
still hold, retired with the .NET engine, are a warning each and are ignored
([tools.md](../docs/tools.md), "Retired settings"). The engine's paths (`ediabasdPath` /
`EDIABASD_PATH`, `ediabasdConfig`) must be absolute or start with `~/`: a relative one starts no
engine, and `bridge_health` and every `ediabas_*` tool answer `config_error` until it is fixed. The
engine is always started with `--config`: `ediabasdConfig`, else the engine's default
(`$XDG_CONFIG_HOME/bimmer-bridge/config.json` when that variable is absolute, else
`~/.config/bimmer-bridge/config.json`). That config must set `stateDir` (an absolute folder for the
latch): a tool that sends jobs refuses with `config_error` while the engine's state folder comes
from its environment.

**The engine pin.** `scripts/update-mac.sh` pins the Zig engine it builds,
`ediabasd/zig-out/bin/ediabasd`, in `engine-pin.json` at the repo root (git-ignored: its real path,
SHA-256 and commit). Before each start of an engine, restarts included, the server resolves the
binary's real path and checks it (`src/enginePin.ts`): a pinned binary that hashes differently, or
the checkout's build with no pin for it, starts nothing, and `bridge_health` and every `ediabas_*`
tool answer `engine_unavailable` saying to run `scripts/update-mac.sh` and restart Claude. So any other
`zig build` in `ediabasd/` makes the bridge refuse until `scripts/update-mac.sh` runs again. Any other
engine path (an installed bridge's, the .NET reference, a replay or rehearsal build) is not pinned
and runs; `bridge_health` says which (`Engine pin: matches (…)` or `Engine pin: not pinned (…)`).
There is no config key for it.

## Audit log

One tab-separated line per tool call: UTC time, tool, outcome (`ok` or the error code), duration
in ms. `ediabas_*` calls add `ecu=…` and `job=…` (refused ones too), `rule=…` for a policy
refusal, and for a call that sent jobs `frames=` (how many frames the engine listed as sent, `?`
when not known), `framesSha=` (a hash of them) and `framesFailed=`. A write failure is reported on
stderr and does not fail the call.

## Registering with Claude

Use absolute paths, and a stable Node path (not an nvm version directory) so a Node upgrade
does not break it. The full steps, an installed bridge's included, are in
[docs/install.md](../docs/install.md#register-the-mcp-server).

- Claude Code: `claude mcp add --scope user bimmer-bridge -- <node> <repo>/server/dist/index.js`
- Claude desktop app: add to `mcpServers` in
  `~/Library/Application Support/Claude/claude_desktop_config.json`:

  ```json
  "bimmer-bridge": { "command": "<node>", "args": ["<repo>/server/dist/index.js"] }
  ```
