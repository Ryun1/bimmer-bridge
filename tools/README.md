# tools: desk tools for testing without the car

The engine's desk tools (comparisons, MCP calls on a replay build, the pre-flight check, the
SGBD sweep), their tests (`test/`, which also holds the tests of the scripts in `scripts/` and the
repo-wide checks), and `sessions/`, the job lists and calls of the trips to the car
([sessions/README.md](sessions/README.md)). The build, install, release and check scripts are in
`scripts/` ([scripts/README.md](../scripts/README.md)). The parity harness and the gate screen,
the .NET tools in `reference/harness/`, are described in
[reference/harness/README.md](../reference/harness/README.md). The deploy server for the watch agent
in the VM is `watch/deploy/serve.py`; its contract is
[watch/agent/deploy.md](../watch/agent/deploy.md).

The tools have no dependencies of their own and run directly by Node through type stripping:
Node 24.2 or later. Their tests run from `server/` (`npm run typecheck:tools && npm run
test:tools`; [docs/development.md](../docs/development.md#test-suites)).

## Every file

| File | What it is for |
|---|---|
| `car-compare.ts`, `car-compare-lib.ts` | **talks to the car**: runs a job list through `ediabasd`, one JSON line per job, and compares two runs ([below](#car-comparison-car-comparets)) |
| `mcp-call.ts`, `mcp-call-lib.ts` | **may talk to the car**: one tool call through this checkout's built MCP server, after `bridge_health` ([below](#one-mcp-tool-call-mcp-callts)) |
| `mcp-desk.ts`, `mcp-desk-lib.ts` | a list of tool calls through the built MCP server, on a replay build only ([below](#a-desk-session-through-the-mcp-server-mcp-deskts)) |
| `telegrams.ts`, `telegrams-lib.ts` | talks to nothing: compares EDIABAS's IFH trace with a libkline recording, or two recordings; timing; splits a recording into sessions ([below](#telegrams-telegramsts)) |
| `m2-corpus.ts` | talks to nothing: the trips' recordings as one job and one recording per session ([below](#trip-recordings-as-a-corpus-m2-corpusts-corpus-e)) |
| `engine-diff.ts`, `engine-diff-lib.ts` | asks the .NET and the Zig engine the same questions and reports where they differ; jobs only to replay builds ([below](#engine-comparison-engine-diffts)) |
| `obd-dashboard-demo.ts` | talks to nothing: the OBD recorder's live page fed with a made-up warm-up, to see and check the page at the desk ([below](#the-obd-live-page-with-made-up-data-obd-dashboard-demots)) |
| `preflight-check.ts` | the pre-flight regression and warm-up: reads SGBD files through the engine, opens no cable ([below](#the-pre-flight-check-preflight-checkts)) |
| `sgbd-sweep.ts` | reads copies of SGBD and group files and lists the allowed jobs that send something other than a read ([below](#the-sgbd-sweep-sgbd-sweepts)) |
| `trace-diff.ts`, `trace-opcodes.ts`, `trace-lib.ts` | the first instruction two level-3 job traces disagree on; the opcodes a set of traces ran ([below](#trace-tools-trace-diffts-trace-opcodests)) |
| `entry-mode.ts` | shared: whether a tool that its tests also import runs as the script; a Node without `import.meta.main` (before 24.2) is refused, exit 1, never a silent exit 0 (`car-compare.ts`, `mcp-call.ts`, `mcp-desk.ts`, `telegrams.ts`) |
| `out-path.ts` | shared: whether a tool may write its one output there: nothing may be at the path (a dangling link included) and its folder must exist and be writable (`car-compare.ts run`, `mcp-call.ts`, `mcp-desk.ts`) |
| `ts-resolve.mjs` | lets Node run a desk tool entry point that imports `server/src` (`node --import ./tools/ts-resolve.mjs tools/preflight-check.ts`): retries `./x.js` as `./x.ts`, and resolves the MCP SDK to `server/`'s copy |
| `package.json`, `tsconfig.json`, `vitest.config.ts` | the folder's package (no dependencies), its typecheck (`npm run typecheck:tools` in `server/`) and its vitest config (`npm run test:tools` in `server/`) |
| `test/` | vitest tests of the desk tools and the scripts, and the repo-wide checks; `mcp-session.test.ts` runs the real MCP server on the replay build; `doc-links.test.ts` checks that every relative link in the repo's markdown resolves |
| `sessions/` | the job lists and calls of the trips to the car, and `gate-refused.json` ([sessions/README.md](sessions/README.md)) |

## Engine settings for the desk

- `reference/reference-engine.sh` is a value for `ediabasdPath` (or `EDIABASD_PATH`, which wins): it starts
  the .NET reference engine (`reference/engine/ediabasd-net`'s Release build) with `DOTNET_ROOT` set (from
  Claude always Homebrew's dotnet@10, as the server passes none), the way back from the Zig engine
  ([Going back to the .NET engine](../docs/history/research/2026-12-older-setups.md#going-back-to-the-net-engine));
  unbuilt, it exits 78 and prints the build command.
  `reference/reference-replay.sh` (`reference-engine.sh --replay`) does the same for the .NET replay build
  (`reference/harness/ediabasd-replay`), for a desk run through the MCP server (below, `mcp-desk.ts`).
- With `EDIABASD_PATH` and `ediabasdPath` unset, the server and the tools that start it run the
  checkout's pinned Zig build (`ediabasd/zig-out/bin/ediabasd`; `server/src/config.ts`,
  `server/src/enginePin.ts`).

## The OBD live page with made-up data (`obd-dashboard-demo.ts`)

```sh
node --import ./tools/ts-resolve.mjs tools/obd-dashboard-demo.ts [--port N] [--end-after SECONDS]
```

Starts the OBD recorder's live page (`server/src/obd/dashboard.ts`) on 127.0.0.1, a free port
unless `--port` names one, and feeds it an invented log labelled `demo` with the `warmup` preset's
PIDs and the port voltage: about four requests a second, now and then a failed reading, a link drop
and its gap about once a minute, and coolant past its 110 °C threshold once, from about two
minutes. It prints that the data is made up and the address to open, and runs until Ctrl-C. With
`--end-after` it ends the log after that many seconds and keeps serving, to show the ended page.
It talks to no reader, no car and no recorder, and writes no file.

## The pre-flight check (`preflight-check.ts`)

```sh
node --import ./tools/ts-resolve.mjs tools/preflight-check.ts regression|warm
```

Asks the engine at `ediabasdPath` only `health` and `describeFile`, so it reads SGBD files and
opens no cable, and its cache stamp is the engine's name and version, as the MCP server's is. A
setting that asks for the VM is refused as the server refuses it. `regression` checks every
`ECU:JOB` seen `OKAY` (the stored sessions, `last-reads.json`, the audit log) plus the jobs
`ediabas_vehicle_status` sends, and prints the lines that are not `clear` and a count; `warm` fills
the pre-flight cache with the modules of `skills/bimmer-bridge/references/ecu-map.md` before a car
session (`FS_LESEN`, `IS_LESEN`, `FS_LESEN_DETAIL`, `IS_LESEN_DETAIL` and `IDENT` of each). It
writes nothing but the pre-flight cache, in the data folder.

Exit codes: 0 no `would_latch`, 1 a `would_latch` (the pre-flight must never block a job that
ran), 2 a usage error, a settings file the server would refuse, or a telegram rule that did not
load, 3 any other error.

## The SGBD sweep (`sgbd-sweep.ts`)

```sh
node --import ./tools/ts-resolve.mjs tools/sgbd-sweep.ts <folder of .prg and .grp files> [--json <out.json>]
```

Reads copies of the owner's SGBD and group files (`.prg`, `.grp`), decodes each job's code
(instruction format and registers as in EdiabasLib) and replays it to its sends, then lists every
job the job policy allows, under the SGBD's name or any group that resolves to it, that sends
something other than a read: how `deny.ecuJobs` was found ([policy/README.md](../policy/README.md)).
Run it after a policy change or a new SGBD set. It opens no cable and uses no EDIABAS; it writes
only `--json`'s file. Exit 2 on a usage error, 1 when `policy/policy.json` does not load, else 0
(read the report: a clean result is not a proof).

## Trace tools (`trace-diff.ts`, `trace-opcodes.ts`)

```sh
node tools/trace-diff.ts A.trc B.trc [--context N]
node tools/trace-opcodes.ts --table policy/cases/golden/opcodes.json [--json] TRACE...
```

Talk to nothing and write nothing but stdout; both read EdiabasLib's level-3 job traces
(`trace-lib.ts`). `trace-diff.ts`: exit 0 the same, 1 different, 2 a usage error or a file it
cannot read. `trace-opcodes.ts`: exit 0, 2 on a usage error, a file it cannot read, a bad table or
no instruction in any trace. What each prints:
[reference/harness/README.md](../reference/harness/README.md#trace-diffts) and
[its `trace-opcodes.ts`](../reference/harness/README.md#trace-opcodests).

## Car comparison (`car-compare.ts`)

`run` sends a job list (`tools/sessions/session-b.json`, `session-c.json`) through `ediabasd`, each job
alone and once, one JSON line per job (an empty list is an error: nothing is sent, exit 1). **It
talks to the car**: only at the car, with the owner's go for that session.
Before the first job it checks the engine: its cable is `free`. There is no VM side: `--side vm`
is a usage error; the VM runs made with release v0.15.0 still `compare`. An existing `--out` is
never overwritten: before the side starts, nothing may be at
`--out` (a dangling link included) and its folder must exist and be writable, as for `mcp-call.ts`.
A job's line that still cannot be written (a full disk) is printed instead, with a line saying it is
that job's only record, and the run stops after that job (exit 1; a refusal or a stop below keeps
its own code). `compare` pairs two runs job by job (the same `ecu`, `job`, `args` and `results` at
each index, else it stops with an error, exit 1: not the same job list): result sets per set by
field name (type and value), system results and `durationMs` ignored, EdiabasLib's extra
`GRUPPE`/`FAMILIE` ignored, `variant` and `jobStatus` compared, and a native `BIP-0007`/`BIP-0011`
noted as the EDIABAS 7.7.3 emulation difference. It also counts IFH-0003 per side.

```sh
node tools/car-compare.ts run --side native --ediabasd-config ~/m2/ediabasd-c.json --jobs tools/sessions/session-c.json --out ~/m2/c-native.jsonl
node tools/car-compare.ts compare ~/m2/c-vm.jsonl ~/m2/c-native.jsonl
```

Needs the MCP server (`server/`) built (`npm run build`) and `ediabasd`'s Release build. Outputs stay
under `~/m2/`, never in the repo: a `C_FA_LESEN` reply holds the VIN. It writes only `--out`.

Flags for `run` (the job loop is `runJobs` in `car-compare-lib.ts`, tested with a fake
side):

- `--engine NAME` (native only): the engine's health must name exactly `NAME` (`ediabasd-zig`,
  `ediabasd-net`), or nothing is sent. The check line names the engine first:
  `native: ediabasd-zig <version>, libkline …, cable free at …`.
- `--rehearsal` (native only): the engine must be a replay build (cable state `replay`), of
  either engine. Without it a replay build is refused (`this is a replay build: it never runs at
  the car`), and with it a real cable is refused. A refused check ends `; nothing was sent`.
- `--must-pass`: any failed job stops the run, **exit 4**.
- `--expect REF.jsonl`: `REF` must be a run of the same job list, entry for entry (checked
  before the engine starts); a job that fails where `REF`'s line at the same index had a result
  stops the run, **exit 4**. A failure `REF` also had goes on. Not with `--must-pass`.
  `REF`'s lines must match the list's `ecu`, `job`, `args` and `results` (a run writes a
  job's `args` and `results` with its line when the list gives them).

With `--side native`, `--must-pass` and `--expect` need `--engine` (a usage error otherwise). The
native check also refuses an engine that is latched (`the engine is latched since …`) or whose
frame gate is not its own (`gate.matches` false or absent), before anything is sent.

**The engine lost** (native side, under every flag, whatever `REF` has at that job): a job
answered `ediabas_request_lost`, `engine_unavailable`, `bad_response`, `ediabas_busy` or
`config_error` got no answer from the engine that was checked, and the next request would reach
a new `ediabasd` that no check has seen. The run stops at once, **exit 4**, after writing that
job's line: `STOPPED after job N of M: [code] message`, then `The engine was lost (no answer from
the engine that was checked); nothing more was sent. M-N jobs not sent. Do not run them again.
Written to <out>`. A send that throws anything else writes a `send_failed` line for the job and
stops, exit 1.

**One engine process per run** (native side, every flag): `ediabasd` is started once, for the
health check, and every job goes to that process; a second start is refused. When the process
has ended, for example a stuck job answered `job_timeout` after which the engine exits 3, or a
child that died between jobs, the run stops before the next job, **exit 4**, with no line for it:
`STOPPED before job N of M: the engine ended after the job before it.` and `The engine ended
(<why>) and was not started again (one engine process per run); nothing more was sent. K jobs
not sent. Do not run them again. Written to <out>`. If the engine exits only after the next
request was written to it, that request is lost with the checked process (`ediabas_request_lost`,
the stop above); it never reaches a new one. An engine that ends after the last job ends nothing.

The stop prints `STOPPED after job N of M: [code] message` and, with `--expect`, `This read failed
where the reference did not. M-N jobs not sent. Do not run them again. Written to <out>`; with
`--must-pass`, `This job failed, and --must-pass stops at the first failure. M-N jobs not sent. Do
not run them again. Written to <out>`. A refusal
(`frame_refused`, `telegram_not_allowed`, `telegram_check_unavailable`) still stops first,
**exit 3**. Without `--must-pass` or `--expect` a failure does not stop the run.

`compare A.jsonl B.jsonl [--labels a,b] [--exact]`: `--labels` names the sides in every line
(default `VM,native`), and the kinds with them (`vm_error` prints as `a_error`, `native_error`
as `b_error`; with no `--labels` the kinds print `vm_error` and `native_error`).
`--exact` is for two EdiabasLib runs: `GRUPPE` and `FAMILIE` are compared, no emulation note is
added, and a `both_error` whose messages differ gets a `message` difference line. Even under
`--exact`, system results (`systemResults`) and `durationMs` are not compared: only `variant`,
`jobStatus` and the result sets are. Exit 0 only when both runs have jobs, the same number, and every
job is a `match`: two runs of different lengths (the "differ in length" line), or an empty run,
exit 1.

Exit codes: `run` 0 every job sent, 3 a refusal, 4 the engine lost or ended, or a failure the
reference did not have, 1 any other error **including a usage error** (an unknown flag,
`--side vm`, `--must-pass` with `--expect`, `--must-pass`/`--expect` on the native side without
`--engine`). On a Node without `import.meta.main` (before 24.2) the tool refuses to run, exit 1.
Exit 1 is a stop either way, but read the lines: with no `STOPPED after job N` line (a usage error,
`--out`, the job list, the reference, the side's start or its check) nothing was sent; after one (a
send that threw, a line that could not be written) job N may have reached the car. `compare` 0 a
pass, 1 not, **2 a usage error**.

## Telegrams (`telegrams.ts`)

Talks to nothing. `compare` sets EDIABAS's IFH trace from the VM (`IfhTrace = 3`) against a
`libkline` recording of the same read: one exchange per `SENDECUTEL` block on the VM side, one
per `send` natively, checksums and the K-line echo aside; it prints the first exchange where they
diverge, with both sides' bytes. `timing` prints, per recording, its latency label, echo and
reply times (min / median / max ms), short reads and refusals. Echo times are not comparable
between recording formats: from format 3 libkline stamps `send` before the write, so the
echo time includes the paced write (inter-byte time times the frame's length); format 2 stamped
it after the write. Compare echo times only between recordings of the same format. `split` writes
each recording's sessions (a session starts at each `open` event; lines before the first open go
with the first session) to `DIR/<stem>-s<N>.jsonl`, N from 1, even for a recording of one session,
and prints `<file>: N sessions` for each. An empty file has no session and writes nothing; a file
with no `open` is one session. It never changes its inputs and never overwrites: if an output file
exists, two inputs share a stem, or an input cannot be read, it writes nothing and exits 1 (2 on a
usage error). Only `split` writes, and only new files.

```sh
node tools/telegrams.ts compare ~/m2/b-ifh.trc ~/m2/b/kline-….jsonl
node tools/telegrams.ts timing ~/m2/b/*.jsonl
node tools/telegrams.ts split ~/m2/b/kline-….jsonl --out ~/m3/sessions
```

`recordings` compares one engine's libkline recording with another's, call by call (a script can
send its next step only on exit 0):

```sh
node tools/telegrams.ts recordings ~/m2/d/first/*.jsonl --with ~/m2/d/second/*.jsonl --labels first,second
node tools/telegrams.ts recordings NET-RUN/*.jsonl --with ZIG-RUN/*.jsonl --requests --labels net,zig
```

A session starts at each `open` and ends at its `close`; every event in between is a call. A
call is compared as text without its time (`t_us`, `start_us`): `concept` and its parameters,
`line` with baud, bits and parity, `dtr`/`rts`/`break` on or off, `interbyte` and its ms,
`purge`, `send` and its bytes, `recv` with the length it asked for and its two timeouts (not the
recorder's diagnostics `reads`, `reads_dropped`, `outq_start`, `inq_end` and `outq_end`, which
say how the bytes reached the host and differ from run to run; `kline/src/recording.zig`), `dsr`,
`refused` with all its fields, and an op this tool does not know with all its fields (so a newer
recorder is compared, not skipped). The `open` event is not a call, and its fields are not
compared: `path` names the device (it differs between two machines or cables doing the same
thing), `v` is the recording format, and `latency` is the adapter latency label the session asked
of the serial driver, which changes when bytes reach the host, not what crosses the cable; two
engines that asked for different latencies can still come out the same (`timing` prints each
file's latency). Whether a session reached its `close` is compared: one that ended at the next
`open` or at the end of the file (an engine or recorder that stopped) differs from one that
closed (`Session N reached its close on a but not on b.`, exit 1). Sessions that lack their close
on both sides are compared all the same, and a pass then says so in one more line (`N session(s) ended
without … close on both sides: both recordings are incomplete.`). What a `recv` received (and why it
failed) and what a `dsr` read are compared too, separately: the same call that returned something
else is a data difference. Each side's files are read one by one and their sessions joined in the
order given (a run's file names sort by time); sessions are paired in order, and their calls in
order. It prints each side's sessions and calls, then `All N calls are the same, and so is
everything they returned.`, or the first call that differs (session and call index from 0, both
sides' texts), or up to 20 data differences and their count. Labels default to `a,b`.

Exit 0 only when both sides have as many sessions, at least one call was compared and nothing
differs: two sides with no session, or with sessions holding no call, are not the same (exit 1,
"Nothing was compared"). Exit 1 when they differ; exit 2 on a usage error (no file on a side,
`--labels` not two different names, an unknown flag, the same file on both sides through any path,
link or hard link: a recording is never compared with itself) or a file it cannot read or parse (an
event before the file's first `open` or after a `close`, a line that is not an event; the error
names the file and the line).

`--requests` drops every `recv` and `dsr` from both sides before comparing, and compares nothing
they returned: what is left is what the engine did to the line and what it sent (`All N line
changes and sends are the same; receives and what they returned were not compared.`). It is for
recordings that cannot match receive for receive: one made before 2026-12-04 has no `want` or
timeouts in its receives and no receive for one that got nothing, and one made before libkline's
recording format 2 has no DSR reads.

Recording formats. From format 3 every `send` carries `concept`, the
protocol concept in force (null or absent when none was declared). Each session's format is its
own `open`'s `v` (1 when absent; a `v` that is not a whole number from 1 is an error naming the
line), and the rule is decided per session pair, so a file whose sessions differ in format is
handled session by session. In a pair where exactly one side is format 3 or later, a `send` is
compared by its bytes alone: its `concept` is left out of its text on both sides, and only that
field of only that op (a `send`'s other fields, a `refused`'s `concept` and every other call are
compared as always). One line after the counts says so, naming each side's formats:

```
Recording formats differ (zig-e: format 2, zig-f: format 3): each send is compared by its bytes alone, without the concept recorded since format 3.
```

When only some pairs cross, it ends `… (a: formats 2 and 3, b: format 3) in 1 of 2 session pairs:
in those, each send is compared …`. A send whose bytes differ is still a difference, shown without
its concept. Between two format 3 sessions the concept is part of the send
(`send … {"concept":271}`), so a concept difference is a difference; between two older ones nothing
changes and no line is printed.

`timing`'s tenth column, `gap ms min/median/max`, is the time from the last receive before a send
to that send, in the same session (`-` when no send follows a receive). The last two read the
recorder's diagnostics (device recordings from 2026-12-11; `-` in older ones and in recordings of a
replay): `first read ms`, from the file's first send to the first `read()` that returned bytes
after it, which is when a late first echo actually reached the engine; and `first receive's
queues`, what that send's first receive recorded: the tty's unsent bytes at its start and, when
it ran out of time, its unread and unsent bytes at the end (`?` for a query the driver refused). The
send's time is written after its write returns, so with an inter-byte delay the gap includes the
paced write of the whole telegram. `timing` reads each file's sessions as `recordings`
does, and a file it cannot read that way is an error on stderr and exit 1 (the other files' rows
still print): an event
before the first `open`; an event after a `close`, before the next `open`; a `send` or `recv` whose
hex is not whole bytes; an `op` with a space in it; a line that
is not JSON or not an event object; and a file it cannot read. A session cut short (no `close`) is
still read.

Every command reads only regular files (a link to one is followed): a folder, FIFO, socket or device
given as a trace or a recording is refused before it is opened, `<path>: not a regular file (a
FIFO)` on stderr and exit 2 (`timing` still prints the other files' rows; `split` writes nothing).

On a Node without `import.meta.main` (before 24.2) `telegrams.ts` refuses to run, exit 1, for every
command.

## One MCP tool call (`mcp-call.ts`)

One tool call through this checkout's built MCP server
(`server/dist/index.js`, started with the same Node over stdio). **The tool call may talk to the
car**: run it only at the car, with the owner's go for that session, or on a replay build. Needs
the MCP server (`server/`) built (`npm --prefix server run build`): the caller builds first, because what runs is
the build in `server/dist`, whatever `server/src` holds, and the tool does not compare them. It
writes only `--out`; the server it starts writes where its environment says (below).

It does, once each and never again: list the server's tools (if `bridge_health` or the tool is
missing, that is an error and nothing is called), call `bridge_health`, then call the tool, given 120 s, only when the health plainly
says all is well. `--engine NAME` is required: the health must name exactly that engine, in
exactly one line that starts (after leading white space) `Engine: NAME ` (the server's `Engine:
NAME VERSION, libkline …` line); another engine, two `Engine:` lines or none block the call, with
what the health named. With `EDIABASD_PATH` and `ediabasdPath` unset the server starts the
checkout's pinned Zig build; either can name another engine, which this check catches. A health
line that starts with `WARNING` in any letter case (after leading
white space) blocks the call unless it starts with the text of an `--allow-warning`, compared
exactly: the start of the line, never a word inside it, so a holder line naming a replay binary
still blocks. An `--allow-warning` must start with `WARNING:` and a word after it (`replay` or
`WARNING:` alone is a usage error: it would lift every block). A `bridge_health` that answers an
error blocks the call too, with its first line, and so does one with no text or only blank lines
(`bridge_health said nothing`). A tool that times out or a server that goes away is reported on
stderr with what `bridge_health` said before the call: the read may have reached the car, and the
tool is not called again.

The server gets this process's whole environment, so the caller chooses the backend, the engine
and every place the server writes. For example, a fault read (`zig-faults`), with the Mac
server's data, history and audit log in its own folders under `~/m2/e`:

```sh
EDIABAS_BACKEND=native EDIABASD_PATH=$ZIG XDG_CONFIG_HOME=$E/xdg-mcp EDIABAS_DATA_DIR=$E/mcp-data \
  EDIABAS_HISTORY_FILE=$E/mcp-data/last-reads.json EDIABAS_AUDIT_LOG=$E/mcp-audit.log \
  node --import ./tools/ts-resolve.mjs tools/mcp-call.ts --engine ediabasd-zig --must-pass \
  --tool ediabas_read_faults --args '{"ecus":["NVE_65"]}' --out $E/zig-faults.txt
```

It sets no `XDG_STATE_HOME`, by design: the engine the server starts (car mode) keeps its own
audit lines and `variants.json` in the owner's state folder, where its latch is, so both engines
share one latch. Only the Mac server's own data, history and audit log are the run's.

A call can be kept in a file of `tools/sessions/` (`{ "tool": …, "args": { … } }`;
[sessions/README.md](sessions/README.md)): a script passes `.tool` to `--tool` and `.args` as
compact JSON to `--args`. `tools/sessions/session-e-mcp.json` is the fault read above;
`tools/sessions/session-f-status.json` is `ediabas_vehicle_status` with no arguments, which with no
`voltageSources` configured sends exactly `UTILITY STATUS_ZUENDUNG`, `UTILITY STATUS_UBATT`,
`TMODE LESE_SPANNUNG_KL30` and `TMODE LESE_SPANNUNG_KL15` (`server/src/faults.ts`,
`runVehicleSplit`), session C's first four, as a test pins. On a replay build add
`--allow-warning "WARNING: this engine is a replay build"`; `--allow-warning` may
be given more than once.

`--must-pass`: an EDIABAS tool answers an item that did not read, such as a
fault read of a module that gave no answer, inside an answer that is not an error result, as an
indented `<label>: error: [code] …` line (or `<label>: error: <text>` for a request that failed
whole) or `<label>: no result returned` (`server/src/formatEdiabas.ts`, `itemSection`).
`ediabas_vehicle_status` writes each reading as such a line without the indent (`Cable KL30 (…):
error: [code] …`; `formatVehicle`), so for that tool the line counts at the start of a line too;
for every other tool only the indented line counts. A voltage source listed in `expectedSilent`
that does not answer reads `not answering, as expected` and is not a failure. With
`--must-pass` any such line, or an answer with no text, makes the exit **4**: the result is printed
and filed as always, and a line on stderr says the call was made and which item failed. Without
the flag such an answer is exit 0.

`--args` must be a JSON object. Before the server starts, `--out` must not exist (not even as a
dangling link) and its folder must exist and be writable. The result is printed to stdout first,
then written to `--out` once: `## bridge_health`, its text, `## <tool>`, then the tool's text or
`(not called: <the blocking lines, joined by "; ">)`. If that write still fails (a full disk, a
file put there meanwhile), the printed text is the record and a line on stderr says the file was
not written, why, and whether the call was made. A run that fails (a missing tool, a server that
does not start, a health that does not answer, a timeout) writes no file and says why on stderr;
the server's own log lines go to stderr too. A script that pipes the output (`| tee`) needs
`set -o pipefail` (or zsh's `setopt pipefail`) for these exit codes to reach it.

Exit codes: 0 the tool answered a result, 1 it answered an error result or the run failed, 2 a
usage error (no `--engine`, an `--out` that exists or cannot be written included; nothing was
started), 3 a `bridge_health` warning, error, silence or other engine blocked the call (whether or
not `--out` could be written), 4 (`--must-pass` only) the call was made and an item of its answer
did not read (do not repeat it), 5 the call was made and its result printed, but `--out` could not
be written (do not repeat it). On a Node without `import.meta.main` (before 24.2) it refuses to run,
exit 1. Exit 1 is a stop either way, but it says two things: an error result, or a timeout or lost
server (stderr says the read may have reached the car), means the call was made; a missing tool, a
server that did not start or a health that did not answer means nothing was called.

## A desk session through the MCP server (`mcp-desk.ts`)

A list of tool calls through this checkout's built
MCP server (`server/dist/index.js`, started with the same Node over stdio), **on a replay build
only**. Build the MCP server (`server/`) first (`npm --prefix server run build`): what runs is the build in
`server/dist`. The server gets this process's whole environment, as with `mcp-call.ts` (whose
server start, result text and 120 s per-call limit this tool reuses), so the caller chooses the
backend, the engine (`EDIABASD_PATH`, a replay build) and every folder the server writes. Before
the server starts it requires `EDIABAS_BACKEND=native` and `EDIABASD_PATH`, `EDIABAS_AUDIT_LOG`,
`XDG_CONFIG_HOME` and `XDG_STATE_HOME` set, else exit 2 naming what is missing, so a forgotten
export cannot write to the owner's audit log (`~/Library/Logs/ediabas-bridge/audit.log`) or state
folders. `EDIABAS_DATA_DIR` and `EDIABAS_HISTORY_FILE` are not required: without a data folder a
replay build's server answers every `ediabas_*` call `[config_error]`, which a desk session can
check on purpose. To show nothing reached the owner's folders, list
`~/.local/state/bimmer-bridge`, `~/Library/Application Support/ediabas-bridge` and
`~/Library/Logs/ediabas-bridge` before and after a run. The tool itself writes only `--out DIR`.

```sh
EDIABAS_BACKEND=native EDIABASD_PATH=$ZIGR XDG_CONFIG_HOME=… XDG_STATE_HOME=… EDIABAS_DATA_DIR=… \
  EDIABAS_HISTORY_FILE=… EDIABAS_AUDIT_LOG=… \
  node --import ./tools/ts-resolve.mjs tools/mcp-desk.ts --calls calls.json --out DIR
```

`--calls` is a JSON array of `{ "tool": NAME, "args": { … } }` (`args` may be left out). It lists
the server's tools first: a server without `bridge_health` (another server, an
older build) or without a tool of the list is refused, and nothing is called. Then it calls
`bridge_health`, and **nothing else unless a line of its text starts, at its first character, with
`WARNING: this engine is a replay build`** (`REPLAY_WARNING`, `server/src/format.ts`; the words
inside another line, such as a path or a holder line, do not count). An engine that is not a
replay build (an installed one, or the checkout's pinned Zig build, which the server starts when
`EDIABASD_PATH` is unset) never shows it. Then each call once, in order: a tool the server tells a model to repeat
(`ediabas_sweep`, `ediabas_census`: "repeat until done") is still called once per entry, so to
run one to the end, repeat its entry in the list until the last text says it is done (or pass
the same explicit `budgetSeconds` to each; where a slice ends depends on wall time). A call
that throws (a timeout, a lost server) stops the rest, which are recorded as skipped, so a
half-run is never read as a whole one. An error result is not a throw: its text is recorded and
the run goes on.

`--out DIR` must not exist and its folder must be writable, checked before the server starts.
After the run DIR holds `00-bridge_health.txt`, then `<nn>-<tool>.txt` per call: the tool's text
as it came (so `diff -r` of two engines' folders compares the answers), or `(skipped: …)` or
`(no result: …)`. One line per call on stdout says what happened to it, an error result included.
A run that fails before `bridge_health` answers writes nothing.

Exit codes: 0 every call was made (error results included), 1 a call threw (the rest skipped),
the server did not start, `bridge_health` or a listed tool is missing, or DIR could not be
written, 2 a usage error or an incomplete environment (nothing was started), 3 `bridge_health` did
not show the replay warning (nothing else was called; DIR holds its text and the skipped calls).

The server does not pass `DOTNET_ROOT` on to the engine, so the .NET replay build
started bare ends `engine_unavailable` (the runtime not found;
[m3-results.md](../docs/history/results/m3-results.md), section 69). Give
`EDIABASD_PATH=reference/reference-replay.sh` (an absolute path): it is `reference/reference-engine.sh
--replay`, which sets `DOTNET_ROOT` (the caller's, else Homebrew's dotnet@10) and `exec`s
`reference/harness/ediabasd-replay/bin/Release/net10.0/ediabasd-replay` with the server's arguments; unbuilt, it
exits 78 and prints the build command.

## Trip recordings as a corpus (`m2-corpus.ts`, corpus e)

Talks to nothing. `build` splits every `*.jsonl` of `--recordings` (but names starting with `.`,
such as macOS's `._` files) into sessions (as `telegrams.ts split`), in file-name order then
session order, and pairs session k with job k of `--jobs` (a trip's job list,
`tools/sessions/session-*.json`), the list taken `--repeat N` times over (default 1). It writes
`OUT/sessions/<trip>-<kk>.jsonl` (kk from 01) and then `OUT/jobs-<trip>.json`, a `coverage run`
job list of one run per session (`run` `<trip>-<kk>`, `sgbd` the job's `ecu`, `jobs` its one
job), and prints counts only: sessions per file, then the totals. It writes nothing unless the
sessions and jobs are the same number, and never overwrites: an output that exists or an input it
cannot read writes nothing and exits 1 (2 on a usage error, or on a `.jsonl` or a `--jobs` that is
not a regular file: a folder, FIFO, socket or device, named on stderr). The job list is written last, so a
folder that holds it holds the whole build; if a write fails, it says so in one line, writes no
job list, removes the session files it wrote (naming any it could not) and the folders it made
(when empty), and exits 1.

A recording whose receives carry no `want` (one made before 2026-12-04) cannot be replayed
strictly as recorded, so the .NET engine replays each session leniently with `--record`, which writes a derived recording per run, and
both engines then replay the derived recordings strictly and are compared exactly (what the
trips' recordings hold, and which job list each ran:
[desk tools notes](../docs/history/research/2026-12-desk-tools-notes.md#the-trips-recordings)).
A lenient-mismatch warning on the first command means the pairing is wrong or the job did not run
here as it ran at the car. Everything stays under `~/m3/e`, never in the repo: a `C_FA_LESEN`
reply holds the VIN.

```sh
node tools/m2-corpus.ts build --trip c --recordings ~/m2/c --jobs tools/sessions/session-c.json --out ~/m3/e
$D run --project reference/harness/coverage -- run --jobs ~/m3/e/jobs-c.json --ecu ~/ediabas-ecu/Ecu --interface replay \
  --replay-dir ~/m3/e/sessions --record ~/m3/e/derived --out ~/m3/e/net-c.jsonl
$D run --project reference/harness/coverage -- run --jobs ~/m3/e/jobs-c.json --ecu ~/ediabas-ecu/Ecu --interface replay \
  --strict-replay-dir ~/m3/e/derived --out ~/m3/e/net-c-strict.jsonl
ediabasd/zig-out/dev/ediabasd-run run --jobs ~/m3/e/jobs-c.json --ecu ~/ediabas-ecu/Ecu --interface replay \
  --strict-replay-dir ~/m3/e/derived --out ~/m3/e/zig-c.jsonl
$D run --project reference/harness/coverage -- compare ~/m3/e/net-c.jsonl ~/m3/e/zig-c.jsonl --labels net,zig --exact
```

`$D` is the .NET 10 `dotnet` ([docs/development.md](../docs/development.md#prerequisites)).

## Engine comparison (`engine-diff.ts`)

Asks the .NET `ediabasd` (the reference, on EdiabasLib) and the Zig `ediabasd` (reads SGBD
files directly) the same read-only questions about every file `ecus` lists, and reports where
the answers differ (`engine-diff-lib.ts`). **This mode sends only `ecus`, `describe` and
`describeFile`**, which read files and open no cable; its client cannot send `job` or `jobs` (the
`jobs` and `screen` modes below can, to replay builds only).
Each engine runs with `XDG_STATE_HOME` set to a fresh temp directory of its own, so no audit
log, latch or variant cache of the owner's is touched (and a group's `describe` is `needs_car`).
Besides those temp folders the tool writes only `--out` (and, in the modes below, `--state DIR`
when given).

Both engines must list the same files first. Per file: the `describeFile` list, the
`describeFile` list with `detail: true` (every job's `arguments` and `results`; its differences
are labelled `describeFile detail` and counted under `describeFile`) and the `describe` list,
each compared whole; for `--jobs N` jobs spread over the file, `describe` and `describeFile` of the
job; for `--tables N` tables, `describeFile` of the table. `durationMs` is not compared; two
errors that differ only in `message` are counted as `message_only`. One JSON line per ECU
(`same`, the first 20 `differences` as `{ request, path, net, zig }`, `differenceCount`, counts
per method, and `classes`: differences counted by method and path without indexes). The counts
are per request, so a difference in a file's plain job list that the detail list also carries is
counted again under it (and again under `describe` or `describeFile job=` when their answers carry
the same field): one broken file can count more than once. ECUs
already in `--out` are skipped, so a run resumes. It ends with a tally of the whole file and
exits 1 when anything differed, 2 when the listings differ. Results:
[m3-results.md](../docs/history/results/m3-results.md). Outputs from the owner's Ecu folder stay under
`~/m3/`, never in the repo.

```sh
(cd ediabasd && zig build)
DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec /opt/homebrew/opt/dotnet@10/bin/dotnet build reference/engine/ediabasd-net -c Release
node tools/engine-diff.ts --net reference/engine/ediabasd-net/bin/Release/net10.0/ediabasd \
  --zig ediabasd/zig-out/bin/ediabasd --config CONFIG.json --out ~/m3/engine-diff.jsonl \
  --jobs 3 --tables 2 [--only NAME]… [--limit N] [--dotnet-root DIR] [--timeout SECONDS]
```

### `jobs` and `screen`: job requests, to replay builds only

Two more modes send `job` and `jobs`. **Jobs are sent only to an engine that says its cable is
a recording**: every engine child is asked `health` first, and is stopped with nothing else sent
unless `cable.state` is exactly `"replay"`. Only the replay builds (`ediabasd-replay`, one per
engine) say so; the installed binaries never do, so pointing the tool at one sends it `health`
and nothing more (exit 2). Each engine gets its own config, since the recording it replays is a
config key (`"replay"`).

```sh
node tools/engine-diff.ts jobs   --net BIN --zig BIN --config-net FILE --config-zig FILE --requests FILE.jsonl --out FILE.jsonl \
                               [--state DIR] [--dotnet-root DIR] [--timeout SECONDS]
node tools/engine-diff.ts screen --net BIN --zig BIN --config-net FILE --config-zig FILE --out FILE.jsonl \
                               [--only NAME]… [--limit N] [--state DIR] [--dotnet-root DIR] [--timeout SECONDS]
```

- `jobs`: each line of `--requests` is `{ "method": "job" | "jobs", "params": {…} }`, sent to
  both engines in order. One line per request: `{ index, request, same, class, differences, net,
  zig, recording: { net, zig } }`, where `net` and `zig` are the error code (null for an answer)
  and `recording` holds the engine's `ediabasd: recording:` stderr lines for that request (the
  ones it wrote after the previous answer and up to this one: stderr is read joined to stdout, in
  the order the engine wrote them). Answers are compared without any `durationMs`; a difference
  in the recording lines is a difference.
- `screen`: for every file `ecus` lists (both engines must list the same), the `describe` list;
  for every job either engine lists, `describe ECU JOB` (both `descriptionHash` values and the
  `review`), then `job` with no `args` and, when either `describe` shows an argument, `job` again
  with `args` `"0"`. One row per `job` request: `{ ecu, job, args, hash: { net, zig }, net, zig,
  class, differences }`. Each engine's recording lines for the request are compared as in
  `jobs`: their differences (`recording[N]`) follow the answer's. A file whose
  `describe` list fails on either side also gets a row with `job` `""`: the two list answers
  compared (two equal failures are `same`, as two group files with an empty variant cache are). Rows
  are written as they are made.
- Classes (`classifyScreen`): the two sides are judged by different sets.
  `ZIG_STARTED_WHAT_NET_REFUSED` when the .NET answer says the job was not started and the Zig
  answer is not one of the five `REFUSALS` (any other Zig answer, `not_run` and `cable_in_use`
  included, may follow a job that started); `zig_refuses_more` when the Zig answer is one of
  `REFUSALS` and the .NET answer does not say "not started"; `both_refuse` when both do, with
  different codes. For the .NET side, "not started" (`notStarted`) is every answer it gives
  before a job runs: the refusals (`REFUSALS`:
  `job_not_allowed`, `job_needs_review`, `ecu_not_found`, `bad_request`, `policy_unavailable`),
  `not_run`, `variant_changed`, `ediabas_unavailable`, the cable-open failures (`cable_not_found`,
  `cable_in_use`, `cable_unsupported`, `cable_permission`), `job_not_found`, `sgbd_unreadable`,
  `ediabas_error` with `errorCode` 98 (SYS-0008, its answer to a job its file does not list), and
  `frame_refused` from the latch (`details.latched`). So a job only the Zig engine lists and runs
  is the stopping class. One exception: a Zig answer identical to the .NET
  not-started answer once durations are stripped (same code, message and details; a message
  alone differing is not enough) is `same`, since the Zig engine stopped where the reference
  did: both answer `cable_not_found` for a job that reaches an absent cable (an empty folder
  source, or a folder past its last recording), and both answer the latch's `frame_refused`
  after a refusal. Otherwise `same`, `message_only` or `different` as the answers compare (the
  tool's own `engine_timeout` or `engine_exited` is never `same`). Unequal hashes, reviews or
  recording lines make a row `different`. A `jobs` request's class is the worst of its answers' and
  its items'.
- `latched`: both engines answered the row from a latch that was already set
  (`frame_refused` with `details.latched`: every job is refused before it runs), so **the row
  compared nothing**. The refusal that sets the latch (`frame_refused` with the gate's
  `errorCode` 9005, no `latched`) is a real comparison and keeps its class; a latch on one side
  only is a difference (with the .NET side latched, the stopping class). The tally counts these
  rows on a line of their own (`latched, NOT compared: N`), the first one is said once on stderr
  with the row that set the latch, and a run with any latched row never exits 0. A run whose
  engines start latched (a kept `--state` whose state folders hold a latch: their `health` says
  so) says so before it asks anything. The latch stays in `--state DIR` across runs: screen
  what is left with `--only` and a fresh `--state` folder for each part.
- `--state DIR`: `DIR/net` and `DIR/zig` are the engines' `XDG_STATE_HOME`, kept after the run,
  so a variant cache can be seeded; without it each engine gets a fresh temp folder, removed
  after. A folder under the owner's `~/.local/state` (or `$XDG_STATE_HOME`) is refused, compared
  as resolved paths.
- Both resume past what `--out` holds. `jobs` matches each row by its index and its request, and
  refuses an `--out` made from other requests (exit 2, no engine started). `screen` reads every
  file's lists again and skips a request only when `--out` holds its row (file, job, with or
  without args; the file's list row); `--limit` counts the files that gained rows. A torn last
  line of `--out` (a run stopped mid-write) is reported, left out of the tally, and its request
  asked again (it is cut off before the next row is written); a line that does not parse with a
  line after it is an error.
- Both end with a tally by class of the whole `--out` (in `screen`, job requests and failed file
  lists counted apart) and exit 1 when anything differed, any row is `latched`, or when
  nothing was asked (no request run; no job request screened), **3 when any row is
  `ZIG_STARTED_WHAT_NET_REFUSED`** (the stopping class: the Zig engine started a job the .NET
  engine did not; 3 wins over 1), 2 on a usage error, a refused `--state`, an `--out` of other
  requests, an engine that is not a replay build, or listings that differ. When the listings
  differ, or an error stops the run (a replacement engine that is not a replay build, a failed
  write), `--out` is still tallied, and the exit is 3 when a stopping row is there, else 2. At most
  20 differences are kept per row.
- In `screen`, the tally splits the job rows that are `same` by what was compared, read from the
  .NET error code: `refused by name on both, before the job ran` (one of `REFUSALS`), `stopped on
  both before the job reached the car` (the rest of the not-started codes: `cable_not_found`,
  `not_run`, `sgbd_unreadable`, …), `the same error on both, from the job or the engine` (any other
  code), and `results compared` (an answer on both; always printed, 0 included). A run in which no
  job answered with a result on both engines prints `no job result was compared: …`. This is print
  only: such a run still exits 0 when every row is `same`, so read these lines before taking a 0 as
  a comparison of what the jobs read.
- Before a `screen` of the owner's Ecu folder (what a run on the fixtures showed;
  [desk tools notes](../docs/history/research/2026-12-desk-tools-notes.md#where-the-screen-notes-come-from)):
  - DS2 files (the gate refuses the DS2 concept) latch BOTH engines on a source that opens (a
    recording file, a folder that still has files, an empty file): the first DS2 job that passes
    the screen runs INITIALISIERUNG, its DS2 `xsetpar` reaches the gate, and every later row is
    `latched`. Screen the DS2 files in a run of their own (`--only`), after the rest, each part
    with a fresh `--state` folder.
  - On an empty-folder source (no recording: every open fails as no device) they do not latch:
    INITIALISIERUNG stops at `xconnect` before the concept reaches the gate, and both engines
    answer `cable_not_found`, which is `same` when the answers are identical. Such a row
    compares the screen and where the job stopped, not a result; the tally counts it under
    `stopped on both before the job reached the car`, and `results compared` shows how few rows
    compared a result.
  - A job that runs offline and never ends (as `fix_job.prg`'s `STATUS_ENDLOS`) costs each engine
    its own job timeout (`jobTimeoutSeconds`, 30 s by default), one engine after the other;
    `--timeout` must be longer, or the tool's own `engine_timeout` makes the row `different`.
  - An `engine_timeout` whose span stalled (a 1 s heartbeat that missed its tick by more than
    2 s: the host slept or the tool's process was stopped) ends its message with `(the host slept
    or the process was stopped for about N s during this span)`: rerun that row. Node's monotonic
    clock counts sleep on macOS, as wall time does, so only a heartbeat sees it.
- A bare `--net`/`--zig` name is the file in the working folder (never looked up on `PATH`).
  Whatever an engine supplies (a code, a message, a name) reaches the terminal with control
  characters shown as `\uXXXX`.

## The replay builds (`ediabasd-replay`)

Engine reference, not a desk tool: what the replay builds the tools above start are, and how
they differ. One per engine, each its engine's command line (`serve`, `health`, `job`, the rest) with a
recording in place of the cable. Neither is installed or reached by the default build of its
engine, and neither installed binary reads their keys (an installed `ediabasd` given either
key stops with `config: unknown key`):

```sh
DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec /opt/homebrew/opt/dotnet@10/bin/dotnet build reference/harness/ediabasd-replay -c Release
(cd ediabasd && zig build replay)   # every test first; then zig-out/dev/ediabasd-replay
```

The `dotnet build reference/harness/ediabasd-replay -c Release` line also rebuilds
`reference/engine/ediabasd-net/bin/Release/net10.0/ediabasd`, the reference engine that
`reference/reference-engine.sh` starts, from
whatever branch the checkout holds: run it in a worktree of its own, never in the shared main
checkout.

- `"replay"` (required): a recording file, which every Live replays from its first event (a
  file of no bytes is the empty replay: every open succeeds and nothing answers), or a folder
  whose `*.jsonl` files the Lives take in name order, one per Live, every Live past the last
  failing as no device (`cable_not_found`). A Live is one request that runs a live job; a job
  that hangs up and connects again opens the same recording again from its first event. A
  missing or empty key, or one that names neither a file nor a folder, is
  `config: this is a replay build; "replay" is required` (exit 78).
- `"replayStrict"` (optional, `true` or `false`): a strict replay fails at the first call that
  is not the recording's next event, and says what was left.
- When a Live ends (once per request, however many sessions its job opened), the build writes
  to stderr `ediabasd: recording: <the first mismatch>`; lenient with `recordDir`, also that the
  recording written lacks that send and every later one; under `replayStrict`,
  `ediabasd: recording: <n> events left in <file name>` (the last session's count).
- `health` says `cable.state` `"replay"` and `cable.port` the source; that is what the tools
  that send jobs check first (above; `car-compare.ts --rehearsal`, `mcp-call.ts`), and
  the MCP server's format prints a warning on it.
- `XDG_STATE_HOME` must be set to a folder of the build's own (not the default under `HOME`):
  the build writes a `replay-build` marker into an empty or absent state folder, and refuses one
  that holds anything without it. Its audit origins start `replay-`.
- The Zig build also refuses, before anything opens it: a source or a folder's `*.jsonl` that is
  not a regular file (a link, a FIFO or a device node among them; hidden files are skipped), a
  recording larger than 64 MiB (the .NET build has only libkline's bound, 256 MiB, at its open),
  and a `recordDir` inside the Ecu
  folder or the recording folder. Each Live looks again when it begins, and its opens fail as no
  device when the file is no longer a regular file within the bound. A trailing slash on the
  source does not make it follow a link.
- What the Zig build does not defend: the file changing between that look and libkline's open
  of it by path. The path is a developer's own config.
- Write split names padded or joined (`"re" ++ "play"`) in tests of the installed build, never a
  plain word: the symbol and source checks look for the plain word, and a test that spells it
  would fail them, while one that splits it unevenly (`"rep" ++ "lay"`) hides nothing they read.

Where the two builds still differ, so that a comparison of them is read with these in mind:

1. A `*.jsonl` in the source folder that is a link to a folder: the Zig build refuses the whole
   source (exit 78); the .NET build leaves that entry out.
2. A source path that is itself a link: the Zig build exits 78 before anything opens it; the
   .NET build follows it. A comparison run on such a path stops visibly at the Zig side.
3. The audit origins: `replay-zig-stdio` and `replay-zig-cli` against the .NET build's
   `replay-stdio` and `replay-cli` (the prefix `replay-` and each engine's own names).
4. A recording larger than 64 MiB: the Zig build refuses it; the .NET build opens one up to
   libkline's bound, 256 MiB (`kline/src/recording.zig`, `max_load_bytes`), and fails a larger
   one's open as an I/O error.
5. A `recordDir` inside the Ecu folder or the recording folder: the Zig build refuses it.
