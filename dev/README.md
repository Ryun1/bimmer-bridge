# dev: tools for deploying and for testing without the car

`serve.py` (the Mac-side deploy server), the replay agent, the recording server, the fixture
scrubber and their tests. What each file is and how to run it:
[docs/development.md](../docs/development.md#the-dev-folder). The deploy server's contract:
[docs/deploy.md](../docs/deploy.md). Recorded fixtures: [fixtures/README.md](fixtures/README.md).

- `update-mac.sh` builds the native engine (`kline/`, then `ediabasd/`, Zig 0.16.0) and the Mac
  server: `dev/update-mac.sh [--no-pull] [--no-engine | --engine-only]`
  ([docs/install.md](../docs/install.md#updating-the-mac-side)).
- `reference-engine.sh` is a value for `ediabasdPath` (or `EDIABASD_PATH`, which wins): it starts
  the .NET reference engine (`engine/ediabasd-net`'s Release build) with `DOTNET_ROOT` set (from
  Claude always Homebrew's dotnet@10, as the server passes none), the way back from the Zig engine
  ([docs/development.md](../docs/development.md#the-native-backend)); unbuilt, it exits 78 and
  prints the build command.
  `reference-replay.sh` (`reference-engine.sh --replay`) does the same for the .NET replay build
  (`dev/ediabasd-replay`), for a desk run through the MCP server (below, `mcp-desk.ts`).
- `preflight-check.ts` (`node --import ./dev/ts-resolve.mjs dev/preflight-check.ts regression|warm`)
  serves both backends, as the config's `backend` says: on native it asks the engine at
  `ediabasdPath` only `health` and `describeFile`, so it reads SGBD files and opens no cable, and
  its cache stamp is the engine's name and version, as the MCP server's is.

## Car comparison (`car-compare.ts`, M2)

`run` sends a job list (`dev/m2/session-b.json`, `session-c.json`) through one side, each job
alone and once, one JSON line per job (an empty list is an error: nothing is sent, exit 1). **It
talks to the car**: only at the car, with Ryan's go for that session (M2 plan, tasks 8 and 9).
Before the first job it checks the side: the VM agent answers and no BMW tool holds the cable, or
`ediabasd`'s cable is `free`. An existing `--out` is never overwritten: before the side starts,
nothing may be at `--out` (a dangling link included) and its folder must exist and be writable, as
for `mcp-call.ts`. A job's line that still cannot be written (a full disk) is printed instead, with
a line saying it is that job's only record, and the run stops after that job (exit 1; a refusal or a
stop below keeps its own code). `compare` pairs two runs job by job (the same `ecu`, `job`, `args`
and `results` at each index, else it stops with an error, exit 1: not the same job list): result
sets per set by field name (type and value), system results and `durationMs` ignored, EdiabasLib's
extra `GRUPPE`/`FAMILIE` ignored, `variant` and `jobStatus` compared, and a native
`BIP-0007`/`BIP-0011` noted as the EDIABAS 7.7.3 emulation difference. It also counts IFH-0003 per
side.

```sh
node dev/car-compare.ts run --side vm --jobs dev/m2/session-c.json --out ~/m2/c-vm.jsonl
node dev/car-compare.ts run --side native --ediabasd-config ~/m2/ediabasd-c.json --jobs dev/m2/session-c.json --out ~/m2/c-native.jsonl
node dev/car-compare.ts compare ~/m2/c-vm.jsonl ~/m2/c-native.jsonl
```

Needs `mac-mcp` built (`npm run build`) and, for native, `ediabasd`'s Release build. Outputs stay
under `~/m2/`, never in the repo: a `C_FA_LESEN` reply holds the VIN.

Trip E's flags for `run` (the job loop is `runJobs` in `car-compare-lib.ts`, tested with a fake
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
  `REF`'s lines must match the list's `ecu`, `job`, `args` and `results` (a run now writes a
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
**exit 3**. Without `--must-pass` or `--expect` a failure does not stop the run, as before.

`compare A.jsonl B.jsonl [--labels a,b] [--exact]`: `--labels` names the sides in every line
(default `VM,native`), and the kinds with them (`vm_error` prints as `a_error`, `native_error`
as `b_error`; with no `--labels` the kinds print `vm_error` and `native_error`, as before).
`--exact` is for two EdiabasLib runs: `GRUPPE` and `FAMILIE` are compared, no emulation note is
added, and a `both_error` whose messages differ gets a `message` difference line. Even under
`--exact`, system results (`systemResults`) and `durationMs` are not compared: only `variant`,
`jobStatus` and the result sets are (whether system results belong in the trip's "every result" is
the plan's choice, not made here). Exit 0 only when both runs have jobs, the same number, and every
job is a `match`: two runs of different lengths (the "differ in length" line), or an empty run,
exit 1.

Exit codes: `run` 0 every job sent, 3 a refusal, 4 the engine lost or ended, or a failure the
reference did not have, 1 any other error **including a usage error** (an unknown flag,
`--engine`/`--rehearsal` with `--side vm`, `--must-pass` with `--expect`, `--must-pass`/`--expect`
on the native side without `--engine`). On a Node without `import.meta.main` (before 24.2) the tool
refuses to run, exit 1. Exit 1 is a stop either way, but read the lines: with no
`STOPPED after job N` line (a usage error, `--out`, the job list, the reference, the side's start or
its check) nothing was sent; after one (a send that threw, a line that could not be written) job N
may have reached the car. `compare` 0 a pass, 1 not, **2 a usage error**.

## Gate screen (`gate-screen/`, M2)

Opens no device. For each SGBD named, runs every job the policy allows by name that takes no
argument through EdiabasLib and `KlineInterface` into an empty libkline replay, and reports what
libkline's frame gate did with the first telegram: refused (with its service byte), let through,
or nothing sent. An SGBD whose `INITIALISIERUNG` sends first is reported as not screened past
it; a group is screened by its identification telegram. `--with-args SGBD:JOB` also runs a job
whose arguments are optional. `--refused` writes the refused pairs for `dev/m2/gate-refused.json`
(names and service bytes only), which the job-list test checks every M2 list against. Results:
[m2-results.md](../docs/native/m2-results.md), section 2.

`--rows FILE` writes one JSON line per probe (format: [golden/README.md](golden/README.md),
`gate-rows.jsonl`); `ediabasd-run gate-screen --ecu DIR --rows FILE [--with-args SGBD:JOB]...
SGBD...` (`ediabasd/src/dev/gate_screen.zig`) writes the same rows for the Zig engine, so `diff`
compares the two engines. Where they differ by design: a row whose job sets D-CAN (decision J,
the Zig engine answers IFH-0014), `nothing_sent` when nothing was sent before, else with the
first telegram's outcome. The Zig tool also prints, totals only, the longest parameter block
an `xsetpar` was handed and how many SGBDs ran `xsetpar` with IFH-0041 masked, counted on the
paths the probes reached. Each writes only its own files, and each refuses an output inside
DIR (exit 2).

```sh
DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec /opt/homebrew/opt/dotnet@10/bin/dotnet build dev/gate-screen
DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec dev/gate-screen/bin/Debug/net10.0/gate-screen \
  --ecu ~/ediabas-ecu/Ecu --out ~/m2/gate-screen.json --refused dev/m2/gate-refused.json \
  --with-args E60:IDENT_FUNKTIONAL --with-args E60:FS_LESEN_FUNKTIONAL NVE_65 CAS …
(cd ediabasd && zig build runner)
ediabasd/zig-out/dev/ediabasd-run gate-screen --ecu ~/ediabas-ecu/Ecu --rows ~/m3/d/zig.jsonl \
  --with-args E60:IDENT_FUNKTIONAL --with-args E60:FS_LESEN_FUNKTIONAL NVE_65 CAS …
```

## Telegrams (`telegrams.ts`, M2)

Talks to nothing. `compare` sets EDIABAS's IFH trace from the VM (`IfhTrace = 3`) against a
`libkline` recording of the same read: one exchange per `SENDECUTEL` block on the VM side, one
per `send` natively, checksums and the K-line echo aside; it prints the first exchange where they
diverge, with both sides' bytes. `timing` prints, per recording, its latency label, echo and
reply times (min / median / max ms), short reads and refusals. Echo times are not comparable
between recording formats: from format 3 (PR C) libkline stamps `send` before the write, so the
echo time includes the paced write (inter-byte time times the frame's length); format 2 stamped
it after the write. Compare echo times only between recordings of the same format. `split` writes
each recording's sessions (a session starts at each `open` event; lines before the first open go
with the first session) to `DIR/<stem>-s<N>.jsonl`, N from 1, even for a recording of one session,
and prints `<file>: N sessions` for each. An empty file has no session and writes nothing; a file
with no `open` is one session. It never changes its inputs and never overwrites: if an output file
exists, two inputs share a stem, or an input cannot be read, it writes nothing and exits 1 (2 on a
usage error).

```sh
node dev/telegrams.ts compare ~/m2/b-ifh.trc ~/m2/b/kline-….jsonl
node dev/telegrams.ts timing ~/m2/b/*.jsonl
node dev/telegrams.ts split ~/m2/b/kline-….jsonl --out ~/m3/sessions
```

`recordings` compares one engine's libkline recording with another's, call by call (trip E's
tripwire: the next step is sent only on exit 0):

```sh
node dev/telegrams.ts recordings ~/m2/d/first/*.jsonl --with ~/m2/d/second/*.jsonl --labels first,second
node dev/telegrams.ts recordings NET-RUN/*.jsonl --with ZIG-RUN/*.jsonl --requests --labels net,zig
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
on both sides compare as before, and a pass then says so in one more line (`N session(s) ended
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
recording format 2 (P1) has no DSR reads.

Recording formats (trip F, P1). Since format 3 (PR #95) every `send` carries `concept`, the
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
paced write of the whole telegram. Since trip E, `timing` reads each file's sessions as `recordings`
does, and a file it cannot read that way is an error on stderr and exit 1 (the other files' rows
still print), where before it printed a row or, for the last, stopped with a stack trace: an event
before the first `open`; an event after a `close`, before the next `open`; a `send` or `recv` whose
hex is not whole bytes (before, an odd digit was dropped); an `op` with a space in it; a line that
is not JSON or not an event object; and a file it cannot read. A session cut short (no `close`) is
still read.

Every command reads only regular files (a link to one is followed): a folder, FIFO, socket or device
given as a trace or a recording is refused before it is opened, `<path>: not a regular file (a
FIFO)` on stderr and exit 2 (`timing` still prints the other files' rows; `split` writes nothing).
Before, a folder was an error or a stack trace and a FIFO waited for a writer for ever.

On a Node without `import.meta.main` (before 24.2) `telegrams.ts` refuses to run, exit 1, for every
command: before, it exited 0 having compared nothing.

## One MCP tool call (`mcp-call.ts`)

Trip E's roadmap step 4 as one command: one tool call through this checkout's built MCP server
(`mac-mcp/dist/index.js`, started with the same Node over stdio). **The tool call may talk to the
car**: run it only at the car, with Ryan's go for that session, or on a replay build. Needs
`mac-mcp` built (`npm --prefix mac-mcp run build`): the caller builds first, because what runs is
the build in `mac-mcp/dist`, whatever `mac-mcp/src` holds, and the tool does not compare them.

It does, once each and never again: list the server's tools (if `bridge_health` or the tool is
missing, that is an error and nothing is called; `bridge_health` exists only on the native
backend), call `bridge_health`, then call the tool, given 120 s, only when the health plainly
says all is well. `--engine NAME` is required: the health must name exactly that engine, in
exactly one line that starts (after leading white space) `Engine: NAME ` (the server's `Engine:
NAME VERSION, libkline …` line); another engine, two `Engine:` lines or none block the call, with
what the health named. With `EDIABASD_PATH` unset or misspelt the server falls back to the .NET
build, and without this check the trip's "Zig MCP read" would pass on the wrong engine (ruling
P6-R10). A health line that starts with `WARNING` in any letter case (after leading
white space) blocks the call unless it starts with the text of an `--allow-warning`, compared
exactly: the start of the line, never a word inside it, so a holder line naming a replay binary
still blocks. An `--allow-warning` must start with `WARNING:` and a word after it (`replay` or
`WARNING:` alone is a usage error: it would lift every block). A `bridge_health` that answers an
error blocks the call too, with its first line, and so does one with no text or only blank lines
(`bridge_health said nothing`). A tool that times out or a server that goes away is reported on
stderr with what `bridge_health` said before the call: the read may have reached the car, and the
tool is not called again.

The server gets this process's whole environment, so the caller chooses the backend, the engine
and every place the server writes. The trip's step (`zig-faults`), with the Mac server's data,
history and audit log in its own folders under `~/m2/e`:

```sh
EDIABAS_BACKEND=native EDIABASD_PATH=$ZIG XDG_CONFIG_HOME=$E/xdg-mcp EDIABAS_DATA_DIR=$E/mcp-data \
  EDIABAS_HISTORY_FILE=$E/mcp-data/last-reads.json EDIABAS_AUDIT_LOG=$E/mcp-audit.log \
  node --import ./dev/ts-resolve.mjs dev/mcp-call.ts --engine ediabasd-zig --must-pass \
  --tool ediabas_read_faults --args '{"ecus":["NVE_65"]}' --out $E/zig-faults.txt
```

It sets no `XDG_STATE_HOME`, by design: the engine the server starts (car mode) keeps its own
audit lines and `variants.json` in the owner's state folder, where its latch is, so both engines
share one latch. Only the Mac server's own data, history and audit log are the trip's.

The trip's call is kept in `dev/m2/session-e-mcp.json` (`{ "tool": …, "args": { … } }`): a script
passes `.tool` to `--tool` and `.args` as compact JSON to `--args`. Trip F's status step is kept
the same way in `dev/m2/session-f-status.json` (`ediabas_vehicle_status`, no arguments); with no
`voltageSources` configured it sends exactly `UTILITY STATUS_ZUENDUNG`, `UTILITY STATUS_UBATT`,
`TMODE LESE_SPANNUNG_KL30` and `TMODE LESE_SPANNUNG_KL15` (`mac-mcp/src/faults.ts`,
`runVehicleSplit`), session C's first four, as a test pins. On a replay build (the
rehearsals) add `--allow-warning "WARNING: this engine is a replay build"`; `--allow-warning` may
be given more than once.

`--must-pass` (the trip passes it): an EDIABAS tool answers an item that did not read, such as a
fault read of a module that gave no answer, inside an answer that is not an error result, as an
indented `<label>: error: [code] …` line (or `<label>: error: <text>` for a request that failed
whole) or `<label>: no result returned` (`mac-mcp/src/formatEdiabas.ts`, `itemSection`).
`ediabas_vehicle_status` writes each reading as such a line without the indent (`Cable KL30 (…):
error: [code] …`; `formatVehicle`), so for that tool the line counts at the start of a line too
(trip F, open point 8: before, a failed reading passed `--must-pass`); for every other tool only
the indented line counts, as before. A voltage source listed in `expectedSilent` that does not
answer reads `not answering, as expected` and is not a failure. With
`--must-pass` any such line, or an answer with no text, makes the exit **4**: the result is printed
and filed as always, and a line on stderr says the call was made and which item failed (ruling
P6-R10). Without the flag
such an answer is exit 0, as before (task 7 step 7 expects that text on a bare cable).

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

The desk gate's sessions (plan 5, task 18): a list of tool calls through this checkout's built
MCP server (`mac-mcp/dist/index.js`, started with the same Node over stdio), **on a replay build
only**. Build `mac-mcp` first (`npm --prefix mac-mcp run build`): what runs is the build in
`mac-mcp/dist`. The server gets this process's whole environment, as with `mcp-call.ts` (whose
server start, result text and 120 s per-call limit this tool reuses), so the caller chooses the
backend, the engine (`EDIABASD_PATH`, a replay build) and every folder the server writes. Before
the server starts it requires `EDIABAS_BACKEND=native` and `EDIABASD_PATH`, `EDIABAS_AUDIT_LOG`,
`XDG_CONFIG_HOME` and `XDG_STATE_HOME` set, else exit 2 naming what is missing, so a forgotten
export cannot write to the owner's audit log (`~/Library/Logs/ediabas-bridge/audit.log`) or state
folders. `EDIABAS_DATA_DIR` and `EDIABAS_HISTORY_FILE` are not required: without a data folder a
replay build's server answers every `ediabas_*` call `[config_error]`, which the desk gate checks
once on purpose. To show nothing reached the owner's folders, list
`~/.local/state/bimmer-bridge`, `~/Library/Application Support/ediabas-bridge` and
`~/Library/Logs/ediabas-bridge` before and after a run.

```sh
EDIABAS_BACKEND=native EDIABASD_PATH=$ZIGR XDG_CONFIG_HOME=… XDG_STATE_HOME=… EDIABAS_DATA_DIR=… \
  EDIABAS_HISTORY_FILE=… EDIABAS_AUDIT_LOG=… \
  node --import ./dev/ts-resolve.mjs dev/mcp-desk.ts --calls calls.json --out DIR
```

`--calls` is a JSON array of `{ "tool": NAME, "args": { … } }` (`args` may be left out). It lists
the server's tools first: a server without `bridge_health` (another backend, another server, an
older build) or without a tool of the list is refused, and nothing is called. Then it calls
`bridge_health`, and **nothing else unless a line of its text starts, at its first character, with
`WARNING: this engine is a replay build`** (`REPLAY_WARNING`, `mac-mcp/src/format.ts`; the words
inside another line, such as a path or a holder line, do not count). An installed engine, reached
by a wrong `EDIABASD_PATH` or an unset one (the server then falls back to the .NET build), never
shows it. Then each call once, in order: a tool the server tells a model to repeat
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

Since plan 7 the server does not pass `DOTNET_ROOT` on to the engine, so the .NET replay build
started bare ends `engine_unavailable` (the runtime not found; m3-results section 69). Give
`EDIABASD_PATH=dev/reference-replay.sh` (an absolute path): it is `dev/reference-engine.sh
--replay`, which sets `DOTNET_ROOT` (the caller's, else Homebrew's dotnet@10) and `exec`s
`dev/ediabasd-replay/bin/Release/net10.0/ediabasd-replay` with the server's arguments; unbuilt, it
exits 78 and prints the build command.

## M2's recordings as a corpus (`m2-corpus.ts`, M3 corpus e)

Talks to nothing. `build` splits every `*.jsonl` of `--recordings` (but names starting with `.`,
such as macOS's `._` files) into sessions (as `telegrams.ts split`), in file-name order then
session order, and pairs session k with job k of `--jobs` (an M2 job list,
`dev/m2/session-*.json`), the list taken `--repeat N` times over (default 1). It writes
`OUT/sessions/<trip>-<kk>.jsonl` (kk from 01) and then `OUT/jobs-<trip>.json`, a `coverage run`
job list of one run per session (`run` `<trip>-<kk>`, `sgbd` the job's `ecu`, `jobs` its one
job), and prints counts only: sessions per file, then the totals. It writes nothing unless the
sessions and jobs are the same number, and never overwrites: an output that exists or an input it
cannot read writes nothing and exits 1 (2 on a usage error, or on a `.jsonl` or a `--jobs` that is
not a regular file: a folder, FIFO, socket or device, named on stderr). The job list is written last, so a
folder that holds it holds the whole build; if a write fails, it says so in one line, writes no
job list, removes the session files it wrote (naming any it could not) and the folders it made
(when empty), and exits 1. Trip D's
`first` and `second` each ran `session-b.json`'s one job; `session-b.json` ran twice on trip B
(`--repeat 2`).

What the trips' recordings hold, counted by key name (2026-12-06): no `open` event carries a
format version `v`, so all predate libkline's recording format 2, the first that writes a DSR
read; and only trip D's receives carry `want`, which a strict replay needs (trips B and C's have
none). So the .NET engine replays each session leniently with `--record`, which writes a derived
recording per run, and both engines then replay the derived recordings strictly and are compared
exactly. Trip D's sessions were also replayed strictly as recorded (`--strict-replay-dir
~/m3/e/sessions`, both engines): 3 of its 4 go as recorded; in the fourth the job reads DSR, and
the recording ends where the engine asks for it. A lenient-mismatch warning on the first command
means the pairing is wrong or the job did not run here as it ran at the car. Everything stays
under `~/m3/e`, never in the repo: a `C_FA_LESEN` reply holds the VIN.

```sh
node dev/m2-corpus.ts build --trip c --recordings ~/m2/c --jobs dev/m2/session-c.json --out ~/m3/e
$D run --project dev/coverage -- run --jobs ~/m3/e/jobs-c.json --ecu ~/ediabas-ecu/Ecu --interface replay \
  --replay-dir ~/m3/e/sessions --record ~/m3/e/derived --out ~/m3/e/net-c.jsonl
$D run --project dev/coverage -- run --jobs ~/m3/e/jobs-c.json --ecu ~/ediabas-ecu/Ecu --interface replay \
  --strict-replay-dir ~/m3/e/derived --out ~/m3/e/net-c-strict.jsonl
ediabasd/zig-out/dev/ediabasd-run run --jobs ~/m3/e/jobs-c.json --ecu ~/ediabas-ecu/Ecu --interface replay \
  --strict-replay-dir ~/m3/e/derived --out ~/m3/e/zig-c.jsonl
$D run --project dev/coverage -- compare ~/m3/e/net-c.jsonl ~/m3/e/zig-c.jsonl --labels net,zig --exact
```

## Describe comparison (`describe-diff.ts`)

M1 acceptance: `describe` from `ediabasd` matches the VM agent's for every `.prg`. For each
`.prg` (as `ediabasd ecus` lists them), it runs a list-mode describe with comments on both, and
compares them with `describe-diff-lib.ts`: durations are ignored; `ecu`, `variant`, `jobCount`,
job names in order, comments and verdicts are compared; when either side did not read a job's
description (`not_checked`), only the name and the verdict's `allowed` and `rule` are. One
JSON line per ECU goes to `--out` with its `kind` (`match`, `differ`, `verdict_only`, `vm_error`,
`native_error`, `both_error`); a second run skips ECUs already there.

**It runs EDIABAS in the VM** (and real EDIABAS runs each SGBD's INIT first), so it is a desk
session: the cable unplugged from the car, Ryan's go-ahead. Build `engine/ediabasd-net` and
`mac-mcp` (`npm ci && npm run build`) first: the tool loads the agent client from `mac-mcp/dist`.

```sh
node dev/describe-diff.ts --ecu-path ~/ediabas-ecu/Ecu --out describe-diff.jsonl [--only NVE_65] [--limit 20]
```

**Sample mode** for jobs a list run could not check (the VM agent's 60 s budget ran out before
their comments; issue #16): `--sample N --from FILE…` reads earlier `--out` files (a later
file's row for an ECU replaces an earlier one's) and, for each `differ` row, sends single-job
describes for N of the jobs whose comment only the VM lacked, spread over the SGBD. Each has its
own budget. One line per job, with `kind` as above plus `not_checked` (the VM still did not read
the description).

```sh
node dev/describe-diff.ts --ecu-path ~/ediabas-ecu/Ecu --out sample.jsonl --sample 3 --from full.jsonl --from recheck.jsonl
```

## Engine comparison (`engine-diff.ts`, M3)

Asks the .NET `ediabasd` (the reference, on EdiabasLib) and the Zig `ediabasd` (reads SGBD
files directly) the same read-only questions about every file `ecus` lists, and reports where
the answers differ (`engine-diff-lib.ts`). **This mode sends only `ecus`, `describe` and
`describeFile`**, which read files and open no cable; its client cannot send `job` or `jobs` (the
`jobs` and `screen` modes below can, to replay builds only).
Each engine runs with `XDG_STATE_HOME` set to a fresh temp directory of its own, so no audit
log, latch or variant cache of the owner's is touched (and a group's `describe` is `needs_car`).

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
[m3-results.md](../docs/native/m3-results.md). Outputs from the owner's Ecu folder stay under
`~/m3/`, never in the repo.

```sh
(cd ediabasd && zig build)
DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec /opt/homebrew/opt/dotnet@10/bin/dotnet build engine/ediabasd-net -c Release
node dev/engine-diff.ts --net engine/ediabasd-net/bin/Release/net10.0/ediabasd \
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
node dev/engine-diff.ts jobs   --net BIN --zig BIN --config-net FILE --config-zig FILE --requests FILE.jsonl --out FILE.jsonl \
                               [--state DIR] [--dotnet-root DIR] [--timeout SECONDS]
node dev/engine-diff.ts screen --net BIN --zig BIN --config-net FILE --config-zig FILE --out FILE.jsonl \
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
  `jobs` (ruling P5-R42): their differences (`recording[N]`) follow the answer's. A file whose
  `describe` list fails on either side also gets a row with `job` `""`: the two list answers
  compared (two equal failures are `same`, as two group files with an empty variant cache are). Rows
  are written as they are made.
- Classes (`classifyScreen`; ruling P5-R23): the two sides are judged by different sets.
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
  is the stopping class. One exception (ruling P5-R38): a Zig answer identical to the .NET
  not-started answer once durations are stripped (same code, message and details; a message
  alone differing is not enough) is `same`, since the Zig engine stopped where the reference
  did: both answer `cable_not_found` for a job that reaches an absent cable (an empty folder
  source, or a folder past its last recording), and both answer the latch's `frame_refused`
  after a refusal. Otherwise `same`, `message_only` or `different` as the answers compare (the
  tool's own `engine_timeout` or `engine_exited` is never `same`). Unequal hashes, reviews or
  recording lines make a row `different`. A `jobs` request's class is the worst of its answers' and
  its items'.
- `latched` (ruling P5-R39): both engines answered the row from a latch that was already set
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
- Before the owner's run (task 13's step 4 on the fixtures, `task-13-step4-report.md`):
  - DS2 files (the gate refuses the DS2 concept) latch BOTH engines on a source that opens (a
    recording file, a folder that still has files, an empty file): the first DS2 job that passes
    the screen runs INITIALISIERUNG, its DS2 `xsetpar` reaches the gate, and every later row is
    `latched`. Screen the DS2 files in a run of their own (`--only`), after the rest, each part
    with a fresh `--state` folder.
  - On an empty-folder source (no recording: every open fails as no device) they do not latch:
    INITIALISIERUNG stops at `xconnect` before the concept reaches the gate, and both engines
    answer `cable_not_found`, which is `same` when the answers are identical (P5-R38). Such a row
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

### The replay builds (`ediabasd-replay`)

One per engine, each its engine's command line (`serve`, `health`, `job`, the rest) with a
recording in place of the cable. Neither is installed or reached by the default build of its
engine, and neither installed binary reads their keys (an installed `ediabasd` given either
key stops with `config: unknown key`):

```sh
DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec /opt/homebrew/opt/dotnet@10/bin/dotnet build dev/ediabasd-replay -c Release
(cd ediabasd && zig build replay)   # every test first; then zig-out/dev/ediabasd-replay
```

The `dotnet build dev/ediabasd-replay -c Release` line also rebuilds
`engine/ediabasd-net/bin/Release/net10.0/ediabasd`, the reference engine that
`dev/reference-engine.sh` starts, from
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
  `mac-mcp`'s format prints a warning on it.
- `XDG_STATE_HOME` must be set to a folder of the build's own (not the default under `HOME`):
  the build writes a `replay-build` marker into an empty or absent state folder, and refuses one
  that holds anything without it (rulings P5-F1, P5-R10). Its audit origins start `replay-`.
- The Zig build also refuses, before anything opens it: a source or a folder's `*.jsonl` that is
  not a regular file (a link, a FIFO or a device node among them; hidden files are skipped), a
  recording larger than 64 MiB (the .NET build has no bound), and a `recordDir` inside the Ecu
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
4. A recording larger than 64 MiB: the Zig build refuses it; the .NET build has no bound.
5. A `recordDir` inside the Ecu folder or the recording folder: the Zig build refuses it.

## Parity harness (M3)

These tools judge the Zig engine against the .NET engine (EdiabasLib on libkline), which is the
reference. **None of them opens a device**: every engine run uses the offline interface, the
capture interface (which connects in memory and stops a job at the first call that would reach a
car) or a libkline replay file. Results:
[m3-results.md](../docs/native/m3-results.md#part-2-the-parity-harness), and for the interpreter
held to them, [part 3](../docs/native/m3-results.md#part-3-the-interpreter-core) and
[part 4](../docs/native/m3-results.md#part-4-jobs-and-the-outside). In the commands below,
`D=/opt/homebrew/opt/dotnet@10/bin/dotnet` with `DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec`.

### `coverage run`

```sh
$D run --project dev/coverage -- run --out FILE [--jobs FILE] [--ecu DIR] [--interface replay|offline|capture] \
  [--replay FILE | --strict-replay FILE | --replay-dir DIR | --strict-replay-dir DIR] [--record DIR] \
  [--trace DIR] [--calls FILE]
```

Runs a job list through the .NET engine, using a fresh EdiabasNet for each run of the list. It
writes one JSON line per job: run, index, SGBD, job, ok, error, and every result set. Each result
has its type, its value and the formatted text of each format the run asks for.

- `--out FILE`: required. An existing file is overwritten.
- `--jobs FILE`: the job list. The default is `dev/coverage/jobs.json` (corpus a: 217 jobs in 125
  runs). `dev/coverage/fixture-jobs.json` is the list for this repo's fixture SGBDs, and
  `dev/coverage/tail-jobs.json` the reference for what corpus a's trace does not hold
  (`results11`'s jobs after `TEST_CFG_FLAGS`, and a group resolved twice). A run's keys:
  `run`, `sgbd`, `jobs`, and optionally `formats`, `config`, `note`, `volatile` and `trace` (a
  JSON boolean, default true; `false` runs and records the run but never traces it).
- `--ecu DIR`: the Ecu folder. The default is upstream's
  `third_party/ediabaslib/EdiabasLib/Test/Ecu`. In that folder, only upstream's five test SGBDs may
  run (`cmd_test1`, `cmd_test2`, `base1`, `base2`, `cmd_ident`); the BMW-derived files beside them
  may not. Any other folder lifts that guard.
- `--interface replay|offline|capture`: `offline` is EdiabasLib's offline interface: never
  connected, so every opcode that needs a connection sets IFH-0056 and every other one that
  reaches it (but xconnect and xhangup) throws. `capture` is `CaptureInterface`, a fresh one per
  run: it connects in memory, records what a job asks of it, reads the voltages as 12000 mV and
  key bytes and state as empty, and stops the job at the first call that would reach a car (any
  transmit, reset, boot, port, loop test, programming voltage or SI relay). `replay` (the
  default) is `KlineInterface` over a libkline replay. With no recording named, the replay is
  empty: an xconnect opens nothing, and every send fails.
- `--replay FILE`: a lenient replay of a libkline recording. Each send must match the next
  recorded send, and a receive returns what was recorded after it.
- `--strict-replay FILE`: a strict replay. Every cable call must be the recording's next event,
  with the same values. The rules are in [kline/README.md](../kline/README.md). At the end of
  each run, the replay must have been opened, have had no mismatch, and have no event left over.
- `--replay-dir DIR`, `--strict-replay-dir DIR`: the same, but each run has its own recording:
  run `R` replays `DIR/R.jsonl`. A run whose file is missing is not run and writes no record;
  it is an error (exit 1 at the end), and the other runs still run. Every run name must be a plain
  file name (not empty, not `.` or `..`, no `/`, `\` or control character), and no two runs may
  claim one name, ignoring case and Unicode form: run `R` claims `R.jsonl` and `R`, so `a` and
  `A`, or `a` and `a.jsonl`, cannot be in one list. A list that breaks this is refused before any
  job (exit 1). The same rule holds with `--trace`, which names a file by the run too.
- `--record DIR`: record each replay session to `DIR/kline-<time>-<pid>.jsonl`. This is a
  version-2 recording, in which every receive has its `want` and timeouts. A missing DIR is
  created; a DIR that is a file is a usage error (exit 2, "could not record to DIR"), before any
  job. libkline refuses to open a replay it cannot record, so if the file cannot be created in
  DIR (a folder it may not write to), no session opens: a strict replay reports "never opened"
  (exit 3), and on a lenient one every job that connects fails. With `--replay-dir` or
  `--strict-replay-dir`, run `R`'s session is recorded under `DIR/R/` and, when that folder ends
  up holding exactly one file with one `open` event, moved to `DIR/R.jsonl` (the folder is
  removed). A run is only ever given a recording this command wrote: if, before any job, a run's
  `DIR/R.jsonl` exists, or its `DIR/R` is anything but an empty folder (an earlier command's
  recording, say), the command is refused (exit 1) and nothing is run or written; use an empty
  folder. When the folder does not end up holding one session (no session, several files, several
  sessions in one file) nothing moves, nothing is overwritten, and the run is reported with exit
  3. A run that never connects records no session, so a job list with such runs exits 3 here
  even when every replay went well: read the message, it says "holds 0 files".
- `--trace DIR`: write EdiabasLib's level-3 job trace (`IfhTrace 3`) for each run to
  `DIR/<run>.trc`, but for a run with `"trace": false` in the job list (it is run and recorded,
  not traced: `fix_clock`, whose steps would hold the clock).
- `--calls FILE`: with `--interface capture` only. One JSON line per job, in job order:
  `{"run","index","job","calls","parameterSets","lastCommParameter","lastCommAnswerLen"}`: the
  capture interface's calls since the previous job ended (a group's `IDENTIFIKATION` counts for
  the job that follows; calls by the `ENDE` at dispose are on no line), how many times `xsetpar`
  set the parameters in that time, the last parameter array once the job has ended, and the last
  answer-length array `xawlen` set, as given (each null before any).

At most one of `--replay`, `--strict-replay`, `--replay-dir` and `--strict-replay-dir` may be
given. None of them, nor `--record`, goes with `--interface offline` or `capture`. `--calls` with
any interface but `capture` is a usage error (exit 2), as are these. So is an output inside the Ecu
folder (ruling R-outreal, as `ediabasd-run run` refuses it): `--out`, `--calls`, the `--trace`
folder, a traced run's trace file or the `--record` folder (ruling P4-R15) whose real path
(links resolved, ASCII case folded; `dev/coverage/RealPaths.cs`) is the folder or under it,
checked before anything is made. `--out`, `--calls` and `--record` that are a link to nothing are
refused too (exit 1).

A lenient replay (`--replay`, `--replay-dir`) that mismatched in a run prints a warning to stderr
and leaves the exit code as it was: `coverage: <run>: the lenient replay mismatched: <text>`
(libkline's text for the first mismatch, which never holds `; `). With `--record`, the text is
followed on the same line by `; the recording written lacks this send and every later send of the
session (the other calls are written): do not replay it strictly`. That is what libkline does: a
broken lenient replay refuses every later send of the session before it is recorded, while every
other call, receives included, is still recorded; a session after a reconnect is a fresh replay,
recorded whole. The empty replay used when no recording is named does not warn.

The output holds no path and no time. The Ecu folder is written `<ECU>` in every text, and a
result named in its run's `volatile` list is written `<volatile>`. A real that is not finite is
written as the text `NaN`, `Infinity` or `-Infinity`.

Exit codes: 0 written; 1 an error (a missing recording, folder or job list, an SGBD outside
the guard, a run name that cannot name a file, a record folder holding an earlier recording, or a
run whose recording `--replay-dir` or `--strict-replay-dir` lacks);
2 usage; 3 a run's replay or recording is not as it must be: a strict replay did not go as
recorded, or a run's recording could not be moved to `DIR/R.jsonl`. With exit 3 the output is
still written; when a run has an error and another a problem, the exit is 1. Each error, problem
and warning is printed to stderr with its run's name, also when a later run ends the command
with an error. A strict replay's problems: the replay was
never opened, it mismatched (with the event's index), it opened the recording more than once
("opened the recording N times"), or events were left over, with the first one the engine did not
reach ("has 2 events left over, the first unused is event 7 (send)", numbered as a mismatch is). A
recording that was not moved: "its recording was not moved to DIR/R.jsonl: …; the files stay where
they are".

### `coverage compare`

```sh
$D run --project dev/coverage -- compare A.jsonl B.jsonl [--labels a,b] [--exact]
```

Pairs two runs' records by run and index. For each pair it compares ok, the error code, and
every set's results by name: type, value, and each formatted text. Without `--exact`, the order
of results within a set and the case of their names are ignored. A real is compared as a number
(`1E+20` equals `1e20`). A real that is not finite is compared as its text. `--exact` also
compares the error text, and each set's names in order and as spelled. This is the mode for Zig
against .NET. Without it, the 2026-11-23 VM run can be compared (EDIABAS and EdiabasLib word
errors differently). `--labels` names the two sides in the output (default `vm,mac`). Exit 0
when every job matches, 1 when any differs, 2 on a usage error.

### `coverage opcodes`

```sh
$D run --project dev/coverage -- opcodes --out FILE
```

Writes upstream's opcode table as a JSON array in table order: code, mnemonic, and whether
EdiabasLib implements it. The table is EdiabasNet's private `OcList`, read by reflection. Exit
0; 1 if a member it reads is gone; 2 on a usage error. The committed copy is
`dev/golden/opcodes.json`.

### `census listing` and `listing-hashes`

```sh
$D run --project dev/census -- listing FILE
$D run --project dev/census -- listing-hashes DIR --out FILE
```

The reference for the decoder: upstream's disassembler, BESTDIS (`Tools/BESTDIS`), run by
reflection on a copy of the file in a fresh temporary folder. `listing` writes one SGBD's listing
to stdout, its bytes as BESTDIS writes them (Windows-1252), exit 0, or exit 1 with the reason on
stderr. `listing-hashes` writes one line per `.prg` or `.grp` at the top of DIR (the extension in
any case) to FILE: `<sha256 of the listing>  <file name>`, or `error  <file name>` for a file
whose layout is refused or that BESTDIS throws on, the reason on stderr only. Lines are sorted by
the file name as on disk, ordinal. It prints `N files, M errors: FILE`. FILE inside DIR is exit 2.
BESTDIS cannot list a file with -1 at header 0x94, 0x7C or 0x84 (it seeks there unchecked), which
includes this repo's fixture SGBDs but the DS2 ones, which `SgbdBuilder.listable()` gives a version
info and an empty uses list. `census concepts` and `census opcodes` are the M0 census.

### `census concepts --rows`: corpus c

```sh
$D run --project dev/census -- concepts DIR [--json OUT] --rows FILE
```

Runs the `INITIALISIERUNG` of each `.prg` at the top of DIR (the extension in any case) on the
capture interface, a fresh engine per file, with DIR's real path as EcuPath. It prints the M0
census table, as without `--rows`, and writes one JSON line per file to FILE:
`{"file","status","concept","params","calls","error","sets"}`, sorted by the bytes of the name.

- `status` is `ok`, `no_xsetpar`, `job_error` or `error`.
- `error` is null, the EDIABAS error's name, `"stopped: MEMBER"` (the capture interface stopped
  the job at that call), or `"failed"`.
- `sets` are written as `coverage run` writes them, the folder as `<ECU>`.
- An entry that is not a regular file of at least one byte, or is a symbolic link, is never
  opened: its row is `error`/`failed`.
- FILE must be outside DIR: real paths are compared, links resolved, without ASCII case, else
  exit 2.
- FILE's folder must exist, else exit 1.
- FILE is written whole beside its real path, then renamed over it, so nothing in DIR is written.

`ediabasd-run init-census` writes the same rows from the Zig engine. The golden file is
`dev/golden/init-rows.jsonl`. For the owner's folder (corpus c), outputs stay outside the repo
and only totals are written down:

```sh
$D run --project dev/census -c Release -- concepts ~/ediabas-ecu/Ecu --rows ~/m3/c/rows-net.jsonl
ediabasd/zig-out/dev/ediabasd-run init-census ~/ediabas-ecu/Ecu --out ~/m3/c/rows-zig.jsonl
cmp ~/m3/c/rows-net.jsonl ~/m3/c/rows-zig.jsonl
```

### `census ds2`: what the DS2 files' jobs send

```sh
$D run --project dev/census -- ds2 DIR [--json OUT [--resume]] [--only a.prg,b.prg] [--run-seconds N]
```

The DS2 plan's census (`docs/superpowers/plans/2026-12-05-ds2.md`, task 1): the evidence for which
DS2 read jobs may ever be exact telegram entries. Only status `constant` can make a job eligible,
and every doubt keeps a job from it.

- The `.prg` entries at the top of DIR, as `concepts` reads them; a link, FIFO, folder or empty
  file is never opened, nor a file whose used SGBD is one. A file is a DS2 file when the first
  parameter block its `INITIALISIERUNG` sets has concept 6; the others are left out, counted by
  reason (`not_a_file`, `uses_not_a_file`, `unreadable`, `init_failed`, `no_xsetpar`, `not_ds2`).
- Every job but `INITIALISIERUNG` and `ENDE` runs four times without arguments, each on a fresh
  engine against `Ds2FakeModule`: fillers 00, 55 and FF with answer length 8, then 00 with 12. The
  fake opens nothing and stops nothing; it answers `A LEN A0 f … CS` and records every send
  (`transmit`, `frequent`, `raw`) and every call that would reach the car. It answers `xtype`,
  `xvers` and `xstate` as upstream's K+DCAN interface does (`OBD`, 209, `00 00`). Each run is cut
  at the engine's job starts: `INITIALISIERUNG`'s and `ENDE`'s sends are their own rows, never a
  job's.
- Each run is aborted after 10 s (`--run-seconds N`; 0 for none) or a million opcodes, whichever
  comes first. The engine asks for the abort between opcodes; a run that sleeps in a `wait` is
  interrupted on its thread at the clock limit (ruling P10-R5), and that run's engine is not used
  again (no `ENDE` on it: its exit is recorded as skipped). A run also stops when it has recorded
  4,096 sends or 4,096 calls (`capped`, P10-R7). Every run opens the file on a fresh engine and
  runs `INITIALISIERUNG` first. The command prints `census: file N of M` on stderr before each
  file, counts only.
- With `--json OUT`, each finished file's row (or why it is left out) is added to
  `OUT.partial.jsonl` beside OUT as it finishes, and flushed (P10-R6). `--resume` goes on from it:
  the files it holds are not run again, a last line cut by a stop is dropped and its file run
  again. Without `--resume` an existing partial file is refused (exit 2), never written over. At
  the end the conflicts, possible conflicts and tally are computed over every row, resumed and
  new, OUT is written and the partial file removed. A file whose listing, run or dispose throws
  is left out as `failed` and the census goes on. Ctrl-C or SIGTERM stops it: the partial file is
  kept, the exit code is 130 (or 143). Two runs on one folder give the same bytes.
- A job's status is the first that holds: `args` (BESTDIS's listing reads an argument, or the job
  declares one), `reaches` (a raw send, reset, boot, loop test, port, programming voltage or SI
  relay, run or in the listing), `unlisted` (BESTDIS cannot list it), `error` or `incomplete` (a
  run ended in an error, an exception or a limit, before or after a send), `not_okay` (a run ended
  normally with a `JOB_STATUS` that is not `OKAY`), `no_send`, `variable` (the four runs sent
  different bytes), `constant`.
- A conflict is an address and data, cut as the telegram rule's step D2 cuts a DS2 frame (with or
  without the SGBD's own checksum, under concept 6 only), that a `constant` read, `INITIALISIERUNG`
  or `ENDE` sent and that any run of a job outside the read class sent: a job of class other, or
  an `INITIALISIERUNG` or `ENDE` that is not `constant`.
- A possible conflict (rulings P10-R3, P10-R8): a `constant` read's address and first data byte,
  sent by a job of class other that is not `constant` (it takes arguments, its bytes varied, it
  stopped, ended not `OKAY`, reaches, or is unlisted), whatever the length. It moves no status; it
  is evidence for whoever decides the list.
- The tally's lines for the decisions: G1, "listed jobs that use frequent mode", "unlisted jobs
  (frequent mode unknown)" and the same for identification and fault-memory jobs ("jobs with
  UsesFrequent" counts every unlisted job as true: it is not G1's answer); G2, "files with an
  identification job", "files whose identification job is not constant", identification and
  fault-memory jobs by status; G3, "files whose init or exit job sends and is not constant"; G4,
  the `par[9]` lines; G5, "jobs that set another concept"; G6, "conflicts". A run over part of the
  folder (`--only`) says on its conflict lines that they are among the files run only.
- stdout and stderr carry counts only, always: no file name, job name or telegram. The rows go to
  OUT only, which must be outside DIR and outside any git work tree (a `.git` entry in its folder
  or above; exit 2), and not a link to nothing (exit 2); it is written whole beside its real
  path, then renamed over it.
- Limits: BESTDIS lists a job only up to two `eoj` in a row, so code past them, reached by a jump,
  is in no section: an argument read or a reaching opcode there is seen only if a run executes it.
  Class `read` is by job name only (`IDENT`, `FS_LESEN`, `STATUS_*`): a `STATUS_` job that writes
  is classed read. `constant` means the same bytes on the fake's four runs, not read-only. The
  fake never answers NAK or busy, gives only the lengths 8, 12 or the job's own `xawlen`, and 12 V;
  a branch on another answer value is unseen (the exact-telegram gate refuses what it then sends).
- BESTDIS lists a copy of each file in `$TMPDIR/census-bestdis-*`, removed as the listing ends
  (also on Ctrl-C). After a `kill -9`, or a crash, remove what is left:
  `rm -rf "$TMPDIR"/census-bestdis-*` (copies of the owner's SGBDs).

Before the desk run (the owner's folder):

- A stall shows as `census: file N of M` not moving for longer than a few clock limits; stop it
  with Ctrl-C and start it again with the same command and `--resume`: the files already finished
  are kept, the file in hand is run again.
- Conflicts are only among the files run: a run with `--only` is not evidence for the folder, and
  its counts must not be added to another part's. Use one run, resumed as often as needed.
- `read` is by job name, and `constant` means "the same bytes on the fake's runs", not read-only.
- Keep `--json` (and so its partial file) outside any synced folder (iCloud Desktop or Documents)
  as well as outside the repo; the census refuses only the Ecu folder and git work trees.
- After a `kill -9`, check `$TMPDIR` for `census-bestdis-*` folders, as above.

The tests run it on `fix_ds2.prg`, `fix_ds2i.prg`, `fix_ds2x.prg` and `fix_ds2w.prg`
(`ediabasd/src/testing/fixtures.zig`). On the owner's folder it runs only with Ryan's go; OUT stays
outside the repo, and only counts are written down:

```sh
$D run --project dev/census -c Release -- ds2 ~/ediabas-ecu/Ecu --json ~/ediabas-ds2-census.json
# after a stop: the same, with --resume
$D run --project dev/census -c Release -- ds2 ~/ediabas-ecu/Ecu --json ~/ediabas-ds2-census.json --resume
```

### `ediabasd-run`: the Zig runner

The Zig interpreter's developer runner (H1). It is never installed by `zig build`'s default step:

```sh
(cd ediabasd && zig build runner)       # runs every test first, then zig-out/dev/ediabasd-run
ediabasd/zig-out/dev/ediabasd-run listing FILE
ediabasd/zig-out/dev/ediabasd-run listing-hashes DIR --out FILE
ediabasd/zig-out/dev/ediabasd-run follow STEPS.gz --ecu DIR [--jobs FILE] [--interface offline|capture|replay] [--trace DIR]
ediabasd/zig-out/dev/ediabasd-run run --out FILE [--jobs FILE] [--ecu DIR] [--interface offline|capture|replay] \
  [--replay FILE | --strict-replay FILE | --replay-dir DIR | --strict-replay-dir DIR] [--record DIR] [--calls FILE] [--trace DIR]
ediabasd/zig-out/dev/ediabasd-run init-census DIR --out FILE
ediabasd/zig-out/dev/ediabasd-run gate-screen --ecu DIR --rows FILE [--with-args SGBD:JOB]... SGBD...
```

- `listing` and `listing-hashes`: BESTDIS's listing in Zig (`ediabasd/src/dev/listing.zig`), with
  the arguments, line format, sort and exit codes of `census listing` and `listing-hashes`. The
  two hash files of a folder must be byte-identical. On a hostile file the listing's time grows
  with the square of the file's job and table counts, though its memory stays bounded: for a dev
  tool that is stated, not fixed. For the owner's folder (corpus b), outputs stay outside the
  repo:

  ```sh
  $D run --project dev/census -c Release -- listing-hashes ~/ediabas-ecu/Ecu --out ~/ediabas-ecu-listings-net.txt
  (cd ediabasd && zig build runner -Doptimize=ReleaseSafe)
  ediabasd/zig-out/dev/ediabasd-run listing-hashes ~/ediabas-ecu/Ecu --out ~/ediabas-ecu-listings-zig.txt
  cmp ~/ediabas-ecu-listings-net.txt ~/ediabas-ecu-listings-zig.txt
  ```

- `follow`: runs each job of a steps file (any `dev/golden/trace-*.txt.gz`) on the Zig
  interpreter's job host (`ediabasd/src/interp/host.zig`, all 71 host opcodes) over the SGBDs of
  `--ecu DIR`, in the file's order, on a fresh `--interface` per run (`offline`, the default,
  `capture` or `replay`, as the trace was made), and holds every line the run loop writes (`>`, `<`
  and `SetError:`) and each job's end to the file's. Each run gets what `coverage run --trace` gives
  the .NET engine: EcuPath the folder's real path (also where `fopen` reads), `IfhTrace` 3, a fresh
  interface; the folder in a line is written `<ECU>` before it is compared, as `TraceSteps.cs`
  writes it. It prints a line per run, `results12: 23 steps` or
  `results11: the trace ends inside a job, after N steps` (its `TEST_CFG_FLAGS` closes the .NET
  trace), then `125 of 125 runs followed to their end, 58920 steps compared`. Steps are compared `>`
  lines. With `--jobs FILE`, the job list the trace was made from (`dev/coverage/jobs.json`,
  `tail-jobs.json`, `fixture-jobs.json`), the engine (`ediabasd/src/interp/engine.zig`,
  `trace_follow.followJobs`) runs each run's jobs from the list, with the run's config and each
  job's results request and standard arguments, and itself decides which jobs run: INITIALISIERUNG,
  ENDE, a group's IDENTIFIKATION, the virtual jobs. The file's job lines (`job FILE NAME KIND ARGS`;
  an `exit` line's FILE is `TraceSteps.cs`' own inference, the file open before the job the ENDE ran
  inside, or at dispose the file open then, as upstream's CloseSgbdFs order gives it: upstream's log
  does not name it) and end lines are then compared as well, and their counts printed before the
  totals (corpus a: `424 job lines (176 own, 128 init, 119 exit, 1 ident), 423 end lines`;
  results11's last job has no end line, its trace closed inside it). Without `--jobs` each job the
  steps file names runs on the job host in the file's order, with no results request (the fixtures'
  second `HOST_ETAG` then differs). `FILE_OUTSIDE`, which the .NET engine opened and this engine
  refuses (decision C, README D22), is held to this engine's lines by
  `trace_follow.withFileOutside`, the one named exception, in `follow` and in the Zig tests alike.
  With the right flags, `follow` exits 0 on each committed trace (a CLI test in `run_main.zig` runs
  all five). At the first line that differs it prints both lines, `expected:` from the file and
  `got:` from the engine, and exits 1. Exit 0 no mismatch, 1 a mismatch or an error (a steps file or
  folder it cannot read, or a steps file whose text is larger than 256 MiB once gunzipped), 2 usage.
- `follow --trace DIR`: also writes each run's lines as the Zig engine wrote them to
  `DIR/<run>.trc`, one file per run (a run with no job gets an empty file), for `trace-diff.ts`
  against the .NET engine's trace of the same run. The lines are written as compared, the folder
  as `<ECU>` (the .NET trace has the path there). DIR inside the Ecu folder is a usage error
  (exit 2, before DIR is made), and a run's trace file that would be there (a link in DIR) ends
  the follow with exit 1 when the run begins (ruling R-outreal). A run whose trace ends inside a
  job ends at the first line past it, a run that mismatched at the line that differed, a run cut
  short by an error at the last line written:

  ```sh
  $D run --project dev/coverage -- run --interface offline --trace /tmp/trc-net --out /tmp/a.jsonl
  ediabasd/zig-out/dev/ediabasd-run follow dev/golden/trace-offline.txt.gz \
    --ecu third_party/ediabaslib/EdiabasLib/Test/Ecu --trace /tmp/trc-zig
  node dev/trace-diff.ts /tmp/trc-net/results12.trc /tmp/trc-zig/results12.trc   # same: 46 steps
  node dev/trace-diff.ts /tmp/trc-net/results11.trc /tmp/trc-zig/results11.trc   # differs at the Zig trace's last line, past TEST_CFG_FLAGS' cfgis
  ```

  `trace-diff` counts `>` and `<` lines, `follow` only `>` lines, so `results12`'s 23 steps are
  46 there. Each committed trace, with what it was made from:

  ```sh
  R=ediabasd/zig-out/dev/ediabasd-run; U=third_party/ediabaslib/EdiabasLib/Test/Ecu
  $R follow dev/golden/trace-offline.txt.gz --ecu $U --jobs dev/coverage/jobs.json            # 125 of 125, 58920
  $R follow dev/golden/trace-tail-offline.txt.gz --ecu $U --jobs dev/coverage/tail-jobs.json  # 2 of 2, 10991
  $R follow dev/golden/trace-tail-capture.txt.gz --ecu $U --jobs dev/coverage/tail-jobs.json --interface capture  # 2 of 2, 20390
  (cd ediabasd && zig build fixtures)
  $R follow dev/golden/trace-fixtures.txt.gz --ecu ediabasd/zig-out/fixtures/Ecu --jobs dev/coverage/fixture-jobs.json  # 4 of 4, 1827
  $R follow dev/golden/trace-fixtures-capture.txt.gz --ecu ediabasd/zig-out/fixtures/Ecu --jobs dev/coverage/fixture-jobs.json --interface capture  # 4 of 4, 1840
  $R follow dev/golden/trace-tail-replay.txt.gz --ecu $U --jobs dev/coverage/tail-jobs.json --interface replay  # 2 of 2, 30179
  $R follow dev/golden/trace-fixtures-replay.txt.gz --ecu ediabasd/zig-out/fixtures/Ecu --jobs dev/coverage/fixture-jobs-replay.json --interface replay  # 4 of 4, 1892
  ```

  The fixtures' counts are the file's but FILE_OUTSIDE's last three steps. `--interface replay`
  is the live interface (`ediabasd/src/link/live.zig`) over an empty libkline recording, made in
  `$TMPDIR` (else `/tmp`) and removed at the end, as the .NET traces were made.

- `run`: `coverage run` on the Zig engine. It runs a job list (default `dev/coverage/jobs.json`)
  over the SGBDs of `--ecu DIR` (default upstream's test folder, where only its five test SGBDs
  may be named). Each run gets a fresh engine, one shared memory serves the whole process, and
  each job goes through `Engine.call`, the per-job sequence `follow --jobs` uses. It writes the
  same records as `coverage run`, byte for byte.
  - `--interface` is `offline` (the default), `capture` or `replay`: the live interface
    (`ediabasd/src/link/live.zig`) over a libkline recording, a fresh one per run, as `coverage
    run --interface replay` gives `KlineInterface`. With no recording named, every run replays an
    empty one: a connect opens it, and every send fails. A recording option or `--record` with no
    `--interface` implies `replay`. The default differs from `coverage run`'s, which is `replay`
    (README D47): a plain `run --out FILE` runs offline, as before plan 4.
  - `--replay FILE`, `--strict-replay FILE`, `--replay-dir DIR`, `--strict-replay-dir DIR` and
    `--record DIR` work as `coverage run`'s ([above](#coverage-run)): the same verdicts with the
    same texts (a strict replay never opened, mismatched, opened more than once, or with events
    left over, exit 3), the same per-run recording under `--replay-dir` and `--record`, moved to
    `DIR/R.jsonl`, the same refusal of a record folder that holds an earlier recording, and the
    same lenient-mismatch warning, with `--record` ending in `; the recording written lacks this
    send and every later send of the session (the other calls are written): do not replay it
    strictly`. A recording must be a regular file: a folder, a device or a pipe is refused before
    anything opens it (exit 1; README D45). Under a replay folder run names must be ASCII (README
    D47). At most one of the four recording options, and none of them nor `--record` with
    `offline` or `capture` (exit 2). `--record DIR` inside the Ecu folder is exit 2, a link to
    nothing exit 1, a file exit 2, each before anything is made (ruling P4-R15).
  - Each run gets a fresh replay, a fresh live interface and a fresh engine, which share one
    clock; the interface's last reason is cleared before each job, as the .NET service does; the
    interface is closed after the run's `ENDE`, whichever way the run ends.
  - `--calls FILE` (capture only) writes the calls file.
  - `--trace DIR` writes each traced run's lines as `follow --trace` writes them (this engine's
    run-loop lines with the folder as `<ECU>`, not EdiabasLib's IFH trace). It skips the runs
    with `"trace": false`.
  - FILE is created, or truncated when it exists.
  - Usage errors, exit 2: `--out`, `--calls` and a trace file naming the same file, compared at
    their real paths; and any of them, or the trace folder, inside the Ecu folder (ruling
    R-outreal, as `coverage run` refuses it), checked before anything is made.
  - A run whose config sets EcuPath to anything but DIR's real path, byte for byte, is refused
    before anything runs (README D24). The other runs run, and the exit is 1.
  - Exit 0 when every job ran, whatever its result. Exit 1 on an I/O or job-list error, an
    output that is a folder or a link to nothing, a refused run, or a run with no recording. Exit
    3 when a replay or a recording was not as it must be (and no error). An error after the runs
    began leaves FILE holding the whole records of the jobs before it, and stderr says it is
    INCOMPLETE; so does a `--record` folder that cannot be made.
  - The summary line goes to stderr.

  The comparison, as run in task 12:

  ```sh
  R=ediabasd/zig-out/dev/ediabasd-run
  $R run --out /tmp/a-zig.jsonl                                    # corpus a, offline
  $D run --project dev/coverage -- compare dev/golden/coverage-offline.jsonl /tmp/a-zig.jsonl --exact --labels net,zig   # 217 of 217
  $R run --jobs dev/coverage/tail-jobs.json --interface capture --out /tmp/t.jsonl --calls /tmp/t-calls.jsonl
  cmp dev/golden/tail-capture-calls.jsonl /tmp/t-calls.jsonl
  $R run --jobs dev/coverage/fixture-jobs.json --ecu ediabasd/zig-out/fixtures/Ecu --out /tmp/f.jsonl
  $D run --project dev/coverage -- compare dev/golden/fixtures-offline.jsonl /tmp/f.jsonl --exact --labels net,zig   # 50 of 51: FILE_OUTSIDE, decision C
  $R run --out /tmp/a-replay.jsonl --interface replay              # corpus a on an empty replay (plan 4, task 9)
  $D run --project dev/coverage -- compare dev/golden/coverage-replay.jsonl /tmp/a-replay.jsonl --exact --labels net,zig   # 217 of 217
  ```

  Corpus e (M2's recordings, one job and one recording per run) is run with `--strict-replay-dir`:
  [below](#m2s-recordings-as-a-corpus-m2-corpusts-m3-corpus-e).

- `init-census DIR --out FILE`: `census concepts DIR --rows FILE` on the Zig engine. It writes the
  same rows, byte for byte, with the same refusals and the same temp-file-and-rename
  ([above](#census-concepts---rows-corpus-c)). A symbolic link named `.prg` gets an `error` row
  without being opened (README D31). Exit 0 when every file has its row, 1 on an I/O error (FILE
  is not written, or, when the rows of the files before the failure could be written, stderr
  says FILE is INCOMPLETE and how many rows it holds), 2 on a usage error or an output inside
  DIR.
- `gate-screen --ecu DIR --rows FILE [--with-args SGBD:JOB]... SGBD...`: `gate-screen --rows` on
  the Zig engine (`ediabasd/src/dev/gate_screen.zig`), each probe on a fresh empty replay, live
  interface and engine, the first frame taken from the interface's `firstSent`. It writes the
  .NET tool's rows (format: [golden/README.md](golden/README.md), `gate-rows.jsonl`), but for a
  row whose job set D-CAN (README D41), and prints, totals only, the longest parameter block an
  `xsetpar` was handed and how many SGBDs ran `xsetpar` with IFH-0041 masked, and how many SGBDs'
  files `sgbd.zig` could not read (each screened as if every job took an argument, README D46).
  A FILE inside DIR is exit 2. How to run both tools: [Gate screen](#gate-screen-gate-screen-m2).

### Golden files (`dev/golden/`)

What each file is, its count, which test writes it, and the order to follow when the job list
changes: [dev/golden/README.md](golden/README.md). Each file is written by a .NET test when
`BIMMER_WRITE_FIXTURES=1`, and compared by the same test otherwise. A golden file is never
edited by hand; only the `given` part of the link and request cases is. To regenerate them:

```sh
BIMMER_WRITE_FIXTURES=1 $D test dev/coverage.Tests --filter "FullyQualifiedName~GoldenTests|FullyQualifiedName~NumericCasesTests|FullyQualifiedName~TraceGoldenTests|FullyQualifiedName~JsonEscapingTests|FullyQualifiedName~GateRowsTests"
BIMMER_WRITE_FIXTURES=1 $D test dev/census.Tests --filter "FullyQualifiedName~ListingTests|FullyQualifiedName~InitRowsTests"
BIMMER_WRITE_FIXTURES=1 $D test engine/EdiabasLib.Native.Tests --filter "FullyQualifiedName~LinkCasesTests|FullyQualifiedName~ConceptCasesTests"
BIMMER_WRITE_FIXTURES=1 $D test vm-agent/EdiabasAgent.Tests --filter "FullyQualifiedName~RequestCasesTests|FullyQualifiedName~ErrorCasesTests"
git diff dev/golden
```

`dotnet test dev/coverage.Tests` runs `zig build fixtures` in `ediabasd/` first, to write the
fixture SGBDs into `ediabasd/zig-out/fixtures/Ecu`. That step runs the ediabasd Zig tests first,
about 3 s when they are cached. A failing Zig test stops the .NET tests from building. Under
`BIMMER_WRITE_FIXTURES=1` the step is `zig build fixtures -Dfixtures_untested=true`, which skips
the Zig tests, so that a changed fixture can get its new trace. The steps to change a fixture are
in [dev/golden/README.md](golden/README.md).

### `trace-diff.ts`

```sh
node dev/trace-diff.ts A.trc B.trc [--context N]
```

Finds the first instruction where two level-3 job traces disagree, for example the .NET engine
and the Zig interpreter running the same job. The steps are the `>` and `<` lines, compared by
phase, address and text; line numbers are not compared. A register holding another value after
an instruction is found at that instruction. A trace that is a prefix of the other differs at
its end. On a difference the tool prints the N steps before it (default 5) from A, then each
side's step as `FILE:LINE` and the line. Exit 0 the same (`same: N steps`), 1 different, 2 on a
usage error, a file that cannot be read, or a file with no instruction line. Two empty traces
are never "the same".

### `trace-opcodes.ts`

```sh
node dev/trace-opcodes.ts --table dev/golden/opcodes.json [--json] TRACE...
```

Counts the opcodes a set of traces executed, most frequent first. It then lists the implemented
opcodes of the table that never ran, in table order, and then any mnemonic that ran but is not
in the table. `--json` writes one object: `traces`, `steps`, `counts`, `distinct`,
`neverExecuted`, `notInTable`. A trace with no instruction counts as a trace (corpus a has one:
job `MISSING`). A mnemonic not in the table is reported in `notInTable` with exit 0; it means a
line was misread or the table is incomplete. Exit 2 on a usage error, a file that cannot be
read, a table that is not a list of `{mnemonic, implemented}`, or when no trace at all has an
instruction. The account for corpus a:

```sh
$D run --project dev/coverage -- run --interface offline --trace /tmp/trc-a --out /tmp/a.jsonl
node dev/trace-opcodes.ts --table dev/golden/opcodes.json --json /tmp/trc-a/*.trc > /tmp/opcodes-a.json
```

### Make a strict recording from an old one

libkline refuses a strict replay of a recording made before 2026-12-04: its receives have no
`want`, and a receive that got nothing has no event. Instead, replay the old recording leniently
with `--record`, and then replay the new recording strictly. Use a job list of the one run the
recording belongs to, and `--ecu` naming the Ecu folder the recording was made with (a trip's
SGBDs are not upstream's test SGBDs, and the default folder's guard refuses them). `/tmp/rec`
must be an empty folder (or missing), so that the glob names only the new recording:

```sh
$D run --project dev/coverage -- run --jobs ONE-RUN.json --ecu ECU --replay OLD.jsonl --record /tmp/rec --out /tmp/r1.jsonl
$D run --project dev/coverage -- run --jobs ONE-RUN.json --ecu ECU --strict-replay /tmp/rec/kline-*.jsonl --out /tmp/r2.jsonl
```

If the old recording does not cover what the engine did, the first command says so: `coverage:
<run>: the lenient replay mismatched: <text>; the recording written lacks this send and every
later send of the session (the other calls are written): do not replay it strictly`, with
libkline's text for the first mismatch. Its exit code stays 0.

The glob must name one file. The new recording may be more than one file (one per second in
which a session opened), or one file with more than one session (several `open` events) if the
run connected more than once: a strict replay is one session (see "Known limits"), so split it
first (`node dev/telegrams.ts split`). The second command must exit 0. A send the old recording
does not hold is a mismatch: it is not written, and no later send of that session is either,
though the session's other calls and receives are. In that case the strict replay stops at the
first missing send (exit 3, `the strict replay did not go as recorded: event N …`). The old
recording did not cover what the engine did.

### Known limits

- A strict replay is one session. Every open of the recording starts again at its first event:
  each run of the job list opens it afresh, and so does a run whose SGBD hangs up and connects
  again. A run that opened it more than once exits 3 with "opened the recording N times"; on a job
  list of more than one run, every run that never connects reports "never opened" and the
  command exits 3. A strict recording is for a one-run job list whose run connects once. A
  recording file can also hold several sessions (libkline appends every session a process opens
  within the same second to one file, each beginning with an `open` event): split it into one
  file per session (`node dev/telegrams.ts split`) before replaying it strictly
  ([kline/README.md](../kline/README.md), replay rule 7). For a job list of several runs, give
  each run its own recording with `--strict-replay-dir`.
- The SGBD guard of `--ecu` compares full paths without resolving symlinks. A symlink to
  upstream's folder lifts the guard.

## Zig suites on Linux (`linux-suite.sh`, P9)

Runs the three Zig suites (`kline`, `gate`, `ediabasd`, or the one named) on Linux in a Docker
container, with the commands of [docs/development.md](../docs/development.md#test-suites). **It
opens no device**: no USB device is passed into the container (Docker Desktop cannot), so it
proves the code on Linux, not the cable. The cable on Linux was the bench of plan 9 (tasks 4 and
5), which never ran: the rest of plan 9 was dropped on 2026-12-11.

- Debian bookworm, `linux/arm64` by default; `LINUX_SUITE_PLATFORM=linux/amd64` for x86_64. On
  an Apple Silicon Mac x86_64 runs under Rosetta, where kline's test build stops in Zig's
  `translate-c` ("rosetta error: bss_size overflow", an emulator fault; gate and ediabasd pass):
  x86_64 is proven by CI, which runs this script on an x86_64 runner.
- Zig 0.16.0 is fetched once into the Docker volume `bimmer-bridge-zig` and checked against the
  SHA-256 pinned in the script. The suites then run with no network, on a copy of the repo inside
  the container (a case-sensitive folder; nothing is written back), as uid 1000, not root: root
  can read a file of mode 0, which a latch test relies on not being possible.
- The ediabasd suite fails if any of its tests is skipped. Its tests that need a case-sensitive
  folder (two SGBD names that differ only by letter case) run nowhere else.
- Exit 0 when every suite it ran passed, 1 when one failed, 2 when it could not run them (no
  `docker`, the submodule's test Ecu folder missing, a bad argument or platform, a Zig download
  that failed or did not match its SHA-256).

```sh
dev/linux-suite.sh                    # all three, linux/arm64
dev/linux-suite.sh ediabasd           # one suite
LINUX_SUITE_PLATFORM=linux/amd64 dev/linux-suite.sh gate
```

Its first run on Linux found one bug: `health` gave every cable holder's name as `?`, because
`/proc/<pid>/comm` reports a size of 0 and was read as an empty file (fixed in
`ediabasd/src/health.zig`).

## The engine's fuzz targets (`.github/workflows/fuzz.yml`, publish plan task 9)

The Zig engine's mutation test runs in every ediabasd suite. Its three fuzz targets (`fuzz
sgbd.parse`, `fuzz container.open`, `fuzz every job`) run on Linux, weekly and from
`workflow_dispatch`, each for a fixed run count inside a 30-minute window, in a workflow that no
pull request waits for. At the desk they run
on macOS too, without a container (Zig 0.16's `--fuzz` works there), one target at a time:

```sh
cd ediabasd
zig build test -Doptimize=ReleaseSafe -Drequire_test_ecu=true -Dtest-filter="fuzz every job" --fuzz=30K
```

A finding prints `input saved to '<cache>/f/crash'` (or `test process unexpectedly`) while the
build still exits 0, and an input that hangs stops the search silently: give a run count and
expect `FUZZING REPORT` at the end. The property,
the seeds (builder-made, and upstream's five test SGBDs read from the submodule; no BMW file),
what counts as a finding and how one is fixed are in
[ediabasd/README.md](../ediabasd/README.md#mutation-and-fuzzing). Nothing opens a device.
