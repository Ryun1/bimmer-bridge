# Golden files

What the .NET engine (EdiabasLib on libkline, the reference) gives. The Zig engine is judged
against these files. One file is the exception: `health-folders.json` is written by hand, and both
engines are judged against it.

- `coverage-offline.jsonl`: `dev/coverage/jobs.json` (upstream's coverage jobs) run by
  `coverage run --interface offline`, one JSON record per job (217 jobs in 125 runs).
- `coverage-replay.jsonl`: the same jobs on an empty libkline replay (`coverage run --interface
  replay`, no recording named): the M1 configuration, where an xconnect opens no device and every
  send fails.
- `fixtures-offline.jsonl`: `dev/coverage/fixture-jobs.json` run by `coverage run --interface
  offline --ecu ediabasd/zig-out/fixtures/Ecu`: this repo's own hand-assembled fixture SGBDs, for
  the ops upstream's coverage jobs never run: `fix_core.prg` (the 22 core opcodes corpus a does not
  reach under comparison, and the quirks the roadmap names, in 13 jobs) and `fix_files.prg` (the
  file ops), 16 records. The fixture SGBDs are built by `zig build fixtures` in `ediabasd/` (from `ediabasd/src/testing/fixtures.zig`,
  with the BEST/2 assembler `best_asm.zig`) and never tracked; building `dev/coverage.Tests` runs
  it. The test also checks, from the run's trace, that the engine ran `FILE_READ`'s instructions as
  listed in `fixtures.zig`.
- `trace-offline.txt.gz`: the .NET engine's level-3 trace (`IfhTrace 3`) of the same jobs as
  `coverage-offline.jsonl`, as a steps file (`dev/coverage/TraceSteps.cs`): 125 runs, 424 job
  lines, 58,920 `>` lines. Per run, `run NAME`, then for each job that ran an instruction `job FILE
  NAME KIND ARGS` (KIND `own`, `init`, `exit` or `ident`, ARGS the bytes the job's argument opcodes
  read, in hex, or `-`), the trace's `>`, `<` and `SetError:` lines as EdiabasLib wrote them, and
  `end ok`, `end error NAME` or `end failed`. A job the trace stops inside has no end line: in
  `results11`, `TEST_CFG_FLAGS` sets `IfhTrace`, which closes the trace (EdiabasNet.cs:3705). The
  Zig interpreter's follower (`ediabasd/src/testing/trace_follow.zig`) and `ediabasd-run follow`
  hold the Zig run loop to it, line by line. Written by `dev/coverage.Tests/TraceGoldenTests.cs`.
- `trace-fixtures.txt.gz`: the same for `dev/coverage/fixture-jobs.json` on the fixture SGBDs:
  two runs, `fix_core` (13 jobs, 1,289 `>` lines) and `fix_files` (5 jobs), 1,335 `>` lines in
  all. Written by `TraceGoldenTests.cs`.
- `bestdis-listings.json`: for each of upstream's five test SGBDs, the SHA-256 and length of
  upstream BESTDIS's listing of it (`census listing`). The Zig listing (`ediabasd/src/dev/listing.zig`)
  must give the same bytes. The fixture SGBDs are not in it: BESTDIS cannot list a file with -1 at
  header 0x94 or 0x7C, and the fixture writer leaves both at -1. Written by
  `dev/census.Tests/ListingTests.cs`.
- `opcodes.json`: upstream's opcode table (`coverage opcodes`, EdiabasNet's private `OcList` read by
  reflection), in table order: code, mnemonic, and whether EdiabasLib implements it.
- `numeric-cases.json`: fixed inputs and what .NET gives for them: EdiabasNet's `StringToValue`,
  `StringToFloat`, `FormatResult` (every result type, value and format) and `GetErrorDescription`
  (every `ErrorCodes` member), System.Text.Json's text for a real, and the engine's double to `long`
  to narrower integer casts. Integers are decimal strings, doubles their 16 hex digits. Written by
  `dev/coverage.Tests/NumericCasesTests.cs`, which also builds it under other cultures and gets the
  same text. Error codes that share a number (the `*_LAST` aliases) appear in `Enum.GetNames` order:
  a reader keys on `name`, not on position. Two sections serve the interpreter: `errorNames`, what
  `ErrorCodes.ToString()` gives for each of the 391 numbers (for a number with two names .NET
  picks one, and the trace and `end error` lines show that one), and `trapBits`, upstream's
  `_trapBitDict`: the trap bit of each of the 23 codes that have one (bits 2 to 29).
