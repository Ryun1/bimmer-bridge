# ediabasd (Zig)

The read-only half of the native engine, in Zig: `ediabasd-zig`. It lists the Ecu folder,
describes SGBD files (their jobs, arguments, results, tables and verdicts under the job policy)
and reports its health, on the same JSON lines and command line as the .NET engine in
`engine/ediabasd-net` ([docs/api.md](../docs/api.md#ediabasd-stdio-native-engine)).

It reads the SGBD files themselves and runs no job: its interpreter core exists but no command
reaches it ([below](#the-interpreter-core-not-reachable-from-ediabasd)). It never opens the
cable, sets a line, sends anything or writes a latch. `health` asks the cable layer (`kline`)
only for the cable's state, its holders and the frame gate's identity, none of which opens the
device. `unlatch` removes a latch the .NET engine wrote.

## Build and test

Zig 0.16.0.

```sh
cd ediabasd
zig build test -Drequire_test_ecu=true   # every test; the CLI tests run the built executable
zig build        # runs the tests first, installs only if they pass: zig-out/bin/ediabasd
zig build check-linux   # from a Mac: compile (not run) the tests for x86_64 and aarch64 Linux
```

`check-linux` compiles the tests reached from `src/root.zig` (the engine's Linux branches:
`health` reads `/proc`, `config` the XDG folders, and kline's), not those of the CLI and the dev
runner. The whole suite runs on Linux through `dev/linux-suite.sh` (in a Docker container, aarch64
at the desk and x86_64 in CI; [dev/README.md](../dev/README.md#zig-suites-on-linux-linux-suitesh-p9)),
where none of its tests may be skipped. That container run is the engine's only test on Linux so
far: nothing has yet run it on a Linux machine with the cable plugged in (plan 9's bench, pending).

Some tests read upstream's test SGBDs in place from the submodule
(`third_party/ediabaslib/EdiabasLib/Test/Ecu`, or the folder `-Dtest_ecu_dir=` names). Without
the folder they print one line naming the submodule and are skipped, so a build only to install
needs no submodule. This checkout's suite command passes `-Drequire_test_ecu=true` (a CI, when
the repo has one, should too): then a missing folder fails those tests instead of skipping them
(`git submodule update --init third_party/ediabaslib` fetches it).

The test step embeds files of `dev/golden/` and `dev/coverage/jobs.json`, and the install
depends on the test step, so a plain `zig build` fails while a golden file and the counts the
Zig tests pin disagree (see [dev/golden/README.md](../dev/golden/README.md), "Changing the job
list").

Build Debug (the default) or ReleaseSafe (`zig build -Doptimize=ReleaseSafe`). ReleaseFast
removes the bounds checks of a parser that reads files from the Ecu folder: it is not for
anything shipped.

## Commands

```
ediabasd serve                                   JSON lines on stdin/stdout
ediabasd ecus [FILTER]
ediabasd describe ECU [JOB] [--filter X] [--no-comments]
ediabasd describe-file ECU [JOB] [--table T] [--filter X] [--code]
ediabasd health
ediabasd unlatch                                 prints the latch and removes it
  --config PATH on any command (default $XDG_CONFIG_HOME/bimmer-bridge/config.json)
```

Each prints the response as indented JSON. Exit 0 ok, 1 error response, 2 usage, 78 config
error. The config, the audit log and the state folder are the .NET engine's. Both engines append
to the same audit log; this one writes `zig-stdio` (serve) or `zig-cli` (a command) as a line's
origin where the .NET engine writes `stdio` or `cli`, so the two can be told apart.

## The interpreter core (not reachable from `ediabasd`)

`src/interp/` holds the BEST/2 interpreter's core, ported 1:1 from EdiabasLib at the submodule's
commit, quirks included: the run-time view of an SGBD (`container.zig`), error codes and .NET's
number parsing and formatting (`errors.zig`, `numbers.zig`), the machine, its 16 addressing modes
and the trace line (`machine.zig`, `operand.zig`, `trace.zig`), and the run loop with 97 of
upstream's 184 opcodes (`run.zig`, `ops_*.zig`). Results, tables, config, files, the interface and
the clock go through a `Host` seam that plan 3 fills. Nothing in the installed `ediabasd` calls
it: `job` and `jobs` still answer `no_interpreter` (D1), and nothing under `src/interp/` or
`src/dev/` imports the cable layer.

It is reached only from tests and from the dev runner `ediabasd-run` (`src/dev/run_main.zig`),
which `zig build` does not build: `zig build runner` runs every test and installs
`zig-out/dev/ediabasd-run`. The default install waits for the `core-tests` step, every test but
the runner's CLI tests, so it never compiles the runner. The proof is the .NET engine's level-3
trace, committed as `dev/golden/trace-offline.txt.gz`, `trace-tail-*.txt.gz` and
`trace-fixtures*.txt.gz`: `src/testing/trace_follow.zig` runs the same jobs through the job host
(`src/interp/host.zig`, which runs the 71 opcodes outside the machine) and compares every line the
run loop writes.
Results: [m3-results.md, part 3](../docs/native/m3-results.md#part-3-the-interpreter-core). The
runner: [dev/README.md](../dev/README.md#ediabasd-run-the-zig-runner).

## How it differs from the .NET engine

- D1: it runs no job. `job` and `jobs` answer `ediabas_unavailable` with `details.reason`
  `no_interpreter`; `ediabasd job` is a usage error naming the .NET engine.
- D4: the job policy's patterns must be in the subset `src/pattern.zig` reads; any other
  pattern makes the policy unavailable, and every verdict is then `policy_unavailable`.
- D5: policy text outside Windows-1252 is refused, and a `reviewedJobs` entry holding such a
  character is counted as ignored.
- D6: `config.json` is read as strict JSON; comments and trailing commas are refused with a
  message that says so.
- D7: in audit lines every byte outside printable ASCII (0x20 to 0x7E) becomes `_`.
- D8: a table index entry with rows but no columns makes the file `sgbd_unreadable` ("table
  index entry N is not a table"); the .NET engine reads it as that many empty rows. None of the
  owner's 46,681 tables has no columns.

The interpreter core adds bounds EdiabasLib does not have, where their absence would be a crash or
unbounded memory in Zig. No reference run reaches one. They hold once plan 3 makes the
interpreter reachable:

- D9: the stack holds at most 65,536 bytes. A push past it fails the job, where EdiabasLib's
  stack grows without end.
- D10: the program counter and every operand stay inside the file. A jump outside it, or an
  operand that runs past its end, fails the job, as EdiabasLib's `EndOfStreamException` does,
  with this engine's message.
- D11: a string register size above `Int32.MaxValue` fails the job at its start. EdiabasLib's
  allocation throws there too, but outside the job's `try`, so it logs no `executeJob Exception:`
  line.
- D12: an SGBD that uses more than 65,535 other files is not an SGBD (`NotSgbd`). EdiabasLib has
  no such limit.

- D13: a string register size (a header's 0x18) above 1 MiB fails the job at its start. EdiabasLib
  allocates up to 2 GiB for each of 16 registers. The largest of the owner's 1,603 SGBDs is 64 KiB.
- D14: the shared memory holds at most 1,024 keys and 16 MiB of keys and values. A `shmset` past
  either fails the job and changes nothing; EdiabasLib's dictionary grows without end.
- D15: a format whose width or digit count (`L1` or `L2`) is above 1,024 is null in
  `formatResult`. EdiabasLib pads to any width.
- D16: two files of one name and type that differ only by letter case (`nve_65.prg` beside
  `NVE_65.PRG`) are refused, never picked by directory order: `describe` and `describeFile` answer
  `sgbd_unreadable`, and an SGBD that uses such a file fails to open rather than running without its
  base jobs. EdiabasLib asks for the name lower-cased (an SGBD it runs and each file it uses) and
  opens the file of exactly that name if there is one, otherwise the first file of the folder's
  listing that matches without letter case (`MemoryStreamReader.GetRealFileName` and `GetDirDict`).
  It reads the file type first through the name as the caller spelled it (`GetFileType` in
  `ResolveSgbdFile`), which can be the other file. Which file runs would then depend on the names
  on disk and on listing order, while this engine's approvals are pinned to one file's contents. A
  Windows or default macOS folder cannot hold both; one file is found whatever the case of its name.
- D17 (proposed, to be confirmed by Ryan): a job holds at most 65,536 result sets besides set 0.
  The `enewset` that would close one more fails the job. So does a job that ends normally with
  the cap reached and results stored since the last `enewset`: closing that last set at the end
  of the job fails it with the same message, where EdiabasLib closes it without a check. Set 0
  is still built. EdiabasLib's list grows without end, so a job that calls `enewset` in a loop
  takes all the memory there is.
- D18 (proposed, to be confirmed by Ryan): a job stores at most 64 MiB of results: every name and
  value an `erg*` or `ergsysi` stores (a replaced value still counts), with each result's own
  bookkeeping. The store that would pass it fails the job and changes nothing. EdiabasLib's
  dictionaries grow without end.
- D19 (proposed, to be confirmed by Ryan): the config properties hold at most 1,024 names and
  1 MiB of names and values (`src/interp/props.zig`). A `cfgis` that would pass
  either fails the job and changes nothing; writing a name already there reuses its room, so a
  job that writes one name in a loop does not grow. EdiabasLib's dictionary grows without end.
- D20 (proposed, to be confirmed by Ryan): `tabsetex` opens only a file of the Ecu folder whose name
  is letters, digits and `_` (at most 64), `.prg` or `.grp`, matched without letter case; any other
  name (`..`, a path separator, an absolute path, a dot) is not found, SYS-0002. EdiabasLib joins
  the name to the Ecu path, so such a name opens a file outside the folder. A file found but too
  large or ambiguous (D16) is SYS-0002 too, as an open that fails inside `tabsetex`'s `try`. Each
  file is read once per open SGBD (`src/interp/ops_tables.zig`'s `Cache`), where EdiabasLib opens it
  again at each `tabsetex`; the answers differ only if the file changes on disk meanwhile.
- D21 (proposed, to be confirmed by Ryan): a single `wait` or `waitex` sleeps at most 60 s, the most
  a job is ever given (`maxJobTimeoutSeconds`' limit). A longer one, or `waitex $FFFFFFFF` (which
  EdiabasLib passes to `Thread.Sleep` as -1, a sleep without end), fails the job and sleeps
  nothing (`src/interp/clock.zig`'s `max_wait_ms`). EdiabasLib sleeps up to 24.8 days, and a wait
  is not interruptible, so the job's own timeout could not end it. The cap only bounds that: a job
  given a shorter timeout can still be held up to 60 s by one wait, until plan 5 decides whether a
  wait sleeps in slices. A sleep below -1 (`wait`'s
  seconds times 1000 wrap as a 32-bit unsigned number, then are read as signed) fails as
  EdiabasLib's does.
- D22 (the roadmap's decision C; the name rule and the size cap proposed, to be confirmed by Ryan):
  `fopen` opens a file read-only and only from the Ecu folder (`src/interp/files.zig`). The path a
  job gives must be the Ecu path as `EcuPath` holds it, a `/`, and a plain file name: `NAME` or
  `NAME.EXT`, each of ASCII letters, digits, `_` and `-` (at most 64; a non-ASCII name that
  EdiabasLib would open is refused). Anything else (`..`, either
  separator, a subfolder, an absolute path elsewhere, a drive letter, the folder itself, an empty
  name) opens nothing, BIP-0006. The name is found without letter case, through the lookup the SGBD
  loader uses, so two names that differ only by case are BIP-0006 (D16). A link inside the folder
  that resolves outside it is BIP-0006 after it is opened (its real path is checked on the handle
  read). A file above 32 MiB (`sgbd.max_file_bytes`) is BIP-0006: the file is read whole into
  memory, where EdiabasLib maps it, so one job holds at most 5 handles times 32 MiB, 160 MiB of
  file bytes. EdiabasLib opens any path that exists, read-only; on Linux and
  the Mac it also takes a backslash as part of a name, so corpus a's `TEST_FILES`
  (`<ECU>\test_file1.txt`) fails there as here. The consequence: EDIABAS and EdiabasLib on Windows
  treat `\` as a separator, so an SGBD that builds `EcuPath\NAME` cannot open its file with this
  engine on any system, and the .NET engine on the Mac behaves the same (ruling R-backslash). The
  one reference record that differs is `fix_files`' `FILE_OUTSIDE`
  (dev/golden/fixtures-offline.jsonl and the capture fixtures):
  EdiabasLib opens `/etc/hosts` (`HANDLE` 0, ok); this engine answers BIP-0006 and the job ends
  with that error. An empty file is BIP-0006, as in EdiabasLib (its memory map refuses one). A name
  is matched without case on every system, where EdiabasLib on Linux checks the name as given
  first and fails one of another case. Two gaps remain that need write access to the owner's Ecu
  folder, which an SGBD or a file's bytes do not have: a hard link in the folder to a file outside
  it is not detected (its real path is inside), and a FIFO swapped in between the listing and the
  open could block the open (the kind check that refuses it runs after the open returns).
- D23 (proposed, to be confirmed by Ryan): the capture interface (`src/interp/iface_capture.zig`,
  the Zig mirror of `engine/EdiabasLib.Native/CaptureInterface.cs`) holds at most 65,536 calls
  (1 MiB of names), counted over its whole life, not per job: the runners make one Capture per
  run, so the cap is per run. Past it, a call it would record fails the job ("capture interface:
  more than 65536 calls recorded"), where the C# class's list grows without end: a job that loops
  on `xkeyb`, `xstate`, `xbatt`, `xignit` or `xstopf` would otherwise grow memory as long as it
  runs. A long run of short jobs that each record calls could reach it where the C# reference
  does not. No reference run comes near it (fix_iface's run records 16 calls).
- D60: a stdio request line is measured in bytes, at most 65,536; the .NET engine measures it in
  UTF-16 units (`StdioServer.cs`, `line.Length`). A line of non-ASCII text longer than 65,536
  bytes but shorter than 65,536 UTF-16 units is read by the .NET engine and refused here with
  "a request line must be at most 65536 bytes.": this engine fails closed.
  `dev/golden/stdio-cases.json` holds two such lines (`line: 40,000 é in args (80,000 bytes)`,
  which the reference then refuses as a body larger than 64 KB, and `line: params of 65,536
  bytes, mostly é (65,569 bytes)`, which it parses and hands to the service).
- D61 (proposed for the owner, P5-R14; the job service is not yet reachable, D1): the run-time
  screen refuses a job whose description the info section lets two readers read differently.
  `src/sgbd.zig` reads a job's description and argument rows as the VM agent's `SgbdFile.cs`
  does, and `describe` shows that reading. The reference's run-time screen reads them through
  EdiabasLib's `_JOBCOMMENTS` and `_ARGUMENTS` (`EdiabasNet.ReadDescriptions`,
  `JobDescriptions.IgnoreCase`, the result getters), which read some shapes otherwise: a key
  such as `jobname:` or `arg:` in another case (it starts a block or a row but its value is not
  read), an `ARGCOMMENT` after `RESULT` lines (it joins the last argument), two blocks whose names
  differ only in case (the upper-case one wins, not the first), a `JOBNAME` line with a CR, NUL
  or space around the name (never found), a line past 1,097 bytes (cut, its rest read as a line
  of its own), a CR or NUL at a line's end (kept), and a last line without a newline (not read).
  `sgbd.zig` reads the info section a second time as EdiabasLib does and flags each job
  (`screen_differs`) whose description lines or argument rows differ; `describe` never reads
  the flag, and the screen answers that a flagged job has no description, so it is refused
  (`job_needs_review`) until the owner pins it. `dev/golden/job-cases.json`'s `screen: shape:`
  cases hold the reference's answer for each shape on `fix_shapes.prg`: it refuses every one,
  eight of them with another message than "has no description" (the list in
  `src/testing/fixtures.zig`), and runs the two controls (a lower-case `jobcomment:` or
  `argcomment:`, which neither reads). The cost: a job in an oddly written SGBD needs the
  owner's pin, also where the reference would have passed it (a flagged job whose two readings
  differ only by a CR the pin's trim removes). The installed `describe` reads these shapes as
  the VM agent's static reader does, so it can show "passed" for a job the run-time screen
  refuses; its review is advisory.
- D62: two answers of the screen's file reading (`src/service/job_screen.zig` `Files`) are not
  the reference's. A group file given as the file to read is `sgbd_unreadable` ("a group file
  is not an SGBD; the screen reads its variant"): the reference's screen runs `_JOBCOMMENTS` on
  the SGBD the engine loaded, which for a group is its variant, so it has no such answer; only
  a caller's mistake reaches this. A file that is gone between the folder check and the read
  is `ecu_not_found`, where the reference's `_JOBCOMMENTS` fails with the engine's own error for
  a missing object file. Both refuse the job.
