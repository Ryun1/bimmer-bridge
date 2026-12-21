# Golden files

## What the golden files are

What the .NET reference engine (EdiabasLib on libkline, `reference/engine/`) gives. The Zig engine is judged
against these files. Two files are the exception: `health-folders.json` and `mac-latch.json` are
written by hand, and both engines are judged against them.

Who owns a file: the .NET test named with it writes its `expect` (under
`BIMMER_WRITE_FIXTURES=1`) and checks it without the variable; `given` is written by hand. A
Zig test reads it and never writes it. So a change to an answer is made on the .NET side and
then holds the Zig side; a Zig test that disagrees is a finding, never a reason to edit the file.
The job service's two files are the clearest case:

| File | Written by (.NET) | Read by (Zig) |
|---|---|---|
| `service-cases.json` | `reference/engine/Core.Tests/ServiceCasesTests.cs`, the reference's `EdiabasService` (`reference/engine/Core`) over a scripted engine | `ediabasd/src/service/shaping.zig` (`readServiceCases`), `service.zig` and `job_screen.zig`, over `ediabasd/src/testing/scripted_runner.zig` |
| `job-cases.json` | `reference/harness/coverage.Tests/JobCasesTests.cs`, the .NET engine's whole front on fixtures and recordings | `ediabasd/src/testing/job_cases.zig` (through the Zig front), `ediabasd/src/latch.zig`, `ediabasd/src/testing/fixtures.zig`, and the replay build's tests (`ediabasd/src/dev/replay_main.zig`) |

### What the Zig tests read

The Zig engine's tests read `coverage-offline.jsonl`, `coverage-replay.jsonl` and
`reference/harness/coverage/jobs.json` too (`ediabasd/src/testing/coverage_model.zig`): each record must read and
write back byte for byte, and each pins its own count (217 records in each file; 217 jobs in 125
runs in the job list). They read the rest of the files as well:

- Every trace file is followed by `trace_follow.zig` and `fixtures.zig`, and by `ediabasd-run
  follow`'s CLI test, each with its job list.
- `ediabasd-run run`'s CLI tests (`ediabasd/src/dev/run_main.zig`) run corpus a, the tail and
  the fixtures and compare the output with `coverage-offline.jsonl`, `tail-*.jsonl`,
  `fixtures-*.jsonl` and both calls files, byte for byte. `FILE_OUTSIDE` is the one record
  allowed to differ (D22).
- `init-census`'s test compares its rows with `init-rows.jsonl`.
- The link (`ediabasd/src/testing/link_cases.zig`) reads `link-cases.json` and
  `concept-cases.json`. Each link case runs on a strict replay of its `expect.strict` and on a
  lenient replay of its `given.recording`, through `link/obd.zig` and through the live interface's
  table, and must give `expect`'s results and last reason with no mismatch and no event left over.
  Each concept case must give its `error` and make exactly its `strict` calls, through both as
  well; five of them are answered by another layer than the parameter parse (the
  binding's baud guard, the gate's refusal of DS1, DS2 and `0x010C`, and D-CAN, D41), each
  named in the test.
- On an empty replay, `ediabasd-run run` compares its records with `coverage-replay.jsonl` and
  `tail-replay.jsonl` byte for byte, and with `fixtures-replay.jsonl` but `FILE_OUTSIDE`; the
  follower (`trace_follow.zig`, `fixtures.zig` and `ediabasd-run follow --interface replay`)
  follows `trace-tail-replay.txt.gz` and `trace-fixtures-replay.txt.gz` with their job lists.
- The gate screen's tests (`src/testing/fixtures.zig` and `run_main.zig`) compare its rows with
  `gate-rows.jsonl`: `fix_gate`'s and `fix_gate_grp`'s byte for byte, the D-CAN fixtures' as the
  D-CAN difference.
- The two Zig JSON writers take their escaping from `json-escaping.txt` at compile time, and a
  test holds them to its every case.

## Regenerate everything