- `link-cases.json`: 20 hand-written BMW-FAST link scenarios. Each case's `given` (the
  parameters, a libkline recording, the calls) is written by hand; `expect` is what the engine
  gives on a lenient replay of the recording: the results, the transport's last reason, and
  `strict`, every cable call it made (the replay's own recording, `open` and `close` dropped,
  `t_us` and `start_us` removed), which replays strictly with the same results. Written by
  `engine/EdiabasLib.Native.Tests/LinkCasesTests.cs` (`BIMMER_WRITE_FIXTURES=1 dotnet test
  engine/EdiabasLib.Native.Tests --filter "FullyQualifiedName~LinkCasesTests"`), which keeps
  each `given` byte for byte, replaces only `expect`, and builds the text twice in separate temp
  folders to prove it the same.
- `request-cases.json`: 46 job and jobs request bodies and what the agent's parser
  (`RequestParsing.ParseJob`, `ParseJobs`) gives for each. Each case's `given` is written by hand:
  `body`, the body as text (parsed as its UTF-8 bytes), or `bodyHex`, the bytes as hex for a body
  that is not valid UTF-8. `expect` is `ok`, the parsed request, or `error`, the error as the
  stdio front writes it, preceded by the failure's HTTP status. One case, `64 KiB + 1`, holds its
  65537-byte body written out, so the file is about 80 KB. Written by
  `vm-agent/EdiabasAgent.Tests/RequestCasesTests.cs`, which keeps each `given` byte for byte and
  replaces only `expect`.
- `error-cases.json`: the failure `EdiabasErrorMap.Failure` gives for every EDIABAS error code
  from 0 to 400 and every code from 9000 to 9010 (the native engine's own are 9001 to 9008), each
  with the text `T`, as the stdio front writes the error, preceded by the failure's HTTP status. Written by
  `vm-agent/EdiabasAgent.Tests/ErrorCasesTests.cs`.

  Both are written with `BIMMER_WRITE_FIXTURES=1 dotnet test vm-agent/EdiabasAgent.Tests --filter
  "FullyQualifiedName~RequestCasesTests|FullyQualifiedName~ErrorCasesTests"`.
- `health-folders.json`: written by hand, not by an engine. `health`'s keys in order, and its
  `latchPath`, `stateDir`, `traceDir` and `recordDir`, for six configs and environments (`$ROOT` is
  a temp folder each test makes), compared as strings, so a path one engine normalised and the
  other did not (a doubled or trailing `/`) fails. Both engines' tests read it, `engine/ediabasd-net.Tests/FrontTests.cs`
  (`Health_FolderCases`) and `ediabasd/src/health.zig` ("health: the shared folder cases"), so
  they are held to one expectation, as `dev/engine-diff.ts` never asks `health`.

The Zig engine's tests read `coverage-offline.jsonl`, `coverage-replay.jsonl` and
`dev/coverage/jobs.json` too (`ediabasd/src/testing/coverage_model.zig`): each record must read and
write back byte for byte, and each pins its own count (217 records in each file; 217 jobs in 125
runs in the job list). `dev/coverage.Tests` builds through `zig build fixtures`, which runs those
tests first, so a failing Zig test stops the .NET tests from building.

Changing the job list, in this order:

1. Edit `dev/coverage/jobs.json`; in the same change update the job-list count in
   `coverage_model.zig` ("the job list names ...") and the counts `GoldenTests.cs` asserts before it
   writes (217 lines, 125 runs). The Zig record count still matches the old golden files, so
   `zig build fixtures` passes.
2. Regenerate the golden files with `BIMMER_WRITE_FIXTURES=1` (the command below).
3. Update the Zig record count (217) in `coverage_model.zig` to the new files'. Until then the Zig
   tests, and so every `dev/coverage.Tests` build, fail. If a new record does not write back byte
   for byte, fix `writeRecord` there.

A new key in a run of `jobs.json` must also be added to `RawRun` in
`ediabasd/src/testing/coverage_model.zig`: the Zig reader refuses keys it does not know, and the
.NET test project's build runs the Zig tests.

Updating the Zig record count before regenerating used to deadlock: the Zig test failed on the old
files, so the .NET tests that would write the new ones never built. Under `BIMMER_WRITE_FIXTURES=1`
both .NET test projects now build the fixtures with `zig build fixtures -Dfixtures_untested=true`,
which does not run the Zig tests first, so either order works. An ordinary build still fails
until the count and the files agree.

The files are written by the .NET tests in `dev/coverage.Tests/GoldenTests.cs`,
`TraceGoldenTests.cs` and `NumericCasesTests.cs` (`BIMMER_WRITE_FIXTURES=1 dotnet test
dev/coverage.Tests --filter "FullyQualifiedName~GoldenTests|FullyQualifiedName~NumericCasesTests"`,
whose `~GoldenTests` also matches `TraceGoldenTests`), and `bestdis-listings.json` by
`dev/census.Tests/ListingTests.cs` (`BIMMER_WRITE_FIXTURES=1 dotnet test dev/census.Tests --filter
"FullyQualifiedName~ListingTests"`). Otherwise they check that the engine still gives exactly these
files. Never edit them by hand (`health-folders.json` apart, which no test writes).

The trace files and the Zig follower's pins (`trace_follow.zig` for corpus a, `fixtures.zig` for
the fixtures: runs followed to their end, steps compared, the opcodes by name) change in the same
order as the record count above: a new job list or a new trace first, then the pins, with the
reason.

