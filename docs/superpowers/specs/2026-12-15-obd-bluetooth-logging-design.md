# Bluetooth OBD logging (#38, rescoped) — design

Date: 2026-12-15. Tracking issue: #38. Builds on the desk spikes
`docs/spikes/2026-12-05-obd-reader-and-transport.md` (#39–#41, "the transport spike") and
`docs/spikes/2026-12-05-obd-logging-location-dashboard.md` (#42, #44, #45, "the logging spike"),
and on the reader research in `~/projects/research/reports/Veepeak OBDCheck BLE plus.md`.

## 1. Intent

The owner wants to log basic engine data from the 2005 E61 550i **while driving**, over a
Bluetooth reader that stays in the OBD port, with the Mac in the car and Claude connected through
the bridge's MCP server, so that Claude can **file and interpret** each drive afterwards.

Bluetooth is preferred to the K+DCAN cable for this because the cable runs across the footwell
and is in the way when driving. The split is deliberate:

- **Parked, cable:** all BMW-specific work (fault memory in every module, `STATUS_` jobs,
  sweeps, census) stays on the existing `ediabas_*` path. Unchanged by this design.
- **Driving, Bluetooth:** generic OBD-II (SAE J1979) from the DME only, logged over time.

The reader is known now: **Veepeak OBDCheck BLE+** (FCC ID 2ATKM-V08V22), ELM327 v2.2-compatible
firmware on an unidentified chip, **dual-mode Bluetooth: Classic SPP (PIN 1234) and BLE**
(GATT `FFF0`, notify `FFF1`, write `FFF2`), ≤35 mA running, ≤15 mA standby, no power switch.
It is a stock ELM-type reader: it cannot carry BMW-FAST, so it never replaces the cable.

## 2. Goals, non-goals, anti-goals

**Goals (v1)**

1. A background recorder on the Mac that logs a chosen set of engine PIDs from the reader to a
   file for the length of a drive, and survives Claude Desktop quitting, restarting or a new chat.
2. MCP tools to check the reader, take one-off readings, read engine fault codes, start/stop/
   inspect a log, and get a compact summary of a finished drive for Claude to interpret.
3. A command-line client that does the same without Claude (start a log before setting off even
   if Claude is not open).
4. Read-only, enforced in code on the exact line written to the reader, as on the cable path.
5. The drive summaries are shaped so Claude can file them in the owner's E61 project (via the
   `e61-project-logging` skill) and compare drives over time.

**Non-goals (v1; later issues)**

- Live dashboard page (#45) and GPS / location overlay (#44): deferred by the owner. The file
  format must not prevent them (wall-clock + monotonic time per sample, as the logging spike
  designed).
- BMW-specific data over Bluetooth (#43): closed as "use the cable"; the Veepeak cannot do it.
- BLE transport: only if SPP fails on macOS (§5.1).
- Windows/Linux. Mac only.
- Clearing codes (service 04) or anything else that writes to the car.

**Anti-goals (failure even if it "works")**

- Anything that can send a non-allowlisted line to the reader, from any client.
- The reader and the K+DCAN cable driving pin 7 at the same time. The E61 has one OBD socket,
  so this cannot happen without a splitter; no code enforces it (§9, my call).
- A log that silently stops mid-drive (Desktop quit, Bluetooth drop) with no gap recorded.
- The recorder or reader draining the battery when the car is parked.
- Tool results so large they flood Claude's context.

## 3. Constraints

- Mac-side, in `mac-mcp/` (TypeScript, Node ≥20). Runtime dependencies stay
  `@modelcontextprotocol/sdk` and `zod`: no `serialport`, no `noble`. SPP is driven with plain
  `fs` + `tty` raw mode (proved against a pty in the transport spike).
- Claude Desktop runs **two copies** of the MCP server and kills them on quit; Claude Code adds
  more (logging spike §1). So the reader cannot be owned by the MCP server process.
- Generic OBD on this car is K-line at 10.4 kbaud, **one PID per request**: about 4–6 requests/s
  in total (model; measured in the first at-car step). About 1 Hz per fast PID in a preset.
- The DME's exact protocol (ISO 14230-4 KWP fast init vs ISO 9141-2), supported PIDs and the
  reader's real timings are unknown until the at-car step (§8).
- Lid closed on battery = the Mac sleeps; the link drops. Recorded as a gap, not prevented.
- Policy files follow the job-policy rule: a change to the list without a matching case change
  is a bug.

## 4. Approaches considered

| | Approach | Trade-off | Verdict |
|---|---|---|---|
| **A** | **`obdlogd` background recorder**, started on demand as a detached process; MCP tools and a CLI talk to it over a Unix socket | One more process and a small socket protocol; survives Desktop quit / new chats; exactly one owner of the reader | **Chosen by the owner** |
| B | Record inside the MCP server process | Least code, but two Desktop copies fight over the reader, status lands in the wrong copy, and quitting Desktop kills the log mid-drive | Rejected (logging spike §1) |
| C | OBD Fusion on the iPhone records; a bridge tool imports its CSV | Almost nothing to build, phone already works; but no Mac/Claude link during the drive and a manual export per drive | Rejected: not the Bluetooth-to-Mac setup wanted; possible stopgap |

Within A, a LaunchAgent (`launchd`, `KeepAlive`) instead of an on-demand detached child was also
considered; start detached, move to a LaunchAgent only if crashes show up (logging spike §1, C).

## 5. Design

### 5.1 Transport: Classic SPP first

- The owner pairs the Veepeak in System Settings (PIN 1234). macOS 26 creates
  `/dev/cu.<name>` for a paired Classic device with a serial port (seen for `/dev/cu.Puffin`).
- `SppPort`: `open(path, O_RDWR|O_NOCTTY|O_NONBLOCK)`, `tty.ReadStream` in raw mode, `writeSync`,
  open timeout (opening a paired-but-absent device can block while macOS pages it). An exclusive
  open plus an `flock` on a lock file, like `kline/src/port.zig`.
- A `Port` interface (`write`, `onData`, `close`) with `SppPort` and a scripted `FakeElm` for
  tests (the spike prototype's shape).
- **Fallback, only if SPP does not work** (no `/dev/cu.*`, or unreliable): a small Swift
  CoreBluetooth helper relaying stdin/stdout to `FFF2`/`FFF1`, spawned by `obdlogd`. Bluetooth
  permission would then attach to the responsible process; that question is answered only if
  this branch is taken. Not part of v1 unless the at-car step forces it.

### 5.2 The gate (read-only)

- Move `docs/spikes/obd-policy-draft/obd.json` and `obd-cases.json` to `policy/obd.json` and
  `policy/obd-cases.json`, with a row in `policy/README.md`.
- `judgeLine(policy, line)` runs on the exact bytes **inside `SppPort.write`**, the last thing
  before the write, default deny. Allowed: the listed `AT` commands, `ATST` in range, `STI`/
  `STDI`/`STSLCS`, service `01` and `02` (any PID, optional count digit), `03`, `07`, `09`
  `00`–`0B`. Refused with a reason: `04`, `05`, `06`, `08`, `0A`, any other service, headers
  (`ATSH`…), `ATWM`/`ATSW`, `ATMA`, `ATPP`, `ATSD`, empty/malformed lines.
- Tools and the CLI never pass text: they pass numbers; `buildRequest` makes the line and runs
  the same gate (spike §5).
- A refusal is an error with a bracketed code, as elsewhere: `[obd_line_refused]`. Never retried.
- **Mode 06 note:** the draft refuses service 06 (on-board test results). It is read-only in
  J1979 but returns raw, maker-specific test IDs; leave it refused in v1, reconsider with the
  misfire question once the at-car step shows what the DME answers.

### 5.3 `obdlogd`

The logging spike's option B, unchanged in substance:

- New entry point `mac-mcp/dist/obdlogd.js`. Socket
  `<dataDir>/obd/obdlogd.sock` (mode 0600), lock `<dataDir>/obd/obdlogd.lock` (`flock`, one
  daemon per user). `dataDir` is the existing `config.dataDir`.
- Started by any client that finds no daemon: `spawn(process.execPath, [obdlogd.js],
  {detached: true, stdio: "ignore"}).unref()`. Exits after 5 minutes with no recording and no
  client.
- Owns: the `Port`, the gate, one request queue (logger and one-shot requests share it; a
  one-shot slots in between two logger requests), the scheduler, the file writer, the battery
  guard, and `caffeinate -i -w <own pid>` while recording.
- Socket protocol: newline-delimited JSON request/response, versioned
  (`{"v":1,"op":"status"}`). Ops: `health`, `read`, `dtcs`, `vehicleInfo`, `logStart`,
  `logStop`, `logStatus`. Clients never get raw port access.
- On a Bluetooth drop: write a `gap` line, reconnect with 1/2/4/8 s backoff (capped), resume.
  A wall-clock jump against the monotonic clock is recorded as `reason: "mac slept"`.
- Audit: one `audit.log` line per start, stop, one-shot call and refusal (not per logger
  request; the session file is the per-request record).

### 5.4 Session files

As the logging spike §2: JSONL at `<dataDir>/obd-logs/<YYYY-MM-DDTHHMM>-<label>.jsonl`, lines
`header` / sample / `gap` / `error` / `end`. Each sample has `t` (wall clock, mid-request),
`m` (monotonic ms since start), `pid`, `v` (decoded, in the header's unit), `lat` (round trip).
`ATRV` every 10 s as a sample. The header carries reader `ATI`, protocol (`ATDPN`), preset and
PID table, and the VIN if service 09 answers. About 1.5 MiB/hour. No location in this file.

### 5.5 Presets

From the logging spike §3 (weights decide how often each PID is polled):

| Preset | PIDs |
|---|---|
| `drive` (default) | RPM, speed, load, throttle, MAF, timing, coolant, IAT |
| `warmup` | RPM, coolant, IAT, STFT/LTFT both banks |
| `trims` | STFT/LTFT both banks, upstream O2 both banks, MAF, load |

Plus a custom PID list (by name or hex, at most 12). After the at-car step, presets drop PIDs the
DME does not support and switch O2 PIDs to the wideband form if that is what it reports.

### 5.6 MCP tools (all on the existing server, all clients of `obdlogd`)

| Tool | Does |
|---|---|
| `obd_health` | Reader path, `ATI`, protocol, port voltage (+ warning), who answers `0100`, supported PIDs by name, whether a log is running. **Always ends with the reminder:** unplug the reader when the car is parked (≤15 mA standby) |
| `obd_read` | One-off values for 1–12 PIDs (by name or hex), one line each, `NO DATA` per PID |
| `obd_read_dtcs` | Stored (03) and pending (07) P-codes (**codes only, no text**: owner's decision 2026-12-15; Claude explains them), MIL status (0101), freeze frame (02) decoded |
| `obd_log_start` | Preset or PID list, optional label and max duration; returns the session name and expected rate per PID |
| `obd_log_status` | Running or not, elapsed time, samples, real rate per PID, gaps, last values |
| `obd_log_stop` | Stops and returns the summary (below) |
| `obd_log_list` | Recorded sessions: name, label, start, length, preset, size |
| `obd_log_read` | Summary of any session; optional time window and bucket size for a closer look |

`obd_vehicle_info` (VIN/calibration IDs) folds into `obd_health` when service 09 answers.

**The summary** (logging spike §4, ≈4 kB for 10 minutes, within the text budget): a header line
(label, preset, start, length, samples, rate, gaps, `NO DATA`s); a per-PID table (n, rate, min,
mean, max, last); events in time order (thresholds crossed, sudden steps, gaps); min/mean/max per
time bucket. This is what Claude interprets and files. Thresholds for events start as fixed
defaults (e.g. coolant > 110 °C, |STFT| > 15 %, |LTFT| > 10 %, voltage < `battery.warnBelowVolts`
with the engine running) and can be set in config later.

Error codes, bracketed as on the cable path: `[obd_reader_unavailable]` (no device / not paired /
out of range), `[obd_bus_init_failed]`, `[obd_line_refused]`, `[obd_busy]`, `[obd_no_daemon]`.

### 5.7 CLI

`node dist/obdlog.js health | read <pids> | dtcs | start [--preset] [--label] | status | stop |
list | summary <session>`, same socket. For the installed bridge, a launcher alongside the
existing one.

### 5.8 Config

`config.local.json` / `bridge.json`:

```json
"obdReader": { "kind": "spp", "path": "/dev/cu.VEEPEAK", "protocol": "5" }
```

`protocol` optional (skips the search once known). `battery.warnBelowVolts` is reused.

### 5.9 Battery and safety rules in the daemon

- `ATRV` at the start of every op and every 10 s while logging. Below `battery.warnBelowVolts`
  with RPM 0 for 2 minutes: write an `end` line (`reason: "engine off, low voltage"`) and stop.
- Engine off (RPM 0) for 10 minutes while logging: stop with `reason: "engine off"`, so a
  forgotten log does not keep the reader and DME awake.
- The daemon never sends anything when it has no client and no log.

### 5.10 Filing and interpreting

The bridge's job ends at the summary. Filing into the owner's E61 project and comparing drives is
Claude's, through the `e61-project-logging` and `bmw-e61` skills. The `bimmer-bridge` skill gets a
short section: which `obd_*` tools exist, that they are generic engine data only, the
cable/reader rule, and to call `obd_log_stop` / `obd_log_read` before interpreting.

## 6. Order of work

1. **At-car step (#39), owner + Claude, before any code depends on it** (§8).
2. Policy files moved, gate + builder + parser + PID table + FakeElm (desk; the spike prototype
   is the reference).
3. `SppPort` against a pty, then against the paired reader on the desk (ignition on).
4. `obdlogd`: socket, queue, one-shot ops, logger, file writer, gaps, guards.
5. MCP tools and CLI. Summariser.
6. Skill text; docs (`docs/obd.md`, config example, README row).
7. First logged drive, reviewed by Claude; adjust presets and event thresholds.

## 7. What is left to the builder

- Module boundaries inside `mac-mcp/src/obd/` and the socket message schema details.
- Exact event thresholds' defaults and bucket sizes, within the text budget.
- Whether one-shot ops pause the logger's scheduler or interleave (spike: interleave, one slot).
- Test layout, following `mac-mcp/test/` conventions; the spike's 130-test prototype is a guide.

## 9. Calls made after the builder check (owner to check)

- **At-car step and the plan.** The plan is written in two stages with a hard checkpoint: stage 1
  is desk work that does not depend on the car (policy, gate, builder, parser, PID table,
  FakeElm, summariser, daemon skeleton against FakeElm and a pty). The at-car step runs at the
  checkpoint, with the #39 checklist first rewritten for the Veepeak (drop `STI`/`STDI`; pair
  as Classic in macOS Settings, PIN 1234). Stage 2 (SppPort on the real reader, presets, rates,
  timeouts) is adjusted to its answers. If SPP fails on macOS, the BLE helper becomes its own
  design and plan; it is not folded into this one.
- **Cable and reader at once.** Not enforced in code: one OBD socket on the car. A line in
  `docs/obd.md` covers splitters.
- **The spike prototype is gone** (its scratch folders are empty), so the gate, parser and
  summariser are rebuilt from the spike notes and the committed `obd-cases.json`; size the
  tasks accordingly.
- **Engine-off detection.** The DME goes silent with the ignition off rather than answering
  0 rpm: persistent `NO DATA` / bus errors for the stop window count as engine off, as well as
  RPM 0.
- **Builder's own calls accepted:** extra error codes as needed (timeout, no data); `ATPC` when
  the daemon goes idle; daemon/client protocol version check, a client restarting a daemon of
  another version when no log is running; `obd_*` tools registered only when `obdReader` is
  configured.

## 8. Open, settled by the at-car step (#39 checklist, steps 0–4)

| Question | Changes |
|---|---|
| Does the Veepeak pair as SPP and give `/dev/cu.*` on macOS 26? | SPP vs the BLE helper (§5.1) |
| `ATI`, `AT@1`, `STI` answers | Clone quirks the parser must tolerate |
| Protocol (`ATDPN`: A5/A4/A3) | Fixed `ATSPn` in config, first-request timeout |
| Supported PIDs (`0100`/`0120`/`0140`), how many ECUs answer (`ATH1`) | Presets; whether the count digit (`010C1`) is safe |
| Real ms per request, digit on/off | Expected rates in `obd_log_start` |
| Does service 09 give the VIN? | Header and `obd_health` |
| Reader standby behaviour (LED, drain) | Wording of the unplug reminder |
