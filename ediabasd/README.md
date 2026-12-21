# ediabasd (Zig)

The native engine in Zig: `ediabasd-zig`, a port of the .NET engine in `reference/engine/ediabasd-net`
(the reference), on the same JSON lines and command line
([docs/api.md](../docs/api.md#ediabasd-stdio-native-engine)). It lists the Ecu folder, describes
SGBD files (their jobs, arguments, results, tables and verdicts under the job policy) and reports
its health; its job service ([below](#the-job-service)) answers `job` and `jobs` as the .NET
engine does.

Since plan 5, task 15 the installed binary runs jobs on the cable. Its front is given the
device's cable (`src/service/device.zig`), which opens the device only when no latch is held,
the frame gate is this engine's own, a port is configured or exactly one cable is found, and no
other process holds the cable ([below](#what-keeps-the-installed-binary-from-the-cable)). The
same job service runs in the tests and in the dev build on a recording, `ediabasd-replay`
([below](#the-dev-build-on-a-recording-ediabasd-replay)). `health` asks the cable layer
(`kline`) only for the cable's state, its holders and the frame gate's identity, none of which
opens the device. `unlatch` removes a latch either engine wrote.

## Build and test

Zig 0.16.0. To install it for the Mac server, run `scripts/update-mac.sh` from the repo root: it builds
`kline/` and then this folder with `zig build -Doptimize=ReleaseSafe` (each runs its tests first),
then the Mac server, whose default `ediabasdPath` is `zig-out/bin/ediabasd` here
([docs/install.md](../docs/install.md#updating)). The commands below are for working
on the engine itself.

```sh
cd ediabasd
zig build test -Drequire_test_ecu=true   # every test; the CLI tests run the built executable
zig build        # runs the tests first, installs only if they pass: zig-out/bin/ediabasd
zig build check-linux   # from a Mac: compile (not run) the tests for x86_64 and aarch64 Linux
zig build replay # every test, then zig-out/dev/ediabasd-replay: the dev build on a recording
```

`check-linux` compiles the tests reached from `src/root.zig` (the engine's Linux branches:
`health` reads `/proc`, `config` the XDG folders, and kline's), not those of the CLI and the dev
runner. The whole suite runs on Linux through `scripts/linux-suite.sh` (in a Docker container, aarch64
at the desk and x86_64 in CI; [scripts/README.md](../scripts/README.md#zig-suites-on-linux-linux-suitesh-p9)),
where none of its tests may be skipped. What that proves: the suites pass on Linux x86_64 in CI,
and the Zig suites on Linux aarch64 in a Docker container at the desk; CI builds and checks both Linux
tarballs (x86_64 and aarch64) on every change; no Linux machine has ever been on a cable; the udev rule and group are
written from documentation and have never been tried on a machine (plan 9's bench was dropped on
2026-12-11 and is not planned).

Some tests read upstream's test SGBDs in place from the submodule
(`third_party/ediabaslib/EdiabasLib/Test/Ecu`, or the folder `-Dtest_ecu_dir=` names). Without
the folder they print one line naming the submodule and are skipped, so a build only to install
needs no submodule. This checkout's suite command passes `-Drequire_test_ecu=true` (a CI, when
the repo has one, should too): then a missing folder fails those tests instead of skipping them
(`git submodule update --init third_party/ediabaslib` fetches it).

The test step embeds files of `policy/cases/golden/` and `reference/harness/coverage/jobs.json`, and the install
depends on the test step, so a plain `zig build` fails while a golden file and the counts the
Zig tests pin disagree (see [policy/cases/golden/README.md](../policy/cases/golden/README.md), "Changing the job
list").

Build Debug (the default) or ReleaseSafe (`zig build -Doptimize=ReleaseSafe
-Drequire_test_ecu=true`, the build for the car and the release; CI builds and tests it too).
ReleaseFast and ReleaseSmall are refused by `build.zig` (they remove the bounds and overflow
checks of the frame gate and of every parser of file and cable bytes); `zig build run` runs the
tests first, as an install does. The symbol checks (below) find functions by name in the symbol table,
and ReleaseSafe inlines a function into its caller and drops its name: every function they look
for, a needle (libkline's device and recording opens, its recording loader, the recording
opener under `testing/`, the dev build's cable maker) or a canary (the device opener's open
among them), is declared `noinline`, and "every function the symbol checks look for is
noinline" (`src/root.zig`) holds the needles' and the device opener's to it. Every libkline open of a device goes through `Port.open`, the one open of
the device path and `noinline`, so a binary that links any device open holds its name. The
needles that name a test helper or dev tool by its module (`scripted_runner`, `link_cases`, …)
name no `noinline` function, and a helper inlined whole would leave none of its names. The
binaries must keep their symbol table: a stripped build fails the checks.

`memset` on macOS: Zig 0.16 links its compiler_rt into every executable, and once the linker
takes it for a routine libSystem lacks (f128 arithmetic such as `__divtf3`, which std.json's
number parsing reaches), compiler_rt's weak `memset`, a loop that stores one byte a turn, wins
over libSystem's. Debug and ReleaseSafe fill every allocation with 0xAA through it, so a
describe of a 5 MB SGBD spent a sixth of its time there. `src/libc_memset.zig` exports a strong
`memset` (hidden, macOS only) that calls libSystem's `bzero` and `memset_pattern16`;
`src/root.zig` references it, so every binary built on the engine module links it, and
"... call libSystem's memset on macOS" (`src/dev/run_main.zig`, `src/dev/replay_main.zig`, and
`src/testing/symbols.zig` for the root test binary) reads each binary's symbol table and holds
the address of `_memset` to that of `_ediabasd_memset`, the function's second exported name (a
ReleaseSafe build drops its own). The CLI's test binary holds no engine code and keeps
compiler_rt's. `memcpy` and `memmove` stay compiler_rt's (16 bytes
a turn, as fast as libSystem's here). On Linux compiler_rt's byte-loop `memset` wins over the
C library's too. glibc and musl have no `memset_pattern16`, so the strong `memset` there is
`memsetWords` in the same file: plain Zig that stores eight bytes a turn through volatile
pointers, which LLVM never merges back into a call to `memset` (that call would be to itself).
On the Mac it is tested for every length and alignment, and cross-linked binaries for x86_64
and aarch64, glibc and musl, bind `memset` to it and hold no call inside it; on Linux itself it
is linked and run only by CI ("Zig on Linux" in Debug on x86_64, and the two Linux release
builds, which run the suite in ReleaseSafe on x86_64 and aarch64). The Mach-O symbol checks
above do not read the Linux binaries. In a Debug build for x86_64 Linux (Zig's own backend) the
symbol is not hidden; the installed binaries are ReleaseSafe, where it is.
Turning compiler_rt off (`bundle_compiler_rt = false`) is not a fix: libSystem has no f128
routines, and the link fails (`undefined symbol: ___divtf3`).

`-Dtest-filter=TEXT` (repeatable) runs only the tests whose names contain TEXT, in every test
root. An install waits for every test, so with a filter no install is wired: `zig build`,
`zig build fixtures`, `runner` and `replay` then do nothing and say nothing, and whatever an
earlier build left in `zig-out/` stays there, possibly stale. (A step that fails loudly would
need a build method `src/root.zig`'s allow-list of build.zig's calls does not hold.)

## Mutation and fuzzing

The SGBD reader and the interpreter read files a stranger supplies. `src/testing/mutate.zig` and
`src/testing/fuzz.zig` (publish plan, task 9) hold them to one property, `mutate.survive`: for
any bytes given as an SGBD file, parse them and read every job's code, every table and the info
section; open them as a program through a loader that serves the same bytes under every name
(so a uses list or a `tabsetex` that names the file itself is exercised); run every job once on
the offline interface with at most 100,000 steps. Any error or outcome is fine. A finding is a
panic or a tripped safety check (the suite runs in Debug, the fuzzer in ReleaseSafe), more than
64 MiB held for one input, a leak, or a run that does not end. Both files are tests of the
fixtures' module (`src/testing/fixtures.zig`), never part of the installed binary.

**Seeds** are files this repo writes: `fix_core.prg`, `fix_files.prg` and four made in
`mutate.zig` (three tables, one of 50 rows; a file that uses two others; no info section; 200
jobs). Upstream's five test SGBDs (`base1.prg`, `base2.prg`, `cmd_ident.grp`, `cmd_test1.prg`,
`cmd_test2.prg`) are added at run time from the submodule. The other files in upstream's test
folder are BMW's and are not seeds. A finding is reduced to a builder call plus a patch of named
bytes before it becomes a test.

**The mutation test** ("every mutation of every seed is survived", in every suite run) makes, per
seed: a truncation at every length to 0xA0 and at 256 lengths after it; each 4-byte field of the
plain header set to each of 0, 1, the length -1/+0/+1, 0x7FFFFFFF, 0x80000000 and 0xFFFFFFFF;
the job count, the info length, the table count and each table's column and row counts set to
the same values; 120 random single-byte changes; 30 random 4-byte overwrites; and its first
half with another seed's second half: 10,168 inputs over the 11 seeds, and each class's count
is checked per seed. The plan's random counts (2,000 and 500) were lowered for its time budget
(both survive tests under 20 s in Debug): a random change mostly leaves the file runnable, so
it costs a run of every job, about 34 ms summed over the 11 seeds, where a structured one
mostly ends at the parse. At the plan's counts the same 11 seeds make 36,018 inputs and the test
takes over a minute on the dev Mac; run once that way (2026-12-07), the engine had no finding.
The fuzz targets search the random edits.

Its first run hung for 94 minutes. The cause was the harness, not the engine: the user files ran
on `std.Io.failing`, whose folder listing (0.16's `noDirRead`) returns no entries without ending
the listing, so a job's first `fopen` (`ecu_folder.findFile`) asked again forever. Tests and the
dev runner's `follow` now use `src/testing/no_files.zig`, an Io whose listing ends empty; the
engine always runs on a real Io.

**Fuzzing.** Three `std.testing.fuzz` targets, `fuzz sgbd.parse`, `fuzz container.open` and
`fuzz every job`, each stop `survive` at their stage. An input names a seed and up to 8 edits
(a byte, a 4-byte value, a truncation, a header field). In an ordinary `zig build test` each runs
its corpus once (every seed, unedited) in about a second. To search, one target at a time, with
a run count (about 3,200 runs/s for the first two targets and 465 for `fuzz every job` on the
dev Mac):

```sh
cd ediabasd
zig build test -Doptimize=ReleaseSafe -Drequire_test_ecu=true \
  -Dtest-filter="fuzz every job" --fuzz=30K
```

`--fuzz` runs on macOS with Zig 0.16 (it is refused only on Windows and 32-bit systems).
`--fuzz=N` stops after about N runs and prints `======= FUZZING REPORT =======`; bare `--fuzz`
runs until stopped and serves a web page. The fuzzer has no time limit per input: an input that
hangs stops the search without a word. A finding stops that target and prints `input saved to
'<cache>/f/crash'` (or `test process unexpectedly ...`, `failed with error...`, `error logs
detected`), and the build still exits 0: read the output, not the exit code. The saved bytes are
the `Smith` input: added to `fuzz.zig`'s corpus, an ordinary test run replays them.

The first searches (2026-12-07, Zig 0.16.0, macOS arm64, ReleaseSafe, one target at a time) had
no finding. `fuzz sgbd.parse` ran about 14 minutes, about 276,000 runs: that broke the run's
own limits (publish plan task 9 allowed at most 5 minutes per target, and the house rule caps a
stress run at 5 minutes), because the wall-clock cap used did not stop the zig process, and it
was stopped by hand. `fuzz container.open` made about 250,000 runs in 95 s and `fuzz every job`
about 64,000 in 106 s (builds included), reaching 28% of the instrumented code. A later check of
the run rates, each under 2 minutes, added 106,000, 107,000 and 33,000 runs, also with no
finding. These were short runs only; the release's longer run is task 13's.

`.github/workflows/fuzz.yml` runs each target on Linux, weekly and by hand
(`workflow_dispatch`), with run counts (1M, 1M, 150K) sized for about 5 minutes each on the dev
Mac, inside a 30-minute window. It is not required for a pull request. It fails on a finding
(and uploads the input), on a run that ends without the report, and on a run that reaches 30
minutes, which is how an input that hangs shows. While it runs, `scripts/fuzz-progress.sh` prints
the fuzzer's run counter every 60 seconds, and on a timeout it says whether the counter froze
(an input that hangs) or was still moving (too slow for the count); a failed run uploads
`fuzz.log`, the samples (`fuzz-progress.txt`), `f/crash` if there is one and `f/in*`, each fuzz
process's input file, which after a timeout holds the input that was running. A finding is
fixed in the code that has it: a bound or a check, with a regression test beside it named for
the input, and listed below under
"How it differs from the .NET engine" with the next D number when EdiabasLib lacks it.

## Commands

```
ediabasd serve                                   JSON lines on stdin/stdout
ediabasd ecus [FILTER]
ediabasd describe ECU [JOB] [--filter X] [--no-comments]
ediabasd describe-file ECU [JOB] [--table T] [--filter X] [--code]
ediabasd job ECU JOB [--args A] [--results R] [--timeout N]
ediabasd health
ediabasd unlatch                                 prints the latch and removes it
  --config PATH on any command (default $XDG_CONFIG_HOME/bimmer-bridge/config.json)
```

Each prints the response as indented JSON. Exit 0 ok, 1 error response, 2 usage, 78 config
error, and 3 when a request left a job that does not stop (`serve` too). The replay build
`ediabasd-replay` has the same commands, on a recording. The config, the audit log and the state folder are the .NET engine's. Both engines append
to the same audit log; this one writes `zig-stdio` (serve) or `zig-cli` (a command) as a line's
origin where the .NET engine writes `stdio` or `cli`, so the two can be told apart.

## The job service

`src/service/` ports what a native `job` or `jobs` request goes through in the .NET engine:
`reference/engine/Core/EdiabasService.cs` and the files beside it, and
`reference/engine/ediabasd-net/NativeEdiabasApi.cs` under them (plan 5, tasks 1 to 11). Each file's doc
comment names what it ports.

| File | What it is | Its reference |
|---|---|---|
| `service/request.zig` | `job` and `jobs` bodies parsed; an `args` text as Windows-1252 bytes (`src/win1252.zig`) | `RequestParsing.cs`; `NativeEdiabasApi.cs` |
| `service/error_map.zig` | an EDIABAS error code and text as the answer; the reserved codes 9001 to 9008 | `EdiabasErrorMap.cs` |
| `service/shaping.zig` | a finished job's result sets as the answer | `ResultShaping.cs` |
| `service/job_screen.zig` | the run-time description and argument screen and the pins, reading the SGBD file | `EdiabasService.cs` `ScreenJob`, `CheckPin`, `ScreenArguments` |
| `service/runner.zig` | the `Runner` seam: what the service asks of an engine | `IEdiabasApi` |
| `service/service.zig` | items, batches, timeouts, the time budget, cancel, the 10 s grace (`break_grace_ms`), audit items | `EdiabasService.cs` `RunJob`, `RunJobs`, `RunItem`, `Execute`, `BreakAndSettle` |
| `service/cable.zig` | the `Cable` a front is given: a session opener, a holder check, its health | `ILiveCable`, `EdiabasdHost.CableBusy` |
| `service/engine_runner.zig` | the `Runner` on the interpreter: an offline and a live engine, group variants, one worker thread per job, the cable's reason, the latch's writes | `NativeEdiabasApi.cs` |
| `src/latch.zig`, `src/variants.zig` | `latch.json` and `variants.json`, as the .NET engine reads and writes them (`src/state_files.zig`) | `RefusalLatch.cs`, `VariantCache.cs` |
| `src/front.zig`, `src/stdio.zig`, `src/cli.zig` | `job` and `jobs` dispatched (the latch, the gate's identity, then the service); the stuck exit 3; the command line, with a `Setup` that says which cable a binary has | `Front.cs`, `StdioServer.cs`, `Cli.cs` |
| `service/device.zig` | the device opener, behind the latch, the gate's identity and the holder check; the port (`port`, else the one cable found); the holders' sentences | `EdiabasdHost.ResolvePort`, `CableBusy`, `MakeLiveCable` |

The golden files they are held to are the .NET engine's answers
([policy/cases/golden/README.md](../policy/cases/golden/README.md)): `request-cases.json` and `stdio-cases.json`
(`request.zig`, `stdio.zig`), `error-cases.json` (`error_map.zig`), `service-cases.json` (over a
scripted runner, `src/testing/scripted_runner.zig`: `service.zig`, `shaping.zig`,
`job_screen.zig`), `job-cases.json` (through the whole front on fixture SGBDs and recordings:
`src/testing/job_cases.zig`, and the replay build's tests) and `state-files.json` (`latch.zig`,
`variants.zig`).

What `job` does differently from the .NET engine, besides the numbered differences below:
`_ARGUMENTS`, `_RESULTS`, `_TABLES` and `_TABLE` as a client's job answer `SYS-0008` (D29);
`traceDir` holds `ifh.trc` only (D67); the screen reads the SGBD file, not `_JOBCOMMENTS` (D61,
D62); a request whose cable a refusal latched, in `ENDE` or in a job that then timed out, is
answered `frame_refused` (D69); a group with no cached variant is resolved at the car before the screen, under the job's
timeout, and stored; the gate's identity is fixed when the engine is built; and the VM-only
paths (queue wait, a client that has gone, the BMW-tool conflict check, a DLL that fails to
load) are not ported. [docs/api.md](../docs/api.md#ediabasd-stdio-native-engine), "The Zig
engine", has them for a client.

## The interpreter core

`src/interp/` holds the BEST/2 interpreter, ported 1:1 from EdiabasLib at the submodule's
commit, quirks included: the run-time view of an SGBD (`container.zig`), error codes and .NET's
number parsing and formatting (`errors.zig`, `numbers.zig`), the machine, its 16 addressing modes
and the trace line (`machine.zig`, `operand.zig`, `trace.zig`), and the run loop with 168 of
upstream's 184 opcodes (`run.zig`, `ops_*.zig`; the other 16 upstream leaves unimplemented).
The 71 that reach outside the machine run through the job host: results (`results.zig`), the
config properties (`props.zig`), tables (`tables.zig`), the clock (`clock.zig`), user files
(`files.zig`) and the interface table (`iface.zig`) with its offline and capture
implementations; the live one is the link's ([below](#the-link)).
The installed `ediabasd` runs it for `job` and `jobs` (since plan 5, task 15;
[the barrier](#what-keeps-the-installed-binary-from-the-cable)). Nothing under `src/interp/` or
`src/dev/` imports the cable layer: only `src/link/`, `src/testing/replay.zig` and
`src/service/device.zig` name libkline's session (and `health.zig` asks it for the cable's
state). A structure test in `src/root.zig`
(ruling R-nointerp) holds who may import the interpreter, by reading the source text: a file
outside `src/interp/`, `src/dev/`, `src/testing/` and `root.zig` itself names no `interp/` import
path, `.interp` declaration or `"interp"` string; no `dev/` import, `.dev` declaration or `"dev"`
string; no `.testing` declaration or `"testing"` string (`std.testing` aside); from
`src/testing/` it imports only `ecu.zig` and `sgbd_builder.zig`, which are held to the same
rules, but for the waivers below; it imports none of the three link files that name the
interpreter (`link/live.zig`, `link/obd.zig`, `link/params.zig`) and names no `.link`
declaration (`@"link"` and `@field(x, "link")` included); and it imports no path that leaves
`src/` (an absolute one included), and, if it is not one of those helpers or link files, no
path with a `..` segment at all (so `../src/dev/run_jobs.zig` from `main.zig` is refused, not
resolved back into `src/`); import paths are read with their escapes decoded. The waivers, each
a named list of files: the three link files and the two helpers their own tests use
(`testing/link_cases.zig`, `testing/replay.zig`; ruling P4-R15) may import the link files, those
two helpers and, of the interpreter, only `errors.zig`, `clock.zig`, `iface.zig`, `machine.zig`
and `props.zig` (plan 4, ruling P4-R13); the job service's files that name the interpreter and
the engine runner and its cable (`service/`) may import their own few interpreter files and
their test helpers; `front.zig` may import the service files and the engine runner and its
cable, and its tests `testing/scripted_runner.zig`; `stdio.zig`'s tests may import
`testing/scripted_runner.zig` and `testing/cable_rig.zig`. Every other rule holds for them. What a
text scan cannot see (a name built at comptime, a new name in `root.zig`, a module from
`build.zig`) is in section 28, and the symbol check in `src/main.zig` reads what the compiler
kept. The tests that hold this are in
[m3-results.md, section 28](../docs/history/results/m3-results.md#28-what-this-does-not-cover).

It is reached from tests, from the job service's files under `src/service/` (which the front
builds, on the device's cable in the installed binary), and from the dev runner
`ediabasd-run` (`src/dev/run_main.zig`),
which `zig build` does not build: `zig build runner` runs every test and installs
`zig-out/dev/ediabasd-run`. The default install waits for the `core-tests` step, every test but
the runner's CLI tests, so it never compiles the runner. The proof is the .NET engine's level-3
trace, committed as `policy/cases/golden/trace-offline.txt.gz`, `trace-tail-*.txt.gz` and
`trace-fixtures*.txt.gz`: `src/testing/trace_follow.zig` runs the same jobs through the job host
(`src/interp/host.zig`, which runs the 71 opcodes outside the machine) and compares every line the
run loop writes. Above the job host, `src/interp/engine.zig` is EdiabasNet's job level: it
resolves an SGBD by name (a group by its IDENTIFIKATION), opens it, runs INITIALISIERUNG before
the first job and ENDE when the SGBD closes, and runs a job of the SGBD or of a file it uses, or
one of the virtual jobs `_JOBS`, `_JOBCOMMENTS` and `_VERSIONINFO` (D29); it too is reached only
from tests and the runner, whose `follow --jobs` holds the order of the jobs it runs, their job
lines and their end lines to the .NET engine's trace.
The runner's `run` writes a job list's records as `coverage run` does, and `init-census` corpus
c's rows. Results: [m3-results.md, part 3](../docs/history/results/m3-results.md#part-3-the-interpreter-core)
and [part 4](../docs/history/results/m3-results.md#part-4-jobs-and-the-outside). The runner:
[reference/harness/README.md](../reference/harness/README.md#ediabasd-run-the-zig-runner).

## The link

`src/link/` ports the external-transport path of EdiabasLib's `EdInterfaceObd` and the .NET
binding over it (`reference/engine/EdiabasLib.Native/KlineInterface.cs`, `KlineTransport.cs`), 1:1, quirks
included: the parameter tables of BMW-FAST (`0x010F`) and KWP2000\* (`0x010D`) and every other
concept's answer (`params.zig`); the line, the send and the receive, the transact loops, the
retries and the DSR readings (`obd.zig`); and the live interface, which implements the
interpreter's interface table over them (`live.zig`). It calls libkline's `kline.Session`
directly, with no comm thread. Every parameter block is declared to libkline before it is
parsed, as the binding does, so the frame gate refuses and latches what the .NET engine's would;
the latch and the refusal last for the interface's life, and nothing reaches the cable after them.
One quirk is ported and then stopped by libkline: the 7-value KWP2000\* block (upstream reads
its index 7 and throws, Obd:795) is declared to libkline, sets no line, and leaves the transmit
function KWP2000\*'s, so a later job of the same request that runs `xsend` before any connect or
setter would transmit on whatever line the port had (the tty's after open, or an earlier
BMW-FAST block's 115200 8N1). libkline refuses that send (`what` `send`, reason
`line_settings`: no line was set for the concept declared), so the job fails with the gate's
refusal (`IFH-0003` in the link, `frame_refused` from the service) and the interface latches.
The .NET engine drives the same libkline and is stopped the same way. Held by the tests
"quirk: the 7-value KWP2000\* block's state lasts into a later job, …" (`src/link/live.zig`) and
"quirk: after the 7-value KWP2000\* block threw, …" (`src/link/obd_test.zig`).
A cancel from the cable is a cancelled job, never an IFH error (ruling P4-F2), so a recording
event whose reason is `cancelled` replays here as a cancelled job, where the .NET binding takes
it as the first failure and a failed call (`KlineTransport.Check`): a recording made while a .NET
job was being cancelled pairs as a difference.

Threads (plan 5, ruling P5-R26). Every member of the live interface is called from the job's
thread but one: `Live.cancel`, which the job service's engine runner
(`src/service/engine_runner.zig`) calls from the request's thread while a job runs. It cancels the
open session, so a send or a receive already waiting returns at once, and a session taken after
it is cancelled as it is taken. As the binding's `_handleLock` does, one lock in `obd.zig`
(`handle_lock`) is held by every step that takes, drops or frees the session and by both cancels,
and by none across a send or a receive.

The link never opens a session: it is handed an `Opener`. The device's is
`src/service/device.zig`'s, in the installed binary; every other opener opens a libkline
recording (`src/testing/replay.zig`'s, and `src/testing/cable_rig.zig`'s over it). It is reached
from tests, from the dev runner (`ediabasd-run run --interface replay`, `follow --interface
replay`, `gate-screen`) and from the job service's engine runner and its cable
(`src/service/engine_runner.zig`, `cable.zig`), which the front builds on the cable it is given.
The structure tests in `src/root.zig` hold that: only `src/link/`, `src/testing/replay.zig` and
`src/service/device.zig` name the parts of libkline that open the cable, and they name only a
stated list of its names, with no reflection; libkline's device open is named once, in
`src/service/device.zig`, as `open_device`, and `open_device` is named only there and in
`main.zig` (no test names it); the replay open is named only in `src/testing/replay.zig`. Results:
[m3-results.md, part 5](../docs/history/results/m3-results.md#part-5-the-bmw-fast-link).

## What keeps the installed binary from the cable

Since plan 5, task 15 the installed `ediabasd` runs jobs on the device, so this section says
what keeps it to one way of opening it. Its `main.zig` is the command line of `src/cli.zig`
with the setup `.{ .cable = deviceCable }`: `deviceCable` makes a `latch.Latch` over the state
folder's `latch.json` and a `device.Device` with the gate's identity, `device.holders` and
`device.open_device`, and gives the front `Device.cable()`. `Device`'s opener
(`src/service/device.zig`) checks, in this order, and calls the device function only when each
passes: the latch (a held latch, or one that cannot be read, is `gate_refused`), the frame
gate's identity (not this engine's own: `gate_refused`), the port (`port`, else the one cable
libkline finds; none, or more than one, is `no_device`) and the holders (another process, or a
lookup that fails, is `locked`, which the front answers as `cable_in_use`). The front checks the
latch and the gate's identity too, before the service (task 12); the opener's checks are the
second lock, at the open. The dev build on a recording (`src/dev/replay_main.zig`, below) is
the same command line with another setup. These checks hold that:

- "libkline's device open is named once, in src/service/device.zig, as open_device", "open_device
  is named in device.zig and main.zig only: no test, and nothing under dev/ or testing/, can
  reach the device" and "Device.init is the only function in device.zig that takes an
  OpenDeviceFn, and it also takes a latch, a gate identity and a holder check" (`src/root.zig`)
  read the source: one line binds `kline.Session.openDevice`, no test names `open_device` (each
  is given a function that records its arguments), and the opener calls `self.open_fn` once,
  after `latch.current`, `gate.matches`, the port and `self.holders_fn`, each with its mutations.
- "main.zig names nothing of link, interp, dev or testing" (`src/root.zig`) reads `main.zig`:
  it imports no file, and no module but `std`, `ediabasd` (bound to that name, and that name to
  nothing else) and `cli_options`; of the engine module it names only `cli`, `config`,
  `device`, `latch` and `health`, `cli` only to call `ediabasd.cli.run(` with the setup
  `.{ .cable = deviceCable }`, and of `device` only `Cable`, `Device`, `holders` and
  `open_device`, the last two only as `Device.init`'s last two arguments; it makes the device in
  the one way the test knows; it uses no builtin but `@import`, `@as` and `@intCast`; it names
  no `jobs`, `Options`, `opener`, `meta`, `Front`, `Setup`, `CableFn`, `dev_keys`,
  `origin_prefix` or a `Device`'s fields, and sets no front option, setup field or `Device`
  field by name. Its mutations, each with the reason it must be caught for, are in the test.
  It reads text: a spelling it does not know is the next test's.
- "cli.zig makes no cable and hands the front only the one its setup's function makes"
  (`src/root.zig`) reads `cli.zig` outside its tests: it imports only the front's files and
  `service/cable.zig` (for the `Cable` type), uses no builtin but `@import`, `@errorName` and
  `@as` (so no `@This`, reflection or pointer cast), makes its one cable in one declaration
  from `setup.cable` and hands it to both `Front.init` calls as `.{ .cable = cable }`, declares
  `cable` as a field only inside `Setup`, and names `Front` (but as `*Front` and in
  `Front.init`), `cable_mod`, `options` and `setup.cable` nowhere else. Its mutations each give
  their reason. It holds which value reaches the front by the names it reads; it does
  not follow values, so it trusts that `cable` in the two calls is the one declaration's (Zig
  refuses a second declaration of that name in scope, and a parameter of that name is refused).
- "front.zig, stdio.zig, health.zig and cli.zig name nothing of dev, reach interp and link only
  through service, and name testing only inside their tests" (`src/root.zig`) walks the files
  `main.zig` reaches by non-test imports: none reaches `dev/` or `testing/`; `interp/` and
  `link/` only from the service files; and none, outside its tests, builds a `Cable` or an
  `Opener`, passes a cable on (but `front.zig` and `cli.zig`), calls `Front.init` (but
  `cli.zig`), names `Front` other than as a pointer type `*x.Front` (but `front.zig` and
  `cli.zig`), gives `@field` or `@FieldType` a name that is not one string literal (but three
  known lines, each bound to its file and its whole text), uses `@typeInfo` (but config.zig's
  one known line), names the front's or the cable's fields in `@FieldType`, or, in a file that
  names `Front`, unwraps a type (`std.meta`, `@TypeOf`). The walk's mutations each give their
  reason. What is test code is read two ways. The import walks use a narrow heuristic
  (`testOnly`): a test block, or a top-level declaration nothing outside the tests names, where
  a name counts bare or as a member of `self`, `Self`, `@This()`, a name bound by exactly
  `const X = @This();`, an inline `@import` of the file's own path, or a decl-literal call. The
  readers that refuse cable construction (this one, the cli.zig check and the front files' rule)
  use a wide one (`testOnlyWide`): any name outside the test blocks reached, a member of
  anything included, counts as a use of the declaration of that name, so another name for the
  file (`const Me = @import("front.zig")`, `const Me: type = @This()`, `(@This())`, a function
  returning `@This()`) hides nothing from them. What can still be live in the installed binary
  and unread by these text rules: code the compiler reaches by a name no token spells (a
  `@field` name, refused outside its known lines; `usingnamespace` is gone from Zig 0.16), and a
  front handed to a file as `anytype` that names no `Front` (`@TypeOf(x.*).init`): no text rule
  here sees it. Such a front could not be given a cable by these files (`.cable =` and the
  cable's fields are refused in each, wide-masked); a cable made some other way is for the
  symbol check below and the black-box tests of the binary.
- The front's test-only options (`runner`, `source`, `clock`, `gate`, `engine_clock`) are `void`
  outside a test build (`src/front.zig`, `TestOnly`): the compiler, not a scan, keeps the
  installed binary from overriding the gate or the runner. Only `cable` is a field there, and it
  has no default. `Device`'s port finder is test-only the same way.
- "ediabasd job NO_FILE IDENT: ecu_not_found, exit 1", "ediabasd job with a job the policy
  refuses: job_not_allowed, exit 1, and nothing in the state folder but audit.log", "ediabasd
  job, latched: frame_refused, exit 1" and "ediabasd job with one name is usage, exit 2"
  (`src/main.zig`) run the compiled binary on a config whose `port` does not exist, each
  refused before the cable is opened; a config that holds the dev build's keys is a config
  error (an unknown key). They see what the binary does, not what it could do with another
  input. No test runs a job that reaches the device.
- "the installed executable holds the device opener and no opener of a recording, and no test
  helper or dev tool" (`src/main.zig`) reads the compiled binary's symbols: it must hold
  `device.Device.openFn` and libkline's `Session.openDevice`, and every `.openFn` it holds must
  be the device's; it holds no recording open or loader, no port open of its own, no test
  helper, no dev tool and nothing of the dev build on a recording. Of its needles, those for
  the dev build, the recording opener and libkline's recording open and loader are shown to
  match a real symbol, each found in the dev build's own binary by its test (a test in
  `src/root.zig` holds the two lists together). libkline's recording writer is no needle since
  task 15: the device open links it, for `recordDir`. It cannot see a raw OS open of a device
  node written by hand. In ReleaseSafe it sees what it sees in Debug for the device opener,
  libkline's device open and its recording needles, as the functions they name are `noinline`
  (libkline's C entry point is an `export`, which keeps its name); its needles for test helpers
  and dev tools by module name do not have that guarantee (above, "Build").

The dev build itself is held by "dev/replay_main.zig and dev/replay_cable.zig name nothing
under service/ but cable.zig" (`src/root.zig`, ten mutations): it imports nothing of libkline
by name, and of the engine module names only the command line, the config, the cable type and
the recording opener.

## The dev build on a recording (`ediabasd-replay`)

`zig build replay` runs every test and installs `zig-out/dev/ediabasd-replay`; the default
step never builds it, and `zig-out/bin` holds only `ediabasd`. It is the command line of
`src/cli.zig` with the config keys `replay` and `replayStrict` and a cable that replays a
recording (`src/dev/replay_cable.zig`), as `reference/harness/ediabasd-replay` is the .NET engine's: what
each key means, the stderr lines and what it refuses are in
[tools/README.md](../tools/README.md#the-replay-builds-ediabasd-replay). Its tests run the compiled
build on the fixtures and `policy/cases/golden/job-cases.json`'s recordings.

## How it differs from the .NET engine

- D1 is gone (plan 5, task 15): `job` and `jobs` run on the device, as the .NET engine's do.
  `serve` exits 3 after answering a request whose job did not stop (StdioServer's exit). The
  port is the config's `port`, else the one cable libkline finds; when it finds none or
  several, both engines write ResolvePort's warning to stderr and the job answers `no_device`.
  The .NET engine writes it each time it resolves the port (twice a request); this one once, at
  the open. A device open also refuses a `latencyMs` other than 1 or 16 (`unsupported`), as
  libkline does, beside the config's own check.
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
  is letters, digits, `_` and `-` (at most 64; D32's rule), `.prg` or `.grp`, matched without letter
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
  is not interruptible, so the job's own timeout could not end it. The cap only bounds that. Under
  the job service (plan 5) a wait sleeps in slices and ends at the service's cancel (D65), so there
  the job's own timeout ends it; outside the job service (the dev runner) one wait can still hold a
  job up to 60 s. A sleep below -1 (`wait`'s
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
  read). The open does not block (`O_NONBLOCK`), and what it opened must be a regular file: a FIFO
  or a device swapped in after the lookup, or a link to one, is BIP-0006 (sweep M12). A file above 32 MiB (`sgbd.max_file_bytes`) is BIP-0006: the file is read whole into
  memory, where EdiabasLib maps it, so one job holds at most 5 handles times 32 MiB, 160 MiB of
  file bytes. EdiabasLib opens any path that exists, read-only; on Linux and
  the Mac it also takes a backslash as part of a name, so corpus a's `TEST_FILES`
  (`<ECU>\test_file1.txt`) fails there as here. The consequence: EDIABAS and EdiabasLib on Windows
  treat `\` as a separator, so an SGBD that builds `EcuPath\NAME` cannot open its file with this
  engine on any system, and the .NET engine on the Mac behaves the same (ruling R-backslash). The
  one reference record that differs is `fix_files`' `FILE_OUTSIDE`
  (policy/cases/golden/fixtures-offline.jsonl and the capture fixtures):
  EdiabasLib opens `/etc/hosts` (`HANDLE` 0, ok); this engine answers BIP-0006 and the job ends
  with that error. An empty file is BIP-0006, as in EdiabasLib (its memory map refuses one). A name
  is matched without case on every system, where EdiabasLib on Linux checks the name as given
  first and fails one of another case. Two gaps remain that need write access to the owner's Ecu
  folder, which an SGBD or a file's bytes do not have: a hard link in the folder to a file outside
  it is not detected (its real path is inside), and a FIFO swapped in between the listing and the
  open could block the open (the kind check that refuses it runs after the open returns).
- D23 (proposed, to be confirmed by Ryan): the capture interface (`src/interp/iface_capture.zig`,
  the Zig mirror of `reference/engine/EdiabasLib.Native/CaptureInterface.cs`) holds at most 65,536 calls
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
  a caller gives follows too, D32's (and D20's): 1 to 64 ASCII letters, digits, `_` and `-`, then the one
  extension (letter case as D16; at most 32 MiB). Upstream opens `Path.Combine(EcuPath, variant +
  ".prg")` at the next job, whatever it names. So a variant that holds a path separator or `..`
  (`sub/x`, `../x`), an absolute path (which Path.Combine keeps as it is), a space, a
  non-ASCII letter, a second dot (`x.grp` becomes `x.grp.prg`) or more than 64 characters opens
  nothing here ("ExecuteJobPrivate: Open SGBD failed"), where upstream opens the file it names. A
  NUL ends the text, as it ends upstream's string, so the rest never reaches the name. As upstream,
  the variant is never resolved again: a variant that names a group (itself included) fails at its
  open, and nothing recurses. An offline job on a group opens the group's variant the same way in
  both engines, whether the variant comes from the variant cache (`variants.json`) or the car
  named it in this request: `<variant>.prg`, the name whole (a dot in it stays: `x.grp` is
  `x.grp.prg`) and found without letter case. With none (no file of that name, or only a
  `.grp`), the job, the screen's reads and `describe` answer SYS-0000, set directly, so no
  earlier job's error is answered instead (`NativeEdiabasApi.Run`,
  `src/service/engine_runner.zig`, `src/service/job_screen.zig`, `src/describe.zig`;
  `policy/cases/golden/job-cases.json`'s four cases added after PR #82). Before that the .NET engine
  resolved a variant name that was a `.grp` as a group again and ran its identification
  offline. A variant with both a `.prg` and a `.grp` runs on the `.prg`.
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
  the link's own length (`FileInfo.Length`), not the file's. What a test shows (`reference/harness/census.Tests`,
  a short link to a file in the same folder) is that resolving the name then fails with an
  `ArgumentOutOfRangeException`, no EDIABAS error and nothing sent; other links (longer, or pointing
  elsewhere) are not tested, and no test shows what it does on Windows, its own system. A
  link is the one way a name inside the Ecu folder reaches a file outside it, and it needs write
  access to the folder. User files (`fopen`, D22) are unchanged: a link there is followed and
  refused only when it resolves outside the folder. `describe` and `ecus` (`src/describe.zig`, the
  agent's `EcuFolder.cs` port) still list and read a link to a file. The cost: an Ecu folder built
  of links must be copied.
- D32 (ruling R-namerule, proposed, to be confirmed by Ryan): an SGBD name a caller gives is 1 to
  64 ASCII letters, digits, `_` and `-` (`src/ecu_folder.zig`'s `plainName`; the hyphen since
  2026-12-08), then
  `.prg` or `.grp` found in the Ecu folder without letter case (D16). Any other name is not
  there: `describe` and `describeFile` answer as for a missing SGBD, and the engine's resolve
  fails "GetFileType: File not found". The same rule applies to a group's variant (D30) and to
  `tabsetex` (D20). Upstream takes any name: it reads the file type through `Path.Combine(EcuPath,
  name)` as given (`EdiabasNet.cs:5336`, so `..` or an absolute path leaves the folder) and opens
  the lower-cased name without its extension, so a name with a space, parentheses or a
  non-ASCII letter runs there. The rule decides which files run: on the owner's Ecu folder it
  accounted for the 5 of 1,251 `INITIALISIERUNG` census rows that differed between the two
  engines, files whose names hold a hyphen, a space or parentheses (`docs/history/results/m3-results.md`,
  section 24); with the hyphen let in, the 2 of those whose names hold a hyphen should now agree
  (not re-run), and the 3 with a space or parentheses still differ. The hyphen was let in on
  2026-12-08 (plan 5 task 14's screen): a group's variant
  names such a file (`A-SITZ_B.prg` style), the .NET engine opens it, and this engine failed the
  group's jobs with SYS-0000 where the reference ran them. A hyphen is no path syntax. Still out:
  a space, parentheses, a non-ASCII letter, a dot, a separator, `..`, an absolute path and NUL.
  The cost if rejected: a wider matcher that admits those characters too while still keeping
  separators, `..`, an absolute path and NUL out of the folder lookup.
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
  (`src/link/obd.zig`'s `setCommParameter`, the `xsetpar` opcode) refuses a block of more than 1,024
  elements with `IFH-0041`, before upstream's reset and before the concept is declared to libkline:
  nothing is copied, declared or reset, and the interface keeps the block, the answer lengths and
  the transmit the last setter left. Upstream takes a block of any length at least its concept's
  minimum; its setter (EdInterfaceObd.cs:390-850) reads at most index 33 (concept 0x010C; BMW-FAST
  at most 7) and ignores the rest, and the .NET binding clones the whole block and declares it to
  libkline at every setter and connect. Without the bound one `xsetpar` on a full register hands the
  link 1,048,576 elements (4 MiB), each time copied, declared and, when recording, written to the
  recording. 1,024 is above every index upstream reads anywhere (89, the EDIC simulation's, which is
  off here). With the bound, `src/interp/iface.zig`'s sentence that no implementation allocates to a
  size it was handed unchecked holds for the live interface as written. Two things the bound does
  not do. The block is refused before it is declared, so a block of more than 1,024 elements whose
  concept the gate would refuse (DS2, say) does not latch the interface here, and the rest of the
  request runs; the reference declares it, latches, and refuses the rest of the request. Nothing
  reaches the wire either way. And the bound is in elements, while libkline's recorder writes a
  block's parameter list through a 1,024-byte buffer (`kline/src/session.zig`), so a block of
  roughly 90 to 1,024 elements is still recorded cut, and a recording derived from it with
  `--record` fails a strict replay with a mismatch (`kline/` is not changed by plan 4). The cost if
  rejected: an SGBD that sets more than 1,024 parameter elements fails its job where the reference
  runs it. Measured on the owner's Ecu folder (plan 4's gate screen, 49 SGBDs): the longest block an
  `xsetpar` was handed is 30 elements, and 47 of the 49 SGBDs set one. That counts only the paths
  the screen reaches on an empty recording: `INITIALISIERUNG` and the jobs it screens, a group only
  through its identification, and no branch that needs an ECU's answer; a block set after a reply,
  or by a job that takes an argument, is not seen.

The link (plan 4) adds these. Like D17 to D40 they are proposed, none confirmed:

- D41 (decision J; ruling P4-R8 d; proposed, to be confirmed by Ryan): an `xsetpar` of concept
  `0x0110` (D-CAN) answers `IFH-0014` at every block length (`src/link/params.zig`). The block is
  declared to libkline first, as every block is; the gate accepts D-CAN, so nothing latches; then
  no line, DTR or RTS call is made, the link holds the state upstream's reset leaves (no transmit
  function), and a later BMW-FAST block works as before. Upstream on this cable answers `IFH-0041`
  to a D-CAN block shorter than 30 values (`policy/cases/golden/concept-cases.json`, "0x0110, short") and
  accepts one of 30 or more ("0x0110, full block"): it sets the line to 115200 8N1 with DTR on and
  runs `TransBmwFast`, the BMW-FAST transact this engine ports, with TelEnd 10 and TimeoutStd,
  RegenTime, TimeoutNr78 and RetryNr78 read from the block's indices 7 to 10
  (`EdInterfaceObd.cs:828-845`). Upstream has no separate D-CAN transmit on this path. So a D-CAN
  SGBD that the .NET engine runs fails here, nothing sent. Every other concept answers what
  upstream answers on this cable, block for block (`concept-cases.json`): `0x0000`, `0x010B` and
  any concept EdiabasLib does not name `IFH-0014`, `0x0001` to `0x0003` `IFH-0006`, and DS1, DS2
  and `0x010C` `IFH-0041`. The gate refuses every one of these concepts when it is declared, and
  the interface is latched from then on; DS1, DS2 and `0x010C` are the three whose own checks
  pass, so their answer comes from the latched line (D42). On the owner's Ecu folder this is the
  one row of 948 where the two engines' gate screens differ (its error only;
  `docs/history/results/m3-results.md`, section 33). The cost if rejected: a `0x0110` branch in the
  parameter table that hands the ported BMW-FAST transact those values at 115200 baud, with
  upstream's 30-value check and link cases of its own (the .NET test writes them); no new
  transport. Or, keeping `IFH-0014`, only upstream's 30-value check, so a shorter block answers
  `IFH-0041` as there.
- D42 (ruling P4-R9; proposed, to be confirmed by Ryan): this engine has no transport for DS1
  (`0x0005`), DS2 (`0x0006`) or `0x010C`. Their `xsetpar` answers what upstream's does on this
  cable: the gate refuses the declared concept, the transport latches, `IFH-0041`. What differs is
  what follows in the same job, if the SGBD masks that error. Here the link holds the state
  upstream's reset leaves, with no transmit function; upstream has already set that concept's
  transmit function and timeouts (`EdInterfaceObd.cs:692`, `:732`; also for a `0x010C` block
  refused for its telegram lengths). So:
  - `xsend`: here `IFH-0006`, no cable call; upstream runs that concept's transmit on the latched
    transport and answers the latched transport's error.
  - `xsendf`: here `IFH-0006`, no cable call; upstream's frequent mode is on for these concepts
    (`:708`, `:771`), so a request starts the frequent transmit, which answers the latched
    transport's error.
  - `xrequf`: here `IFH-0006`, no cable call; upstream makes one receive-only call, which the
    binding makes with no latch check (`KlineTransport.cs:336-344`), and answers that receive's
    error (`IFH-0009` on silence).
  - `xbatt`, `xignit` and `xstate` answer the same: they read the DSR line whatever the concept
    (`:1113`; for `xignit`, `:1150`, because the binding leaves `HasIgnitionStatus` false).

  No byte is sent in either engine: both are latched. Held by the test "a refused concept latches:
  the job gets IFH-0041 and the calls are the reference's" (`src/link/live.zig`). On the owner's
  Ecu folder no SGBD ran `xsetpar` with `IFH-0041` masked (0 of 49, counted on the paths plan 4's
  gate screen reaches, as D40 says). The cost if rejected: those three concepts' transmit
  functions ported far enough to make the one call each makes on a latched transport.
- D43 (ruling P4-R11 a; proposed, to be confirmed by Ryan): a BMW-FAST request whose header gives
  a telegram of 0x800 bytes or more (the 16-bit length form saying 0x7FA data bytes or more, any
  bytes the request lacks taken from earlier requests left in the 0x800-byte send buffer), with
  the checksum computed by the interface, fails the job with .NET's message ("Index was outside
  the bounds of the array."), sends nothing, waits for nothing, and leaves the interface usable
  (`src/link/obd.zig`'s `transKwp2000`). Upstream clamps the length to the buffer and writes the
  checksum one past its end; the `IndexOutOfRangeException` is thrown on its comm thread, where
  nothing catches it, so the .NET process ends. That was established by reading
  (`EdInterfaceObd.cs:4122` and `CommThreadFunc`, `:3074`), not by running it, since it would end
  the test host. With the checksum by-user both engines answer `IFH-0003` (the binding refuses the
  0x801-byte send). KWP2000\*'s length is at most 259, so it has no such case. Held by the test
  "transact: a header that says 0x800 or more is .NET's index exception, or with a by-user
  checksum a send the binding refuses". The cost if rejected: the only match is ending the
  process.
- D44 (ruling P4-R12 a, safety; proposed, to be confirmed by Ryan): one transmit makes at most
  256 attempts, whatever `CommRepeats` an SGBD set (`src/link/obd.zig`'s `max_attempts`).
  Upstream makes `CommRepeats + 1` attempts in a loop whose counter is an `int`: up to 255 repeats
  the count is the same here; from `0x7FFFFFFF` repeats upstream's loop has no end of its own, and
  at this layer no job timeout exists to end it. At the cap the transmit ends as upstream's loop
  ends after its last attempt: that attempt's answer, `IFH-0011` reported as `IFH-0010`. Upstream's
  wrap of `0xFFFFFFFF` repeats to no attempt at all (an empty answer, no error) is kept. A job's
  cancel is also looked at before each repeat (ruling P4-F2): under the job service that is the
  runner's break, which the link keeps until the next job starts (`cancel_pending`), since a
  job's `std.Thread` gets no std.Io cancel (sweep 2026-12-09 F1); a cancelled transmit then stops
  before its next send. Held by the tests "retries: one transmit makes at most 256 attempts,
  whatever CommRepeats is; at the cap it ends with the last attempt's answer" and "retries: at a silent module CommRepeats
  0x7FFFFFFF or 300 makes exactly 256 attempts and ends with the timeout's error; 255 is not cut
  short" (and its KWP2000\* twin). The cost if rejected: a module that never answers is polled
  until the job's timeout, or for ever where there is none; an SGBD that asks for more than 255
  repeats gets an error here where upstream would go on trying.
- D45 (ruling P4-R10 b, safety; proposed, to be confirmed by Ryan): the recording opener
  (`src/testing/replay.zig`, which every opener of a session there is opens through) opens a
  regular file only. A path that names a folder, a device node, a pipe, or a link to one is refused before libkline is
  asked (a link to a recording is followed and opened); a missing path is "no device". The dev
  runner's recording options inherit it (exit 1). Since the final fix wave `coverage run` makes the
  same check before it hands a recording to libkline. libkline's own replay open has no such check
  (`kline/src/recording.zig`; `kline/` is not changed by plan 4), nor has the .NET binding's, so any
  other caller that hands either a path naming a serial device would open it, and opening a tty
  moves DTR and RTS. The window between the kind check and the open is not closed. Held by "Replay:
  only a regular file is opened; a device node, a folder or a link to a device is refused before
  libkline" and "ediabasd-run run: a recording that is not a regular file is refused before anything
  opens it (ruling P4-R10 b)", and on the .NET side by "A recording that is not a regular file is
  refused before libkline opens it" (`reference/harness/coverage.Tests`). The cost if rejected: both runners open
  whatever path they are given, as the .NET binding does.
- D46 (ruling P4-R18; proposed, to be confirmed by Ryan): the SGBD reader `src/sgbd.zig` takes a job
  name that is not 1 to 64 ASCII letters, digits and `_` (a non-ASCII letter, a hyphen) as a sign
  that its offsets are wrong, and refuses the whole file: `describe` and `describeFile` answer
  `sgbd_unreadable`, and `ediabasd-run gate-screen`, which reads a job's arguments through it,
  counts every job of the file as taking an argument and screens only its `INITIALISIERUNG`. The
  .NET engine reads such a file and runs or screens its other jobs. It fails closed: fewer jobs
  described and screened, never more. A test pins it on the screen (`fix_gate_d46.prg`, test only,
  in `src/testing/fixtures.zig`), and `gate-screen` counts such files on stderr. None of the 49
  SGBDs plan 4 screened on the owner's folder has such a name. Nor does any of the folder's 1,604
  files: the rule has been the installed reader's since plan 1, and part 1 compared `describe` on
  every one of them with the .NET engine's and found
  one difference, of another class (`docs/history/results/m3-results.md`, part 1). The cost if rejected: the
  reader accepts such a name, which changes `describe`'s answer for those files and needs its own
  tests.
- D47 (task 9's review; proposed, to be confirmed by Ryan): `ediabasd-run run` departs from
  `coverage run`, which it otherwise mirrors byte for byte: its default interface is `offline`
  (`coverage run`'s is `replay`; a recording option or `--record` with no `--interface` implies
  `replay`, and a plain `run --out FILE` runs offline, as in plan 3); under a replay folder a run
  name must be ASCII and is compared ignoring ASCII case, where C# compares in Unicode form C
  ignoring case (this refuses more, never less; the names are checked with a replay folder and
  with `--trace`, as C# checks them); and
  three messages differ (a failed move names the Zig error, without `--jobs` a run-name refusal
  names the list's path, and the stale, move and "no recording" messages show the resolved path).
  The cost if rejected: `run`'s default becomes `replay`, so a plain `run --out FILE` runs on an
  empty replay, and the name rules follow C#'s.
- D48 (ruling P4-R22, safety; proposed, to be confirmed by Ryan): one transmit takes at most
  4,096 response-pending answers (`7F xx 78`), counted across every source address and every
  attempt (`src/link/obd.zig`'s `max_pending`). The 4,096th ends the transmit as a pending answer
  past `RetryNr78` ends it upstream: that telegram is the response. Upstream counts pending answers
  per source address against `RetryNr78` and drops an address past it, so its loop has no end once
  two addresses answer pending in turn, or with `RetryNr78` at `0x7FFFFFFF`, and at this layer no
  job timeout exists to end it. Below the cap nothing changes. Held by the tests "nr78: one
  transmit takes at most max_pending response-pending answers, across addresses and attempts; the
  last is the response" (BMW-FAST and KWP2000\*) and "nr78: with a second address pending, one
  address's pending answers do not end the transmit, at any RetryNr78 (upstream's loop)", which
  shows upstream's behaviour below the cap. The cost if rejected: a module that answers pending
  without end holds the job until its timeout, or for ever where there is none. Kept wrongly: a
  job whose module answers pending more than 4,096 times in one transmit gets the pending telegram
  as its answer where the reference would wait on.

The job service (plan 5) adds these:

- D60 (proposed, to be confirmed by Ryan): a stdio request line is measured in bytes, at most
  65,536; the .NET engine measures it in UTF-16 units (`StdioServer.cs`, `line.Length`). A line of
  non-ASCII text longer than 65,536 bytes but shorter than 65,536 UTF-16 units is read by the .NET
  engine and refused here with "a request line must be at most 65536 bytes.": this engine fails
  closed. `policy/cases/golden/stdio-cases.json` holds two such lines (`line: 40,000 é in args (80,000
  bytes)`, which the reference then refuses as a body larger than 64 KB, and `line: params of
  65,536 bytes, mostly é (65,569 bytes)`, which it parses and hands to the service). The cost if
  rejected: the line limit would be counted in UTF-16 units, so a line of up to about 196 KB of
  UTF-8 would be read whole. Kept wrongly: a caller that sends a long non-ASCII line gets a
  line-level refusal where the reference reads it.
- D61 (proposed for the owner, P5-R14, P5-R41, P5-R44; the job service is reachable since
  plan 5, task 15): the run-time screen refuses, whatever the agent config approves, a job whose description
  the info section lets two readers read differently. `src/sgbd.zig` reads a job's description
  and argument rows as the VM agent's `SgbdFile.cs` does, and `describe` shows that reading. The
  reference's run-time screen reads them through EdiabasLib's `_JOBCOMMENTS` and `_ARGUMENTS`
  (`EdiabasNet.ReadDescriptions`, `JobDescriptions.IgnoreCase`, the result getters), which read
  some shapes otherwise: a key such as `jobname:` or `arg:` in another case (it starts a block or
  a row but its value is not read), an `ARGCOMMENT` after `RESULT` lines (it joins the last
  argument), two blocks whose names differ only in case (the upper-case one wins, not the first),
  a `JOBNAME` line with a CR, NUL or space around the name (never found), a line past 1,097 bytes
  (cut, its rest read as a line of its own), a CR or NUL at a line's end (kept), and a last line
  without a newline (not read). `sgbd.zig` reads the info section a second time as EdiabasLib
  does and flags each job (`screen_differs`) whose description lines or argument rows differ;
  `describe` never reads the flag, and its own parse leaves that second reading out. A flagged job does not run through the job service, pinned or
  not: the screen refuses it before any approval is looked at (`job_needs_review`), with "JOB's
  description is written in a form this engine and EdiabasLib read differently, so it cannot be
  shown to be a read, and no approval in the agent config can change that.", details `{ ecu,
  job, description: null, matched: [], screenDiffers: true }`. `screenDiffers` is this engine's
  own field: the reference never sends it, and no other refusal carries it; the MCP server reads it to
  say that no approval can help (P5-R44). A pin of the hash `describe` shows matches nothing
  here, since `describe`'s reading is not the one the reference screens. Only a job the policy
  names exactly (not screened) runs. `policy/cases/golden/job-cases.json`'s `screen: shape:` cases hold
  the reference's answer for each shape on `fix_shapes.prg`: it refuses eleven, all named in
  `src/testing/fixtures.zig` and `src/testing/job_cases.zig` as refused with another message
  (P5-R36 b, widened by P5-R44 to `details.screenDiffers`): eight for what its own reading finds,
  three as having no description. It runs the two controls (a lower-case `jobcomment:` or
  `argcomment:`, which neither reads). The cost: a job in an oddly written SGBD cannot be run
  through the job service at all until the owner decides (task 14, when the flagged jobs on his
  files are counted), also where the reference runs it. Task 13's screen of the fixtures shows
  four such rows (`zig_refuses_more`): the flag covers description and argument rows alike, so
  the three jobs flagged only for their argument rows (a lower-case `arg:`, an `ARGCOMMENT` after
  `RESULT`, a last line without a newline) are refused also when called with no arguments, where
  the reference runs them; and a job whose two readings differ only by a CR at a comment line's
  end, which the reference's screen passes. Nothing is let through that the reference refuses.
  The fuller fix, for the owner: the screen reads a flagged job's description as EdiabasLib does,
  so a pin of that reading holds. The installed `describe` reads these shapes as the VM agent's
  static reader does, so it can show "passed" for a job the run-time screen refuses; its review
  is advisory.
- D62 (proposed, to be confirmed by Ryan): three answers of the screen's file reading
  (`src/service/job_screen.zig` `Files`, and the job service around it) are not the reference's.
  A group whose resolution at the car stored no variant fails closed as `sgbd_unreadable` ("a
  group file is not an SGBD; the screen reads its variant") before the screen reads anything:
  the reference always stores the variant it resolved, so it has no such answer. (A group's
  cached variant that is itself a `.grp` is the reference's SYS-0000, D30.) A file that is
  gone between the folder check and the read is `ecu_not_found`, where the reference's
  `_JOBCOMMENTS` fails with the engine's own error for a missing object file. A file `sgbd.zig`'s
  structural checks reject (a job name outside `[A-Za-z0-9_]`, D46; a table it judges not a
  table; the 32 MiB cap) is `sgbd_unreadable` with the parser's reason, where the reference's
  screen reads `_JOBCOMMENTS` through the engine that loaded the file. All three refuse the job.
  The cost if rejected: the screen would read descriptions through the interpreter, as the
  reference does, for these files too. Kept wrongly: a job of such a file is refused where the
  reference might screen and run it.
- D63 (proposed, to be confirmed by Ryan; P5-R8, P5-R9 c): a stdio line that holds ill-formed
  UTF-8 is not a request here: it is answered `bad_request` ("each line must be one JSON object
  …", `"id": null`). The .NET engine reads stdin as UTF-8 with each bad sequence replaced by
  U+FFFD and answers the line as a request. `policy/cases/golden/stdio-cases.json` holds seven such
  lines, each named in `src/stdio.zig`'s cases test: three inside `ecu`, with no `job` (the
  reference: "job is required and must be a string."), three inside `ecu` and one inside the
  `args` of an otherwise well-formed `job` (`line: C0 AF (ill-formed UTF-8) in the args of a
  well-formed job`; the reference: `job_not_allowed` by the shape rule, `shape.ecu` or
  `shape.args`, which no U+FFFD passes). On every line on file both refuse and nothing runs;
  the reference refuses by its shape rule after reading the line, this engine before. Off the
  file, for `ecus` or `describe` (P5-R36 a): an ill-formed `filter` or `ecu` is read by the
  reference as U+FFFD, and it answers a listing or `ecu_not_found` (a file read; nothing reaches
  the car), where this engine refuses the line. The cost
  if rejected: the line reader would read ill-formed UTF-8 as U+FFFD, and the shape rule alone
  would keep such a job from running. Kept wrongly: a caller that sends Latin-1 bytes gets a
  line-level refusal where the reference names the parameter.
- D64 (proposed, to be confirmed by Ryan; task 10, fix round 1): a lone surrogate escape
  (`\ud800`) is read as U+FFFD before the line is parsed (`src/stdio.zig`,
  `withoutLoneSurrogates`). Inside `job` and `jobs` params this is the reference's reading: their
  parser is given the line's own text and judges the escape as the reference's does, and the 12
  such cases on file match. Elsewhere it is not: the reference's process ends with an unhandled
  InvalidOperationException on a lone surrogate in `method`, in `id` or in a root key (nothing in
  `StdioServer` or `Program` catches it), and answers `internal_error` to one in `describe`'s
  `ecu` (the front's catch). This engine answers each line: an unknown method, the id as U+FFFD
  with the method's answer, an unknown key, and `job_not_allowed` (`shape.ecu`) for describe's
  U+FFFD ecu. `policy/cases/golden/stdio-cases.json` holds the four (`line: lone surrogate escape in …`),
  each named. Nothing runs on any of them. This changes the installed Zig engine's own answer,
  not only the comparison with the reference: before task 10 its `std.json` refused any line
  holding a lone surrogate escape as `bad_request` with `id: null`. The cost if rejected: the stdio front would have to
  end the process, or answer `internal_error`, where it now answers. Kept wrongly: a caller that
  relies on the process ending sees an answer instead.
- D65 (proposed, to be confirmed by Ryan; preflight P5-F7): under the job service, a job's
  `wait` or `waitex` sleeps in slices of at most 50 ms (`src/service/engine_runner.zig`,
  `sleep_slice_ms`, `slicedSleep`) and stops sleeping once the job is cancelled (the service's
  break at the job's timeout); the job then ends cancelled at its next instruction. The slices
  add up to the wait asked for. The reference's `Thread.Sleep` is never cut short, so a job in a
  wait longer than its timeout and the 10 s grace leaves the request stuck (exit 3). The cost if
  rejected: such a job makes the process exit 3 where it would have stopped. Kept wrongly: a
  cancelled job ends inside its wait, where the reference ends it only after the wait.
- D66 (proposed, to be confirmed by Ryan; preflight P5-F8): a request's `end` runs `ENDE` on the
  job's worker thread under the same 10 s grace as a job (`ende_grace_ms`); an `ENDE` that has
  not finished by then leaves the request stuck, as a job that did not stop does (the answer,
  the refusal latch checked, exit 3). The reference runs `ENDE` (`DisposeLive`,
  `_live.Dispose()`) on the request thread with no bound, so an `ENDE` that loops or waits
  blocks it for ever with the cable open, until the Mac kills the process at 90 s
  (`NATIVE_REQUEST_TIMEOUT_MS`, `server/src/nativeClient.ts`). A cancelled
  job's flag is cleared before `ENDE`, so `ENDE` keeps its full waits, as upstream's `Dispose`
  does. The cost if rejected: `ENDE` unbounded again, outside the grace and the stuck exit. Kept
  wrongly: an `ENDE` that needs more than 10 s is cut off, and the cable is closed by the exit.
- D67 (proposed, to be confirmed by Ryan; preflight P5-F9): with `traceDir` set, one job's trace
  in `ifh.trc` stops at 64 MiB (`trace_cap_bytes`), followed by one line, `ediabasd: the trace of
  this job was cut at 64 MiB`. EdiabasLib's trace has no bound, and a job that loops until its
  timeout writes gigabytes at interpreter speed. The cost if rejected: one such job with
  `traceDir` set can fill the disk. Kept wrongly: a trace longer than 64 MiB that someone needed
  is cut.
- D68 (proposed, to be confirmed by Ryan; P5-R43): when the job's worker thread cannot be started
  (a thread limit, no memory; `engine_runner.zig`, `spawn`), nothing runs on the request thread,
  where no timeout, cancel or grace could bound it. A job answers SYS-0000 and runs nothing; an
  `ENDE` that cannot start is skipped, and the request's end goes on to the refusal latch's read
  and the cable's close. The reference sets its state to busy before `Thread.Start`
  (`NativeEdiabasApi.cs`, `Job`), so a start that throws leaves `_api.Job` with the exception
  before the service's wait loop (`EdiabasService.cs`, no timeout, no stuck exit), and the front
  answers `internal_error`; its `End()` then throws at `EnsureIdle`, which the service catches and
  logs, so `ENDE` does not run, the latch is not read and the cable stays open; the state stays
  busy, so every later job fails the same way until a restart. The cost if rejected: a job or an
  `ENDE` would run inline, unbounded, with the cable open. Kept wrongly: the Zig engine answers
  SYS-0000 where the reference answers `internal_error`, and closes the cable where the reference
  leaves it open.
- D69 (confirmed by Ryan 2026-12-11; sweep 2026-12-09 I-1, safety): a request at whose end
  the cable is latched by a frame-gate refusal is answered `frame_refused` (403, `errorCode`
  9005), whatever its jobs answered: a refusal in the request's `ENDE`, or in a job that then ran
  out of time and stopped (`job_timeout` before); a refused job still busy after the break's grace
  is answered `job_timeout` and the process exits stuck, latched (`end` is not called). The
  runner's `end` reports it (`src/service/runner.zig`) and the service replaces the answer
  (`src/service/service.zig`, `endWith`); for `jobs` the whole request fails, as the VM's
  `InSession` fails it after a telegram check. The .NET engine answers such a request as its job ended, `ok` included (`NativeEdiabasApi.DisposeLive`), and latches
  all the same. Held by the job case "refused: during ENDE" (named `ende_refused`) and the
  service test "a cable latched at the request's end fails the whole request as frame_refused,
  unless it already does (README D69)". The cost if rejected: a request whose ENDE tried to
  write to the car reads as a success. Kept wrongly: results a job did read are dropped when a
  later ENDE is refused.
- D70 (confirmed by Ryan 2026-12-11; sweep M4, safety): The Zig engine applies `deny.ecuJobs` and restricted ECUs to the variant a group resolves to, before the job runs, and answers `job_not_allowed`; the .NET engine and the VM judge the requested name only. The
  engine runner checks the variant (`Policy.ecuRule`: `deny.ecuJobs`, then a restricted ECU's
  own list; upper-cased, no shape rule) once it knows it: the cached variant an underscore job
  runs on, or the variant the car names for a live job, after the `variant_changed` check. A
  refused job is not run (`refused` in `src/service/runner.zig`), and the service answers it
  `job_not_allowed` (403) with the variant in `details.ecu`, the rule in the audit, and the
  message followed by "({ecu} is {variant} on this car.)"; in `jobs` the batch goes on. The
  front points the runner at its policy before each request. Held by the tests named "D70" in
  `src/service/engine_runner.zig` and `src/service/service.zig`, and "ecuRule" in
  `src/policy.zig`. The cost if rejected: a job denied for an SGBD runs through any group not
  listed beside it. Kept wrongly: a job allowed under the group's name is refused for its
  variant.
- D71 (confirmed by Ryan 2026-12-11; sweep M5, safety): a `.prg` whose header gives file
  type 0 (a group) is refused wherever it is asked for by name, resolved, opened as a group's
  variant, or loaded as a file an SGBD uses (`sgbd_unreadable`; a job on it runs nothing). The
  .NET engine decides by extension, as before. The folder reader
  (`ecu_folder.readSgbdLinks`) answers `GroupAsPrg` for such a file of at least 0x14 bytes (a
  shorter one keeps its treatment: the parser and the interpreter refuse it), so `describe`,
  `describeFile` and the job screen answer "its header says it is a group file, but it is named
  .prg; rename it to .grp"; the engine runner's group check cannot decide and answers SYS-0000;
  the interpreter's `GetFileType` answers "Unable to read file" for a `.prg` of type 0, so no
  path resolves a group through a `.prg` name; and the interpreter's open of `SgbdFileName`
  answers the same when that `.prg`, or a `.prg` it uses, is of type 0, so a group whose
  variant's `.prg` holds a group's bytes, or an SGBD whose used file does, runs nothing, whether
  or not the job was screened (the engine runner answers SYS-0000). A used file shorter than
  0x14 bytes is left out of the open, as before. Before, the engine runner and the screen took the
  extension's word while the interpreter took the header's: a group's bytes under `X.prg` were
  screened as `X` and run as the variant its `IDENTIFIKATION` picked, with no `variant_changed`
  guard. Held by the tests named "a .prg whose header says group" (`engine_runner.zig`,
  `job_screen.zig`, `interp/engine.zig`) and "readSgbdLinks: a .prg with file type 0 is
  GroupAsPrg" (`ecu_folder.zig`). The cost if rejected: a job screened against one file runs
  another's code. Kept wrongly: a `.prg` that upstream would run as a group is refused. A
  further cost: an SGBD one of whose used files has a group header fails as a whole, its own
  jobs included, where upstream loads that file's jobs with the others and checks no file type
  (`ReadAllJobs`, `EdiabasNet.cs:4838`; here `openSgbdFs` in `interp/engine.zig`).
- D72 (confirmed by Ryan 2026-12-11; sweep item 6, safety): the Mac server latches the
  cable itself by writing the engines' own `latch.json`, at the `latchPath` the engine last
  reported in `health`, in the engines' format (`policy/cases/golden/mac-latch.json`, hand-written), never
  replacing a latch already there; it keeps the latch in memory only when it has no path or the
  write fails (then it holds until the MCP server restarts). Its `what` is `mac` (`reason`
  `frame_refused`, `stuck_exit`, `request_lost` or `no_record`) or `mac_check` (its own telegram
  check's reason, with `concept`, `frame` and `frameLength` of the refused frame). Both engines
  read it as any latch (every job refused, `health` shows it, `ediabasd unlatch` clears it) and
  word it as the Mac's: "the Mac server latched it ({reason})" or "the Mac's own telegram check
  refused a frame the engine sent ({reason})" in place of "the frame gate refused a {what}
  ({reason})" (`failure` in `src/latch.zig`, `LatchInfo.Failure` in
  `reference/engine/ediabasd-net/RefusalLatch.cs`; the Mac's writer is `server/src/macLatch.ts`). Held by
  the three tests that read `mac-latch.json`. The cost if rejected: a refusal only the Mac saw
  would last only as long as the Mac server, and a terminal run of the engine would use the cable.
  Kept wrongly: the engines' latch file has a second writer, so a Mac bug could latch the bridge
  until the owner runs `ediabasd unlatch`.
- D73 (confirmed by Ryan 2026-12-11; sweep item 4, safety): every `job` and `jobs` answer
  carries `sent` (docs/api.md, "`ediabasd` stdio"), and `health` gives `"sentLog": 1`. It holds
  every frame libkline logged as handed to the cable during the request (its in-memory sent
  log, kline/src/session.zig), for every session of the request in order (a reconnect within a
  job included), the screen's live resolution and `ENDE` included, each with its concept, its
  spaced hex and whether it was written whole. `Obd.disconnect` (`src/link/obd.zig`) copies a
  session's log before handing it back; the engine runner closes the request's Live at its end
  and copies the frames into the request's memory (`EngineRunner.sent`, `SentRecord`); the job
  service keeps the runner's record for the front (`Service.last_sent`). A request that went
  stuck answers `complete: false` with no frames (its job still owns the session); a request
  the front or the service refused before `begin`, or that ran no live job, answers
  `live: false`. Each request opens its own sessions and closes them at its end, so libkline's
  per-session caps (4096 frames, 1 MiB) never add up across requests; at most 4096 frames are
  listed per request, past which `complete` is false. A send libkline could not log or record
  (`not_recorded`, kline/README.md) wrote nothing: the link latches on it as on a gate
  refusal (nothing more is sent through that Live, `lastReason` is `not_recorded`), the job and
  the request answer `frame_refused` (errorCode 9005, "(libkline: not_recorded)"), and the latch
  file says `what` `send`, `reason` `not_recorded`, with no frame; both engines and the Mac word
  that latch "the cable layer could not record a send, so it refused it (not_recorded)" in place
  of "the frame gate refused a send (not_recorded)" (B25). The Mac checks the frames
  against its own telegram rule (PR C task 5). Held by the tests named "sent:" (`engine_runner.zig`,
  `stdio.zig`), "stdio: a job on the replay cable" (`testing/job_cases.zig`) and "a send libkline
  cannot log (not_recorded)" (`link/obd.zig`). The .NET reference gives the same `sent` (from
  libkline's log through `kline_sent_count`/`kline_sent_frame`, `KlineTransport.Sent`,
  `NativeEdiabasApi.LastSent`), so `stdio-cases.json` and `job-cases.json` hold it and both
  engines are held to it whole, `health`'s `sentLog` included, as the replay build's `job` test
  is; the replay build's `job` prints `sent` after the result's keys or `error`. The .NET
  reference latches on `not_recorded` the same way (`KlineTransport.LastReason` is
  `NotRecorded`, `Refusal` a send refused for `not_recorded` with no frame, nothing more reaches
  libkline; `NativeEdiabasApi` answers 9005 "(libkline: not_recorded)" and latches it). No
  golden case drives it: a replay whose `recordDir` cannot be written fails its open instead
  (kline/src/session.zig, `openReplayOpts`), and the 4096-frame cap needs a job that sends 4097
  frames, which no fixture does; each engine's own tests hold it (Zig: "sent: a send libkline
  cannot log"; .NET: `SendPastTheSentLogsCap_IsNotRecorded_AndNothingIsSent`,
  `ASendLibklineCannotRecord_FailsTheJobAsFrameRefused_LatchesItsOwnReason_AndNothingMoreIsSent`).
  The cost if rejected: the Mac
  cannot check what the engine sent, so a frame the engine's own gate wrongly let through goes
  unseen. Kept wrongly: each answer grows by up to 4096 frames.
- D74 (proposed, to be confirmed by Ryan; performance): the job service notices a finished job
  at once, not at its next 50 ms poll. Between two reads of the job's state it waits on the
  runner (`Runner.wait`, `src/service/runner.zig`), which the engine runner ends as soon as its
  worker publishes the job's outcome (`EngineRunner.wait` blocks on the worker's `done` event,
  for at most the 50 ms the poll slept). The reference sleeps `PollIntervalMs` between reads of
  `apiState` (`EdiabasService.Execute`, `BreakAndSettle`), as a job inside api32.dll could only
  be polled; on macOS each such sleep lasts 55 to 57 ms, so every job of a request, the group's
  resolution among them, and every item of a batch took at least one of them however quickly
  the car answered. Everything else stands as the reference has it: the job's timeout, the
  request's limit and the 10 s grace are checked between waits on the same clock, the cancel,
  the grace and the stuck exit are unchanged, and the order of the calls on the runner is the
  same; only the `durationMs` of an answer and of an audit item get shorter. A test's clock
  with no `std.Io` (every golden case's) is slept on as before, so `service-cases.json` and
  `job-cases.json` hold unchanged. The cost if rejected: every job pays up to a poll's sleep
  after it has finished. Kept wrongly: none known; a wake-up that is lost costs one poll's
  50 ms, as before, never a hang.