Changing a fixture SGBD's code (`ediabasd/src/testing/fixtures.zig`), in this order:

1. Edit the fixture. The fixtures' follower test now fails: it holds `fix_core.prg` to the old
   `trace-fixtures.txt.gz`. So `zig build fixtures` writes nothing, and an ordinary
   `dotnet test dev/coverage.Tests` or `dev/census.Tests` fails at its build.
2. Regenerate the golden files with `BIMMER_WRITE_FIXTURES=1` (the command above). Under that
   variable both .NET test projects build the fixtures with
   `zig build fixtures -Dfixtures_untested=true`, which writes them without running the Zig tests
   first. The run writes the new `trace-fixtures.txt.gz` and `fixtures-offline.jsonl`.
3. Read `git diff dev/golden` and check that only the jobs the edit meant to change moved.
4. Run the Zig suite (`zig build test -Drequire_test_ecu=true` in `ediabasd/`). A pin or an
   expected value that depends on the changed code fails now. Update it with the reason. Then run
   the .NET suites, which build through the gated `zig build fixtures` again.

The option only skips the gate on the write path, where nothing is compared. The next ordinary
`zig build fixtures`, `zig build test` or `dotnet test` runs every test again. The loop it breaks
was found in the branch's final review.

They hold no path, clock value or process id: the Ecu folder is written `<ECU>`, and a result that
depends on where the checkout is (`results10`'s `CFGSG_ECUPATH_Y`) `<volatile>`. The test proves it by
running the jobs again on a copy of the SGBDs in another folder and getting the same text. The trace
files write the Ecu folder `<ECU>` too, as text and as the `$XX.B` byte list `cfgsg` leaves in a
string register, and are proved the same way. The BESTDIS listings hold no path: each is made in a
fresh temporary folder.

The corpus is upstream's own test SGBDs (`cmd_test1.prg`, `cmd_test2.prg`, `base1.prg`,
`base2.prg`, `cmd_ident.grp` and the two test text files, in place from
`third_party/ediabaslib/EdiabasLib/Test/Ecu/`), plus the fixture SGBDs this repo's own builder
writes (`fixtures-offline.jsonl`, proved machine-independent the same way, from a copy of
`fix_files.prg` and `fixture.txt` in another folder). No BMW SGBD is run, and no BMW file is kept
here.
