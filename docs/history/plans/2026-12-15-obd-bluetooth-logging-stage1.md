# Bluetooth OBD logging, stage 1 (desk) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Everything in the Bluetooth OBD logging design that does not need the car: the read-only
gate, the ELM reply parser, the serial port, the session and logger, the summariser, the
`obdlogd` recorder, the `obd_*` MCP tools and the CLI, all tested against a scripted fake ELM and
a pseudo-terminal. Stage 2 (the real reader at the car) follows a hard checkpoint.

**Architecture:** New code lives in `mac-mcp/src/obd/`. A detached daemon (`dist/obdlogd.js`)
owns the reader over Classic SPP (`/dev/cu.*`), gates every line it writes, runs one request
queue shared by the logger and one-shot reads, and writes JSONL session files. The MCP tools and
a CLI (`dist/obdlog.js`) are clients over a Unix socket and start the daemon when none answers.

**Tech Stack:** TypeScript (strict), Node ≥20, vitest. No new runtime dependency.

**Spec:** `docs/superpowers/specs/2026-12-15-obd-bluetooth-logging-design.md`. Background (read the
named sections, do not re-derive): `docs/spikes/2026-12-05-obd-reader-and-transport.md` §3–§6
(gate rules, parser pitfalls table, tool shapes) and
`docs/spikes/2026-12-05-obd-logging-location-dashboard.md` §1–§4 (daemon, file format, scheduler,
summary).

## Global Constraints

