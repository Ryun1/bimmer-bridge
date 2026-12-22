# ediabasd (Zig)

The bridge's engine, in Zig: `ediabasd-zig`, a port of the .NET reference engine in
`reference/engine/ediabasd-net`, on the same JSON lines and command line
([docs/api.md](../docs/api.md#transport-ediabasd-stdio)). It lists the Ecu folder, describes
SGBD files (their jobs, arguments, results, tables and verdicts under the job policy) and reports
its health; its job service ([below](#the-job-service)) answers `job` and `jobs` as the .NET reference
engine does. Where it answers otherwise on purpose, the difference has a D number
([DIFFERENCES.md](DIFFERENCES.md)).

The installed binary runs jobs on the cable. Its front is given the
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
on the engine itself; the other suites are in
[docs/development.md](../docs/development.md#test-suites).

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
tarballs (x86_64 and aarch64) on every change; no Linux machine has ever been on a cable; the
udev rule and group are written from documentation and have never been tried on a machine (no
Linux bench is planned).

Some tests read upstream's test SGBDs in place from the submodule
(`third_party/ediabaslib/EdiabasLib/Test/Ecu`, or the folder `-Dtest_ecu_dir=` names). Without
the folder they print one line naming the submodule and are skipped, so a build only to install
needs no submodule. The suite command passes `-Drequire_test_ecu=true`, as CI does: then a
missing folder fails those tests instead of skipping them
(`git submodule update --init third_party/ediabaslib` fetches it).

The test step embeds files of `policy/cases/golden/` and `policy/cases/jobs/jobs.json`, and the install
depends on the test step, so a plain `zig build` fails while a golden file and the counts the
Zig tests pin disagree (see
[Changing the job list](../policy/cases/golden/README.md#changing-the-job-list)).

### Build modes and the symbol checks

Build Debug (the default) or ReleaseSafe (`zig build -Doptimize=ReleaseSafe
-Drequire_test_ecu=true`, the build for the car and the release; CI builds and tests it too).
ReleaseFast and ReleaseSmall are refused by `build.zig` (they remove the bounds and overflow
checks of the frame gate and of every parser of file and cable bytes); `zig build run` runs the
tests first, as an install does. The symbol checks (below) find functions by name in the symbol
table, and ReleaseSafe inlines a function into its caller and drops its name: every function they
look for, a needle (libkline's device and recording opens, its recording loader, the recording
opener under `testing/`, the dev build's cable maker) or a canary (the device opener's open among
them), is declared `noinline`, and "every function the symbol checks look for is noinline"
(`src/structure_test.zig`) holds the needles' and the device opener's to it. Every libkline open of
a device goes through `Port.open`, the one open of the device path and `noinline`, so a binary that
links any device open holds its name. The needles that name a test helper or dev tool by its module
(`scripted_runner`, `link_cases`, …) name no `noinline` function, and a helper inlined whole would
leave none of its names. The binaries must keep their symbol table: a stripped build fails the
checks.

### `memset`

Every binary built on the engine module links a strong `memset` of its own
(`src/libc_memset.zig`, referenced from `src/root.zig`): on macOS it calls libSystem's `bzero`
and `memset_pattern16`, on Linux it is `memsetWords`, plain Zig that stores eight bytes a turn.
Without it Zig 0.16's compiler_rt supplies a `memset` that stores one byte a turn, and Debug and
ReleaseSafe builds, which fill every allocation with 0xAA, slow down: a describe of a 5 MB SGBD
spent a sixth of its time there.
"... call libSystem's memset on macOS" (`src/dev/run_main.zig`, `src/dev/replay_main.zig`, and
`src/testing/symbols.zig` for the root test binary) holds each binary's `_memset` to
`_ediabasd_memset`. Turning compiler_rt off (`bundle_compiler_rt = false`) is not a fix: the
link fails (`undefined symbol: ___divtf3`). The whole account:
[docs/history/research/2026-12-ediabasd-build-and-fuzz-notes.md](../docs/history/research/2026-12-ediabasd-build-and-fuzz-notes.md).

### Running some of the tests

`-Dtest-filter=TEXT` (repeatable) runs only the tests whose names contain TEXT, in every test
root. An install waits for every test, so with a filter no install is wired: `zig build`,
`zig build fixtures`, `runner` and `replay` then do nothing and say nothing, and whatever an
earlier build left in `zig-out/` stays there, possibly stale. (A step that fails loudly would
need a build method `src/structure_test.zig`'s allow-list of build.zig's calls does not hold.)

## Mutation and fuzzing

The SGBD reader and the interpreter read files a stranger supplies. `src/testing/mutate.zig` and
`src/testing/fuzz.zig` hold them to one property, `mutate.survive`: for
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
is checked per seed. The random counts are kept low for the suite's time budget (both survive
tests under 20 s in Debug): a random change mostly leaves the file runnable, so it costs a run
of every job, about 34 ms summed over the 11 seeds, where a structured one mostly ends at the
parse. At 2,000 and 500 random changes the same 11 seeds make 36,018 inputs and the test takes
over a minute on the dev Mac. The fuzz targets search the random edits.

Tests and the dev runner's `follow` run user files on `src/testing/no_files.zig`, an Io whose
folder listing ends empty. On `std.Io.failing` the listing (0.16's `noDirRead`) returns no
entries without ending, so a job's first `fopen` (`ecu_folder.findFile`) would ask again
forever. The engine always runs on a real Io.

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
the `Smith` input: added to `fuzz.zig`'s corpus, an ordinary test run replays them. The first
searches and the mutation test's first run are recorded in
[docs/history/research/2026-12-ediabasd-build-and-fuzz-notes.md](../docs/history/research/2026-12-ediabasd-build-and-fuzz-notes.md).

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
the input, and listed in [DIFFERENCES.md](DIFFERENCES.md) with the next D number when
EdiabasLib lacks it.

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
`ediabasd-replay` has the same commands, on a recording.

The config is a JSON file (strict JSON, D6), read from `--config` or the default above. The state
folder is the config's `stateDir`, else `$XDG_STATE_HOME/bimmer-bridge`, else
`$HOME/.local/state/bimmer-bridge`; it holds `audit.log`, `latch.json` and `variants.json`. The
config, the audit log and the state files have the formats the .NET reference engine reads and
writes, so both engines can share them. Both engines append to the same audit log; this one
writes `zig-stdio` (serve) or `zig-cli` (a command) as a line's
origin where the .NET engine writes `stdio` or `cli`, so the two can be told apart.

## The job service

`src/service/` ports what a `job` or `jobs` request goes through in the .NET reference engine:
`reference/engine/Core/EdiabasService.cs` and the files beside it, and
`reference/engine/ediabasd-net/NativeEdiabasApi.cs` under them. Each file's doc comment names
what it ports.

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
| `src/api.zig` | the answer model: every error code (`Code`) with its text and status, a failure, an outcome, and how they are written | `ApiModels.cs`, `EdiabasModels.cs` |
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

What `job` does differently from the .NET reference engine, besides the numbered differences
([DIFFERENCES.md](DIFFERENCES.md)):
`_ARGUMENTS`, `_RESULTS`, `_TABLES` and `_TABLE` as a client's job answer `SYS-0008` (D29);
`traceDir` holds `ifh.trc` only (D67); the screen reads the SGBD file, not `_JOBCOMMENTS` (D61,
D62); a request whose cable a refusal latched, in `ENDE` or in a job that then timed out, is
answered `frame_refused` (D69); a group with no cached variant is resolved at the car before the screen, under the job's
timeout, and stored; the gate's identity is fixed when the engine is built; and the VM-only
paths (queue wait, a client that has gone, the BMW-tool conflict check, a DLL that fails to
load) are not ported. [docs/api.md](../docs/api.md#differences-from-the-net-reference-engine),
"Differences from the .NET reference engine", has them for a client.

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
The installed `ediabasd` runs it for `job` and `jobs`
([the barrier](#what-keeps-the-installed-binary-from-the-cable)). Nothing under `src/interp/` or
`src/dev/` imports the cable layer: only `src/link/`, `src/testing/replay.zig` and
`src/service/device.zig` name libkline's session (and `health.zig` asks it for the cable's
state).

### Who may import the interpreter

A structure test in `src/structure_test.zig` holds who may import the interpreter, by reading the
source text: a file outside `src/interp/`, `src/dev/`, `src/testing/`, `root.zig` and that file names no `interp/` import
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
(`testing/link_cases.zig`, `testing/replay.zig`) may import the link files, those
two helpers and, of the interpreter, only `errors.zig`, `clock.zig`, `iface.zig`, `machine.zig`
and `props.zig`; the job service's files that name the interpreter and
the engine runner and its cable (`service/`) may import their own few interpreter files and
their test helpers; `front.zig` may import the service files and the engine runner and its
cable, and its tests `testing/scripted_runner.zig`; `stdio.zig`'s tests may import
`testing/scripted_runner.zig` and `testing/cable_rig.zig`. Every other rule holds for them. What a
text scan cannot see (a name built at comptime, a new name in `root.zig`, a module from
`build.zig`) is listed in
[m3-results.md, section 28](../docs/history/results/m3-results.md#28-what-this-does-not-cover),
with the tests that hold this, and the symbol check in `src/main.zig` reads what the compiler
kept.

### Who reaches it, and the trace that proves it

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
[below](#ediabasd-run-the-zig-runner).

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
A cancel from the cable is a cancelled job, never an IFH error, so a recording
event whose reason is `cancelled` replays here as a cancelled job, where the .NET binding takes
it as the first failure and a failed call (`KlineTransport.Check`): a recording made while a .NET
job was being cancelled pairs as a difference.

### Threads

Every member of the live interface is called from the job's
thread but one: `Live.cancel`, which the job service's engine runner
(`src/service/engine_runner.zig`) calls from the request's thread while a job runs. It cancels the
open session, so a send or a receive already waiting returns at once, and a session taken after
it is cancelled as it is taken. As the binding's `_handleLock` does, one lock in `obd.zig`
(`handle_lock`) is held by every step that takes, drops or frees the session and by both cancels,
and by none across a send or a receive.

### Openers

The link never opens a session: it is handed an `Opener`. The device's is
`src/service/device.zig`'s, in the installed binary; every other opener opens a libkline
recording (`src/testing/replay.zig`'s, and `src/testing/cable_rig.zig`'s over it). It is reached
from tests, from the dev runner (`ediabasd-run run --interface replay`, `follow --interface
replay`, `gate-screen`) and from the job service's engine runner and its cable
(`src/service/engine_runner.zig`, `cable.zig`), which the front builds on the cable it is given.
The compiler holds who can name libkline's device open: only `src/service/device.zig` is given it,
and only `main.zig`'s executable is given that file, as the modules `kline_device` and `device`
([the checks](#the-checks-that-hold-it)). The structure tests in `src/structure_test.zig` hold the
rest: only `src/link/`, `src/testing/replay.zig` and `src/service/device.zig` name libkline's
session or its recordings, and they name only a stated list of its names, with no reflection; the
replay open is named only in `src/testing/replay.zig`. Results:
[m3-results.md, part 5](../docs/history/results/m3-results.md#part-5-the-bmw-fast-link).

## What keeps the installed binary from the cable

The installed `ediabasd` runs jobs on the device. This section says what keeps it to one way of
opening it.

### The opener's checks

The installed binary's `main.zig` is the command line of `src/cli.zig` with the setup `.{ .cable = deviceCable }`: `deviceCable` makes a `latch.Latch` over the state
folder's `latch.json` and a `device.Device` with the gate's identity, `device.holders` and
`device.open_device`, and gives the front `Device.cable()`. `Device`'s opener
(`src/service/device.zig`) checks, in this order, and calls the device function only when each
passes: the latch (a held latch, or one that cannot be read, is `gate_refused`), the frame
gate's identity (not this engine's own: `gate_refused`), the port (`port`, else the one cable
libkline finds; none, or more than one, is `no_device`) and the holders (another process, or a
lookup that fails, is `locked`, which the front answers as `cable_in_use`). The front checks the
latch and the gate's identity too, before the service; the opener's checks are the
second lock, at the open. The dev build on a recording (`src/dev/replay_main.zig`, below) is
the same command line with another setup.

### The checks that hold it

These checks hold that:

- The compiler: libkline is given to the engine as `kline`, which has no port, no system calls and
  no device open; the open is alone in `kline_device`, given only to the module whose root is
  `src/service/device.zig`, and that module (`device`) only to the installed executable's. Its own
  tests are built without the open, `main.zig`'s without `device`. `zig build test` proves it
  (`refusedBuild` in `build.zig`): with the imports of each of the package's ten other modules it
  compiles a file that names every one of these, and requires the compiler to refuse each with the
  error expected. It holds modules, not files: a file that `device.zig` imported by path would have
  the open too (a test, below). It cannot see: code the compiler does not analyse, which is in no
  binary; and the port a `kline.Session` holds, as Zig has no private fields (a test, below).
- "build.zig calls only the known build methods, …" (`src/structure_test.zig`) holds `build.zig` to
  that: the open taken once, for the opener; the opener given once, to the executable; no module
  missing from the proofs, and the tests waiting for them.
- "libkline's device open is imported in device.zig only, the opener in main.zig only, and
  device.zig's module is that one file" (`src/structure_test.zig`) reads every `.zig` file under
  `src/`: `kline_device` is imported in `device.zig` and `device` in `main.zig`, nowhere else, and
  `device.zig` imports no file and uses only listed builtins. "libkline's two published modules hand
  on named items of its core, and no file of it whole" holds `kline/src/root.zig` and `device.zig` to
  a list of items.
- "no file of the engine names the field of libkline's session that holds the port"
  (`src/structure_test.zig`): the word `ungated_device` is in no file under `src/`, in code, a
  string or a comment. A test of libkline's (`kline/src/core.zig`) lists the session's fields and
  walks the types: no other field and no public function of a session reaches the port.
- "no installed file takes a field by its place or by a built name: …" (`src/structure_test.zig`)
  refuses, in the installed binary's files, what would take that field without the word: `std.meta`
  but four listed members, `@offsetOf`, and `@fieldParentPtr` with a name that is not one string
  literal; "front.zig, stdio.zig, …" (below) does it for `@field` and `@typeInfo`. The tests do not
  see a session's memory read through a pointer cast, a raw open through the operating system, a
  field taken by its place through a standard container (`std.MultiArrayList`), or an engine file
  that writes a session's own fields (`latched`, `concept`, `line`, `line_concept`). What still
  holds then, and that these are left to review:
  [docs/safety.md](../docs/safety.md#the-installed-engine).
- "a Device's device open is named in device.zig only, and there only declared, set in init and
  called" (`src/structure_test.zig`): `open_fn` is in no other file under `src/`, is never a value
  handed on, and is called once, as `self.open_fn(`.
- "src/service/device.zig names libkline's device open once, as open_device, and calls neither" and
  "Device.init is the only function in device.zig that takes an OpenDeviceFn, and it also takes a
  latch, a gate identity and a holder check" (`src/structure_test.zig`) read the one file that has
  the open: one line binds `kline_device.openDevice`, and the opener calls `self.open_fn` once,
  after `latch.current`, `gate.matches`, the port and `self.holders_fn`, each with its mutations.
  "nothing names libkline's C entry points that open" reads every source and `build.zig`, as an
  `extern fn` needs no module.
- "main.zig names nothing of link, interp, dev or testing" (`src/structure_test.zig`) reads `main.zig`:
  it imports no file, and no module but `std`, `ediabasd` (bound to that name, and that name to
  nothing else), `device` and `cli_options`; of the engine module it names only `cli`, `config`,
  `latch` and `health`, `cli` only to call `ediabasd.cli.run(` with the setup
  `.{ .cable = deviceCable }`, and of `device` only `Cable`, `Device`, `holders` and
  `open_device`, the last two only as `Device.init`'s last two arguments; it makes the device in
  the one way the test knows; it uses no builtin but `@import`, `@as` and `@intCast`; it names
  no `jobs`, `Options`, `opener`, `meta`, `Front`, `Setup`, `CableFn`, `dev_keys`,
  `origin_prefix` or a `Device`'s fields, and sets no front option, setup field or `Device`
  field by name. Its mutations, each with the reason it must be caught for, are in the test.
  It reads text: a spelling it does not know is the next test's.
- "cli.zig makes no cable and hands the front only the one its setup's function makes"
  (`src/structure_test.zig`) reads `cli.zig` outside its tests: it imports only the front's files and
  `service/cable.zig` (for the `Cable` type), uses no builtin but `@import`, `@errorName` and
  `@as` (so no `@This`, reflection or pointer cast), makes its one cable in one declaration
  from `setup.cable` and hands it to both `Front.init` calls as `.{ .cable = cable }`, declares
  `cable` as a field only inside `Setup`, and names `Front` (but as `*Front` and in
  `Front.init`), `cable_mod`, `options` and `setup.cable` nowhere else. Its mutations each give
  their reason. It holds which value reaches the front by the names it reads; it does
  not follow values, so it trusts that `cable` in the two calls is the one declaration's (Zig
  refuses a second declaration of that name in scope, and a parameter of that name is refused).
- "front.zig, stdio.zig, health.zig and cli.zig name nothing of dev, reach interp and link only
  through service, and name testing only inside their tests" (`src/structure_test.zig`) walks the files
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
  `device.Device.openFn` and libkline's `session.openDevice`, and every `.openFn` it holds must
  be the device's; it holds no recording open or loader, no port open of its own, no test
  helper, no dev tool and nothing of the dev build on a recording. Of its needles, those for
  the dev build, the recording opener and libkline's recording open and loader are shown to
  match a real symbol, each found in the dev build's own binary by its test (a test in
  `src/structure_test.zig` holds the two lists together). libkline's recording writer is no needle: the
  device open links it, for `recordDir`. It cannot see a raw OS open of a device
  node written by hand. In ReleaseSafe it sees what it sees in Debug for the device opener,
  libkline's device open and its recording needles, as the functions they name are `noinline`
  (libkline's C entry point is an `export`, which keeps its name); its needles for test helpers
  and dev tools by module name do not have that guarantee ([above](#build-modes-and-the-symbol-checks)).

### The dev build

The dev build itself is held by "dev/replay_main.zig and dev/replay_cable.zig name nothing
under service/ but cable.zig" (`src/structure_test.zig`, ten mutations): it imports nothing of libkline
by name, and of the engine module names only the command line, the config, the cable type and
the recording opener.

## The dev build on a recording (`ediabasd-replay`)

`zig build replay` runs every test and installs `zig-out/dev/ediabasd-replay`; the default
step never builds it, and `zig-out/bin` holds only `ediabasd`. It is the command line of
`src/cli.zig` with the config keys `replay` and `replayStrict` and a cable that replays a
recording (`src/dev/replay_cable.zig`), as `reference/harness/ediabasd-replay` is the .NET reference engine's: what
each key means, the stderr lines and what it refuses are in
[tools/README.md](../tools/README.md#the-replay-builds-ediabasd-replay). Its tests run the compiled
build on the fixtures and `policy/cases/golden/job-cases.json`'s recordings.

## `ediabasd-run`: the Zig runner

The Zig interpreter's developer runner (`src/dev/run_main.zig`), the Zig side of the parity
harness ([reference/harness/README.md](../reference/harness/README.md)): its commands are held to
the .NET harness's, most of them byte for byte. It opens no device. It is never installed by
`zig build`'s default step. The commands below run from the repo root, with the .NET 10 SDK as
[docs/development.md](../docs/development.md#prerequisites) gives it
(`export DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec; D=/opt/homebrew/opt/dotnet@10/bin/dotnet`).
The D numbers are [DIFFERENCES.md](DIFFERENCES.md)'s.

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
  $D run --project reference/harness/census -c Release -- listing-hashes ~/ediabas-ecu/Ecu --out ~/ediabas-ecu-listings-net.txt
  (cd ediabasd && zig build runner -Doptimize=ReleaseSafe)
  ediabasd/zig-out/dev/ediabasd-run listing-hashes ~/ediabas-ecu/Ecu --out ~/ediabas-ecu-listings-zig.txt
  cmp ~/ediabas-ecu-listings-net.txt ~/ediabas-ecu-listings-zig.txt
  ```

- `follow`: runs each job of a steps file (any `policy/cases/golden/trace-*.txt.gz`) on the Zig
  interpreter's job host (`ediabasd/src/interp/host.zig`, all 71 host opcodes) over the SGBDs of
  `--ecu DIR`, in the file's order, on a fresh `--interface` per run (`offline`, the default,
  `capture` or `replay`, as the trace was made), and holds every line the run loop writes (`>`, `<`
  and `SetError:`) and each job's end to the file's. Each run gets what `coverage run --trace` gives
  the .NET engine: EcuPath the folder's real path (also where `fopen` reads), `IfhTrace` 3, a fresh
  interface; the folder in a line is written `<ECU>` before it is compared, as `TraceSteps.cs`
  writes it. It prints a line per run, `results12: 23 steps` or
  `results11: the trace ends inside a job, after N steps` (its `TEST_CFG_FLAGS` closes the .NET
  trace), then `125 of 125 runs followed to their end, 58920 steps compared`. Steps are compared `>`
  lines. With `--jobs FILE`, the job list the trace was made from (`policy/cases/jobs/jobs.json`,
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
  refuses (D22), is held to this engine's lines by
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
  the follow with exit 1 when the run begins. A run whose trace ends inside a
  job ends at the first line past it, a run that mismatched at the line that differed, a run cut
  short by an error at the last line written:

  ```sh
  $D run --project reference/harness/coverage -- run --interface offline --trace /tmp/trc-net --out /tmp/a.jsonl
  ediabasd/zig-out/dev/ediabasd-run follow policy/cases/golden/trace-offline.txt.gz \
    --ecu third_party/ediabaslib/EdiabasLib/Test/Ecu --trace /tmp/trc-zig
  node tools/trace-diff.ts /tmp/trc-net/results12.trc /tmp/trc-zig/results12.trc   # same: 46 steps
  node tools/trace-diff.ts /tmp/trc-net/results11.trc /tmp/trc-zig/results11.trc   # differs at the Zig trace's last line, past TEST_CFG_FLAGS' cfgis
  ```

  `trace-diff` counts `>` and `<` lines, `follow` only `>` lines, so `results12`'s 23 steps are
  46 there. Each committed trace, with what it was made from:

  ```sh
  R=ediabasd/zig-out/dev/ediabasd-run; U=third_party/ediabaslib/EdiabasLib/Test/Ecu
  $R follow policy/cases/golden/trace-offline.txt.gz --ecu $U --jobs policy/cases/jobs/jobs.json            # 125 of 125, 58920
  $R follow policy/cases/golden/trace-tail-offline.txt.gz --ecu $U --jobs policy/cases/jobs/tail-jobs.json  # 2 of 2, 10991
  $R follow policy/cases/golden/trace-tail-capture.txt.gz --ecu $U --jobs policy/cases/jobs/tail-jobs.json --interface capture  # 2 of 2, 20390
  (cd ediabasd && zig build fixtures)
  $R follow policy/cases/golden/trace-fixtures.txt.gz --ecu ediabasd/zig-out/fixtures/Ecu --jobs policy/cases/jobs/fixture-jobs.json  # 4 of 4, 1827
  $R follow policy/cases/golden/trace-fixtures-capture.txt.gz --ecu ediabasd/zig-out/fixtures/Ecu --jobs policy/cases/jobs/fixture-jobs.json --interface capture  # 4 of 4, 1840
  $R follow policy/cases/golden/trace-tail-replay.txt.gz --ecu $U --jobs policy/cases/jobs/tail-jobs.json --interface replay  # 2 of 2, 30179
  $R follow policy/cases/golden/trace-fixtures-replay.txt.gz --ecu ediabasd/zig-out/fixtures/Ecu --jobs policy/cases/jobs/fixture-jobs-replay.json --interface replay  # 4 of 4, 1892
  ```

  The fixtures' counts are the file's but FILE_OUTSIDE's last three steps. `--interface replay`
  is the live interface (`ediabasd/src/link/live.zig`) over an empty libkline recording, made in
  `$TMPDIR` (else `/tmp`) and removed at the end, as the .NET traces were made.

- `run`: `coverage run` on the Zig engine. It runs a job list (default `policy/cases/jobs/jobs.json`)
  over the SGBDs of `--ecu DIR` (default upstream's test folder, where only its five test SGBDs
  may be named). Each run gets a fresh engine, one shared memory serves the whole process, and
  each job goes through `Engine.call`, the per-job sequence `follow --jobs` uses. It writes the
  same records as `coverage run`, byte for byte.
  - `--interface` is `offline` (the default), `capture` or `replay`: the live interface
    (`ediabasd/src/link/live.zig`) over a libkline recording, a fresh one per run, as `coverage
    run --interface replay` gives `KlineInterface`. With no recording named, every run replays an
    empty one: a connect opens it, and every send fails. A recording option or `--record` with no
    `--interface` implies `replay`. The default differs from `coverage run`'s, which is `replay`
    (D47): a plain `run --out FILE` runs offline.
  - `--replay FILE`, `--strict-replay FILE`, `--replay-dir DIR`, `--strict-replay-dir DIR` and
    `--record DIR` work as `coverage run`'s ([reference/harness/README.md](../reference/harness/README.md#coverage-run)): the same verdicts with the
    same texts (a strict replay never opened, mismatched, opened more than once, or with events
    left over, exit 3), the same per-run recording under `--replay-dir` and `--record`, moved to
    `DIR/R.jsonl`, the same refusal of a record folder that holds an earlier recording, and the
    same lenient-mismatch warning, with `--record` ending in `; the recording written lacks this
    send and every later send of the session (the other calls are written): do not replay it
    strictly`. A recording must be a regular file: a folder, a device or a pipe is refused before
    anything opens it (exit 1; D45). Under a replay folder run names must be ASCII (D47). At most one of the four recording options, and none of them nor `--record` with
    `offline` or `capture` (exit 2). `--record DIR` inside the Ecu folder is exit 2, a link to
    nothing exit 1, a file exit 2, each before anything is made.
  - Each run gets a fresh replay, a fresh live interface and a fresh engine, which share one
    clock; the interface's last reason is cleared before each job, as the .NET service does; the
    interface is closed after the run's `ENDE`, whichever way the run ends.
  - `--calls FILE` (capture only) writes the calls file.
  - `--trace DIR` writes each traced run's lines as `follow --trace` writes them (this engine's
    run-loop lines with the folder as `<ECU>`, not EdiabasLib's IFH trace). It skips the runs
    with `"trace": false`.
  - FILE is created, or truncated when it exists.
  - Usage errors, exit 2: `--out`, `--calls` and a trace file naming the same file, compared at
    their real paths; and any of them, or the trace folder, inside the Ecu folder (as `coverage run` refuses it), checked before anything is made.
  - A run whose config sets EcuPath to anything but DIR's real path, byte for byte, is refused
    before anything runs (D24). The other runs run, and the exit is 1.
  - Exit 0 when every job ran, whatever its result. Exit 1 on an I/O or job-list error, an
    output that is a folder or a link to nothing, a refused run, or a run with no recording. Exit
    3 when a replay or a recording was not as it must be (and no error). An error after the runs
    began leaves FILE holding the whole records of the jobs before it, and stderr says it is
    INCOMPLETE; so does a `--record` folder that cannot be made.
  - The summary line goes to stderr.

  The comparison with the .NET harness's golden files:

  ```sh
  R=ediabasd/zig-out/dev/ediabasd-run
  $R run --out /tmp/a-zig.jsonl                                    # corpus a, offline
  $D run --project reference/harness/coverage -- compare policy/cases/golden/coverage-offline.jsonl /tmp/a-zig.jsonl --exact --labels net,zig   # 217 of 217
  $R run --jobs policy/cases/jobs/tail-jobs.json --interface capture --out /tmp/t.jsonl --calls /tmp/t-calls.jsonl
  cmp policy/cases/golden/tail-capture-calls.jsonl /tmp/t-calls.jsonl
  $R run --jobs policy/cases/jobs/fixture-jobs.json --ecu ediabasd/zig-out/fixtures/Ecu --out /tmp/f.jsonl
  $D run --project reference/harness/coverage -- compare policy/cases/golden/fixtures-offline.jsonl /tmp/f.jsonl --exact --labels net,zig   # 50 of 51: FILE_OUTSIDE, D22
  $R run --out /tmp/a-replay.jsonl --interface replay              # corpus a on an empty replay
  $D run --project reference/harness/coverage -- compare policy/cases/golden/coverage-replay.jsonl /tmp/a-replay.jsonl --exact --labels net,zig   # 217 of 217
  ```

  Corpus e (the recordings of the milestone M2 car trips, one job and one recording per run;
  milestones: [docs/history/README.md](../docs/history/README.md)) is run with
  `--strict-replay-dir`:
  [tools/README.md](../tools/README.md#trip-recordings-as-a-corpus-m2-corpusts-corpus-e).

- `init-census DIR --out FILE`: `census concepts DIR --rows FILE` on the Zig engine. It writes the
  same rows, byte for byte, with the same refusals and the same temp-file-and-rename
  ([reference/harness/README.md](../reference/harness/README.md#census-concepts---rows-corpus-c)).
  A symbolic link named `.prg` gets an `error` row without being opened (D31). Exit 0 when every file has its row, 1 on an I/O error (FILE
  is not written, or, when the rows of the files before the failure could be written, stderr
  says FILE is INCOMPLETE and how many rows it holds), 2 on a usage error or an output inside
  DIR.
- `gate-screen --ecu DIR --rows FILE [--with-args SGBD:JOB]... SGBD...`: `gate-screen --rows` on
  the Zig engine (`ediabasd/src/dev/gate_screen.zig`), each probe on a fresh empty replay, live
  interface and engine, the first frame taken from the interface's `firstSent`. It writes the
  .NET tool's rows (format: [golden/README.md](../policy/cases/golden/README.md), `gate-rows.jsonl`), but for a
  row whose job set D-CAN (D41), and prints, totals only, the longest parameter block an
  `xsetpar` was handed and how many SGBDs ran `xsetpar` with IFH-0041 masked, and how many SGBDs'
  files `sgbd.zig` could not read (each screened as if every job took an argument, D46).
  A FILE inside DIR is exit 2. How to run both tools:
  [Gate screen](../reference/harness/README.md#gate-screen-gate-screen).

## How it differs from the .NET engine

The Zig engine answers as the .NET reference engine does, but for a numbered list of differences
made on purpose: bounds the reference lacks, refusals where it would read on, and fixes for
safety. Each has a D number (D1 to D79), a stable ID that is never reused. Code comments and other
docs cite them as `README D<n>` or `D<n>`. The list, each entry with its reason and its status, is
[DIFFERENCES.md](DIFFERENCES.md).
