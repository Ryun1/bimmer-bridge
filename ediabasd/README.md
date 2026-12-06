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

`src/interp/` holds the BEST/2 interpreter, ported 1:1 from EdiabasLib at the submodule's
commit, quirks included: the run-time view of an SGBD (`container.zig`), error codes and .NET's
number parsing and formatting (`errors.zig`, `numbers.zig`), the machine, its 16 addressing modes
and the trace line (`machine.zig`, `operand.zig`, `trace.zig`), and the run loop with 168 of
upstream's 184 opcodes (`run.zig`, `ops_*.zig`; the other 16 upstream leaves unimplemented).
The 71 that reach outside the machine run through the job host: results (`results.zig`), the
config properties (`props.zig`), tables (`tables.zig`), the clock (`clock.zig`), user files
(`files.zig`) and the interface table (`iface.zig`) with its offline and capture
implementations; the live one is plan 4's. Nothing in the installed `ediabasd` calls any of it:
`job` and `jobs` still answer `no_interpreter` (D1), and nothing under `src/interp/` or
`src/dev/` imports the cable layer. A structure test in `src/root.zig` (ruling R-nointerp) holds the
first, by reading the source text: a file outside `src/interp/`, `src/dev/`, `src/testing/` and
`root.zig` itself names no `interp/` import path, `.interp` declaration or `"interp"` string; no
`dev/` import, `.dev` declaration or `"dev"` string; no `.testing` declaration or `"testing"` string
(`std.testing` aside); from `src/testing/` it imports only `ecu.zig` and `sgbd_builder.zig`,
which are held to the same rules; it imports none of the three link files that name the
interpreter (`link/live.zig`, `link/obd.zig`, `link/params.zig`) and names no `.link` declaration
(`@"link"` and `@field(x, "link")` included);
and it imports no path that leaves `src/` (an absolute one included), and, if it is not one of
those helpers or link files, no path with a `..` segment at all (so `../src/dev/run_jobs.zig`
from `main.zig` is refused, not resolved back into `src/`); import paths are read with their
escapes decoded. The three link files, and the two helpers their own tests use
(`testing/link_cases.zig`, `testing/replay.zig`; ruling P4-R15), are scanned with one waiver
(plan 4, ruling P4-R13): they may import the link files, those two helpers and, of the
interpreter, only `errors.zig`, `clock.zig`, `iface.zig`, `machine.zig` and `props.zig`; every
other rule holds for them. So no import
path or declaration reference written in `main.zig`, `front.zig` or another file so scanned leads
to the interpreter, directly or through the dev runner, a test helper or the link. What a text scan
cannot see (a name built at comptime, a new name in `root.zig`, a
module from `build.zig`) is in section 28. The D1 test holds the second. The tests that hold this
are in
[m3-results.md, section 28](../docs/native/m3-results.md#28-what-this-does-not-cover).

It is reached only from tests and from the dev runner `ediabasd-run` (`src/dev/run_main.zig`),
which `zig build` does not build: `zig build runner` runs every test and installs
`zig-out/dev/ediabasd-run`. The default install waits for the `core-tests` step, every test but
the runner's CLI tests, so it never compiles the runner. The proof is the .NET engine's level-3
trace, committed as `dev/golden/trace-offline.txt.gz`, `trace-tail-*.txt.gz` and
`trace-fixtures*.txt.gz`: `src/testing/trace_follow.zig` runs the same jobs through the job host
(`src/interp/host.zig`, which runs the 71 opcodes outside the machine) and compares every line the
run loop writes. Above the job host, `src/interp/engine.zig` is EdiabasNet's job level: it
resolves an SGBD by name (a group by its IDENTIFIKATION), opens it, runs INITIALISIERUNG before
the first job and ENDE when the SGBD closes, and runs a job of the SGBD or of a file it uses, or
one of the virtual jobs `_JOBS`, `_JOBCOMMENTS` and `_VERSIONINFO` (D29); it too is reached only
from tests and the runner, whose `follow --jobs` holds the order of the jobs it runs, their job
lines and their end lines to the .NET engine's trace.
The runner's `run` writes a job list's records as `coverage run` does, and `init-census` corpus
c's rows. Results: [m3-results.md, part 3](../docs/native/m3-results.md#part-3-the-interpreter-core)
and [part 4](../docs/native/m3-results.md#part-4-jobs-and-the-outside). The runner:
[dev/README.md](../dev/README.md#ediabasd-run-the-zig-runner).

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
unbounded memory in Zig. No reference run reaches one. They hold once plan 5 makes the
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
  is letters, digits and `_` (at most 64; D32's rule), `.prg` or `.grp`, matched without letter
  case; any other name (`..`, a path separator, an absolute path, a dot) is not found, SYS-0002.
  EdiabasLib joins the name to the Ecu path, so such a name opens a file outside the folder. A file
  found but too large or ambiguous (D16) is SYS-0002 too, as an open that fails inside `tabsetex`'s
  `try`. Each file is read once per open SGBD (`src/interp/ops_tables.zig`'s `Cache`), where
  EdiabasLib opens it again at each `tabsetex`; the answers differ only if the file changes on disk
  meanwhile.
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
- D24 (proposed, to be confirmed by Ryan): the engine (`src/interp/engine.zig`) serves the one
  Ecu folder it is made with. Upstream reads EcuPath at each open, so an EcuPath the API sets to
  another folder would open that folder's SGBDs and user files. Here one comparison decides:
  EcuPath (both the engine's `_ecuPath` and the config value a job's `cfgsg` reads, when there
  is one) must be byte-equal to the folder's path. A trailing separator or a case-only
  difference is not equal (upstream's setter compares without case and would keep the SGBD
  open while `cfgsg` gives the new spelling). While it is not, the open SGBD closes before the
  next job, no SGBD resolves ("GetFileType: File not found") or opens ("ExecuteJobPrivate: Open
  SGBD failed"), so no job runs and no user file opens; setting it back (or to "") serves the
  folder again. This covers the number a refused `cfgis EcuPath` leaves in the config: upstream
  would go on running jobs and fail each `fopen` (a folder named after the number); here the
  next job fails its open until EcuPath is the folder again. The ENDE the close runs still
  reads `tabsetex` tables from the engine's folder while its `fopen` opens nothing (upstream
  would look for both in the new EcuPath).
- D25 (proposed, to be confirmed by Ryan): a caller may bound the instructions one job runs
  (`max_steps`); a job that reaches the bound ends with the failure `step_limit`, which upstream
  lacks (a job that loops for ever runs for ever there).
- D26 (ruling R-tabfail, proposed, to be confirmed by Ryan): a failed SGBD open (the file, a
  file it uses, its job list, or its table list, which the engine reads at the open) leaves
  nothing open: the next job opens again and fails the same way, and no INITIALISIERUNG runs.
  Upstream keeps the half-read SGBD open after ReadAllJobs or ReadAllTables throws
  (EdiabasNet.cs:3937), so its next job may run without INITIALISIERUNG against the last SGBD's
  tables.
- D27 (ruling R-basecancel, proposed, to be confirmed by Ryan): a cancelled job of a used (base)
  file and a cancelled ENDE end cancelled. Upstream's abort is a plain exception ("executeJob
  aborted"), which a used file's job reports as "ExecuteJobPrivate: SGBD not found:
  <EcuPath>/<file>.prg" and ENDE as "ExecuteExitJob"; any other failure of those jobs is
  reported with those messages here too.
- D28 (ruling F16, proposed, to be confirmed by Ryan): the engine lists the Ecu folder at most
  once per open SGBD and answers the lookups of that open (the uses list, `tabsetex`) from the
  listing, so a file added to or removed from the folder after the listing is not seen until the
  next open. Upstream checks the disk at each lookup. User files (`fopen`) are looked up on disk
  each time, as before.
- D29 (the roadmap's decision D; ruling R-vjobnoinit, proposed, to be confirmed by Ryan): of
  upstream's seven virtual jobs (`src/interp/vjobs.zig`) the engine runs `_JOBS`, `_JOBCOMMENTS` and
  `_VERSIONINFO`, 1:1, quirks included (`_JOBS` fails on an SGBD with two jobs of one name,
  `_JOBCOMMENTS` never finds a job written in lower case after `JOBNAME:`). `_ARGUMENTS`,
  `_RESULTS`, `_TABLES` and `_TABLE` are not ported, and differ from upstream twice. First,
  upstream's ExecuteVJob (EdiabasNet.cs:5887) runs INITIALISIERUNG before them when it is due
  (unless NoInitForVJobs); here none runs: they fail as any job the SGBD does not have does, before
  any SGBD code runs, so they cause no cable traffic. The request for INITIALISIERUNG is left as it
  was, so it runs before the next job that runs (a job of the SGBD, or one of the three virtual jobs
  above). Second, they fail `EDIABAS_SYS_0008` where upstream answers them from the SGBD's info
  section and tables; the bridge describes SGBDs with `src/describe.zig` instead.
- D30 (proposed, to be confirmed by Ryan): a group's variant (IDENTIFIKATION's `VARIANTE`, an SGBD's
  result, lower-cased, with `.prg` appended) is looked up in the Ecu folder by the rule an SGBD name
  a caller gives follows too, D32's (and D20's): 1 to 64 ASCII letters, digits and `_`, then the one
  extension (letter case as D16; at most 32 MiB). Upstream opens `Path.Combine(EcuPath, variant +
  ".prg")` at the next job, whatever it names. So a variant that holds a path separator or `..`
  (`sub/x`, `../x`), an absolute path (which Path.Combine keeps as it is), a hyphen, a space, a
  non-ASCII letter, a second dot (`x.grp` becomes `x.grp.prg`) or more than 64 characters opens
  nothing here ("ExecuteJobPrivate: Open SGBD failed"), where upstream opens the file it names. A
  NUL ends the text, as it ends upstream's string, so the rest never reaches the name. As upstream,
  the variant is never resolved again: a variant that names a group (itself included) fails at its
  open, and nothing recurses.
- D31 (ruling R-sgbdlink, proposed, to be confirmed by Ryan): the engine does not load an SGBD or
  group file whose entry in the Ecu folder is a symbolic link, wherever the link points: to a file
  of the folder, to a file outside it, to a folder, to a device such as `/dev/null`, or to nothing.
  It answers as it answers a file that is not there ("GetFileType: File not found", and a used file
  or a group's variant that is a link fails to open as a missing one does), so a link never counts
  towards two names that differ only by case (D16) either. The entry is taken from the folder's
  listing by its own kind, never followed (`src/ecu_folder.zig`'s `sgbdEntry`), and opened with
  `O_NOFOLLOW` on Linux and macOS alike, so a link swapped in after the listing fails the open
  (`ELOOP`) instead of being followed; that open is an unreadable file, as any other that fails.
  The open does not block (`O_NONBLOCK`), and what it opened must be a regular file (ruling
  R-sgbdkind): a FIFO or a device swapped in under an SGBD's name after the listing answers as a
  missing file, where an open that blocks would wait for a FIFO's writer for ever. On
  Linux and the Mac the reference reads a link wrongly too: EdiabasLib's `MemoryStreamReader` takes
  the link's own length (`FileInfo.Length`), not the file's. What a test shows (`dev/census.Tests`,
  a short link to a file in the same folder) is that resolving the name then fails with an
  `ArgumentOutOfRangeException`, no EDIABAS error and nothing sent; other links (longer, or pointing
  elsewhere) are not tested, and no test shows what it does on Windows, its own system. A
  link is the one way a name inside the Ecu folder reaches a file outside it, and it needs write
  access to the folder. User files (`fopen`, D22) are unchanged: a link there is followed and
  refused only when it resolves outside the folder. `describe` and `ecus` (`src/describe.zig`, the
  agent's `EcuFolder.cs` port) still list and read a link to a file. The cost: an Ecu folder built
  of links must be copied.
- D32 (ruling R-namerule, proposed, to be confirmed by Ryan): an SGBD name a caller gives is 1 to
  64 ASCII letters, digits and `_` (`src/ecu_folder.zig`'s `plainName`, since 2026-12-01), then
  `.prg` or `.grp` found in the Ecu folder without letter case (D16). Any other name is not
  there: `describe` and `describeFile` answer as for a missing SGBD, and the engine's resolve
  fails "GetFileType: File not found". The same rule applies to a group's variant (D30) and to
  `tabsetex` (D20). Upstream takes any name: it reads the file type through `Path.Combine(EcuPath,
  name)` as given (`EdiabasNet.cs:5336`, so `..` or an absolute path leaves the folder) and opens
  the lower-cased name without its extension, so a name with a hyphen, a space, parentheses or a
  non-ASCII letter runs there. The rule decides which files run: on the owner's Ecu folder it
  alone accounts for the 5 of 1,251 `INITIALISIERUNG` census rows that differ between the two
  engines, files whose names hold a hyphen, a space or parentheses (`docs/native/m3-results.md`,
  section 24). The cost if rejected: a wider matcher that admits those characters while still
  keeping separators, `..`, an absolute path and NUL out of the folder lookup.
- D33 (ruling R-tabtotal, proposed, to be confirmed by Ryan): the cells the engine indexes in one
  file's tables (`src/interp/tables.zig`'s `walkTable`, upstream's IndexTable) are counted over
  all that file's tables, each table once (an index once built is kept for the open SGBD, so a
  job that selects one table again and again counts it once), and a walk that takes the count
  past the file's length in bytes fails the job as a table walked past the file's end fails
  ("IndexTable: the table's cells do not fit the file, or name a column twice"). Upstream has no
  such bound: its table list may point any number of tables at the same cells, and each
  IndexTable allocates them again, so a file of S bytes could make it index (number of tables) x
  S cells. Tables that do not overlap hold no more cells than the file has bytes (each cell takes
  at least one), and no file in upstream's test folder or the fixtures comes near: counting every
  table of a file, the most is 3% of its length (`d60m47a0_dcan.prg`, 54,118 cells in 1,818,124
  bytes; upstream's five test SGBDs at most 1.7%, the fixtures have no tables). The cost if
  wrong: a file whose tables overlap by design fails a job the reference runs, and the bound
  becomes a multiple of the file's length.
- D34 (ruling R-simfile, proposed, to be confirmed by Ryan): the engine never loads a simulation
  file. Upstream's OpenSgbdFs calls the interface's `LoadSgbdSimFile` when `Simulation` is set
  (EdiabasNet.cs:3949), which in simulation mode (`SimulationPath` an existing folder) reads
  `<SimulationPath>/<sgbd>.sim`, lower-cased, a file outside the Ecu folder, and answers the
  job's telegrams from it; CloseSgbdFs calls `UnloadInterfaceSimFile` (:3984). `Simulation` and
  `SimulationPath` are config keys this engine accepts (`src/interp/props.zig`, through the API
  and a job list's config; a job's `cfgis` of either is refused, as upstream's throws), and a
  change closes the open SGBD as upstream's does, but the interface table
  (`src/interp/iface.zig`) has no simulation members and the engine calls none. With offline and
  capture nothing differs: their C# classes decline both loads. The cost if rejected: the
  interface table gains the two members, and plan 4's interface reads a simulation file from
  outside the Ecu folder at each open.
- D40 (ruling P4-R14, proposed, to be confirmed by Ryan): the live interface's parameter setter
  (`src/link/obd.zig`'s `setCommParameter`, the `xsetpar` opcode) refuses a block of more than
  1,024 elements with `IFH-0041`, before upstream's reset and before the concept is declared to
  libkline: nothing is copied, declared or reset, and the interface keeps the block, the answer
  lengths and the transmit the last setter left. Upstream takes a block of any length at least its
  concept's minimum; its setter (EdInterfaceObd.cs:390-850) reads at most index 33 (concept
  0x010C; BMW-FAST at most 7) and ignores the rest, and the .NET binding clones the whole block and
  declares it to libkline at every setter and connect. Without the bound one `xsetpar` on a full
  register hands the link 1,048,576 elements (4 MiB), each time copied, declared and, when
  recording, written to the recording, whose writer keeps only 1,024 bytes of it. 1,024 is above
  every index upstream reads anywhere (89, the EDIC simulation's, which is off here). With the
  bound, `src/interp/iface.zig`'s sentence that no implementation allocates to a size it was handed
  unchecked holds for the live interface as written. The cost if rejected: an SGBD that sets more
  than 1,024 parameter elements fails its job where the reference runs it (plan 4's census counts
  the longest block the owner's SGBDs set).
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