- Runtime dependencies stay `@modelcontextprotocol/sdk` and `zod` only. No `serialport`, no `noble`.
- Read-only: every line written to the reader passes `judgeLine` inside the port's `write`, default deny. Service `04` (and `05`, `06`, `08`, `0A`, unlisted services, headers) is refused and never retried.
- Tools and the CLI pass numbers, never raw lines; `buildRequest` makes the line.
- `obd_read_dtcs` returns codes only, no code text (owner's decision 2026-12-15).
- Files: sessions in `<dataDir>/obd-logs/`, daemon socket `<dataDir>/obd/obdlogd.sock` (mode 0600), lock `<dataDir>/obd/obdlogd.lock`. `dataDir` is `Config.dataDir`.
- Every tool result passes through the server's existing `run()` (text budget 60 000, audit line).
- Errors are `BridgeError` with a bracketed code; new codes are added to `LOCAL_ERROR_CODES` and to `docs/tools.md` "Errors" (`test/errorCodesDoc.test.ts` checks).
- `obd_*` tools are registered only when `obdReader` is configured.
- Commit messages follow the repo's style (`area: what changed`), and every commit passes `npm test` and `npm run typecheck` in `mac-mcp/`.

## Review Focus

1. **The reader is paired but switched off / out of range** (the car is not on): `open` must time out (≤5 s) with `[obd_reader_unavailable]`, never hang the tool or the daemon. Test in Task 3 (an injected opener that never resolves).
2. **A late reply after a timeout:** the next command must not read the previous command's answer, and nothing is written "to unstick" the ELM. Test in Task 3.
3. **Two clients at once** (Desktop's two server copies, plus the CLI): only one daemon, and a one-shot read during logging gets its answer without corrupting the log. Test in Task 6.
4. **The log is left running after the car is parked:** the engine-off rule stops it and writes an `end` line. Test in Task 4.
5. **A torn last line in a session file** (daemon killed mid-write): list and summary still work and say the session ended without an `end` line. Test in Task 5.

---

### Task 1: Policy files, gate and request builder

**Files:**
- Create (git mv): `policy/obd.json`, `policy/obd-cases.json` (from `docs/spikes/obd-policy-draft/`; leave a one-line `README.md` in the old folder pointing to the new place)
- Modify: `policy/README.md` (one row each for the two files; the case-file rule applies)
- Create: `mac-mcp/src/obd/policy.ts`
- Test: `mac-mcp/test/obd/policy.test.ts`

**Interfaces:**
- Produces:
  - `interface ObdPolicy` (the parsed `obd.json`)
  - `loadObdPolicy(path: string): ObdPolicy` (throws `BridgeError("policy_unavailable", …)` on a missing or malformed file)
  - `defaultObdPolicyPath(): string` (the repo's `policy/obd.json`, resolved from the module like `policy.ts` does for `policy.json`, and the staged install's copy)
  - `type LineVerdict = { allowed: true } | { allowed: false; reason: "empty" | "malformed" | "service_refused" | "service_not_listed" | "at_not_listed" | "st_not_listed" | "pid_shape" }` (use the reason strings the case file already uses; extend the union to match the file exactly)
  - `judgeLine(p: ObdPolicy, line: string): LineVerdict`
  - `interface ObdRequest { service: number; pid?: number; frame?: number; responses?: number }`
  - `buildRequest(p: ObdPolicy, r: ObdRequest): { line: string } | { refused: string }`

- [ ] **Step 1: Move the files** with `git mv`, update `policy/README.md`.
- [ ] **Step 2: Write the failing tests:** `it.each(cases.lines)` → `judgeLine(p, c.line)` gives `allowed === c.allowed` and the reason; `it.each(cases.requests)` → `buildRequest` gives `c.line` or the refusal `c.reason`. Property tests (loop, no new dependency): for every service byte 0x00–0xFF other than 01/02/03/07/09 and every PID byte, `judgeLine` refuses; every `buildRequest` output passes `judgeLine`; no line starting `ATSH`, `ATPP`, `ATWM`, `ATSW`, `ATCV`, `AT@3`, `ATMA`, `ATSD`, `STSL`, `STP` with any 0–4 hex tail passes.
- [ ] **Step 3: Run** `cd mac-mcp && npx vitest run test/obd/policy.test.ts` → FAIL (module missing).
- [ ] **Step 4: Implement** `policy.ts` to the rules in the transport spike §4 table. Upper case only, no spaces, no CR; `buildRequest` appends hex from range-checked integers and ends by calling `judgeLine`.
- [ ] **Step 5: Run** the test file, then `npm test && npm run typecheck` → PASS.
- [ ] **Step 6: Commit** `obd: the reader's read-only line policy, its gate and the request builder (#40)`.

### Task 2: ELM reply parser, PID table and decoders

**Files:**
- Create: `mac-mcp/src/obd/reply.ts`, `mac-mcp/src/obd/pids.ts`, `mac-mcp/src/obd/decode.ts`
- Test: `mac-mcp/test/obd/reply.test.ts`, `mac-mcp/test/obd/decode.test.ts`

**Interfaces:**
- Produces:
  - `type Status = "no_data" | "stopped" | "unknown_command" | "bus_init_error" | "unable_to_connect" | "bus_busy" | "bus_error" | "fb_error" | "data_error" | "buffer_full" | "can_error" | "low_voltage_reset" | "activity_alert" | "internal_error"`
  - `interface Frame { source: number; bytes: number[] }` (data bytes after the header, checksum removed)
  - `type Reply = { kind: "frames"; frames: Frame[]; searched: boolean } | { kind: "text"; lines: string[] } | { kind: "status"; status: Status; text: string; searched: boolean }`
  - `parseReply(sent: string, raw: string, protocol: "iso9141" | "kwp" | "can" | null): Reply` (`raw` is everything up to and excluding `>`)
  - `interface PidDef { pid: number; name: string; key: string; unit: string; bytes: number; decode(b: number[]): number }` and `PIDS: readonly PidDef[]`, `pidByKey(keyOrHex: string): PidDef | undefined`
  - `supportedPids(base: number, bytes: number[]): number[]`
  - `decodeDtcs(frames: Frame[], protocol: "iso9141" | "kwp" | "can"): { source: number; codes: string[] }[]`
  - `decodeVin(frames: Frame[]): string | null`
  - `parseVolts(text: string): number | null`
  - `protocolFromDpn(dpn: string): "iso9141" | "kwp" | "can" | null` (`A3`/`3` → iso9141, `A4`/`A5`/`4`/`5` → kwp, `6`–`9`/`A6`–`A9` → can)

- [ ] **Step 1: Write the failing tests**, one per row of the transport spike §5 "Tricky parts" table (#1 `ATDPN` → `A5` is text, not a frame; #4 `SEARCHING...`/`BUS INIT: ...OK` prefixes stripped, `BUS INIT: ...ERROR` and `UNABLE TO CONNECT` → status; #5 two sources answering `0100` give two frames, a bad checksum frame is dropped; #6 K-line `43` frames `43 01 71 00 00 00 00` → `P0171` only, CAN count byte not decoded as a code; #7 VIN frames out of order and padded → the 17-character VIN; #8 CR/CRLF/NUL; #9 echo stripped; #10 `7F 01 12` → negative frame kept as frame with first byte 0x7F; #11 `12.6V`, `12.6 V`, `12,6V` → 12.6; #12 `?` → `unknown_command`; #13 `supportedPids(0x00, [0xBE,0x3E,0xB8,0x11])` → exactly `[0x01,0x03,0x04,0x05,0x06,0x07,0x0B,0x0C,0x0D,0x0E,0x0F,0x11,0x13,0x14,0x15,0x1C,0x20]` (checked by hand: BE=1011 1110, 3E=0011 1110, B8=1011 1000, 11=0001 0001)). PID decodes: `0C` `[0x1A,0xF8]` → 1726 rpm; `05` `[0x7B]` → 83 °C; `06` `[0x80]` → 0 %; `10` `[0x01,0x90]` → 4.0 g/s; `0D` `[0x32]` → 50 km/h.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.** PID table covers at least 01, 03, 04, 05, 06–09, 0B, 0C, 0D, 0E, 0F, 10, 11, 13, 14–1B, 1C, 1F, 21, 24–2B, 2F, 33, 42, 46 with SAE J1979 formulas; `key`s are short snake names (`rpm`, `coolant`, `iat`, `stft_b1`, `ltft_b1`, `stft_b2`, `ltft_b2`, `maf`, `load`, `throttle`, `timing`, `speed`, `o2_b1s1`, `o2_b2s1`, …). Checksum: sum of bytes mod 256 on K-line.
- [ ] **Step 4: Run** → PASS; `npm test && npm run typecheck`.
- [ ] **Step 5: Commit** `obd: ELM reply parser, PID table and DTC/VIN decoding (#40)`.

### Task 3: Port, fake ELM and the ELM session

**Files:**
- Create: `mac-mcp/src/obd/port.ts`, `mac-mcp/src/obd/session.ts`
- Create: `mac-mcp/test/obd/fakeElm.ts` (test helper)
- Test: `mac-mcp/test/obd/port.test.ts`, `mac-mcp/test/obd/session.test.ts`

**Interfaces:**
- Consumes: Task 1 `judgeLine`, `ObdPolicy`; Task 2 `parseReply`, `parseVolts`, `protocolFromDpn`.
- Produces:
  - `interface Port { write(line: string): void; onData(cb: (chunk: Buffer) => void): void; onClose(cb: (why: string) => void): void; close(): void }`
  - `openSppPort(path: string, policy: ObdPolicy, opts?: { openTimeoutMs?: number; open?: (path: string, flags: number) => Promise<import("node:fs/promises").FileHandle> }): Promise<Port>` — `O_RDWR|O_NOCTTY|O_NONBLOCK|O_EXLOCK` (0x20 on macOS), `tty.ReadStream` raw mode, `writeSync(line + "\r")`. `write` runs `judgeLine` first and throws `BridgeError("obd_line_refused", …)` with nothing written. Open timeout default 5000 → `BridgeError("obd_reader_unavailable", …)`.
  - `class FakeElm implements Port` (test only): constructor takes a script `Record<string, string | ((n: number) => string)>` and options `{ delayMs?, silentFor?: string[], protocol? }`; records every line written; also applies `judgeLine` so tests prove the gate is in the port.
  - `class ElmSession { constructor(port: Port, opts: { timeoutMs?: number; firstTimeoutMs?: number; protocol?: string }); init(): Promise<{ elm: string; protocol: "iso9141"|"kwp"|"can"|null; dpn: string }>; send(line: string): Promise<Reply>; volts(): Promise<number | null>; close(): void }` — `send` is serialised by an in-process FIFO; buffers to `>`; on timeout resolves `{kind:"status", status:"no_data"…}`-style error `BridgeError("obd_timeout")` and writes nothing; clears its buffer before each new command so a late reply is dropped. `init` sends `ATZ`, `ATE0`, `ATL0`, `ATS1`, `ATH1`, `ATAT1`, `ATSP0` (or `ATSP<n>` from `opts.protocol`), `ATI`, then `0100` (first timeout 12 s for the bus search), then `ATDPN`.

- [ ] **Step 1: Write failing tests.** Port: a pty pair (spawn `script`-free approach from the transport spike: `posix_openpt` is not in Node, so use `python3 -c 'import pty,os,…'` helper started by the test to create a pty and print its slave path; skip with `it.skipIf(process.platform !== "darwin")` like other macOS-only tests) — write `ATI` reaches the other side as `ATI\r`; writing `04` throws `[obd_line_refused]` and nothing arrives; an injected opener that never resolves (`opts.open` test seam, default `fs.promises.open`) times out in ≤ `openTimeoutMs`+200 ms with `[obd_reader_unavailable]` and leaves no fd open if the open settles later. (A FIFO cannot stand in: `O_NONBLOCK` opens never block.) Session (FakeElm): init happy path returns protocol `kwp` for `ATDPN`→`A5`; a command whose reply arrives after the timeout is not returned to the next command (Review Focus 2), and FakeElm saw no extra line; two concurrent `send`s are serialised (FakeElm sees them in order, never overlapping); `volts()` parses `ATRV`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS; full suite + typecheck.
- [ ] **Step 5: Commit** `obd: the SPP port with the gate in write, and the ELM session (#40)`.

### Task 4: Session files, scheduler and logger

**Files:**
- Create: `mac-mcp/src/obd/sessionFile.ts`, `mac-mcp/src/obd/scheduler.ts`, `mac-mcp/src/obd/presets.ts`, `mac-mcp/src/obd/logger.ts`
- Test: `mac-mcp/test/obd/logger.test.ts`, `mac-mcp/test/obd/scheduler.test.ts`

**Interfaces:**
- Consumes: Task 2 `PIDS`, `pidByKey`; Task 3 `ElmSession`.
- Produces:
  - `PRESETS: Record<"drive"|"warmup"|"trims", { key: string; weight: number }[]>` with the spike §3 weights (drive: rpm×4, speed×4, load×3, throttle×3, maf×2, timing×2, coolant×1, iat×1; warmup: rpm×2, coolant×1, iat×1, stft_b1×2, stft_b2×2, ltft_b1×1, ltft_b2×1; trims: stft_b1×3, stft_b2×3, o2_b1s1×3, o2_b2s1×3, maf×2, load×2, ltft_b1×1, ltft_b2×1)
  - `class WeightedScheduler { constructor(weights: Record<string, number>); next(): string }` (smooth weighted round-robin, the spike's code)
  - `type SessionLine` = header | sample `{t, m, pid, v, lat}` | `{type:"gap", from, to, m0, m1, reason, attempts}` | `{type:"error", t, m, pid, status}` | `{type:"end", t, m, reason, samples, gaps}`
  - `class SessionWriter { static create(dir: string, label: string, header: object, now: Date): SessionWriter; readonly name: string; append(l: SessionLine): void; close(): void }` — file name `YYYY-MM-DDTHHMM-<label>.jsonl` (label slugged to `[a-z0-9-]`, ≤ 40), `appendFileSync` per line.
  - `class Logger { constructor(deps: { session: () => Promise<ElmSession>; writer: SessionWriter; clock: { now(): Date; mono(): number }; sleep(ms: number): Promise<void> }, opts: { weights: Record<string, number>; maxDurationMs?: number; voltsEverySec?: number /*10*/; engineOffStopMs?: number /*600000*/; lowVoltStopMs?: number /*120000*/; warnBelowVolts?: number }); run(): Promise<void>; stop(reason: string): void; status(): LoggerStatus; runOneShot<T>(fn: (s: ElmSession) => Promise<T>): Promise<T> }`
  - `interface LoggerStatus { running: boolean; startedAt: string; elapsedMs: number; samples: number; gaps: number; ratePerPid: Record<string, number>; last: Record<string, { v: number; t: string }> }`
- Rules (design §5.3, §5.9): sample `t` = wall clock at the middle of the request, `lat` = round trip; `ATRV` sampled every 10 s as pid `ATRV`; a write/close failure → `gap` line, reconnect with 1/2/4/8 s backoff (capped at 8), gap closed on success; a wall-clock jump > 5 s beyond the monotonic delta → gap `reason: "mac slept"`; engine off = RPM 0 **or** persistent `no_data`/bus errors for `engineOffStopMs` → `end` `reason: "engine off"`; volts < `warnBelowVolts` with engine off for `lowVoltStopMs` → `end` `reason: "engine off, low voltage"`; `runOneShot` runs between two logger requests.

- [ ] **Step 1: Write failing tests** with FakeElm and a fake clock: scheduler sequence for weights `{a:2,b:1}` over 6 calls is `a,b,a,a,b,a` (check against the algorithm by hand and fix the expectation, not the algorithm, if it differs); logger writes header, samples with `t`/`m`/`lat`, an `ATRV` every 10 s; a FakeElm `close` mid-run gives one `gap` line and recording resumes; RPM 0 for 10 fake minutes ends with `reason: "engine off"` (Review Focus 4); silence (all `NO DATA`) for 10 minutes does too; a one-shot during logging returns its reply and FakeElm's line order shows it between two logger lines; `maxDurationMs` ends with `reason: "duration reached"`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS; suite + typecheck.
- [ ] **Step 5: Commit** `obd: session files, the weighted scheduler and the logger (#42)`.

### Task 5: Summariser and session list

**Files:**
- Create: `mac-mcp/src/obd/summary.ts`
- Test: `mac-mcp/test/obd/summary.test.ts`, fixture `mac-mcp/test/data/obd/drive-10min.jsonl` (generated once by a test helper from Task 4's logger + FakeElm with an injected lean event and a 26 s gap; committed)

**Interfaces:**
- Produces:
  - `readSession(path: string): { header: object; lines: SessionLine[]; torn: boolean; ended: boolean }`
  - `summarise(s: ReturnType<typeof readSession>, opts?: { from?: string; to?: string; bucketSec?: number; thresholds?: Partial<Thresholds> }): string`
  - `Thresholds = { coolantHighC: 110; stftAbsPct: 15; ltftAbsPct: 10; voltsLow: number /* battery.warnBelowVolts, else 12.2 */ }`
  - `listSessions(dir: string): { name: string; label: string; started: string; lengthSec: number; preset: string; bytes: number; ended: boolean }[]` (newest first)
- Output shape (logging spike §4): one header line; a per-PID table (n, rate/s, min, mean, max, last, unit); events in time order (threshold runs as one event with peak, steps, gaps, "ended without an end line" when torn or not ended); min/mean/max per bucket (default bucket so the whole fits ≤ 6 000 characters for a 2 h drive).

- [ ] **Step 1: Write failing tests:** fixture summary contains the header line with `1 gap(s)`, finds the lean event (`stft_b1` above 15 % with its peak and time), stays under 6 000 characters; a 2 h synthetic session stays under 6 000; a file whose last line is torn reads with `torn: true` and the summary says the session ended without an end line (Review Focus 5); `from`/`to` narrows to the window.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS; suite + typecheck.
- [ ] **Step 5: Commit** `obd: drive summaries and the session list (#42)`.

### Task 6: `obdlogd` daemon, socket protocol and client

**Files:**
- Create: `mac-mcp/src/obd/protocol.ts`, `mac-mcp/src/obd/daemon.ts`, `mac-mcp/src/obd/client.ts`, `mac-mcp/src/obdlogd.ts` (entry, `#!/usr/bin/env node`)
- Modify: `mac-mcp/package.json` `build` script to `chmod +x dist/obdlogd.js` too
- Test: `mac-mcp/test/obd/daemon.test.ts`

**Interfaces:**
- Consumes: Tasks 1–5.
- Produces:
  - `PROTOCOL_VERSION = 1`; request `{v:1, id:number, op:"health"|"read"|"dtcs"|"logStart"|"logStop"|"logStatus", args?: object}`; response `{v:1, id, ok:true, result} | {v:1, id, ok:false, code:string, message:string}`; newline-delimited JSON.
  - `startDaemon(opts: { dataDir: string; reader: { kind: "spp"; path: string; protocol?: string }; policy: ObdPolicy; warnBelowVolts?: number; idleExitMs?: number /*300000*/; openPort?: (path: string) => Promise<Port> /* test seam */; audit?: (e: AuditEntry) => Promise<void> }): Promise<{ close(): Promise<void> }>` — takes `flock`-style exclusive lock on `obdlogd.lock` (an `O_EXLOCK|O_NONBLOCK` open; `EAGAIN` → exit 0 quietly, another daemon owns it), removes a stale socket, listens with mode 0600, `caffeinate -i -w <pid>` while recording, `ATPC` and port close when idle, exits after `idleExitMs` with no log and no client; one audit line per start, stop, one-shot op and refusal (`tool: "obdlogd:<op>"`).
  - `class ObdClient { static connect(opts: { dataDir: string; spawnIfMissing: boolean; daemonPath?: string }): Promise<ObdClient>; call<T>(op: string, args?: object, timeoutMs?: number): Promise<T>; close(): void }` — on `ENOENT`/`ECONNREFUSED` and `spawnIfMissing`, spawns `process.execPath daemonPath` detached, `stdio: "ignore"`, `unref()`, retries connect for up to 3 s; version mismatch → if the daemon reports no log running, ask it to exit (`op: "shutdown"`, add to the op list) and spawn the new one; else `BridgeError("obd_busy", "a log from another bridge version is running; stop it first")`.
  - Config the daemon needs is passed on its command line as one JSON argument (`dataDir`, `reader`, policy path, `warnBelowVolts`), written by the client from `Config`.

- [ ] **Step 1: Write failing tests** (FakeElm via `openPort`, temp `dataDir`): two clients connect at once and both get `logStatus`; a second `startDaemon` on the same `dataDir` resolves without listening (lock held) (Review Focus 3); `logStart` then a `read` from a second client returns values while the log continues and the session file has no `error` line from the interleave; `logStop` returns a summary string; a `read` with a refused service from a crafted raw socket message (bypassing the client) answers `ok:false, code:"obd_line_refused"` and FakeElm saw no line; idle exit after a short `idleExitMs`; socket file mode is 0600.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS; suite + typecheck; `npm run build` produces `dist/obdlogd.js` executable.
- [ ] **Step 5: Commit** `obd: the obdlogd recorder and its socket client (#42)`.

### Task 7: Config, MCP tools, CLI and install

**Files:**
- Modify: `mac-mcp/src/config.ts` (new optional `obdReader` key: `{kind:"spp", path: absolute or ~/, protocol?: "3"|"4"|"5"}`, warnings in the existing style, `Config.obdReader?: …`), `config.local.example.json` (`_obdReader` comment and an example)
- Create: `mac-mcp/src/obd/tools.ts` (registers the eight tools; `server.ts` calls it only when `config.obdReader` is set)
- Create: `mac-mcp/src/obd/format.ts` (text for health, read, dtcs, status, list)
- Create: `mac-mcp/src/obdlog.ts` (CLI entry; `build` chmods it)
- Modify: `mac-mcp/src/errors.ts` (`obd_reader_unavailable`, `obd_bus_init_failed`, `obd_line_refused`, `obd_busy`, `obd_no_daemon`, `obd_timeout` added to `LOCAL_ERROR_CODES`, messages that say what to do), `docs/tools.md` (tool count, an "OBD (Bluetooth reader)" section, the error rows)
- Modify: `dev/stage-install.sh` (a `bin/bimmer-bridge-obdlog` launcher beside `bimmer-bridge-mcp`, same node and config handling) and `Formula/bimmer-bridge.rb` test block only if it lists launchers
- Test: `mac-mcp/test/obd/tools.test.ts`, additions to `mac-mcp/test/config.test.ts`

**Interfaces:**
- Consumes: Task 6 `ObdClient`; Task 5 `summarise`, `listSessions`, `readSession`; Task 2 `pidByKey`, `PIDS`.
- Produces (tool names and arguments, zod schemas):
  - `obd_health` {} → reader path, ELM id, protocol, port volts (+ battery warning wording as `batteryGuard.ts`, source "ATRV, at the OBD port"), sources answering `0100`, supported PIDs by name, VIN if 09 answers, log running or not; last line always: `Unplug the reader when the car is parked: it draws up to 15 mA with no power switch.`
  - `obd_read` {pids: string[1..12]} → one line per PID: name, value, unit, or `NO DATA`
  - `obd_read_dtcs` {} → MIL on/off and count (0101), stored (03) and pending (07) codes per source, freeze frame (02, frame 00) decoded for the PIDs it has; codes only
  - `obd_log_start` {preset?: "drive"|"warmup"|"trims", pids?: string[1..12], label?: string ≤40, maxMinutes?: 1..600} → session name, PIDs and weights, expected rate per PID (from 5 requests/s until stage 2 measures it, said as an estimate)
  - `obd_log_status` {} → `LoggerStatus` as text
  - `obd_log_stop` {} → the summary
  - `obd_log_list` {limit?: 1..100} → the list
  - `obd_log_read` {session: string, from?, to?, bucketSec?} → the summary of that session (session name validated against `listSessions`, never a path)
  - All `READ_ONLY` annotations; the five that talk to the car `idempotentHint: false`.
  - CLI: `bimmer-bridge-obdlog health|read <pid…>|dtcs|start [--preset P] [--label L] [--max-minutes N]|status|stop|list|summary <session>`; prints the same text as the tools; exit 1 with the bracketed error on failure.

- [ ] **Step 1: Write failing tests:** config accepts a valid `obdReader`, warns and ignores a relative path or unknown key; with no `obdReader`, `tools/list` has no `obd_*` tool; with one (and a daemon started in-process on FakeElm via the test seam), each tool returns the expected text (`obd_read` with `["rpm","coolant"]`, `obd_read_dtcs` shows `P0171` from a FakeElm `03` script and no code text, `obd_health` ends with the unplug line); `obd_log_read` with `../x` is `invalid_arguments`; `errorCodesDoc` passes with the new codes; CLI `status` against the in-process daemon prints the status text.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS; suite + typecheck + `npm run build`; `bash dev/stage-install.sh --prefix "$(mktemp -d)"` succeeds and the prefix has an executable `bin/bimmer-bridge-obdlog`.
- [ ] **Step 5: Commit** `obd: obdReader config, the obd_* tools, the CLI and its launcher (#41)`.

### Task 8: Docs, skill and the Veepeak at-car checklist

**Files:**
- Create: `docs/obd.md` (what it is: generic engine data only, the cable for BMW work; pairing the Veepeak, PIN 1234, finding `/dev/cu.*`; `obdReader` config; tools and CLI; session files and where; battery: unplug when parked; one OBD socket, splitters; read-only rules and the refused services)
- Create: `docs/obd-at-car-checklist.md` (the transport spike's #39 steps 0–4 rewritten for the Veepeak: pair as Classic in macOS Settings, `STI`/`STDI` removed, `AT@1` and `ATI` kept, `pollrate.py` kept, step 4 with Veepeak's ≤15 mA and the LED; a results table to fill in that maps to the design §8 rows)
- Modify: `README.md` (one row/line for the OBD reader), `skills/bimmer-bridge/SKILL.md` or its source under `skills/` (a short "Bluetooth OBD reader" section per design §5.10: which tools, engine-only, stop/read before interpreting, file the summary with the E61 project skill), any skill-files check the repo runs (`dev/make-skill-files.sh`)
- Test: the repo's doc/skill checks (`npm test` in `mac-mcp` for `errorCodesDoc`; `bash dev/make-skill-files.sh --check` if it has a check mode, else as `docs/development.md` says)

- [ ] **Step 1: Write the docs and the skill section.**
- [ ] **Step 2: Run** the doc and skill checks → PASS.
- [ ] **Step 3: Commit** `docs: the Bluetooth OBD reader, its at-car checklist and the skill's section (#38)`.

---

## CHECKPOINT: stop here

Stage 1 ends. Nothing above opened a real reader. Before stage 2:

1. The owner runs `docs/obd-at-car-checklist.md` with Claude at the car and fills in its results table.
2. If the Veepeak gives no `/dev/cu.*` on macOS, stop: the BLE helper is a separate design.

## Stage 2 (planned after the checkpoint, from its results)

- `obdReader.protocol` default and the first-request timeout from `ATDPN` and step 3's timings.
- Presets trimmed to the supported PIDs; wideband O2 keys if that is what the DME reports.
- The count digit (`010C1`) on by default if exactly one source answers.
- Expected rates in `obd_log_start` from measured ms per request.
- First real logged drive, summarised and filed; event thresholds tuned.