Every golden file is written by a .NET test when `BIMMER_WRITE_FIXTURES=1` is set, and compared by
the same test otherwise. A golden file is never edited by hand (`health-folders.json` and
`mac-latch.json` apart, which no test writes); only the `given` part of a case file is. To write
them all, run the five .NET test projects that write them, as CI's golden rewrite check does,
then read the diff (the same run also rewrites the shared case files in `policy/cases/`, such as
`screen-cases.json` and `win1252-cases.json`). From the repo root, with the .NET 10 SDK as
[docs/development.md](../../../docs/development.md#prerequisites) gives it:

```sh
export DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec; D=/opt/homebrew/opt/dotnet@10/bin/dotnet
BIMMER_WRITE_FIXTURES=1 $D test reference/harness/coverage.Tests
BIMMER_WRITE_FIXTURES=1 $D test reference/harness/census.Tests
BIMMER_WRITE_FIXTURES=1 $D test reference/engine/EdiabasLib.Native.Tests
BIMMER_WRITE_FIXTURES=1 $D test reference/engine/Core.Tests
BIMMER_WRITE_FIXTURES=1 $D test reference/engine/ediabasd-net.Tests
git diff policy/
```

`$D` in the other commands of this file is the same.

`reference/harness/coverage.Tests` and `reference/harness/census.Tests` build through
`zig build fixtures` in `ediabasd/`, which writes the fixture SGBDs into
`ediabasd/zig-out/fixtures/Ecu` and runs the ediabasd Zig tests first (about 3 s when they are
cached), so a failing Zig test stops the .NET tests from building. Under
`BIMMER_WRITE_FIXTURES=1` both build the fixtures with `zig build fixtures
-Dfixtures_untested=true`, which does not run the Zig tests first, so a changed fixture or job
list can get its new files before the Zig pins agree with them: the pins can be updated before or
after regenerating, either order works. An ordinary build still fails until the pins and the
files agree.

To write one file only, filter the test that writes it (each file's writer is named in
[The files](#the-files)). `reference/harness/coverage.Tests/GoldenTests.cs`,
`TraceGoldenTests.cs`, `NumericCasesTests.cs` and `JsonEscapingTests.cs` (`BIMMER_WRITE_FIXTURES=1
$D test reference/harness/coverage.Tests --filter
"FullyQualifiedName~GoldenTests|FullyQualifiedName~NumericCasesTests|FullyQualifiedName~JsonEscapingTests"`,
whose `~GoldenTests` also matches `TraceGoldenTests`), and `gate-rows.jsonl` by `GateRowsTests.cs`
(the filter `FullyQualifiedName~GateRowsTests`). In `reference/harness/census.Tests`:
`bestdis-listings.json` by `ListingTests.cs` (`BIMMER_WRITE_FIXTURES=1 $D test
reference/harness/census.Tests --filter "FullyQualifiedName~ListingTests"`) and `init-rows.jsonl`
by `ConceptCensusTests.cs` (the filter `FullyQualifiedName~InitRowsTests`).

## Changing the job list

Change `reference/harness/coverage/jobs.json` (corpus a) in this order. The same order holds for
the other two job lists:
`tail-jobs.json`, whose counts are `GoldenTests.cs`' 24 records and calls lines,
`TraceGoldenTests.cs`' `The_tail_*_trace_holds_*` and the Zig follower's tail pins; and
`fixture-jobs.json`, for which [Changing a fixture SGBD's code](#changing-a-fixture-sgbds-code)
gives the steps, since a new
fixture run is usually a fixture change too.

1. Edit `reference/harness/coverage/jobs.json`; in the same change update the job-list count in
   `coverage_model.zig` ("the job list names ...") and the counts `GoldenTests.cs` asserts before it
   writes (217 lines, 125 runs). The Zig record count still matches the old golden files, so
   `zig build fixtures` passes.
2. Regenerate the golden files ([Regenerate everything](#regenerate-everything)).
3. Update the Zig record count (217) in `coverage_model.zig` to the new files'. Until then the Zig
   tests, and so every `reference/harness/coverage.Tests` build, fail. If a new record does not write back byte
   for byte, fix `writeRecord` there.

A run's `"trace": false` (default true; a JSON boolean, anything else is refused) runs and records
the run but leaves it out of the trace files: `coverage run --trace` does not trace it, and
`TraceSteps.FromRuns` skips it. `fix_clock` uses it.

A new key in a run of `jobs.json` must also be added to `RawRun` in
`ediabasd/src/testing/coverage_model.zig`: the Zig reader refuses keys it does not know, and the
.NET test project's build runs the Zig tests.

The trace files and the Zig follower's pins (`trace_follow.zig` for corpus a and the tail,
`fixtures.zig` for the fixtures: runs followed to their end, steps compared, the opcodes by name)
change in the same order as the record count above: a new job list or a new trace first, then the
pins, with the reason. With the job host (`ediabasd/src/interp/host.zig`) every run of every
trace file is followed to its end, every `>` line compared: corpus a 125 runs and 58,920 steps
(`results11`'s trace ends inside `TEST_CFG_FLAGS`, which is its end), the tail 10,991 and 20,390,
the fixtures 1,827 and 1,840 of their 1,830 and 1,843: `FILE_OUTSIDE` (D22)
is refused by the Zig engine at its `fopen`, so its last three steps are not compared; every follow
(the tests and `ediabasd-run follow`) replaces that job's lines by name, and the one line of
`FILE_PRESENT` that shows the register the refused open left, with the reason (`withFileOutside`
in `trace_follow.zig`), and nothing else differs. `ediabasd-run follow` with the trace's job list
(`--jobs`) and interface exits 0 on each trace file;
[ediabasd/README.md](../../../ediabasd/README.md#ediabasd-run-the-zig-runner) has the commands.

## Changing a fixture SGBD's code

The fixture SGBDs' code is `ediabasd/src/testing/fixtures.zig`. To change it, in this order:

1. Edit the fixture. The fixtures' follower test now fails: it holds every fixture run to the old
   `trace-fixtures.txt.gz` and `trace-fixtures-capture.txt.gz` to its end. So `zig build fixtures`
   writes nothing, and an ordinary
   `$D test reference/harness/coverage.Tests` or `reference/harness/census.Tests` fails at its build.
2. Regenerate the golden files ([Regenerate everything](#regenerate-everything)). Under that
   variable both .NET test projects build the fixtures with
   `zig build fixtures -Dfixtures_untested=true`, which writes them without running the Zig tests
   first. The run writes the new `trace-fixtures.txt.gz`, `trace-fixtures-capture.txt.gz`,
   `fixtures-offline.jsonl`, `fixtures-capture.jsonl` and `fixtures-capture-calls.jsonl`, and from
   `fixture-jobs-replay.json` `fixtures-replay.jsonl` and `trace-fixtures-replay.txt.gz`. A job
   added to `fixture-jobs.json` goes into the replay list too, before fix_iface's refused blocks
   if it runs on the interface.
3. Read `git diff policy/cases/golden` and check that only the jobs the edit meant to change moved.
4. Run the Zig suite (`zig build test -Drequire_test_ecu=true` in `ediabasd/`). A pin or an
   expected value that depends on the changed code fails now. Update it with the reason. Then run
   the .NET suites, which build through the gated `zig build fixtures` again.

The option only skips the gate on the write path, where nothing is compared. The next ordinary
`zig build fixtures`, `zig build test` or `$D test` runs every test again.

## Why the files hold no paths

They hold no path, clock value or process id: the Ecu folder is written `<ECU>`, and a result that
depends on where the checkout is (`results10`'s `CFGSG_ECUPATH_Y`) `<volatile>`. The test proves it
by running the jobs again on a copy of the SGBDs in another folder and getting the same text. The
trace files write the Ecu folder `<ECU>` too, as text and as the `$XX.B` byte list `cfgsg` leaves in
a string register, and are proved the same way. The BESTDIS listings hold no path: each is made in a
fresh temporary folder.

`job-cases.json` holds no path either: the Ecu folder is never named (each case's host reads the
fixture folder), the port in `given` is a fixed path that names no device, and the test checks
that no `expect` holds a `/`, a time other than a hand-written latch's, a `durationMs` or an `at`.

The corpus is upstream's own test SGBDs (`cmd_test1.prg`, `cmd_test2.prg`, `base1.prg`,
`base2.prg`, `cmd_ident.grp` and the two test text files, in place from
`third_party/ediabaslib/EdiabasLib/Test/Ecu/`), plus the fixture SGBDs this repo's own builder
writes (`fixtures-*.jsonl` and the fixture traces, proved machine-independent the same way,
from a copy of the fixture SGBDs and `fixture.txt` in another folder). No BMW SGBD is run, and no
BMW file is kept here.

## The files

- `coverage-offline.jsonl`: `reference/harness/coverage/jobs.json` (upstream's coverage jobs) run by
  `coverage run --interface offline`, one JSON record per job (217 jobs in 125 runs).
- `coverage-replay.jsonl`: the same jobs on an empty libkline replay (`coverage run --interface
  replay`, no recording named), where an xconnect opens no device and every send fails.
- `fixtures-offline.jsonl`: `reference/harness/coverage/fixture-jobs.json` run by `coverage run --interface
  offline --ecu ediabasd/zig-out/fixtures/Ecu`: this repo's own hand-assembled fixture SGBDs, for
  the ops upstream's coverage jobs never run: `fix_core.prg` (the 22 core opcodes corpus a does not
  reach under comparison, and the quirks the roadmap names, in 13 jobs), `fix_files.prg` (the
  file ops), `fix_host.prg` (`etag` with and without a results request, the 9 plugin opcodes,
  `wait` and `waitex` 0, `cfgsg`, `cfgig` and `cfgis` of the configuration, `ergsysi`, and a
  result name twice, two names that differ in case and `enewset` on an empty set),
  `fix_iface.prg` (the 23 interface opcodes: one job for each opcode that ends its job on the
  offline or the capture interface, the others in `IFACE_CONNECT`, `xsetpar` of eight parameter
  blocks and `xawlen` of three) and `fix_clock.prg` (`date`, `time` and `ticks`, their values
  `<volatile>`), 51 records. The fixture SGBDs are built by `zig build fixtures` in `ediabasd/`
  (from `ediabasd/src/testing/fixtures.zig`, with the BEST/2 assembler `best_asm.zig`) and never
  tracked; building `reference/harness/coverage.Tests` runs it. The test also checks, from the run's trace, that
  the engine ran `FILE_READ`'s instructions as listed in `fixtures.zig`.
- `fixtures-capture.jsonl` and `fixtures-capture-calls.jsonl`: the same job list on the capture
  interface (`coverage run --interface capture --calls FILE`; `CaptureInterface` connects in
  memory, records what a job asks of it and stops the job at the first call that would reach a
  car), 51 records, and one calls line per job: `{"run","index","job","calls","parameterSets",
  "lastCommParameter","lastCommAnswerLen"}`, the interface calls made since the previous job
  ended (a group's `IDENTIFIKATION` counts for the job that follows; calls by the `ENDE` at
  dispose are on no line), how many times `xsetpar` set the parameters in that time, the last
  parameter array once the job has ended, and the last answer-length array `xawlen` set, as
  given (each null before any). `fix_iface`'s `IFACE_SETPAR` lines show the array each parameter
  block gives, and its `IFACE_AWLEN` lines the signed words an even block gives (`0100FFFF` is
  `[1,-1]`). Written by `GoldenTests.cs`.
- `tail-offline.jsonl`, `tail-capture.jsonl` and `tail-capture-calls.jsonl`:
  `reference/harness/coverage/tail-jobs.json` on upstream's test SGBDs, on offline and on capture (24 records
  each): `results11_tail`, `results11`'s 21 jobs after `TEST_CFG_FLAGS` (which closes
  `results11`'s trace) on a fresh engine, and `group_twice`, the group `cmd_ident` resolved,
  another SGBD, then the group again (the group map stores the name the group was asked for by
  as its family, `EdiabasNet.cs:5368`). Written by `GoldenTests.cs`.
- `trace-offline.txt.gz`: the .NET engine's level-3 trace (`IfhTrace 3`) of the same jobs as
  `coverage-offline.jsonl`, as a steps file (`reference/harness/coverage/TraceSteps.cs`): 125 runs, 424 job
  lines, 58,920 `>` lines. Per run, `run NAME`, then for each job that ran an instruction `job FILE
  NAME KIND ARGS` (KIND `own`, `init`, `exit` or `ident`, ARGS the bytes the job's argument opcodes
  read, in hex, or `-`), the trace's `>`, `<` and `SetError:` lines as EdiabasLib wrote them, and
  `end ok`, `end error NAME` or `end failed`. A job the trace stops inside has no end line: in
  `results11`, `TEST_CFG_FLAGS` sets `IfhTrace`, which closes the trace (EdiabasNet.cs:3705). The
  Zig interpreter's follower (`ediabasd/src/testing/trace_follow.zig`) and `ediabasd-run follow`
  hold the Zig run loop to it, line by line. Written by `reference/harness/coverage.Tests/TraceGoldenTests.cs`.
  An `exit` job line names the file the `ENDE` closes (the trace's own line names the new file
  when the SGBD changed; `TraceSteps` takes the file the job before opened).
- `trace-fixtures.txt.gz`: the same for `reference/harness/coverage/fixture-jobs.json` on the fixture SGBDs:
  four runs, `fix_core` (13 jobs, 1,289 `>` lines), `fix_files` (5 jobs, 46), `fix_host` (8
  jobs, 245) and `fix_iface` (28 jobs, 250), 1,830 `>` lines in all. `fix_clock` has
  `"trace": false` in the job list (a steps file holds no clock value): `coverage run --trace`
  writes no trace of it, and the steps file leaves it out. Written by `TraceGoldenTests.cs`.
- `trace-fixtures-capture.txt.gz`: the same on the capture interface: the same four runs, 1,843
  `>` lines (`fix_iface` 263). With `trace-fixtures.txt.gz` it gives each of the 23 interface
  opcodes a `>` line on both interfaces. Written by `TraceGoldenTests.cs`.
- `trace-tail-offline.txt.gz` and `trace-tail-capture.txt.gz`: the same for
  `reference/harness/coverage/tail-jobs.json`: 2 runs each, 10,991 and 20,390 `>` lines (on capture
  `TEST_IFACE_FLAGS` connects and runs on to its first `xsend`). Written by `TraceGoldenTests.cs`.
- `tail-replay.jsonl` and `fixtures-replay.jsonl`: `reference/harness/coverage/tail-jobs.json` and
  `reference/harness/coverage/fixture-jobs-replay.json` (on the fixture SGBDs) on an empty libkline replay
  (`coverage run --interface replay`), 24 and 53 records: the interface opcodes on EdiabasLib's own
  `EdInterfaceObd` over libkline, the live interface the Zig link layer ports. `cmd_test2`'s
  `TEST_IFACE_FLAGS` connects, sets BMW-FAST parameters and runs to its end (its two `xsend`s set
  IFH-0003: the recording holds no send).

  The fixtures use their own job list, not `fixture-jobs.json` (whose offline and capture files
  stay as they are), because on the replay a concept the gate refuses latches the transport for the
  rest of the run, and in `fixture-jobs.json` fix_iface's second job sets DS1. The replay list holds
  the same runs; only fix_iface differs: every job that runs connected comes first (each of the 23
  interface opcodes on a connected interface with no concept but the empty one; `xsend`, `xsendf`
  and `xrequf` stop at IFH-0006, no parameters, before any cable call), then `xsetpar` of a 7-value
  KWP2000\* block, which upstream reads past its end (the job fails whatever its trap mask), then
  `xsend` again (its `xconnect` has cleared the parameters: IFH-0006), and last the three refused
  blocks of the fixture list: DS1 latches, and the two jobs after it get IFH-0018 at `xconnect`.
  Written by `GoldenTests.cs`. `ediabasd-run run --interface replay` is compared with them record
  by record (below).
- `trace-tail-replay.txt.gz` and `trace-fixtures-replay.txt.gz`: the steps files of the same two
  runs (as `trace-offline.txt.gz`): 2 runs and 30,179 `>` lines (`TEST_IFACE_FLAGS` 19,822), and
  4 runs and 1,895 (`fix_iface` 315 in 29 jobs). `TraceGoldenTests.cs` writes them, pins both
  counts, and checks that each of the 23 interface opcodes has a `>` line on a connected interface
  in fix_iface's run before the first refused block, and that two IFH-0018 follow it. The Zig live
  interface is followed against them (below).
- `bestdis-listings.json`: for each of upstream's five test SGBDs, the SHA-256 and length of
  upstream BESTDIS's listing of it (`census listing`). The Zig listing
  (`ediabasd/src/dev/listing.zig`) must give the same bytes. The fixture SGBDs are not in it:
  BESTDIS cannot list a file with -1 at header 0x94 or 0x7C, and the fixture writer leaves both at
  -1 (but in the DS2 census's fixtures, which `SgbdBuilder.listable()` makes listable and this file
  does not cover). Written by `reference/harness/census.Tests/ListingTests.cs`.
- `gate-rows.jsonl`: `gate-screen --rows FILE` (`reference/harness/gate-screen/Program.cs`) on the gate fixtures
  `fix_gate.prg` (a BMW-FAST SGBD), `fix_gate_dcan.prg` (the same jobs, D-CAN), `fix_gate_grp.grp`
  (a group whose identification sends), `fix_gate_grp_dcan.grp` (a group whose identification sends,
  then sets D-CAN and sends again), `fix_gate_sends.prg` (its `INITIALISIERUNG` sends) and
  `fix_gate_trap.prg` (its `INITIALISIERUNG` masks IFH-0041 and sets DS2) over an empty recording:
  `{"policyVersion":N}`, then one row per probe sorted by the bytes of the SGBD, then of the job:
  `{"sgbd","job","outcome","frame","service","refusal","error"}` (outcome `refused`, `let_through`
  or `nothing_sent`; job `<init>` for `INITIALISIERUNG`, `<ident>` for a group's identification;
  error null, the EDIABAS error's name or `"failed"`). `ediabasd-run gate-screen`
  (`ediabasd/src/dev/gate_screen.zig`) must write `fix_gate`'s, `fix_gate_grp`'s, `fix_gate_sends`'
  and `fix_gate_trap`'s rows byte for byte; the D-CAN fixtures' differ
  ([`ediabasd/DIFFERENCES.md`](../../../ediabasd/DIFFERENCES.md) D41: this engine answers a D-CAN block with IFH-0014): each of
  `fix_gate_dcan`'s rows is `nothing_sent` with error `EDIABAS_IFH_0014`, and `fix_gate_grp_dcan`'s
  `<ident>` keeps its outcome, frame and service with error `EDIABAS_IFH_0014`. Written by
  `reference/harness/coverage.Tests/GateRowsTests.cs`.
- `init-rows.jsonl`: `census concepts DIR --rows FILE` (`reference/harness/census/ConceptCensus.cs`) on a copy
  of upstream's five test SGBDs: each `.prg`'s `INITIALISIERUNG` run on the capture interface,
  one row per file, sorted by the bytes of the name: `{"file","status","concept","params","calls",
  "error","sets"}` (status `ok`, `no_xsetpar`, `job_error` or `error`; error null, the EDIABAS
  error's name, `"stopped: MEMBER"` or `"failed"`; sets as `coverage run` writes them, the Ecu
  folder `<ECU>`). Only those five are copied: upstream's folder holds BMW-derived SGBDs beside
  them. `ediabasd-run init-census` (`ediabasd/src/dev/init_census.zig`) must write the same
  bytes. Where the two tools' rows cannot be the same: names that differ only by letter case
  (`x.prg` beside `X.PRG`, a case-sensitive folder, Linux only) each get a row from both, but the
  Zig engine refuses both names (`ediabasd/DIFFERENCES.md` D16), so each of its rows is status `error`,
  error `failed`, while EdiabasLib on Linux reads the file type through the name as spelled and
  runs the lower-cased file when there is one, so its rows can both be that file's; two names
  that are not UTF-8 and decode to one text (Linux only) are ordered by their bytes on disk by
  the Zig tool and by the folder listing's order by the .NET one, and .NET cannot open either
  (it opens the decoded text). An entry that is a symbolic link, wherever it points, is never
  opened by either tool: its row is status `error`, error `failed`, the reference's own row for a
  link to a file (D31). A file the Zig engine refuses by a bound of `ediabasd/DIFFERENCES.md` (a name
  outside "the rule an SGBD name a caller gives follows", D30 and D20: 1 to 64 ASCII letters,
  digits and `_`) has an `error` row there only. Written by
  `reference/harness/census.Tests/ConceptCensusTests.cs` (`BIMMER_WRITE_FIXTURES=1 $D test reference/harness/census.Tests
  --filter "FullyQualifiedName~InitRowsTests"`), which also builds it from a copy in a second
  folder and gets the same text.
- `opcodes.json`: upstream's opcode table (`coverage opcodes`, EdiabasNet's private `OcList` read by
  reflection), in table order: code, mnemonic, and whether EdiabasLib implements it.
- `json-escaping.txt`: how `coverage run`'s two JSON writers escape a string, as .NET 10 gives
  it: the calls file's (`Program.CallsOptions`, System.Text.Json's default encoder) and the
  records' (`Jsonl.Write`, `UnsafeRelaxedJsonEscaping`). `calls FROM-TO` and `record FROM-TO`
  lines are the ranges of BMP code points each escapes (hex; surrogates left out), then `case HEX
  TAB CALLS TAB RECORD` lines: a string (its UTF-16 code units in hex), and each writer's text for
  it: every ASCII character, a sample beyond it (lone surrogates included, which UTF-8 input cannot
  hold) and a mixed string. The Zig writers (`ediabasd/src/testing/coverage_model.zig`) take their
  ranges from this file and are held to every case. Written by `JsonEscapingTests.cs`.
- `numeric-cases.json`: fixed inputs and what .NET gives for them: EdiabasNet's `StringToValue`,
  `StringToFloat`, `FormatResult` (every result type, value and format) and `GetErrorDescription`
  (every `ErrorCodes` member), System.Text.Json's text for a real, and the engine's double to `long`
  to narrower integer casts. Integers are decimal strings, doubles their 16 hex digits. Written by
  `reference/harness/coverage.Tests/NumericCasesTests.cs`, which also builds it under other cultures and gets the
  same text. Error codes that share a number (the `*_LAST` aliases) appear in `Enum.GetNames` order:
  a reader keys on `name`, not on position. Two sections serve the interpreter: `errorNames`, what
  `ErrorCodes.ToString()` gives for each of the 391 numbers (for a number with two names .NET
  picks one, and the trace and `end error` lines show that one), and `trapBits`, upstream's
  `_trapBitDict`: the trap bit of each of the 23 codes that have one (bits 2 to 29). `date`
  holds the five bytes `OpDate` (`EdOperations.cs:436`) stores on each of 9 dates, by its own
  expressions: day, month, year % 100, .NET's week of the year (`GetWeekOfYear`,
  `FirstFourDayWeek`, Monday: 2007-12-31 is week 53, where ISO 8601 says week 1) and the weekday
  with Sunday 7. No golden trace can hold a clock value, so `date`'s arithmetic is held here.
- `link-cases.json`: 28 hand-written link scenarios, 23 on BMW-FAST (`0x010F`) and 5 on KWP2000\*
  (`0x010D`, parameters `[269, 9600, 1200, 20, 10, 5, 2, 5000]`: answered, no answer, wrong echo,
  bad checksum, response pending then the answer). Three BMW-FAST cases hold what no other does:
  checksum flags 0 (the request sent as given) and 2 (a wrong checksum taken), and a second block,
  refused, set after the case's own (a `params` call; no transmit follows). Each case's `given`
  (the parameters, a libkline recording, the calls) is written by hand; `expect` is what the engine
  gives on a lenient replay of the recording: the results, the transport's last reason, and
  `strict`, every cable call it made (the replay's own recording, `open` and `close` dropped,
  `t_us` and `start_us` removed), which replays strictly with the same results. Written by
  `reference/engine/EdiabasLib.Native.Tests/LinkCasesTests.cs` (`BIMMER_WRITE_FIXTURES=1 $D test
  reference/engine/EdiabasLib.Native.Tests --filter "FullyQualifiedName~LinkCasesTests"`), which keeps
  each `given` byte for byte, replaces only `expect`, and builds the text twice in separate temp
  folders to prove it the same.
- `concept-cases.json`: 42 hand-written communication parameter blocks (`given.params`, what an
  SGBD's `xsetpar` hands the interface) and what the engine answers when `CommParameter` is set to
  each on an interface connected to an empty lenient replay: `error` (`ErrorCodeLast`), `failed`
  (the setter threw: an EDIABAS error, or the `IndexOutOfRangeException` of the 7-value KWP2000\*
  block upstream reads past its end), `lastReason` (the transport's), `refusal` (the reason
  libkline's gate gave when the transport latched, else null) and `strict`, every cable call the
  setter made, as in `link-cases.json`. The blocks cover the length checks, BMW-FAST and KWP2000\*
  at their lengths and checksum flags 0 to 4, D-CAN short and full, every other concept EdiabasLib
  names short and long enough, four concepts of the default branch, one above `0xFFFF`
  (`0x0001010F`), a baud of 0 and a TimeoutStd of `0xFFFFFFFF`.
  Written by `reference/engine/EdiabasLib.Native.Tests/ConceptCasesTests.cs` (`BIMMER_WRITE_FIXTURES=1
  $D test reference/engine/EdiabasLib.Native.Tests --filter "FullyQualifiedName~ConceptCasesTests"`),
  which keeps each `given` byte for byte, replays each case's `strict` strictly to the same
  answers, and builds the text twice to prove it the same. The Zig link reads it (below).
- `request-cases.json`: 157 job and jobs request bodies and what the reference's parser
  (`RequestParsing.ParseJob`, `ParseJobs`) gives for each. Each case's `given` is written by hand:
  `body`, the body as text (parsed as its UTF-8 bytes), or `bodyHex`, the bytes as hex for a body
  that is not valid UTF-8. `expect` is `ok`, the parsed request, `error`, the error as the
  stdio front writes it, preceded by the failure's HTTP status, or `throws`, the exception's type
  where the parser throws instead of answering (a property name holding a lone surrogate escape;
  the front then answers `internal_error`). The cases from `job: timeoutSeconds 2147483647` on
  cover what the Zig job service reads (number forms, escapes, surrogates, UTF-8, the order of the
  checks), and one case for each class of the JSON grammar the Zig reader decides. Two cases,
  `64 KiB exactly` and `64 KiB + 1`, hold their bodies written out, so the file is about 230 KB.
  `argBytes` lists job argument texts (`args`, by hand) and their Windows-1252 bytes (`hex`,
  `Win1252.Encoding.GetBytes`: `?` for a character Windows-1252 lacks, two for one outside the BMP).
  Written by `reference/engine/Core.Tests/RequestCasesTests.cs`, which keeps each `given` and `args`
  byte for byte and replaces only `expect` and `hex`. The Zig parser
  (`ediabasd/src/service/request.zig`) is held to it.
- `stdio-cases.json`: each case of `request-cases.json` sent to the .NET stdio front as the line
  `{"id":7,"method":<method>,"params":<the body's bytes>}`, plus four lines at the 65,536 limit and
  one with a bare `\r` inside params, and every line the front writes back (each batch item's
  `durationMs` as null). The line is read as the engine's stdin is (UTF-8 with U+FFFD for an
  ill-formed sequence; a line ends at `\n`, `\r` or `\r\n`) and measured in UTF-16 units: two of the
  four lines are longer than 65,536 bytes and are read by the reference, which the Zig front,
  measuring bytes, refuses. `line` is the line as text, `lineHex` its bytes for a line that is not
  UTF-8 or holds a line end. The front runs over an empty Ecu folder with the cable and holder
  lookup failing the test if asked for. Written by `reference/engine/ediabasd-net.Tests/StdioCasesTests.cs`
  (`BIMMER_WRITE_FIXTURES=1 $D test reference/engine/ediabasd-net.Tests --filter
  "FullyQualifiedName~StdioCasesTests"`); the Zig stdio front reads it (`ediabasd/src/stdio.zig`,
  `test "stdio-cases.json: …"`), its named differences D60, D63 and D64 in `ediabasd/DIFFERENCES.md`.
- `job-cases.json`: 60 cases of job requests and what the .NET engine's whole front (`Front`
  over `EdiabasdHost`, as the installed engine builds it) answers on this repo's job fixtures
  (`fix_job.prg`, `fix_job2.prg`, `fix_ende.prg`, `fix_group.grp`, `fix_job_uses.prg` and
  `fix_shapes.prg`, from `ediabasd/src/testing/fixtures.zig`) and hand-written recordings:
  results of every type, args, the description and argument screen and its pins, the
  info-section shapes in which EdiabasLib reads a description otherwise than `sgbd.zig` does
  (`screen: shape:`), EDIABAS errors, the cable (none, held by
  another process, a holder check that fails, a recording that ends before the send, answered),
  a frame the gate refuses (alone, in a batch, in `ENDE`), the latch, group files and their
  variant cache (a `describe` of the group answers from the cache without the car, and needs
  the car without it), batches and a timeout. `given` is written by hand: the config's keys (its
  `port` names no device), the state files before the first request (`variants`, `latch`), what the
  holder lookup answers, one recording per open (`{"op":"open","v":2}`, then only
  ReadECUIdentification `82 12 F1 1A 80` sent and echoed and an answer: the refused
  ClearDiagnosticInformation never reaches a recording), and the requests. `expect` is every answer
  (`durationMs` removed; in a health answer the build's and the machine's values written `(varies)`;
  the time of a latch the case wrote written `(the latch's time)`), each audit line's method,
  status, error code, ECU, job and rule, `latch.json` without its `at`, `variants.json` (the group's
  hash written `sha256(fix_group.grp)`), and `opens`, how many times the cable factory was called
  (one live instance per request that runs a live job). Each case runs on a fresh host, state folder
  and audit log, with the replay build's cable and the host's cable health, gate identity and holder
  lookup given, so nothing asks libkline about a device. Written by
  `reference/harness/coverage.Tests/JobCasesTests.cs` (`BIMMER_WRITE_FIXTURES=1 $D test reference/harness/coverage.Tests
  --filter "FullyQualifiedName~JobCasesTests"`), which keeps each `given` byte for byte and builds
  the text twice to prove it the same; one case (`timeout:`) runs a real second. The Zig job service
  is held to it case by case (`ediabasd/src/testing/job_cases.zig`).

  One case is a replay-only path: `cable: a recording that ends before the send (replay only:
  IFH-0003)`. A lenient replay with no event left answers the send with `replay_mismatch`,
  which the engine maps to plain IFH-0003. A real cable always sees its own echo, so this is not
  what a car that does not answer gives; the Zig replay cable must match it, and nothing about a
  real cable is to be read from it. The test checks that no other case's recording mismatches.

  Before rewriting it after a job fixture changes, rebuild the fixtures with `zig build fixtures
  -Dfixtures_untested=true` in `ediabasd/` (the `BIMMER_WRITE_FIXTURES=1` build does this), then
  read `git diff policy/cases/golden/job-cases.json`: a changed answer to a refusal case (`args:`,
  `screen:`, `cable:`, `refused:`, `latched:`) is a change to what the Zig service must refuse.
- `service-cases.json`: what the reference's `EdiabasService` answers over a scripted engine
  (`FakeEdiabasApi`) on a fixed clock (`FakeClock`), built as `EdiabasdHost` builds it (the
  embedded policy, no BMW-tool conflicts, the description screen over `reviewedJobs`), for what
  the fixture SGBDs cannot reach cheaply. Written by
  `reference/engine/Core.Tests/ServiceCasesTests.cs` (`BIMMER_WRITE_FIXTURES=1 $D test
  reference/engine/Core.Tests --filter "FullyQualifiedName~ServiceCasesTests"`; without the
  variable it only compares), which keeps each `given` byte for byte; the Zig job service is held
  to it case by case (`ediabasd/src/service/service.zig`, `shaping.zig`,
  `job_screen.zig`). The rules a runner needs, in full:

  - **`shaping`** (10 cases). Each runs as job `E1 IDENT`. `given.sets` is the job's result
    sets, set 0 (the system results) first; each result is `{name, format, value}`. `format` is
    `char`, `byte`, `integer`, `word`, `long`, `dword`, `real`, `text`, `binary`, or `none`: the
    read of the result's format fails (the C# side gives the fake format -1, which the shaping
    reads as unknown; both paths give null). `value` null means the read of that value fails
    (null). A real's value is a number or `"NaN"`, `"Infinity"`, `"-Infinity"`; a binary's is
    hex in any case. `given.unreadable` `{code, text}` instead means the job ends ready but its
    result sets cannot be read, and EDIABAS's error code and text are then those. `expect` is
    the answer's `variant`, `jobStatus`, `systemResults` and `sets`, or its `error`.
    - A name given twice in one set: the reference reads every value by name, and a by-name
      read returns the first result of that name (api32's rule; the native engine's sets hold
      one value per name), so on the .NET side the case pins one key at the first one's place.
      The two values differ (`"1"`, then `"2"`), so a Zig shaping that reads by index and kept
      the last would answer `"2"`: the Zig side holds keep-first itself through this case.

  - **`cases`** (47): timeouts, stuck jobs, batches, the description and argument screen with
    its pins, refusals and the error map.
    - **`given`**:
      - the config: `jobTimeoutSeconds`, `maxJobTimeoutSeconds`, `reviewedJobs`;
      - the Ecu folder: `ecus`, with `NAME.grp` for a group file;
      - `policy`: `"unloaded"` for a policy that did not load (absent: the embedded policy);
      - `method` and `request`:
        - `job` takes `{ecu, job, args, results, timeoutSeconds}`;
        - `jobs` takes `{items: [{ecu, job, args, results}], timeoutSeconds}`;
        - `describe` takes `{ecu, job}`, both required (`DescribeJob`; the runner fails a
          case that leaves `job` out: `DescribeList` would differ only in its audit, since its
          stuck refusal is the same check);
      - `next`: optional, a second `{method, request}` sent to the same service afterwards;
      - `script`.
    - **A script entry** is keyed `ECU JOB` (upper case, as the policy passes names on). Its keys:
      - `busyMs`: how long the job is busy on the clock. Null: until it is broken off.
      - `stopsAfterBreakMs`: how long after `apiBreak` it stops. Null: never.
      - `error`: `{code, text}`, the error the job ends in; null for none.
      - `sets`: as in `shaping`.
      - `description` (lines, or null for none) and `arguments` (`[{name, comment}]`, one row
        each, or null for none): what the screen reads for the job. On the C# side these are the
        fake's `_JOBCOMMENTS` (one set of `JOBCOMMENTn`) and `_ARGUMENTS` (one set per row, `ARG`
        and `ARGCOMMENT0`).

      Absent keys are 0, 0, null, no results, null and null. Times are multiples of 50 ms.
    - **A job with no entry** is one the file does not hold. Its description and arguments are
      none, and running it is error 98 `SYS-0008: JOB NOT FOUND` (as `job-cases.json` shows the
      engine answers).
    - **The screen's reads.** A plain file's screen reads take no time and never fail: on the
      native engine they are file reads that never reach the cable. An entry keyed
      `G _JOBCOMMENTS` or `G _ARGUMENTS`, allowed only when `G` is a group file, gives
      `busyMs`, `stopsAfterBreakMs` and `error` for that read of every job of the group: on
      the native engine, the read that resolves the group at the car. Its content still comes
      from each job's own entry. Such a read is run as a job is (`AgentJob`, then `Execute`):
      it is polled, broken off and found stuck by the rules under "The clock and its ties"
      below, with the same limit, `min(timeout × 1000, the request's budget left)`
      (`stuck: the screen's own group read never stops` breaks `_JOBCOMMENTS` at the request's
      timeout, and in `timeout: the message names the request's limit when the budget ran out
      first` its 4 s come out of the request's budget). Each screen read passes the request's budget
      check before it starts, as a job does: a group's description read that ends as the budget does
      leaves the argument read after it `not_run`, "The request reached its N s limit before
      _ARGUMENTS started.", whatever its rows hold (the two `timeout: the budget ends as a group's
      description is read` cases). The only script keys whose job starts with `_` are these
      two: any other (a typo such as `G1 _JOBCOMMENT`) fails the test rather than scripting nothing.
      - `screen: the argument read fails with an EDIABAS error` uses such an entry. The native
        engine reaches the car for an argument read only when the description read before it
        could not store the group's variant. The case pins the service's handling of that error
        (no rows: needs review), which the VM agent's api32 can also give.
    - **The clock and its ties.** The clock starts at 0 and moves only by the service's own
      50 ms sleeps. Every `durationMs` and `elapsedMs` is therefore a fixed fake-clock value
      that the script decides, not a measured time, and stays in `expect`. Each poll
      of a running job happens in this order:
      1. The job's state is read. A job is busy at a poll while less than `busyMs` has passed
         since it started, so a job whose `busyMs` equals its limit ends ok.
      2. If it is still busy and the time since its start has reached its limit
         (`min(timeout × 1000, the request's budget left)`), it is broken off.
      3. Otherwise the service sleeps 50 ms.

      After `apiBreak`, the first poll is at the break's own time. The job is busy while less
      than `stopsAfterBreakMs` has passed since the break. If it is still busy once 10,000 ms
      have passed since the break, the service is stuck, so `stopsAfterBreakMs` 10000 is not
      stuck. The request's budget is `maxJobTimeoutSeconds` from the request's start. The
      timeout is the request's `timeoutSeconds`, clamped to 1 to the maximum, or else
      `jobTimeoutSeconds` (itself clamped).
    - **`expect`**:
      - `response`: the answer, `{ok, result}` or `{ok, error}`, the error with its HTTP
        `status`.
      - `started`: every job the engine was asked to run (`apiJob`) whose name does not start
        with `_`, as `ECU JOB`, in call order. It means "asked", even when the engine then
        refused at once (`error: code 9008` holds `G1 IDENT`).
      - `breaks`: the number of `apiBreak` calls.
      - `begins`: the number of times the engine was opened (`apiInit`).
      - `ended`: whether the engine was closed (`apiEnd`); `ends` counts those closes.
      - `stuck`: the service's stuck flag after the request.
      - `elapsedMs`: the clock's time from the request to its answer.
      - `audit`: `ecu`, `job` and `rule` of the request (null for a batch), and `items`, one
        per batch item that was reached, each `index`, `ecu`, `job`, `rule`, `errorCode`, and
        `durationMs` (clock time).
      - `next`: the same for the next request.
    - **What has no case:**
      - The paths that exist only in the VM agent: a request that waited in the queue, a
        client that has gone (the cancellation token), a BMW tool that is running or starts
        during a request, and loading, initialising and releasing `api32.dll`.
      - The bound on `ENDE` (D66). The reference's `End` blocks for ever, and the fake's never
        hangs. The file shows only that `End` runs once after a job that stopped, and never
        after a stuck one.
      - "Nothing the worker can reach is freed on a stuck exit".

      The last two are the Zig engine runner's own tests.
- `error-cases.json`: the failure `EdiabasErrorMap.Failure` gives for every EDIABAS error code
  from 0 to 400 and every code from 9000 to 9010 (the native engine's own are 9001 to 9008), each
  with the text `T`, as the stdio front writes the error, preceded by the failure's HTTP status.
  Written by `reference/engine/Core.Tests/ErrorCasesTests.cs`.

  Both are written with `BIMMER_WRITE_FIXTURES=1 $D test reference/engine/Core.Tests --filter
  "FullyQualifiedName~RequestCasesTests|FullyQualifiedName~ErrorCasesTests"`.
- `state-files.json`: the exact bytes the .NET engine writes to its state folder:
  `latch[].text` is `latch.json` as `RefusalLatch.Set` writes `latch[].given` (null ecu, job and
  concept; frames of 0, 64 and 65 bytes; `LatchInfo.Unreadable`; names holding a quote, a
  backslash, `<`, `>`, `&`, `+`, an apostrophe, a backtick, controls, DEL, U+0080, a non-ASCII
  letter, U+2028, U+FEFF and a character outside the BMP, as they reach the file: the reference
  neutralises none), and `variants[].text` is `variants.json` as `VariantCache.Store` leaves it
  after `variants[].stores` into an empty folder (one variant, two, one replaced keeping its
  place, escaped names), with `variants[].lookups` what `VariantCache.Lookup` then answers. Each
  run builds it twice in new folders and requires the same bytes. Written by
  `reference/engine/ediabasd-net.Tests/StateFilesTests.cs` (`BIMMER_WRITE_FIXTURES=1 $D test
  reference/engine/ediabasd-net.Tests --filter "FullyQualifiedName~StateFilesTests"`; without the variable
  it checks the file); the Zig engine's `ediabasd/src/latch.zig` and `variants.zig` tests write
  each case and compare byte for byte, then read it back.
- `health-folders.json`: written by hand, not by an engine. `health`'s keys in order, and its
  `latchPath`, `stateDir`, `traceDir` and `recordDir`, for six configs and environments (`$ROOT` is
  a temp folder each test makes), compared as strings, so a path one engine normalised and the
  other did not (a doubled or trailing `/`) fails. Both engines' tests read it,
  `reference/engine/ediabasd-net.Tests/FrontTests.cs` (`Health_FolderCases`) and `ediabasd/src/health.zig`
  ("health: the shared folder cases"), so they are held to one expectation, as `tools/engine-diff.ts`
  never asks `health`.
- `mac-latch.json`: written by hand, not by an engine. The latch file the Mac server writes at the
  engine's `latchPath` (`what` `mac` or `mac_check`, `ediabasd/DIFFERENCES.md` D72): each case's
  `text` is the file `server/src/macLatch.ts` writes for `given`, and `message` the
  `frame_refused` message both engines give while it holds. Read by `server/test/macLatch.test.ts`,
  `ediabasd/src/latch.zig` and `reference/engine/ediabasd-net.Tests/RefusalLatchTests.cs`.
