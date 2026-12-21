# ediabasd: the `memset` account and the first fuzz runs

> Historical record: notes moved out of `ediabasd/README.md` on 2026-12-21: why the engine
> exports its own `memset` on macOS and Linux (Zig 0.16), the mutation test's first run with the
> plan's counts and its first hang, and the first fuzz searches (2026-12-07). Paths such as
> `src/...` are under `ediabasd/`. For the current state, see
> [ediabasd/README.md](../../../ediabasd/README.md#build-and-test) and its
> [Mutation and fuzzing](../../../ediabasd/README.md#mutation-and-fuzzing).

## `memset` on macOS and Linux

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

## The mutation test at the plan's counts

The plan's random counts (2,000 and 500) were lowered for its time budget (both survive tests
under 20 s in Debug). At the plan's counts the same 11 seeds make 36,018 inputs and the test
takes over a minute on the dev Mac; run once that way (2026-12-07), the engine had no finding.

## The first run's hang

Its first run hung for 94 minutes. The cause was the harness, not the engine: the user files ran
on `std.Io.failing`, whose folder listing (0.16's `noDirRead`) returns no entries without ending
the listing, so a job's first `fopen` (`ecu_folder.findFile`) asked again forever. Tests and the
dev runner's `follow` now use `src/testing/no_files.zig`, an Io whose listing ends empty; the
engine always runs on a real Io.

## The first searches

The first searches (2026-12-07, Zig 0.16.0, macOS arm64, ReleaseSafe, one target at a time) had
no finding. `fuzz sgbd.parse` ran about 14 minutes, about 276,000 runs: that broke the run's
own limits (publish plan task 9 allowed at most 5 minutes per target, and the house rule caps a
stress run at 5 minutes), because the wall-clock cap used did not stop the zig process, and it
was stopped by hand. `fuzz container.open` made about 250,000 runs in 95 s and `fuzz every job`
about 64,000 in 106 s (builds included), reaching 28% of the instrumented code. A later check of
the run rates, each under 2 minutes, added 106,000, 107,000 and 33,000 runs, also with no
finding. These were short runs only; the release's longer run is task 13's.
