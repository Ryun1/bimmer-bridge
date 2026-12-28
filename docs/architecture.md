# Architecture

How the pieces fit. The contracts are [api.md](api.md) (the engine's stdio lines) and
[tools.md](tools.md) (the MCP tools); this page is the overview. The diagrams are Mermaid, drawn by
GitHub; the text beside each one is the full account.

## Overview

```mermaid
flowchart LR
  subgraph Host["Mac (or Linux)"]
    Claude["Claude Code or<br/>the Claude desktop app"]
    MCP["MCP server<br/>server/ (Node)"]
    Zig["ediabasd<br/>ediabasd/ (Zig): SGBD interpreter"]
    KL["libkline<br/>kline/ (Zig module): cable layer + frame gate"]
    Rec["obdlogd<br/>OBD recorder (Node), optional"]
    BLE["obd-ble<br/>LE helper (Swift, macOS)"]
    Browser["a browser<br/>the recorder's live page, optional"]
    MacFiles[("audit.log, and the data folder:<br/>sessions/,<br/>preflight-cache.json, obd-logs/, …")]
    State[("state folder<br/>latch.json, audit.log, variants.json")]
    Ecu[("Ecu folder<br/>SGBD files, the owner's")]
    Claude -- "MCP over stdio<br/>MCP tools" --> MCP
    MCP -- "JSON lines over stdio<br/>one request at a time" --> Zig
    Zig --> KL
    MCP -- "JSON lines over<br/>a Unix socket" --> Rec
    Rec -- "stdin and stdout" --> BLE
    Browser -- "HTTP GET on 127.0.0.1" --> Rec
    MCP -. writes .-> MacFiles
    Rec -. writes .-> MacFiles
    Zig -. writes .-> State
    Zig -. reads .-> Ecu
  end
  Cable["K+DCAN cable<br/>FTDI FT232R over USB"]
  Reader["Bluetooth OBD reader<br/>ELM327"]
  Car["BMW<br/>diagnostic socket, ECUs"]
  KL --> Cable --> Car
  Rec -- "serial port (spp)" --> Reader
  BLE -- "Bluetooth LE (ble)" --> Reader
  Reader --> Car
```

The main chain: Claude, the MCP server, the engine `ediabasd`, the cable layer `libkline`, the
cable, the car. The MCP server starts `ediabasd serve` as its child process when the first request
needs it; there is no network and no token on this path. How each limit is enforced, layer by
layer: [safety.md](safety.md#the-layers).

The optional OBD reader is a second route to the car, from release 0.17.0, used only when
`obdReader` is set ([obd.md](obd.md)): the MCP server's `obd_*` tools ask the recorder `obdlogd`,
which talks to a Bluetooth ELM327 reader in the car's OBD socket, through the serial device of a
paired reader (`spp`) or through the LE helper `obd-ble` (`ble`, macOS only). It does not pass
the engine or libkline; it has its own line policy ([below](#where-the-policy-is-enforced);
[safety.md](safety.md#the-obd-reader-optional-obdreader)). While a recorder runs after a log's
start, a browser on the Mac can show the log as it records: the recorder's live page, on
`127.0.0.1`, which only shows ([obd.md](obd.md#the-live-page)).

The Windows VM and BMW Standard Tools are on neither route: the optional watch server reads the
VM ([below](#the-watch-server)).

## Components

| Component | Where it runs | What it is |
|---|---|---|
| MCP server (`server/`) | the Mac or the Linux machine (Linux has never been on a cable: the suites pass on Linux x86_64 in CI, and the Zig suites on Linux aarch64 in a Docker container at the desk), started by Claude Code or the desktop app over stdio | TypeScript, Node 20+. Registers the tools ([tools.md](tools.md)), holds the Mac-side checks (job policy, pre-flight, second check of what was sent), formats the answers, writes its own audit log. Built to `server/dist/index.js`; installed, started by `bimmer-bridge-mcp`. Its parts: [below](#inside-the-mcp-server) |
| engine (`ediabasd/`) | a child process of the MCP server | Zig 0.16. Reads SGBD files itself, interprets their jobs, applies the job policy and the description screen, and drives the cable through libkline. Answers JSON lines on stdin and stdout ([api.md](api.md#transport-ediabasd-stdio)); also a command line (`health`, `unlatch`, `job`, …) |
| cable layer (`kline/`) | linked into `ediabasd` as Zig modules, the device open in one of its own | `libkline`: finds and opens the FTDI cable, sets the line, and judges every frame with the frame gate before it is written. Also a command-line tool, `kline` ([kline/README.md](../kline/README.md)) |
| telegram rule (`gate/`, `policy/telegrams.json`) | built into libkline | which bytes may go to the car: read services, the default session, the adapter's own queries and reviewed exact telegrams ([api.md](api.md#telegram-rule)). Compiled in; changing it means rebuilding the engine |
| job policy (`policy/policy.json`) | the engine and the MCP server | default-deny list of what may run, by ECU and job name. Embedded in the engine at build time; read by the MCP server at start-up |
| OBD recorder `obdlogd` (`server/src/obdlogd.ts`, `server/src/obd/`) | a detached process on the Mac, started by the MCP server or the logger's command line when `obdReader` is set | the one program that opens the Bluetooth OBD reader: one-off reads and logs of a drive, over a Unix socket in the data folder. Outlasts Claude quitting while a log runs. Serves the live page of a log on `127.0.0.1` from its first log's start until it exits, unless `obdReader.dashboard` is `false` ([obd.md](obd.md#the-live-page)) |
| OBD logger command line `bimmer-bridge-obdlog` (`server/src/obdlog.ts`) | a terminal | the `obd_*` tools from a terminal; reads the same settings and talks to the same recorder |
| first-run setup `bimmer-bridge-setup` (`server/src/setup.ts`, `server/src/setup/`) | a terminal | writes the engine's config on a new install, checks the install with the server's own engine checks (`engineHealth.ts`), and prints how to register it ([install.md](install.md#first-run-setup)). Starts only `ediabasd health`; never opens the cable |
| LE helper `obd-ble` (`obd-ble/`) | macOS only, a child process of the recorder; installed in `libexec/bimmer-bridge/`, not on PATH | Swift. Relays bytes between its stdin and stdout and the reader's Bluetooth LE characteristics; a relay, not a gate |
| OBD line policy (`policy/obd.json`) | the recorder | default-deny list of the lines that may be written to the reader, judged on the exact line. Read at the recorder's start ([policy/README.md](../policy/README.md)) |
| reference engine (`reference/engine/`) | a checkout only, never installed | the .NET engine the Zig one was ported from, on EdiabasLib; the golden files in `policy/cases/golden/` hold its answers ([reference/engine/README.md](../reference/engine/README.md)) |
| skills (`skills/`) | Claude | guidance on running a session; they enforce nothing |
| watch server (`watch/server/`), agent (`watch/agent/`), VM scripts (`watch/vm-scripts/`), deploy server (`watch/deploy/serve.py`) | the Mac and the Windows VM, optional | watching mode only: screenshots, window lists and trace files of the VM. No EDIABAS path ([below](#the-watch-server)) |

### Inside the MCP server

Every file is in `server/src/`.

| Part | File | What it does |
|---|---|---|
| entry | `index.ts`, `deps.ts`, `versions.ts` | starts the server on stdio (stdout is the MCP channel); the system access it is given (keeping the Mac awake, stderr); the version in the server files on disk |
| wiring | `server.ts` | makes the engine, the stores and the checks from the settings, and registers the tools |
| tools | `toolDef.ts`, `tools/` (`health.ts`, `files.ts`, `car.ts`, `moduleRun.ts`, `drain.ts`, `stored.ts`, `carLog.ts`, `deps.ts`) | each `ediabas_*`, `bridge_*` and `car_log_*` tool as data with its handler. Its `reach` says how far it goes: `local` (this Mac's files), `engine` (SGBD files through the engine) or `car`. Its annotations (all `readOnlyHint` but the two that write the car log file), the health check, the one-call rule, the car-session line and what the handler is given follow from it. The `obd_*` tools are not made this way: `registerObdTools` (`obd/tools.ts`) registers them, with no `reach` and no one-call rule, as the recorder owns the reader and puts their calls in order |
| one call | `callPipeline.ts`, `callState.ts` | runs every tool call: refuses a second call of a car tool, cuts the answer to the text budget, writes the audit line; one cancel, one list of notices and one final error per call |
| sending | `carCall.ts`, `engineGuard.ts`, `engineHealth.ts` | the only way a tool sends a job: a `CarCall` admits it (job policy, then the engine's health, then the pre-flight) and sends only what it admitted, then keeps the car session and the stored read; after a final-class error it sends nothing more. `checkEngineHealth` is the health check |
| errors | `errors.ts` | the typed errors and their user-facing messages ([tools.md](tools.md#errors)) |
| settings | `config.ts`, `removed.ts` | reads `config.local.json` (or `bridge.json`, through `EDIABAS_LOCAL_CONFIG`) and the environment; refuses settings that ask for the VM or name a retired key |
| the engine | `backend.ts`, `apiTypes.ts`, `nativeClient.ts`, `enginePin.ts` | what the tools need from the engine, in api.md's shapes; starts `ediabasd serve`, one request at a time, 90 s per answer; checks a fresh engine's health before its first job line; kills and replaces an engine that does not answer; checks the checkout's engine against its pin |
| job policy | `policy.ts` | the Mac-side check of every `ediabas_*` call before anything leaves the Mac |
| pre-flight | `preflight.ts`, `telegramRule.ts`, `sgbdCode.ts`, `sgbdFile.ts` | before a job is sent, reads its code from the SGBD file (`describeFile` with `code`) and refuses one whose requests the frame gate would refuse (`job_would_latch`); keys each verdict to the SGBD file's SHA-256 |
| second check and latch | `sentCheck.ts`, `macLatch.ts` | judges each frame the engine reports having sent; latches the cable itself when what reached the car is unknown or refused |
| car session | `carSession.ts`, `keepAwake.ts` | counts from the first successful read from a module in the car (not the cable's own SGBDs) and ends after a gap without one; while a session is open the server holds `caffeinate -i` on macOS, `systemd-inhibit` on Linux, so idle sleep does not cut it |
| approvals watch | `approvalWatch.ts` | notices when the engine's `reviewedJobs` list changes while the server runs and says so at the top of the next answer |
| repeated and whole-car reads | `watch.ts`, `carLoop.ts`, `sweep.ts`, `sweepState.ts`, `census.ts`, `batteryGuard.ts` | `ediabas_watch` (one status job run again for a short while); the guarded send loop of `ediabas_sweep` and `ediabas_census` (groups of up to six modules, one `jobs` request each; the sweep's `census: true` reads `IDENT` in the same pass), with the sweep's state file and the census of expected modules; the low-voltage warning |
| drain read | `drainRead.ts`, `chargeAccounting.ts`, `wakeDating.ts` | `ediabas_drain_read`'s steps and their run; the engine-off discharge between two reads of the DME's charge counters; clock times for `KGM_60`'s wake-up rows |
| car log | `carLog.ts`, `carLogViews.ts` | the owner's dated events (`car_log_*`) in `car-log.json`, and the car log in the other views |
| stored reads | `sessionLog.ts`, `snapshotStore.ts`, `readings.ts`, `historyStore.ts`, `formatHistory.ts`, `formatBattery.ts` | appends each car read to its session's file (`snapshotStore.ts` reads the files of 0.17.0 and earlier); `readings.ts` alone says which reads are of one module (one SGBD is one module, but for two groups that one visit sent the same job to), which files are a session (one with a usable read), which sessions are one visit and which read is the earlier one, for the stored views and for the marks of what is new in a history job's view (`historyStore.ts` names those jobs) |
| stored-session views | `sessionDiff.ts`, `sessionReport.ts`, `sessionReportInputs.ts`, `visitReport.ts`, `visitReportHtml.ts`, `vinMask.ts`, `faultHistory.ts`, `trend.ts`, `moduleCheck.ts` | `ediabas_changes`, `ediabas_session_report`, `ediabas_visit_report`, `ediabas_fault_history`, `ediabas_trend` and `ediabas_module_check`: they read only the Mac's own files, and compare as `readings.ts` says |
| SGBD desk lookups | `faultText.ts`, `findJobs.ts`, `valueMeanings.ts` | `ediabas_fault_text`, `ediabas_find_jobs`; value meanings quoted from an SGBD's result descriptions |
| vehicle order | `vehicleOrder.ts`, `orderCapture.ts`, `faTrc.ts`, `mileage.ts` | the vehicle order (FA), from the car or a copied `fa.trc`; module odometers against the dash (`odometerOffsets`) |
| engine logs | `bridgeLogs.ts` | `bridge_logs_list` and `bridge_logs_read`: the engine's own files, read only |
| output | `format*.ts`, `faults.ts`, `faultStatus.ts`, `textBudget.ts` | fault tables (miles first) and a fault's state in the module's words, describe and battery views; one text budget on every result |
| audit | `audit.ts` | one line per tool call ([below](#logs-and-audit)) |
| OBD reader | `obd/` (`tools.ts`, `client.ts`, `protocol.ts`, `daemon.ts`, `lock.ts`, `readerOwner.ts`, `ops.ts`, `policy.ts`, `port.ts`, `blePort.ts`, `bleRules.ts`, `session.ts`, `logger.ts`, `scheduler.ts`, `sessionFile.ts`, `pids.ts`, `presets.ts`, `decode.ts`, `reply.ts`, `summary.ts`, `series.ts`, `export.ts`, `compare.ts`, `daySection.ts`, `visitLogs.ts`, `format.ts`, `cli.ts`, `dashboard.ts`, `dashboardPage.ts`, `dashboardMeta.ts`), `obdlogd.ts`, `obdlog.ts` | the `obd_*` tools, registered only when `obdReader` is set, and their client; the recorder (its socket, audit and logs; its lock; the one owner of the open reader, below; the one-off reads) and its socket protocol; the live page's listener, the page itself and its scales and thresholds; the line policy, judged again in each port's `write`; the serial and LE ports; the reader session, the log and its session file; the PID table and presets; a day's logs for the session and visit reports; the logger's command line |

**Who holds the OBD reader** is one value in the recorder (`obd/readerOwner.ts`), changed by one
function: `idle` (released), `opening` (for a one-off read or for a log), `ready` (open, no log),
`logging`, `closing`, and `shutdown`, which nothing leaves. A log start takes the reader over from
`ready` as it is, without a second open. A stop, a shutdown or a closed port acts in every state: an
open nobody wants any more goes to `closing` and is closed when it comes, and the next open waits
until its port is released, so there is never a second session on the reader. While a log runs, a one-off
read goes between two of its requests, and the log itself asks for a new link when its own is lost.

## The request path

One `ediabas_read_faults` call, from Claude to the car and back.

```mermaid
sequenceDiagram
  autonumber
  participant C as Claude
  participant M as MCP server
  participant E as ediabasd
  participant K as libkline
  participant Car as car
  C->>M: ediabas_read_faults NVE_65
  M->>M: argument shapes, job policy
  alt refused on the Mac
    M-->>C: [job_not_allowed], nothing sent
  end
  M->>E: health
  E-->>M: policy and gate hashes, latch, state folder, cable
  M->>M: checkEngineHealth (a refusal: nothing sent)
  M->>E: describeFile with code (once per job, cached)
  M->>M: pre-flight: would the gate refuse a request? ([job_would_latch])
  M->>E: jobs (FS_LESEN), 90 s
  E->>E: job policy, description screen, cable holders, latch
  loop each frame
    E->>K: send
    K->>K: frame gate (a refusal latches)
    K->>Car: the frame
    Car-->>K: answer
  end
  E-->>M: result, and "sent": the frames handed to the cable
  M->>M: second check of every sent frame (a refusal latches)
  M->>M: format, text budget, audit line, car session
  M-->>C: fault table, miles first
```

1. Claude calls a tool, for example `ediabas_read_faults` with `NVE_65`.
2. The MCP server checks the arguments and, for `ediabas_*` tools, the job policy
   (`server/src/policy.ts`). A refusal ends here.
3. It asks the engine for `health` and checks it (`checkEngineHealth` in `server/src/engineHealth.ts`):
   the engine's policy hash is the Mac's own, its frame gate is built from the Mac's
   `policy/telegrams.json`; for a tool that sends jobs also that no latch is held (the engine's or
   the Mac's own), that the engine's state folder comes from its config and can hold the latch,
   and that the engine keeps the record of what it sent. Any refusal sends nothing. The same check
   runs once more on a fresh engine process before its first job line (`onFreshChild` in
   `server/src/nativeClient.ts`), so an engine that was replaced since is checked too.
4. The pre-flight (`server/src/preflight.ts`) reads the job's code from the SGBD file with
   `describeFile` and `code: true`, once per `ECU:JOB` and engine (`preflight-cache.json` in the
   data folder), and refuses a job whose requests the frame gate would refuse:
   `job_would_latch`, nothing sent ([safety.md](safety.md#the-pre-flight-telegram-check)).
   Steps 2 to 4 are one call, `CarCall.admit` (`server/src/carCall.ts`); what it returns is the
   only thing the next step takes.
5. It sends the `job` or `jobs` line. Requests are sent one at a time; the server waits 90 s for
   the answer and then kills the engine. A request that runs a job is never sent twice.
6. In the engine, `ediabasd/src/service/` applies the policy again, the description and argument
   screens where needed, checks that no other process of this user has the cable open and that
   no latch is held, opens the cable (`ediabasd/src/service/device.zig`) and runs the job.
7. Every frame the job sends goes through libkline's frame gate (`kline/src/gate.zig`) before it
   is written. A refused frame is not sent, and the bridge refuses every later job until the
   owner clears the latch ([safety.md](safety.md#the-latch)).
8. The answer carries `sent`, what the request handed to the cable. The Mac's second check
   (`server/src/sentCheck.ts`) judges each frame with its own copy of the telegram rule; a
   refusal, or a record it cannot read, latches the bridge (`server/src/macLatch.ts`).
9. The MCP server formats the result (fault tables, miles first), cuts it to the text budget,
   notes the car session, stores the read when a module of the car answered it in full with `OKAY`
   (`server/src/sessionLog.ts`), and writes its audit line.

Tools that read SGBD files (`ediabas_list_ecus`, `ediabas_describe`, `ediabas_fault_text`,
`ediabas_find_jobs`) take steps 1 to 3 and answer through the engine from the Ecu folder, without
opening the cable. The tools that read only the server's own stored sessions (`ediabas_changes`,
`ediabas_session_report`, `ediabas_visit_report`, `ediabas_fault_history`, `ediabas_trend`,
`ediabas_module_check`) take
step 1 only: they never ask the engine.

## Where the policy is enforced

| Step | MCP server (`server/src/policy.ts`) | Engine (`ediabasd/src/policy.zig`, `ediabasd/src/screen.zig`) |
|---|---|---|
| Loading | at start-up from `policy/policy.json`; invalid file: every `ediabas_*` tool refuses with `policy_unavailable` | embedded at build time; invalid: every job refused |
| Name rules | every tool that sends a job, before the request, and shape only for `ediabas_describe`: the list is in [tools.md "Rules the server enforces"](tools.md#rules-the-server-enforces). In a call that asks for several jobs, the whole call is refused if one is | every job, the `_` info jobs included; for a group file, also the variant it resolves to |
| Description screen | no | yes, for jobs allowed only by the `STATUS_` pattern; `reviewedJobs` in the engine's config skips it |
| Telegram rule | the pre-flight before a job, and the second check of what was sent | the frame gate, before each frame is written |

The parsers run the same test cases (`policy/cases/policy-cases.json`, `policy/cases/policy-parse-cases.json`),
so they cannot drift apart, and the Mac refuses every call that asks the engine when the
engine's policy hash is not its own (`policy_mismatch`). Plain-words rules:
[safety.md](safety.md#the-job-policy-in-plain-words).

The OBD reader's lines are judged by the recorder alone, against `policy/obd.json`: each line is
built from range-checked numbers and judged before anything is sent (`buildRequest`,
`server/src/obd/policy.ts`), and judged again in the port's `write`, the last step before a byte
leaves the process (`judgeLine`). A refused line is `obd_line_refused`; nothing is written. The
case file `policy/cases/obd-cases.json` holds both. The engine, the frame gate and the latch play
no part ([safety.md](safety.md#the-obd-reader-optional-obdreader)).

## Logs and audit

| File | Written by | Holds |
|---|---|---|
| the MCP server's audit log: `~/Library/Logs/ediabas-bridge/audit.log` on macOS, `$XDG_STATE_HOME/ediabas-bridge/audit.log` (else `~/.local/state/ediabas-bridge/`) on Linux (`EDIABAS_AUDIT_LOG`) | `server/src/audit.ts`; the OBD recorder too (`obdlogd:<op>` lines, `server/src/obd/daemon.ts`) | one tab-separated line per tool call ([below](#the-mcp-servers-audit-line)); the recorder adds one line per one-off operation, per log start, stop and end, per refusal, and per start, or failed start, of its live page's listener (with its port when it has one) |
| the engine's audit log, `audit.log` in its state folder | `ediabasd/src/audit.zig` | one tab-separated line per request: time, origin (`zig-stdio` or `zig-cli`), method, status, error code, duration, ECU, job, rule. Every byte outside printable ASCII becomes `_` |
| `latch.json` in the engine's state folder | the engine (`ediabasd/src/latch.zig`) or the MCP server (`server/src/macLatch.ts`) | the refusal that stops every job, until `ediabasd unlatch` ([safety.md](safety.md#the-latch); its fields: [api.md](api.md#the-latch)) |
| `variants.json` in the engine's state folder | `ediabasd/src/variants.zig` | the variant each group file last resolved to at the car |
| `traceDir`, `recordDir` (engine config, optional) | the engine | one job's interface trace (`ifh.trc`); recordings of the cable's bytes. Both hold the VIN |
| the data folder: `~/Library/Application Support/ediabas-bridge/` on macOS, `$XDG_DATA_HOME/ediabas-bridge/` (else `~/.local/share/ediabas-bridge/`) on Linux (`EDIABAS_DATA_DIR`) | the MCP server; the OBD recorder for `obd-logs/` and `obd/` | the files [below](#the-data-folder) |
| stderr (in the desktop app: `~/Library/Logs/Claude/mcp-server-bimmer-bridge.log`) | the MCP server and the engine | start-up, warnings, the engine's own messages |

`bridge_logs_list` and `bridge_logs_read` read the engine's audit log, traces and recordings.

### The MCP server's audit line

One tab-separated line per tool call: time, tool, outcome (`ok` or the error code; for a call
that answered but whose run ended part-way in a final-class error (`FINAL_CODES` in
`server/src/carLoop.ts`: a later request of `ediabas_read_faults` refused by the frame gate, a
watch or sweep stopped by one), the first such code), duration. Then, named:

- `ecu=`, `job=` and, for a policy refusal, `rule=`;
- for a car tool whose requests the Mac's second check judged, `frames=` (how many frames the
  engine listed as `sent`, over every record of the call, a refused one included; `frames=?`
  alone when a record, or a frame in it, could not be read, or no record came), with at least
  one such frame `framesSha=` (the first 12 hex digits of SHA-256 over those frames in order,
  each its 2-byte big-endian length then its bytes: no frame bytes, VIN or value from the car),
  and `framesFailed=` when records list frames as `failed` or `cancelled` (not sent);
- `approvals_changed=1` when the approvals watch flagged a change.

The four leading fields are positional, the rest named, so a line from before a field was added
still reads.

### The data folder

What the MCP server and the OBD recorder write there (the tools that use each: [tools.md](tools.md)):

| File | Written by | Holds |
|---|---|---|
| `sessions/` | `sessionLog.ts` | every car read, one `.jsonl` file per car session, only ever added to; the `.json` files of 0.17.0 and earlier, read and never written ([tools.md](tools.md#the-session-log)) |
| `preflight-cache.json` | `preflight.ts` | the pre-flight's verdicts ([safety.md](safety.md#the-pre-flight-telegram-check)) |
| `car-log.json` | `carLog.ts` (`car_log_add`, `car_log_remove`) | the owner's dated events: a fuse out or in, locked, a drive |
| `sweep.json`, `census/` | `sweepState.ts`, `census.ts` | the sweep's state; the census records |
| `vehicle-order.json` | `vehicleOrder.ts` | the vehicle order read from the car |
| `captures/` | `sessionReport.ts`, `trend.ts`, `visitReport.ts`, `obd/tools.ts` | saved reports (`save: true`), the visit reports and the OBD logs the CLI exports as CSV; `capturesDir` moves it |
| `obd-logs/` | the recorder (`server/src/obd/sessionFile.ts`) | one session file per OBD log, `<session>.jsonl` |
| `obd/` | the recorder (`server/src/obd/daemon.ts`) | `obdlogd.lock`, `obdlogd.sock` and the recorder's own log, `obdlogd.log` |

`last-reads.json` is left over from 0.17.0 and earlier: nothing reads or writes it.

Two hand-kept files sit there too, read and never written: `trend-seed.json` (`ediabas_trend`)
and `fault-history-seed.json` (`ediabas_fault_history`).

## Trust boundaries

- **The engine is a child process.** It has no listener: nothing on the network reaches it, and
  there is no token. It reads its config, the Ecu folder and its state folder, and opens the one
  cable.
- **The cable.** libkline opens only an FTDI FT232R (`0403:6001`); anything else is
  `cable_unsupported`. It takes an exclusive lock, and before a request opens the cable the
  engine asks which of this user's other processes have it open; one that does, or a lookup that
  fails, refuses the job (`cable_in_use`).
- **The latch file** is the user's own: any process of the same user can remove it. The bridge
  does not stop that; what it guarantees is that it never removes a latch itself
  ([safety.md](safety.md#the-latch)).
- **The settings.** The engine's config and the MCP server's settings file are the owner's; the
  MCP server refuses to send jobs when the engine's state folder does not come from its config.
- **The OBD recorder** takes requests only on a Unix socket in the data folder (mode 0600, in a
  folder made 0700), and holds a lock there so only one recorder runs. Its live page is its one
  other listener: a TCP port of `127.0.0.1`, from its first log's start until it exits, that
  answers `GET` only and has no controls; any program of any user of the Mac can read it while it
  is up, and `obdReader.dashboard: false` turns it off
  ([safety.md](safety.md#the-obd-reader-optional-obdreader), row 6). Its clients (the MCP server and
  `bimmer-bridge-obdlog`) never send a line for the reader: they send PID keys, and the recorder
  builds and judges each line. The reader itself is reached by Bluetooth, and any other process of
  the user can open it too ([safety.md](safety.md#the-obd-reader-optional-obdreader)).
- **The LE helper** has no listener: its stdin and stdout are the byte link to the recorder. It
  connects only to a device whose advertised name contains `obdReader.name`, and judges no line
  beyond its form.

## The watch server

`bimmer-vm-watch` (`watch/server/`) is a second, optional MCP server for watching mode: Claude reads a
screenshot of INPA in the Windows VM while the owner presses the keys, and reads the VM's trace
files. It asks the agent in the VM (`watch/agent/`) for six read-only paths over HTTP
([watch/agent/api.md](../watch/agent/api.md)) and nothing else; its boundary is held by
`watch/server/test/boundary.test.ts`. The agent has no EDIABAS path: it never loads `api32.dll` and
never uses the cable. Neither shares a file or a process with the bridge.

It finds the VM by its MAC (`EDIABAS_VM_MAC`, `vmMac`, or UTM's config for the VM named by
`vmName`, default `Windows`), then the newest DHCP lease for that MAC in `/var/db/dhcpd_leases`
that is on UTM's network (a `bridge1NN` interface; a newer lease off that network is skipped).
`watch/deploy/serve.py` reads the leases the same way but takes the newest lease even when it is off
UTM's network, and then refuses to start (pass `--client`). The token goes to that address only
after it proves it holds the token with `GET /hello` (an HMAC of a fresh nonce). Setup:
[watch/server/README.md](../watch/server/README.md) and [watch/agent/README.md](../watch/agent/README.md).
