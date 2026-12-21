# Desk tools: notes from the trips and rulings

> Historical record: the trip, plan and ruling notes that were in tools/README.md until
> 2026-12-21, moved here word for word (each under the tool it was written for). For the current
> state, see [tools/README.md](../../../tools/README.md).

## The trips' recordings

From the section on `m2-corpus.ts` (then "M2's recordings as a corpus (`m2-corpus.ts`, M3
corpus e)"):

Trip D's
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

## Where the screen notes come from

The notes on `engine-diff.ts screen` before a screen of the owner's Ecu folder were headed:

- Before the owner's run (task 13's step 4 on the fixtures, `task-13-step4-report.md`):

## `car-compare.ts`

**It
talks to the car**: only at the car, with Ryan's go for that session (M2 plan, tasks 8 and 9).
Before the first job it checks the engine: its cable is `free`. The VM side (`--side vm`) was
removed with the VM backend after 0.15.0 (release v0.15.0 has it); the VM runs it made still
`compare`.

Trip E's flags for `run` (the job loop is `runJobs` in `car-compare-lib.ts`, tested with a fake
side):

Without `--must-pass` or `--expect` a failure does not stop the run, as before.

(default `VM,native`), and the kinds with them (`vm_error` prints as `a_error`, `native_error`
as `b_error`; with no `--labels` the kinds print `vm_error` and `native_error`, as before).

Even under
`--exact`, system results (`systemResults`) and `durationMs` are not compared: only `variant`,
`jobStatus` and the result sets are (whether system results belong in the trip's "every result" is
the plan's choice, not made here).

## `telegrams.ts`

Echo times are not comparable
between recording formats: from format 3 (PR C) libkline stamps `send` before the write, so the
echo time includes the paced write (inter-byte time times the frame's length); format 2 stamped
it after the write.

`recordings` compares one engine's libkline recording with another's, call by call (trip E's
tripwire: the next step is sent only on exit 0):

Sessions that lack their close
on both sides compare as before, and a pass then says so in one more line (`N session(s) ended
without … close on both sides: both recordings are incomplete.`).

one made before libkline's
recording format 2 (P1) has no DSR reads.

Recording formats (trip F, P1). Since format 3 (PR #95) every `send` carries `concept`, the
protocol concept in force (null or absent when none was declared).

Since trip E, `timing` reads each file's sessions as `recordings`
does, and a file it cannot read that way is an error on stderr and exit 1 (the other files' rows
still print), where before it printed a row or, for the last, stopped with a stack trace: an event
before the first `open`; an event after a `close`, before the next `open`; a `send` or `recv` whose
hex is not whole bytes (before, an odd digit was dropped); an `op` with a space in it; a line that
is not JSON or not an event object; and a file it cannot read. A session cut short (no `close`) is
still read.

Before, a folder was an error or a stack trace and a FIFO waited for a writer for ever.

On a Node without `import.meta.main` (before 24.2) `telegrams.ts` refuses to run, exit 1, for every
command: before, it exited 0 having compared nothing.

## `mcp-call.ts`

Trip E's roadmap step 4 as one command: one tool call through this checkout's built MCP server
(`server/dist/index.js`, started with the same Node over stdio). **The tool call may talk to the
car**: run it only at the car, with Ryan's go for that session, or on a replay build.

(if `bridge_health` or the tool is
missing, that is an error and nothing is called; `bridge_health` exists only on the native
backend)

With `EDIABASD_PATH` unset or misspelt the server falls back to the .NET
build, and without this check the trip's "Zig MCP read" would pass on the wrong engine (ruling
P6-R10).

The trip's step (`zig-faults`), with the Mac server's data,
history and audit log in its own folders under `~/m2/e`:

Only the Mac server's own data, history and audit log are the trip's.

The trip's call is kept in `tools/sessions/session-e-mcp.json` (`{ "tool": …, "args": { … } }`): a script
passes `.tool` to `--tool` and `.args` as compact JSON to `--args`. Trip F's status step is kept
the same way in `tools/sessions/session-f-status.json` (`ediabas_vehicle_status`, no arguments); with no
`voltageSources` configured it sends exactly `UTILITY STATUS_ZUENDUNG`, `UTILITY STATUS_UBATT`,
`TMODE LESE_SPANNUNG_KL30` and `TMODE LESE_SPANNUNG_KL15` (`server/src/faults.ts`,
`runVehicleSplit`), session C's first four, as a test pins. On a replay build (the
rehearsals) add `--allow-warning "WARNING: this engine is a replay build"`; `--allow-warning` may
be given more than once.

`--must-pass` (the trip passes it): an EDIABAS tool answers an item that did not read, such as a
fault read of a module that gave no answer, inside an answer that is not an error result, as an
indented `<label>: error: [code] …` line (or `<label>: error: <text>` for a request that failed
whole) or `<label>: no result returned` (`server/src/formatEdiabas.ts`, `itemSection`).
`ediabas_vehicle_status` writes each reading as such a line without the indent (`Cable KL30 (…):
error: [code] …`; `formatVehicle`), so for that tool the line counts at the start of a line too
(trip F, open point 8: before, a failed reading passed `--must-pass`); for every other tool only
the indented line counts, as before. A voltage source listed in `expectedSilent` that does not
answer reads `not answering, as expected` and is not a failure. With
`--must-pass` any such line, or an answer with no text, makes the exit **4**: the result is printed
and filed as always, and a line on stderr says the call was made and which item failed (ruling
P6-R10). Without the flag
such an answer is exit 0, as before (task 7 step 7 expects that text on a bare cable).

## `mcp-desk.ts`

The desk gate's sessions (plan 5, task 18): a list of tool calls through this checkout's built
MCP server (`server/dist/index.js`, started with the same Node over stdio), **on a replay build
only**.

`EDIABAS_DATA_DIR` and `EDIABAS_HISTORY_FILE` are not required: without a data folder a
replay build's server answers every `ediabas_*` call `[config_error]`, which the desk gate checks
once on purpose.

a server without `bridge_health` (another backend, another server, an
older build) or without a tool of the list is refused, and nothing is called.

An installed engine, reached
by a wrong `EDIABASD_PATH` or an unset one (the server then falls back to the .NET build), never
shows it.

Since plan 7 the server does not pass `DOTNET_ROOT` on to the engine, so the .NET replay build
started bare ends `engine_unavailable` (the runtime not found; m3-results section 69).

## `engine-diff.ts` and the replay builds

The section was headed "Engine comparison (`engine-diff.ts`, M3)". The rules of `screen` and
the replay builds cite these rulings:

- recording lines compared as in `jobs` (ruling P5-R42);
- the classes, `classifyScreen` (ruling P5-R23);
- a Zig answer identical to the .NET not-started answer is `same` (ruling P5-R38; also cited
  for `cable_not_found` on an empty-folder source, P5-R38);
- `latched` rows (ruling P5-R39);
- the replay build's `replay-build` marker in its state folder (rulings P5-F1, P5-R10).
