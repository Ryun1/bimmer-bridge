# Zig Interpreter: Jobs and the Outside (P2, units I6 to I8) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The Zig interpreter runs whole jobs: it stores results, reads config and tables, opens files, calls an interface, and orchestrates a job the way EdiabasLib does (open, `INITIALISIERUNG`, the job, `ENDE`, groups, set 0). The dev runner writes the same record for each of corpus a's 217 jobs as the .NET engine does on the offline interface.

**Architecture:** The 71 opcodes plan 2 left behind its `Host` seam are ported 1:1 into five `ops_*.zig` files over small state modules (results, config properties, tables, files, clock, the interface table). A `JobHost` owns that state for one job and dispatches the 71; an `Engine` above it is `EdiabasNet`'s job-level state (the open SGBD, the group map, `_requestInit`, the config properties). The interface is a table of functions with two implementations here, offline and capture, each a mirror of its C# class; plan 4 adds the live one. The proof has three layers: the step follower on the real host (every `>` and `<` line of the reference traces), the same follower driven by the engine (every `job` and `end` line too), and `ediabasd-run run`, whose records are compared with the golden files by `coverage compare --exact`. The installed `ediabasd` still runs no job: `job` and `jobs` answer `no_interpreter` until plan 5.

**Tech Stack:** Zig 0.16 (`ediabasd/`), C# on .NET 10 for the reference side (`dev/coverage`, `dev/census` and their tests), TypeScript on Node 24 (`dev/trace-diff.ts`, unchanged).

**Spec:** [docs/superpowers/specs/2026-12-04-native-engine-remaining-roadmap.md](../specs/2026-12-04-native-engine-remaining-roadmap.md), phase P2, units I6 to I8 and its "Pass" line, with "Amendments from plan 2" and "Follow-ups for plan 3". What exists is described in [docs/native/m3-results.md, part 3](../../native/m3-results.md#part-3-the-interpreter-core) and [ediabasd/README.md](../../../ediabasd/README.md).

## What this plan changes in the roadmap's P2

Found while reading the code, upstream and the golden files. Task 15 records these in the roadmap's amendments.

- **No interface opcode has a step-level reference today.** Corpus a's trace executes 26 of the 71 host opcodes. The only job that runs the `x…` opcodes, cmd_test2's `TEST_IFACE_FLAGS`, comes after `TEST_CFG_FLAGS` in `results11`, which closes the trace. The fixtures trace adds 7 file opcodes. That leaves 38 with no reference: the 23 interface opcodes, `date time ticks wait etag ergsysi`, and the 9 plugin opcodes. This plan adds a reference for each (tasks 1 and 2).
- **The capture interface becomes a second reference interface for jobs**, beside offline. On offline, `Connected` is false, so 10 of the 23 interface opcodes raise `IFH-0056` before they reach the interface, and `TEST_IFACE_FLAGS` ends in `SYS-0000` (the offline interface's own exception). Capture connects in memory and records what it is given, so it is the "scripted fake" I8 asks for. `coverage run` gains `--interface capture` and `--calls FILE` (H1 named capture; it was never built into `coverage run`).
- **`results11` after `TEST_CFG_FLAGS` gets its reference from a separate job list**, `dev/coverage/tail-jobs.json`: its last 21 jobs run on a fresh engine, traced, on offline and on capture. The registers differ from where `results11` leaves them, which does not matter: both engines start the same. `results11`'s own tail stays held at the result level by `coverage-offline.jsonl`.
- **The group map's file-name-as-family quirk (`EdiabasNet.cs:5368`: it stores the name the group was asked for by, not the family `IDENTIFIKATION` gave) is not visible in corpus a.** `results12` resolves `cmd_ident` twice in a row and takes the same-name short cut (`:5328`). The tail job list has a run that resolves the group, another SGBD, then the group again.
- **The clock opcodes cannot have a golden trace**: a golden file holds no clock value. `date`'s arithmetic is held by vectors in `numeric-cases.json` (H4's "week of year"), the three opcodes by Zig tests on a fixed clock, and a fixture run that is recorded with its values marked volatile and left out of the trace file (a new job-list key, `trace`).
- **Orchestration is proven by the steps file's `job` and `end` lines.** The follower gains a second mode in which the engine, given the job list, decides which jobs run (`init`, `own`, `exit`, `ident`) and the 424 job lines of corpus a are compared with what it did.
- **Corpus c needs result sets the census does not write.** `census concepts` writes parameters and calls only. It gains `--rows FILE`, a row format both engines can write (no .NET exception text), with each file's result sets.
- **Three virtual jobs are ported** (`_JOBS`, `_JOBCOMMENTS`, `_VERSIONINFO`: all corpus a calls). The other four (`_ARGUMENTS`, `_RESULTS`, `_TABLES`, `_TABLE`) answer `SYS-0008`, job not found: a documented difference (decision D).
- **Two caps EdiabasLib does not have are proposed**: result sets per job and result bytes per job (task 3). A job that stores results in a loop is otherwise unbounded memory. They need Ryan's word, as D13 to D15 did.
- **One shared memory per process**, as upstream keeps it, in the runner and in the follower (a follow-up from plan 2).
- **The roadmap's follow-up that the string register cap "must be decided" is stale**: it was decided the same day (D13, 1 MiB). Task 15 strikes it.

## Global Constraints

- Nothing in this plan talks to a car or opens a device. No task runs `ediabasd job` or `jobs`, the `kline` CLI against a device, or any `bimmer-bridge` MCP tool. Never `ssh ediabas-vm`. `~/m2` is not read.
- The installed `ediabasd` does not change behaviour: `ediabasd/src/front.zig`, `main.zig`, `sgbd.zig`, `describe.zig`, `screen.zig` and `policy.zig` are not modified, and `job` and `jobs` answer `no_interpreter` (`front.zig:186`; its test at `front.zig:500` stays). The interpreter is reached only from tests and the dev runner, which `zig build`'s default step never installs. No file under `ediabasd/src/interp/` or `ediabasd/src/dev/` imports `kline`. The roadmap's anti-goals hold: no commit at which the Zig engine can open a real device, and no replay switch in the installed binary. This plan has no replay at all.
- `third_party/ediabaslib` stays unmodified at its pinned commit (`5e9efc532`). Private members are reached by reflection, as `dev/coverage` and `dev/census` already do.
- No BMW file enters the repo (`dev/check-no-bmw-files.sh` before every commit). Golden files hold only output of upstream's five test SGBDs or of SGBDs this repo's builder writes. Task 13 reads the owner's `~/ediabas-ecu` and writes only outside the repo; no name, text or count per file from it enters the repo, only totals.
- The port is 1:1 from EdiabasLib, quirks included. Every handler's doc comment names its upstream function and line (`EdOperations.cs:2537`). Where upstream's behaviour looks wrong, copy it and add a test named for the quirk. The 16 opcodes upstream leaves unimplemented stay unimplemented. Line numbers in this plan are for `EdiabasLib/EdiabasLib/EdiabasNet.cs` (`Net:`), `EdOperations.cs` (`Ops:`) at the pinned commit.
- Wrapping arithmetic is written explicitly (`+%`, `-%`, `*%`, masked shifts). No `unreachable`, `@intCast` that can fail, or unchecked slice on anything derived from an SGBD file's bytes, a job argument, a register, a user file or a config value: a bad value is an `OpError`, never a crash.
- Bounds upstream lacks are added only where their absence is a crash or unbounded memory in Zig. Each is listed in `ediabasd/README.md` as a difference with the next free number.
- Zig conventions of `ediabasd/` (see `src/policy.zig`): typed JSON through wrappers that require a string token where a string is meant; `io: std.Io` passed from the caller; stderr through the streaming writer. Time and sleep go through `interp/clock.zig`, never a direct call.
- The C# result is the reference for every golden file. A golden file is never edited by hand; it is written by its .NET test under `BIMMER_WRITE_FIXTURES=1` and compared by the same test otherwise. Golden files hold no path, clock value or process id.
- A pinned count in a test is changed only together with a written reason. If a count this plan gives does not come out, find out why before touching the pin, and report it. Where this plan says "measured in task N", the builder measures it on the .NET side first, pins it in the .NET test, and uses the same number in the Zig test.
- Zig is `/opt/homebrew/bin/zig` (0.16). .NET is `DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec` with `/opt/homebrew/opt/dotnet@10/bin/dotnet` (called `$D` below).
- Branch `native/zig-5-interp-jobs` off `main`, in a worktree (other sessions switch branches in the main checkout); one pull request. Commit messages follow the repo's style: a component, a colon, a plain sentence. Commit after each task; never `git add -A` (name the files).
- Suite commands, used by every task's last step (a task that touches only Zig may skip the `mac-mcp` line):

```sh
(cd kline && zig build test --summary all)
(cd gate && zig build test --summary all)
(cd ediabasd && zig build test -Drequire_test_ecu=true --summary all)
export DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec; D=/opt/homebrew/opt/dotnet@10/bin/dotnet
$D test engine/EdiabasLib.Native.Tests && $D test engine/ediabasd-net.Tests && $D test vm-agent/EdiabasAgent.Tests && $D test dev/coverage.Tests && $D test dev/census.Tests
(cd mac-mcp && npx vitest run && npm run test:dev)
dev/check-no-bmw-files.sh
```

- Regenerating golden files (tasks 1 and 2), in this order: `(cd ediabasd && zig build fixtures -Dfixtures_untested=true)`, then `BIMMER_WRITE_FIXTURES=1 $D test dev/coverage.Tests`, then the suite. `dev/golden/README.md` has the full recipe.

## Review Focus

Inputs the roadmap implies but does not spell out, most likely first. Each has its test in the task named.

1. **A table that lies about itself**: a table offset past the end of the file, a column or row count that runs past it, a cell with no terminator, a cell longer than 1,024 bytes, a table count of -1. The job ends as `failed` with a message; no read outside the file. Task 5, `test "tables: a header, a row or a cell that runs past the file is a failure, never a read outside it"`.
2. **`fopen` paths that leave the Ecu folder**: `..` segments, an absolute path, a symlink inside the folder that points out of it, a path that names the folder itself; then a sixth open file, a handle never opened, a handle closed twice, a read at the end of the file. Task 7, `test "fopen: every path that resolves outside the Ecu folder is BIP-0006, and nothing is opened"`.
3. **A job that stores results without end**: `enewset` or `ergs` in a loop. The job fails at the cap; memory does not grow past it. And the quiet edges: the same name twice in one set (the later value in the earlier position), names that differ only in case, `enewset` on an empty set, `SystemResults` 0. Task 3, `test "results: the set cap and the byte cap end the job as failed"`.
4. **`INITIALISIERUNG` and `ENDE` that misbehave**: no `DONE`, `DONE` 0, `DONE` as text, an error raised inside it, `ENDE` raising while the SGBD closes (it becomes `SYS-0018`), a job asking for a re-init through `ergsysi`, a group whose `IDENTIFIKATION` gives no `VARIANTE` or names a file that is missing or is itself a group. Tasks 10 and 11, `test "init: DONE missing, 0 or not a number closes the SGBD and raises SYS-0010"` and `test "resolve: IDENTIFIKATION without VARIANTE, or naming a missing file, fails as upstream does"`.
5. **Parameter blocks at their edges**: `xsetpar` with an empty block, one byte, a width byte that is not `00`, `01` or `FF`, a length that is not a multiple of the width (upstream hands the interface an empty array); `xawlen` with an odd length (upstream throws). Task 8, `test "xsetpar: the element width comes from byte 1; a block that does not divide is an empty array"`.

---

## File structure

```
dev/coverage/Program.cs                    --interface capture, --calls                       (task 1)
dev/coverage/TraceSteps.cs                 the file an exit job closes                        (task 1)
dev/coverage/CoverageModel.cs              the job-list key "trace"                           (task 2)
dev/coverage/tail-jobs.json                results11's last 21 jobs; the group resolved twice (task 1)
dev/coverage/fixture-jobs.json             runs fix_host, fix_iface, fix_clock                (task 2)
dev/coverage.Tests/GoldenTests.cs, TraceGoldenTests.cs, NumericCasesTests.cs   the new golden files (tasks 1, 2)
dev/golden/tail-offline.jsonl, tail-capture.jsonl, tail-capture-calls.jsonl,
           trace-tail-offline.txt.gz, trace-tail-capture.txt.gz                 new (task 1)
dev/golden/fixtures-capture.jsonl, fixtures-capture-calls.jsonl,
           trace-fixtures-capture.txt.gz                                        new (task 2)
dev/golden/fixtures-offline.jsonl, trace-fixtures.txt.gz, trace-offline.txt.gz,
           numeric-cases.json                                                   regenerated (tasks 1, 2)
dev/census/ConceptCensus.cs, Program.cs    census concepts --rows                             (task 13)
dev/golden/init-rows.jsonl                 upstream's folder through both init censuses       (task 13)
ediabasd/src/testing/fixtures.zig          fix_host.prg, fix_iface.prg, fix_clock.prg         (task 2)
ediabasd/src/interp/results.zig            result values, sets, set 0, the results request    (task 3)
ediabasd/src/interp/ops_results.zig        12 result opcodes, 3 progress opcodes              (task 3)
ediabasd/src/interp/props.zig              the config properties (EdiabasNet's, not ediabasd's config.zig) (task 4)
ediabasd/src/interp/tables.zig             tables as EdiabasLib reads them at run time        (task 5)
ediabasd/src/interp/ops_tables.zig         8 table opcodes                                    (task 5)
ediabasd/src/interp/clock.zig              local time, sleep, a fixed clock for tests         (task 6)
ediabasd/src/interp/ops_env.zig            config 3 (task 4); clock 3, waits 2, plugin 9      (task 6)
ediabasd/src/interp/files.zig              user files, read-only, under the Ecu folder        (task 7)
ediabasd/src/interp/ops_files.zig          8 file opcodes                                     (task 7)
ediabasd/src/interp/iface.zig              the interface table                                (task 8)
ediabasd/src/interp/iface_offline.zig      OfflineInterface.cs in Zig                         (task 8)
ediabasd/src/interp/iface_capture.zig      CaptureInterface.cs in Zig                         (task 8)
ediabasd/src/interp/ops_iface.zig          23 interface opcodes                               (task 8)
ediabasd/src/interp/host.zig               JobHost: one job's state, the 71 dispatched        (task 9)
ediabasd/src/interp/engine.zig             open, init, job, exit, groups, set 0               (tasks 10, 11)
ediabasd/src/interp/vjobs.zig              _JOBS, _JOBCOMMENTS, _VERSIONINFO                  (task 11)
ediabasd/src/interp/run.zig                Options.cancel; the host entries' comments          (tasks 9, 10)
ediabasd/src/interp/container.zig          the folder listed once per open                    (task 10)
ediabasd/src/testing/trace_follow.zig      the real host; <ECU>; followJobs                   (tasks 9, 11)
ediabasd/src/dev/run_jobs.zig              `run`: a job list to records                       (task 12)
ediabasd/src/dev/init_census.zig           `init-census`: corpus c's rows                     (task 13)
ediabasd/src/dev/run_main.zig              the two commands' flags and usage                  (tasks 12, 13)
ediabasd/src/root.zig                      the new modules; the structure tests               (tasks 3 to 12)
ediabasd/README.md, dev/README.md, dev/golden/README.md, docs/native/m3-results.md,
docs/superpowers/specs/2026-12-04-native-engine-remaining-roadmap.md            (task 15)
```

## The 71 opcodes, by file

Counted from `ediabasd/src/interp/run.zig`'s table (every entry with `.kind = .host`) and from the golden traces. "In corpus a" is how often the opcode's `>` line occurs in `dev/golden/trace-offline.txt.gz`.

| File | Opcodes | In corpus a | Reference for the rest |
|---|---|---|---|
| `ops_results.zig` (15) | `ergb ergw ergd ergi ergr ergs ergy ergc ergl enewset ergsysi etag`; `iupdate irange iincpos` | `ergs` 746, `ergi` 357, `ergl` 337, `enewset` 288, `ergc` 210, `ergy` 89, `ergr` 77, `ergb` 17, `ergd` 13, `ergw` 10, `iupdate` 5, `iincpos` 5, `irange` 1 | `ergsysi`: tail (`TEST_ERGSYI_FLAGS`); `etag`: `fix_host` |
| `ops_tables.zig` (8) | `tabset tabseek tabget tabline tabseeku tabsetex tabcols tabrows` | `tabget` 14, `tabrows` 7, `tabcols` 7, `tabset` 5, `tabseek` 5, `tabsetex` 4, `tabseeku` 3, `tabline` 2 | tail (`TEST_BASE1_TABLE1` and the three like it) |
| `ops_env.zig` (17) | `cfgig cfgsg cfgis`; `date time ticks`; `wait waitex`; `plink plinkv ppush ppop ppushflt ppopflt ppushy ppopy pjtsr` | `waitex` 30, `cfgsg` 6, `cfgig` 4, `cfgis` 1 | `wait` and the 9 plugin opcodes: `fix_host`; `date time ticks`: vectors, a fixed clock, `fix_clock` |
| `ops_files.zig` (8) | `fopen fclose fread freadln fseek fseekln ftell ftellln` | `fopen` 1 (fails: a Windows path) | `fix_files` (all 8) |
| `ops_iface.zig` (23) | `xconnect xhangup xsetpar xawlen xsend xsendf xrequf xstopf xkeyb xstate xboot xreset xtype xvers xreps xbatt xgetport xignit xloopt xprog xraw xsetport xsireset` | none | tail (`TEST_IFACE_FLAGS`) and `fix_iface`, each on offline and on capture |

Pins this plan starts from, all read from the golden files: corpus a is 217 jobs in 125 runs, 97 ending ok and 120 with an error; its trace holds 58,920 steps and 424 job lines (128 `init`, 176 `own`, 119 `exit`, 1 `ident`), 307 ending ok and 116 with an error, and 20 `SetError:` lines; `results11` has 52 jobs, `TEST_CFG_FLAGS` the 31st. The fixtures trace holds 1,335 steps in 2 runs and `fixtures-offline.jsonl` 16 records, both before task 2 adds to them. `results10`'s 30 `waitex` are 100 ms each.

---

### Task 1: The reference for what corpus a's trace does not hold

**Files:**
- Modify: `dev/coverage/Program.cs`, `dev/coverage/TraceSteps.cs`, `dev/coverage.Tests/RunTests.cs`, `dev/coverage.Tests/GoldenTests.cs`, `dev/coverage.Tests/TraceGoldenTests.cs`
- Create: `dev/coverage/tail-jobs.json`, `dev/golden/tail-offline.jsonl`, `tail-capture.jsonl`, `tail-capture-calls.jsonl`, `trace-tail-offline.txt.gz`, `trace-tail-capture.txt.gz`
- Regenerate: `dev/golden/trace-offline.txt.gz` (only if step 3 changes the exit lines)

**Interfaces:**
- Consumes: `EdiabasLib.Native.CaptureInterface` (`Calls`, `ParameterSets`), `EdiabasFactory.Create(ecuPath, iface, noInitForVJobs)`, `TraceSteps.FromTrace(runName, traceText, ecuPath)`, `Golden.CheckGz`.
- Produces:

```
coverage run --out FILE [--jobs FILE] [--ecu DIR] [--interface replay|offline|capture]
             [--replay FILE | --strict-replay FILE] [--record DIR] [--trace DIR] [--calls FILE]
```

`--calls FILE` is allowed only with `--interface capture`. One JSON line per job, in job order:

```json
{"run":"results11_tail","index":1,"job":"TEST_IFACE_FLAGS","calls":["InterfaceConnect","CommParameter"],"parameterSets":[[271,115200,1200,20,10,2,5000]]}
```

`calls` and `parameterSets` are what the capture interface recorded since the previous job ended (the names `CaptureInterface.cs` writes; the example's values are illustrative). The record format of `--out` does not change.

`dev/coverage/tail-jobs.json` (keys as `jobs.json`):

```json
{ "comment": "…", "runs": [
  { "run": "results11_tail", "sgbd": "cmd_test2", "jobs": [ "TEST_ERROR_FLAGS", "TEST_IFACE_FLAGS", "TEST_SHMID", "…the rest of results11's jobs 32 to 52, in its order and spelling…" ] },
  { "run": "group_twice", "sgbd": "cmd_ident", "jobs": [ "TEST_SHMID", "TEST_SHMID####cmd_test2", "TEST_SHMID####cmd_ident" ] } ] }
```

- [ ] **Step 1: Write the failing .NET tests** in `dev/coverage.Tests/RunTests.cs` and `GoldenTests.cs`:

```csharp
[Fact] public void Run_on_the_capture_interface_connects_and_never_transmits()      // TEST_IFACE_FLAGS: its record's error is not IFH-0056
[Fact] public void Calls_file_has_one_line_per_job_with_what_the_job_asked_of_the_interface()
[Fact] public void Calls_without_the_capture_interface_is_a_usage_error()            // exit 2
[Fact] public void Capture_with_a_replay_option_is_a_usage_error()                   // exit 2
[Fact] public void Tail_job_list_is_results11_after_TEST_CFG_FLAGS()                 // jobs 32..52 of jobs.json's results11, same strings: 21 jobs
[Fact] public void Tail_offline_is_what_the_engine_gives()                           // Golden.Check("tail-offline.jsonl")
[Fact] public void Tail_capture_and_its_calls_are_what_the_engine_gives()
[Fact] public void Group_twice_shows_the_file_name_as_the_family()                   // record 1's FAMILIE is "family_cmd_test1"; record 3's is the name the group was asked for by, "cmd_ident" (Net:5368 stores fileName). The golden file decides the text
```

- [ ] **Step 2: Run them; expect the eight to fail** (`$D test dev/coverage.Tests`): unknown option, missing files.
- [ ] **Step 3: `TraceSteps.cs`: the file an exit job closes.** Read `ExecuteExitJob` (`Net:5507`) and `CloseSgbdFs` (`Net:3960`) and what the trace holds at that point. If the trace names the file being closed, write that name in the `exit` job line and regenerate `trace-offline.txt.gz`; the test `An_exit_on_a_change_of_sgbd_runs_inside_the_next_job` then asserts the closed file's name. If the trace does not hold it, leave the line as it is, and say so in the task's commit message and in task 15's write-up. Either way the 58,920 steps and 424 job lines do not change.
- [ ] **Step 4: Implement** `--interface capture` (a `CaptureInterface` per run, `noInitForVJobs` as the other interfaces have it) and `--calls`.
- [ ] **Step 5: Write the trace tests** in `TraceGoldenTests.cs`: `Trace_tail_offline_is_what_the_engine_gives`, `Trace_tail_capture_is_what_the_engine_gives`, and one pin test per file, `The_tail_offline_trace_holds_N_steps_in_2_runs` and `The_tail_capture_trace_holds_N_steps_in_2_runs`. Write the golden files (`BIMMER_WRITE_FIXTURES=1 $D test dev/coverage.Tests`), read the counts off them (steps, job lines by kind, ends ok and error, `SetError:` lines), and put them in the pin tests' names and bodies.
- [ ] **Step 6: Read the two new traces once by eye.** Confirm that `TEST_IFACE_FLAGS` on capture executes every one of the 23 `x…` opcodes or note which it does not (task 2's `fix_iface` must run those), and that no line holds a path other than `<ECU>`, a clock value or a pid.
- [ ] **Step 7: Suite and commit.**

```sh
git add dev/coverage/Program.cs dev/coverage/TraceSteps.cs dev/coverage/tail-jobs.json dev/coverage.Tests dev/golden/tail-offline.jsonl dev/golden/tail-capture.jsonl dev/golden/tail-capture-calls.jsonl dev/golden/trace-tail-offline.txt.gz dev/golden/trace-tail-capture.txt.gz dev/golden/trace-offline.txt.gz
git commit -m "coverage: a capture interface for job runs, and a traced reference for results11's tail"
```

### Task 2: Fixtures for the host opcodes no corpus job runs

**Files:**
- Modify: `ediabasd/src/testing/fixtures.zig`, `dev/coverage/fixture-jobs.json`, `dev/coverage/CoverageModel.cs`, `ediabasd/src/testing/coverage_model.zig`, `dev/coverage.Tests/GoldenTests.cs`, `TraceGoldenTests.cs`, `NumericCasesTests.cs`, `CoverageModelTests.cs`
- Create: `dev/golden/fixtures-capture.jsonl`, `fixtures-capture-calls.jsonl`, `trace-fixtures-capture.txt.gz`
- Regenerate: `dev/golden/fixtures-offline.jsonl`, `trace-fixtures.txt.gz`, `numeric-cases.json`

**Interfaces:**
- Consumes: `best_asm.Asm`, `sgbd_builder` (as `fixFiles` and `fixCore` use them), task 1's `--interface capture` and `--calls`.
- Produces:

```zig
pub fn fixHost(arena: std.mem.Allocator) []u8;   // fix_host.prg
pub fn fixIface(arena: std.mem.Allocator) []u8;  // fix_iface.prg
pub fn fixClock(arena: std.mem.Allocator) []u8;  // fix_clock.prg
```

Job-list key `"trace": false` on a run (default true): the run is executed and recorded, and left out of a steps file. `coverage_model.CoverageRun` gains `trace: bool`. `numeric-cases.json` gains a section `date`: `{ "date": "2007-12-31", "bytes": "1F0C073501" }` per case, the five bytes `OpDate` (`Ops:436`) builds for that date, computed by the .NET test with the same expressions.

Jobs, each storing what it read as results so the records show it:

| SGBD | Job | Runs |
|---|---|---|
| `fix_host` | `HOST_ETAG` (run with and without a results request) | `etag` jumping and not jumping (`Ops:990`) |
| | `HOST_PLUGIN` | the 9 plugin opcodes: registers dirtied first, so `ppop`'s 0 and cleared overflow, `ppopflt`'s 0.0 and `ppopy`'s empty array show |
| | `HOST_WAIT` | `wait` 0 and `waitex` 0 |
| | `HOST_CFG` | `cfgsg` and `cfgig` of every default the constructor sets (`Net:3216` on) but `TracePath` (a path), of `Interface`, `IfhVersion` and `BipEcuFile`, of `Simulation` (hidden from an SGBD, `Net:3530`), of a missing name; `cfgis` of a new name and of `CompatMode` |
| | `HOST_SYSRES` | `ergsysi` with a plain name (a system result in set 0) |
| | `HOST_RESULTS` | one name twice, two names differing in case, an empty set between two `enewset` |
| `fix_iface` | `IFACE_CONNECT`, `IFACE_PARAMS`, `IFACE_READS`, `IFACE_TELEGRAMS`, `IFACE_PORTS` | the 23 interface opcodes under a trap mask that lets the job go on, so each opcode's error or answer becomes a result: `xsetpar` blocks of each width and each edge of Review Focus 5, `xawlen` even and odd |
| `fix_clock` | `CLOCK_READ` | `date`, `time`, `ticks`; its results are in the run's `volatile` list and the run has `"trace": false` |

- [ ] **Step 1: Write the failing tests.** Zig, in `fixtures.zig`:

```zig
test "fix_host.prg, fix_iface.prg and fix_clock.prg read back: their jobs, each ending in eoj" {}
test "the fixtures between them name every host opcode corpus a's trace lacks" {
    // decode every job of the five fixture files; the set of host mnemonics must include
    // the 45 listed here (the 23 x… opcodes, the 7 file opcodes besides fopen, date time ticks
    // wait etag ergsysi, the 9 plugin opcodes)
}
test "the job list refuses a trace key that is not a boolean" {}
```

.NET: `A_run_with_trace_false_is_recorded_and_left_out_of_the_steps` (`CoverageModelTests`), `Date_cases_are_what_OpDate_computes` (`NumericCasesTests`; cases include 2007-12-31, 2008-12-29, 2010-01-03, 2021-01-03, 2024-12-30, a 29 February, a Sunday), `Fixtures_capture_and_its_calls_are_what_the_engine_gives`, `Trace_fixtures_capture_is_what_the_engine_gives`.

- [ ] **Step 2: Run; expect failures** (unknown functions, unknown key, missing files).
- [ ] **Step 3: Write the three fixture SGBDs and the job-list runs.** Each job follows `fixtures.zig`'s existing shape (`fn name(arena) []const u8`, registered with `.job(NAME, "JOBCOMMENT:…\n", code)`), each file has an `INITIALISIERUNG` that sets `DONE` 1.
- [ ] **Step 4: Regenerate** (the order in Global Constraints). `fixtures-offline.jsonl` and `trace-fixtures.txt.gz` grow; the capture files are new. Update the two pin tests that count them (`The_fixtures_trace_holds_1335_steps_in_2_runs` gets its new numbers and name; the README's "16 records") with the counts read off the files.
- [ ] **Step 5: Check the reference by eye.** In `trace-fixtures-capture.txt.gz` every one of the 23 interface opcodes has a `>` line; in `trace-fixtures.txt.gz` the 9 plugin opcodes, `wait`, `etag` and `ergsysi` do; `fix_clock` is in neither trace and its record's values read `<volatile>`. `numeric-cases.json`'s 2007-12-31 case has week byte `35` (53: .NET's `GetWeekOfYear` is not ISO 8601 there). If it reads otherwise, the golden file is right and this plan's expectation is wrong: say so in the write-up.
- [ ] **Step 6: Suite and commit** (`git add` the files listed above by name). Message: `fixtures: jobs for the interface, plugin, clock and result opcodes no coverage job runs`.

### Task 3: Results, set 0 and progress

**Files:**
- Create: `ediabasd/src/interp/results.zig`, `ediabasd/src/interp/ops_results.zig`
- Modify: `ediabasd/src/root.zig`, `ediabasd/README.md` (the caps)

**Interfaces:**
- Consumes: `numbers.ResultType`, `numbers.Result`, `numbers.formatResult`, `machine.Machine`, `machine.OpError`, `operand.Instruction`, `run.Handler`.
- Produces:

```zig
// results.zig
pub const Entry = struct { name: []const u8, type: numbers.ResultType, value: numbers.Result };
pub const Set = struct {
    entries: []const Entry,                                    // in the order first stored
    pub fn get(self: *const Set, name: []const u8) ?*const Entry;   // by upper-cased name
};
pub const SystemInfo = struct { variant: []const u8, group: []const u8, family: []const u8, object: []const u8, job: []const u8, system_results: bool };
pub const max_sets = 65_536;          // proposed; EdiabasLib has no cap
pub const max_bytes = 64 << 20;       // proposed: names and values of one job
pub const Store = struct {
    pub fn init(arena: std.mem.Allocator) Store;
    pub fn beginJob(self: *Store) void;                              // Net:5750: both dicts, the sets, the job status
    pub fn setRequests(self: *Store, text: []const u8) error{OutOfMemory}!void;   // ResultsRequests, Net:2769
    pub fn requested(self: *const Store, name: []const u8) bool;     // for etag
    pub fn put(self: *Store, e: Entry) error{ OutOfMemory, TooLarge }!void;      // SetResultData, Net:4578
    pub fn putSystem(self: *Store, e: Entry) error{ OutOfMemory, TooLarge }!void;
    pub fn newSet(self: *Store) error{ OutOfMemory, TooLarge }!void;             // OpEnewset, Ops:542
    pub fn finish(self: *Store, info: SystemInfo) error{OutOfMemory}![]const Set; // set 0 first, CreateSystemResultDict, Net:4616
};
// Store has one public field, `job_status: []const u8 = ""` (_resultJobStatus): set 0's JOBSTATUS.
pub const Progress = struct { text: []const u8 = "", pos: i64 = -1, range: i64 = -1 };

// ops_results.zig: one Handler-shaped function per opcode, taking the JobHost's parts
pub const Ctx = struct { store: *results.Store, progress: *results.Progress, request_init: *bool };
pub fn exec(ctx: Ctx, m: *Machine, op: *const run.Opcode, ins: *const Instruction) OpError!void;
pub const mnemonics = [_][]const u8{ "ergb", "ergw", "ergd", "ergi", "ergr", "ergs", "ergy", "ergc", "ergl", "enewset", "ergsysi", "etag", "iupdate", "irange", "iincpos" };
```

Every `ops_*.zig` of this plan has the same two public names, `exec` and `mnemonics`; `exec` returns `error.NotPorted` for a mnemonic that is not its own.

- [ ] **Step 1: Write the failing tests** in the two files:

```zig
test "put: a name is kept as written, found by its upper case; a second put replaces the value in the first one's place" {}   // Net:4578
test "newSet: closes the open set; an empty open set adds nothing" {}                                                        // Ops:542, read which
test "finish: set 0 is VARIANTE, GRUPPE, FAMILIE, OBJECT, JOBNAME, SAETZE, then JOBSTATUS and the four -1 values when SystemResults is not 0" {}
test "finish: SAETZE counts the sets after set 0; OBJECT is the base file's name for a job that lives there" {}              // Net:4619
test "finish: a system result is appended to set 0 unless set 0 already has its name" {}                                     // Net:4664
test "results: the set cap and the byte cap end the job as failed" {}                                                        // Review Focus 3
test "erg*: each type stores the cast upstream makes" {}        // ergb ergw ergd ergi ergc ergl ergr ergs ergy: Ops:551 to :591, one case each with a value that the cast changes
test "ergsysi: !INITIALISIERUNG with a value that is not 0 asks for a new init; any other name is a system result of type I" {}  // Ops:597
test "etag: with a results request that lacks the name, jumps; with none, or with the name, does not" {}                    // Ops:990
test "iincpos: from -1 the position is the increment; it stops at the range" {}                                              // Ops:1352
test "irange resets the position to -1; iupdate keeps the text" {}                                                           // Ops:1377, :1389
```

- [ ] **Step 2: Run; expect compile failures.**
- [ ] **Step 3: Implement.** Where the results request filters what is stored or returned, follow every use of `_resultsRequestDict` in `EdiabasNet.cs` and `EdOperations.cs`; do not filter anywhere upstream does not.
- [ ] **Step 4: Run; expect the eleven to pass.** Add the two caps to `ediabasd/README.md`'s differences as proposed, marked "to be confirmed by Ryan".
- [ ] **Step 5: Suite and commit.** `git add ediabasd/src/interp/results.zig ediabasd/src/interp/ops_results.zig ediabasd/src/root.zig ediabasd/README.md`; message `interp: results, set 0 and the progress opcodes`.

### Task 4: Config properties

**Files:**
- Create: `ediabasd/src/interp/props.zig`, `ediabasd/src/interp/ops_env.zig`
- Modify: `ediabasd/src/root.zig`

**Interfaces:**
- Consumes: `numbers.stringToValue`, `Machine.compat_mode`.
- Produces:

```zig
// props.zig
pub const Source = enum { api, operation };                 // CallSource
pub const SetError = error{ OutOfMemory, JobRunning };
pub const Props = struct {
    pub fn init(arena: std.mem.Allocator, ecu_path: []const u8) error{OutOfMemory}!Props;   // the constructor's defaults, Net:3216
    pub fn get(self: *const Props, name: []const u8, source: Source) ?[]const u8;            // Net:3503, :3530
    pub fn set(self: *Props, name: []const u8, value: ?[]const u8, job_running: bool) SetError!void;   // Net:3552
    pub fn compatMode(self: *const Props) i32;
    pub fn systemResults(self: *const Props) bool;
    pub fn retryComm(self: *const Props) bool;               // for plan 4
};

// ops_env.zig (this task: the first three)
pub const Ctx = struct { props: *props.Props, clock: clock.Clock };   // clock arrives in task 6
pub fn exec(ctx: Ctx, m: *Machine, op: *const run.Opcode, ins: *const Instruction) OpError!void;
pub const mnemonics = [_][]const u8{ "cfgig", "cfgsg", "cfgis", "date", "time", "ticks", "wait", "waitex", "plink", "plinkv", "ppush", "ppop", "ppushflt", "ppopflt", "ppushy", "ppopy", "pjtsr" };
```

- [ ] **Step 1: Write the failing tests:**

```zig
test "defaults: every name the constructor sets, with its value" {}      // the list at Net:3216; EcuPath is the caller's; TracePath is left out (no trace file here)
test "get: a name is found in any case; Simulation is hidden from an SGBD, not from the caller" {}   // Net:3530
test "set: an empty value removes a name that exists; a missing name is added even with no value" {}  // Net:3552
test "set: EcuPath, Simulation and SimulationPath during a job are refused as upstream refuses them" {}
test "cfgsg: a missing name leaves the register as it was" {}             // the trace: cfgsg S4: "-", #"Dummy" stays "-"
test "cfgig: a missing name leaves the register; a value is read with StringToValue" {}   // I8 $AAAA stays for "Dummy", 0 for BipDebugLevel
test "cfgis writes the value as {0} of the number" {}                     // Ops:384
test "cfgis CompatMode changes Machine.compat_mode for the instructions that follow" {}
```

- [ ] **Step 2: Run; expect compile failures.**
- [ ] **Step 3: Implement.** The trace properties (`TracePath`, `IfhTrace`, `IfhTraceName`, `AppendTrace`) are stored and read like any other; nothing here opens a trace file. `ops_env.exec` returns `error.NotPorted` for the 14 mnemonics of task 6 until then.
- [ ] **Step 4: Run; expect the eight to pass. Suite and commit.** `git add ediabasd/src/interp/props.zig ediabasd/src/interp/ops_env.zig ediabasd/src/root.zig`; message `interp: the config properties and their three opcodes`.

### Task 5: Run-time tables

**Files:**
- Create: `ediabasd/src/interp/tables.zig`, `ediabasd/src/interp/ops_tables.zig`
- Modify: `ediabasd/src/root.zig`

**Interfaces:**
- Consumes: `container.Unit` (`data`, `byte(at)`), `container.Program`, `sgbd_builder` (tables in a built file), `errors.bip_0010`, `errors.sys_0002`.
- Produces:

```zig
// tables.zig
pub const Error = error{ OutOfMemory, Corrupt };
pub const cell_size = 1024;                                   // _tableItemBuffer, Net:2525
pub const Seek = struct { found: bool, row: i32 };            // row -1: a bad table or column
pub const Tables = struct {
    pub fn read(arena: std.mem.Allocator, unit: *const container.Unit) Error!Tables;   // ReadAllTables, Net:4992
    pub fn count(self: *const Tables) u32;
    pub fn index(self: *const Tables, name: []const u8) ?u32;              // GetTableIndex, Net:5115: the caller applies the miss rule
    pub fn columns(self: *Tables, t: u32) Error!i32;                       // Net:5135
    pub fn rows(self: *Tables, t: u32) Error!i32;                          // Net:5146
    pub fn line(self: *Tables, t: u32, row: u32) Error!Seek;               // Net:5157
    pub fn seekText(self: *Tables, t: u32, column: []const u8, value: []const u8) Error!Seek;   // Net:5175
    pub fn seekValue(self: *Tables, t: u32, column: []const u8, value: u32) Error!Seek;         // Net:5226
    pub fn entry(self: *Tables, t: u32, column: []const u8, row: i32) Error!?[]const u8;        // Net:5289
};
/// The table file and row a job has selected (ediabas._tableIndex, _tableRowIndex, _tableFs).
pub const Selection = struct { unit: ?u16 = null, table: i32 = -1, row: i32 = -1 };

// ops_tables.zig
pub const Ctx = struct { program: *const container.Program, job: *const container.Job, loader: container.Loader, cache: *Cache, selection: *tables.Selection };
pub const Cache = struct { /* Tables per unit, read on first use; tabsetex's other files */ };
pub fn exec(ctx: Ctx, m: *Machine, op: *const run.Opcode, ins: *const Instruction) OpError!void;
pub const mnemonics = [_][]const u8{ "tabset", "tabseek", "tabget", "tabline", "tabseeku", "tabsetex", "tabcols", "tabrows" };
```

- [ ] **Step 1: Write the failing tests:**

```zig
test "read: the table list at 0x84; an offset of -1 is no tables; names are found in any case" {}
test "index is lazy: a table never selected is never walked" {}
test "row 0 is the column names, upper-cased; a cell is cut at 1,024 bytes as the item buffer cuts it" {}   // read IndexTable, Net:5065, for what "cut" is
test "seekText: the first matching row wins; a miss selects the last row and is not found" {}
test "seekValue compares numbers: 0x10 finds a cell that reads 16" {}                    // Net:5226
test "line: a row at or past the row count selects the last row and is not found" {}     // Net:5157
test "tabset: a miss raises BIP-0010 and then selects the last table" {}                 // Ops:2537, the order matters under a trap mask
test "tabset: the same table again keeps the selected row; another table resets it" {}
test "tabset in a base-file job looks in the base file's tables first" {}                // Ops:2537
test "tabsetex opens name.prg, then name.grp; a missing file is SYS-0002" {}             // Ops:2570
test "tabget: a negative row with a valid column is an empty string and no error" {}     // Ops:2442
test "tabrows is the row count plus one, as upstream answers" {}                         // Ops:2485
test "tables: a header, a row or a cell that runs past the file is a failure, never a read outside it" {}   // Review Focus 1
```

- [ ] **Step 2: Run; expect compile failures.**
- [ ] **Step 3: Implement.** Flags: each handler updates them exactly as its upstream function does (read each of `Ops:2428` to `:2570`). `Error.Corrupt` becomes `m.fail("…")`.
- [ ] **Step 4: Run; expect the thirteen to pass. Suite and commit.** `git add ediabasd/src/interp/tables.zig ediabasd/src/interp/ops_tables.zig ediabasd/src/root.zig`; message `interp: run-time tables and the eight table opcodes`.

### Task 6: Clock, waits and the plugin opcodes

**Files:**
- Create: `ediabasd/src/interp/clock.zig`
- Modify: `ediabasd/src/interp/ops_env.zig`, `ediabasd/src/root.zig`

**Interfaces:**
- Consumes: `dev/golden/numeric-cases.json`'s `date` section (task 2), `std.Io`.
- Produces:

```zig
// clock.zig
/// DateTime.Now: local wall time. ticks_ms is DateTime.Now.Ticks / 10000 (milliseconds since 0001-01-01, local).
pub const Local = struct { year: u16, month: u8, day: u8, hour: u8, minute: u8, second: u8, ticks_ms: u64 };
pub const Clock = struct {
    ctx: *anyopaque,
    nowFn: *const fn (ctx: *anyopaque) Local,
    sleepFn: *const fn (ctx: *anyopaque, ms: u64) void,
    monotonicMsFn: *const fn (ctx: *anyopaque) u64,
    pub fn now(self: Clock) Local;
    pub fn sleep(self: Clock, ms: u64) void;
    pub fn monotonicMs(self: Clock) u64;
};
pub const System = struct { io: std.Io, pub fn clock(self: *System) Clock; };
/// For tests: a set time, sleeps recorded and added to the monotonic clock, nothing waited.
pub const Fixed = struct { local: Local, mono_ms: u64 = 0, slept: std.ArrayList(u64), pub fn clock(self: *Fixed) Clock; };
pub fn dateBytes(year: u16, month: u8, day: u8) [5]u8;      // OpDate, Ops:436
pub fn weekOfYear(year: u16, month: u8, day: u8) u8;        // Calendar.GetWeekOfYear(FirstFourDayWeek, Monday)
pub fn dayOfWeek(year: u16, month: u8, day: u8) u8;         // 1 Monday to 7 Sunday
```

- [ ] **Step 1: Write the failing tests:**

```zig
test "dateBytes: every case of numeric-cases.json's date section" {}
test "weekOfYear: 2007-12-31 is the week .NET's GetWeekOfYear gives, not ISO 8601's week 1" {}   // the golden case decides the number
test "date stores day, month, year mod 100, week, weekday (Sunday 7) as five bytes" {}          // Fixed clock
test "time stores hour, minute, second as three bytes" {}                                       // Ops:2667
test "ticks is the local millisecond count truncated to 32 bits" {}                             // Ops:2656; a Fixed ticks_ms above 2^32
test "wait sleeps its seconds as milliseconds; waitex its milliseconds" {}                      // Ops:3267, :3273; Fixed.slept is {2000, 100}
test "plink, plinkv, ppush, ppushflt, ppushy and pjtsr change nothing" {}                       // Ops:1880 to :1892, :1998 to :2010
test "ppop stores 0, clears overflow and updates the flags; ppopflt stores 0.0 and clears overflow; ppopy stores an empty array" {}   // Ops:1969, :1980, :1990
```

- [ ] **Step 2: Run; expect compile failures.**
- [ ] **Step 3: Implement.** `System` reads the wall clock and sleeps through `std.Io`; the local offset comes from the C library (`localtime_r`), since `DateTime.Now` is local time. No handler calls `std.Io` itself.
- [ ] **Step 4: Run; expect the eight to pass. Suite and commit.** `git add ediabasd/src/interp/clock.zig ediabasd/src/interp/ops_env.zig ediabasd/src/root.zig`; message `interp: the clock seam, the waits and the plugin opcodes as upstream leaves them`.

### Task 7: The file opcodes, under decision C

**Files:**
- Create: `ediabasd/src/interp/files.zig`, `ediabasd/src/interp/ops_files.zig`
- Modify: `ediabasd/src/root.zig`, `ediabasd/README.md`

**Interfaces:**
- Consumes: `std.Io.Dir`, `sgbd.max_file_bytes` (32 MiB), `errors.bip_0006`.
- Produces:

```zig
// files.zig
pub const max_files = 5;                                        // MaxFiles, Net:43
pub const OpenError = error{ NotFound, Outside, NoHandle, TooLarge, OutOfMemory };
pub const Files = struct {
    /// ecu_path is the folder as the SGBD sees it in EcuPath; a path a job gives must start with it.
    pub fn init(arena: std.mem.Allocator, io: std.Io, ecu_dir: std.Io.Dir, ecu_path: []const u8) Files;
    pub fn open(self: *Files, path: []const u8) OpenError!u8;                 // StoreUserFile, Net:4027; read-only
    pub fn close(self: *Files, handle: i64) bool;                              // CloseUserFile, Net:4113
    pub fn closeAll(self: *Files) void;                                        // Net:4128
    pub fn readByte(self: *Files, handle: i64) ?(?u8);                         // null: no such handle; inner null: end of file
    pub fn readLine(self: *Files, handle: i64, max: usize) ?(?[]const u8);     // ReadFileLine, Net:4049
    pub fn lineLength(self: *Files, handle: i64) ?(?u32);                      // ReadFileLineLength, Net:4081
    pub fn seek(self: *Files, handle: i64, pos: u32) bool;
    pub fn seekLine(self: *Files, handle: i64, line: u32) bool;
    pub fn tell(self: *const Files, handle: i64) ?u32;
    pub fn tellLine(self: *Files, handle: i64) ?u32;
};

// ops_files.zig
pub const Ctx = struct { files: *files.Files };
pub fn exec(ctx: Ctx, m: *Machine, op: *const run.Opcode, ins: *const Instruction) OpError!void;
pub const mnemonics = [_][]const u8{ "fopen", "fclose", "fread", "freadln", "fseek", "fseekln", "ftell", "ftellln" };
```

A file is read whole at `open` (at most `sgbd.max_file_bytes`) and held in memory: the position and line arithmetic of `Net:4049` to `:4128` then needs no further I/O.

- [ ] **Step 1: Write the failing tests:**

```zig
test "fopen: a file beside the SGBD opens; the register gets its handle and the flags are updated as for one byte" {}   // Ops:1016
test "fopen: a missing file is BIP-0006 and the handle register is left as upstream leaves it" {}
test "fopen: every path that resolves outside the Ecu folder is BIP-0006, and nothing is opened" {}   // Review Focus 2: ../, absolute, a symlink out, the folder itself
test "fopen: the sixth open file fails as upstream's full handle table does" {}                      // Net:4027
test "fopen: a file larger than 32 MiB is refused" {}                                                // a bound upstream lacks
test "fclose: an unknown handle, and a handle closed twice, answer as upstream" {}                   // Ops:1006
test "freadln, fread: the end of the file; a line longer than the string register" {}                // Ops:1051, :1091
test "fseek, fseekln, ftell, ftellln on fixture.txt give FILE_READ's golden results" {}              // the values of fixtures-offline.jsonl's FILE_READ record
test "a job's open files are closed when the next job starts" {}                                     // CloseAllUserFiles in ExecuteJobPrivate
```

- [ ] **Step 2: Run; expect compile failures.**
- [ ] **Step 3: Implement.** Confinement: the path a job gives must start with `ecu_path`; the remainder is opened relative to `ecu_dir`, any `..` segment or separator trick is `Outside`, and after opening, the file's real path is checked to be under the folder's real path (the symlink case). Both `\` and `/` separate, as upstream's `test_file1.txt` path shows in the trace (`<ECU>\test_file1.txt`).
- [ ] **Step 4: Run; expect the nine to pass.** Add the confinement, the read-only open and the size cap to `ediabasd/README.md`'s differences (decision C); name `FILE_OUTSIDE` as the one fixture record that differs from the .NET engine's.
- [ ] **Step 5: Suite and commit.** `git add ediabasd/src/interp/files.zig ediabasd/src/interp/ops_files.zig ediabasd/src/root.zig ediabasd/README.md`; message `interp: the file opcodes, read-only and inside the Ecu folder`.

### Task 8: The interface table, offline and capture, and the 23 interface opcodes

**Files:**
- Create: `ediabasd/src/interp/iface.zig`, `iface_offline.zig`, `iface_capture.zig`, `ops_iface.zig`
- Modify: `ediabasd/src/root.zig`

**Interfaces:**
- Consumes: `Machine.setError`, `Machine.fail`, `errors.ifh_0056`; `engine/EdiabasLib.Native/OfflineInterface.cs` and `CaptureInterface.cs` as the two things to mirror.
- Produces (**this block is the seam plan 4 implements; it is repeated there word for word**):

```zig
// ediabasd/src/interp/iface.zig
const Machine = @import("machine.zig").Machine;
const OpError = @import("machine.zig").OpError;

/// EdInterfaceBase as the 23 interface opcodes and the job loop use it. A function that takes
/// the machine may set an EDIABAS error on it (Machine.setError, as upstream's
/// EdiabasProtected.SetError) or fail the job (Machine.fail, as an exception does). A slice a
/// function returns stays valid until the next call on the same interface.
pub const Interface = struct {
    ctx: *anyopaque,
    vtable: *const VTable,
};

pub const VTable = struct {
    // identity
    interface_type: *const fn (ctx: *anyopaque) []const u8,       // InterfaceType
    interface_name: *const fn (ctx: *anyopaque) []const u8,       // InterfaceName, config "Interface"
    interface_ver_name: *const fn (ctx: *anyopaque) []const u8,   // InterfaceVerName, config "IfhVersion"
    interface_version: *const fn (ctx: *anyopaque) u32,           // InterfaceVersion
    // connection
    connected: *const fn (ctx: *anyopaque) bool,                                  // Connected
    connect: *const fn (ctx: *anyopaque, m: *Machine) OpError!bool,               // InterfaceConnect
    disconnect: *const fn (ctx: *anyopaque, m: *Machine) OpError!bool,            // InterfaceDisconnect
    reset: *const fn (ctx: *anyopaque, m: *Machine) OpError!bool,                 // InterfaceReset
    boot: *const fn (ctx: *anyopaque, m: *Machine) OpError!bool,                  // InterfaceBoot
    transmit_cancel: *const fn (ctx: *anyopaque, cancel: bool) bool,              // TransmitCancel
    // communication settings
    set_comm_parameter: *const fn (ctx: *anyopaque, m: *Machine, params: []const u32) OpError!void,   // CommParameter = …
    set_comm_repeats: *const fn (ctx: *anyopaque, repeats: u32) void,                                 // CommRepeats = …
    set_comm_answer_len: *const fn (ctx: *anyopaque, lens: []const i16) void,                         // CommAnswerLen = …
    // telegrams: null is upstream's false
    transmit_data: *const fn (ctx: *anyopaque, m: *Machine, request: []const u8) OpError!?[]const u8,       // TransmitData
    transmit_frequent: *const fn (ctx: *anyopaque, m: *Machine, request: []const u8) OpError!bool,          // TransmitFrequent
    receive_frequent: *const fn (ctx: *anyopaque, m: *Machine) OpError!?[]const u8,                         // ReceiveFrequent
    stop_frequent: *const fn (ctx: *anyopaque, m: *Machine) OpError!bool,                                   // StopFrequent
    raw_data: *const fn (ctx: *anyopaque, m: *Machine, request: []const u8) OpError!?[]const u8,            // RawData
    // readings: null is upstream's null array, or Int64.MinValue for a voltage
    key_bytes: *const fn (ctx: *anyopaque, m: *Machine) OpError!?[]const u8,      // KeyBytes
    state: *const fn (ctx: *anyopaque, m: *Machine) OpError!?[]const u8,          // State
    battery_voltage: *const fn (ctx: *anyopaque, m: *Machine) OpError!?i64,       // BatteryVoltage
    ignition_voltage: *const fn (ctx: *anyopaque, m: *Machine) OpError!?i64,      // IgnitionVoltage
    loop_test: *const fn (ctx: *anyopaque, m: *Machine) OpError!u32,              // LoopTest
    // ports and voltages
    get_port: *const fn (ctx: *anyopaque, m: *Machine, index: u32) OpError!i64,                 // GetPort
    set_port: *const fn (ctx: *anyopaque, m: *Machine, index: u32, value: u32) OpError!bool,    // SetPort
    set_program_voltage: *const fn (ctx: *anyopaque, m: *Machine, value: u32) OpError!bool,     // SetProgramVoltage
    switch_si_relais: *const fn (ctx: *anyopaque, m: *Machine, time: u32) OpError!bool,         // SwitchSiRelais
};

// iface_offline.zig
pub const Offline = struct { pub fn interface(self: *Offline) iface.Interface; };

// iface_capture.zig
pub const Capture = struct {
    calls: std.ArrayList([]const u8),              // CaptureInterface.Calls
    parameter_sets: std.ArrayList([]const u32),    // ParameterSets
    pub fn init(arena: std.mem.Allocator) Capture;
    pub fn interface(self: *Capture) iface.Interface;
    pub fn lastCommParameter(self: *const Capture) ?[]const u32;
};

// ops_iface.zig
pub const Ctx = struct { interface: iface.Interface };
pub fn exec(ctx: Ctx, m: *Machine, op: *const run.Opcode, ins: *const Instruction) OpError!void;
pub fn commParams(arena: std.mem.Allocator, block: []const u8) error{OutOfMemory}![]const u32;   // OpXsetpar's parsing, Ops:3099
pub const mnemonics = [_][]const u8{ "xconnect", "xhangup", "xsetpar", "xawlen", "xsend", "xsendf", "xrequf", "xstopf", "xkeyb", "xstate", "xboot", "xreset", "xtype", "xvers", "xreps", "xbatt", "xgetport", "xignit", "xloopt", "xprog", "xraw", "xsetport", "xsireset" };
```

The table has 27 entries: one per `EdInterfaceBase` member the opcodes or `EdiabasNet` call. An interface is never null here, so upstream's `interfaceClass == null` branches are not ported; each handler's comment says so.

Which opcodes check `Connected` first and raise `IFH-0056` without calling the interface (`Ops:2783` to `:3266`): `xawlen xraw xreps xrequf xsend xsendf xsetpar xstopf xtype xvers` (10). The other 13 call the interface whatever its state: `xbatt xboot xconnect xgetport xhangup xignit xkeyb xloopt xprog xreset xsetport xsireset xstate`.

- [ ] **Step 1: Write the failing tests:**

```zig
test "the ten opcodes that need a connection raise IFH-0056 on an interface that is not connected, and call nothing" {}   // a counting interface
test "xsetpar: the element width comes from byte 1; a block that does not divide is an empty array" {}   // Review Focus 5: 00 two bytes, 01 four, FF one; empty, one byte, width 02, 7 bytes of width 2
test "xawlen: little-endian 16-bit pairs; an odd length fails the job as upstream's exception does" {}  // Ops:2783
test "xsend: the answer is stored only when the interface gives one; a refusal leaves the register" {}  // Ops:3058
test "xbatt, xignit: a null voltage leaves the register; a value is stored" {}                          // Ops:2812, :2892
test "xgetport masks the port index to 8 bits; xsetport takes the index from byte 0 of its array, 0 for an empty one" {}   // Ops:2860, :3156
test "xconnect and xhangup ignore what the interface answers" {}                                         // Ops:2848, :2880
test "xtype stores the interface type as a string; xvers its version as a value" {}                     // Ops:3230, :3248
test "offline: never connected; connect answers false; every member that would need the cable fails the job with OfflineInterface.cs's message" {}
test "offline: its type, name, version name and version are OfflineInterface.cs's" {}                    // "OFFLINE", "OFFLINE", "offline interface (no IFH)", 0
test "capture: connects in memory, records each call by CaptureInterface.cs's name, and stops where it stops" {}   // the eleven Stop members; StopFrequent true; KeyBytes and State empty; both voltages 12000
test "capture: its type, name, version name and version are CaptureInterface.cs's" {}                    // "CAPTURE", "CAPTURE", "census capture interface (no IFH)", 0
```

- [ ] **Step 2: Run; expect compile failures.**
- [ ] **Step 3: Implement.** The two mirrors are read member by member against the C# files; a member the C# class inherits unchanged from `EdInterfaceBase` is read there (`EdInterfaceBase.cs:159` `InterfaceConnect`, `:680` `CommAnswerLen`).
- [ ] **Step 4: Run; expect the twelve to pass. Suite and commit.** `git add ediabasd/src/interp/iface.zig ediabasd/src/interp/iface_offline.zig ediabasd/src/interp/iface_capture.zig ediabasd/src/interp/ops_iface.zig ediabasd/src/root.zig`; message `interp: the interface table, its offline and capture implementations, and the 23 interface opcodes`.

### Task 9: JobHost, and the follower on the real host

**Files:**
- Create: `ediabasd/src/interp/host.zig`
- Modify: `ediabasd/src/interp/run.zig` (comments and the host-entry test), `ediabasd/src/testing/trace_follow.zig`, `ediabasd/src/testing/fixtures.zig` (its follow tests), `ediabasd/src/dev/run_main.zig` (`follow` passes the Ecu folder), `ediabasd/src/root.zig`

**Interfaces:**
- Consumes: tasks 3 to 8; `run.Host`, `run.runJob`, `trace_follow.follow*`, `Machine.beginJob`.
- Produces:

```zig
// host.zig
pub const Options = struct {
    program: *const container.Program,
    loader: container.Loader,
    props: *props.Props,
    files: *files.Files,
    clock: clock.Clock,
    interface: iface.Interface,
};
/// What one job reaches outside the machine. Lives as long as the SGBD is open.
pub const JobHost = struct {
    store: results.Store,
    progress: results.Progress,
    selection: tables.Selection,
    request_init: bool,
    pub fn init(arena: std.mem.Allocator, options: Options) JobHost;
    pub fn host(self: *JobHost) run.Host;
    /// What ExecuteJobPrivate clears before a job (Net:5750): results, progress, the table selection, open files; sets BipEcuFile.
    pub fn beginJob(self: *JobHost, job: *const container.Job) error{OutOfMemory}!void;
    /// After the job: removes BipEcuFile.
    pub fn endJob(self: *JobHost) void;
};

// trace_follow.zig
pub const Setup = struct { ecu_path: []const u8, interface: enum { offline, capture } = .offline, files_dir: ?std.Io.Dir = null, io: ?std.Io = null };
pub fn follow(arena: Allocator, loader: container.Loader, steps_gz: []const u8, setup: Setup) !Followed;   // and followTo, followText, followTextTo
```

`quiet_host` and its test are removed. `Followed.opcodes` now counts every opcode that ran, core or host; `stopped_at` stays for a steps file whose trace stops inside a job.

- [ ] **Step 1: Write the failing tests:**

```zig
// host.zig
test "the JobHost handles exactly the 71 host opcodes of run.zig's table, each in one ops file" {
    // every .host entry's mnemonic is in exactly one ops_*.mnemonics; 15 + 8 + 17 + 8 + 23 = 71
}
test "beginJob clears results, progress, the table selection and open files, and sets BipEcuFile; endJob removes it" {}
// trace_follow.zig
test "follow: the Ecu folder in a line the Zig engine writes is <ECU>, as text and as a string register's bytes" {}   // TraceSteps.EcuForms
test "follow: a line with <ECU> in the steps file is compared with the engine's line after the same substitution" {}  // replaces "a line with <ECU> is a mismatch, never skipped"
test "corpus a: 125 runs followed to their end, 58,920 steps, no mismatch" {}        // replaces the 122 / 43,040 test
test "corpus a runs 118 opcodes under comparison" {}                                 // expectOpcodes: 92 core (plan 2's 75 and the 17 that only ran after a table opcode) and the 26 host of this plan's table
test "the tail on offline and on capture: every run to its end, the steps task 1 pinned, no mismatch" {}
// fixtures.zig
test "the fixtures on offline and on capture: every run to its end, the steps task 2 pinned, no mismatch" {}   // replaces "fix_files stops at its first cfgsg"
test "every one of the 168 implemented opcodes ran under comparison, but date, time and ticks" {}             // corpus a, tail and fixtures together; replaces the 97 test
```

- [ ] **Step 2: Run; expect failures**: no `JobHost`, and the pins at 122 and 43,040.
- [ ] **Step 3: Implement.** The follower builds, per run, what `coverage run --trace` builds: one `Props` with `IfhTrace` 3 and `IfhTraceName` `<run>.trc` set (the reference's `cfgig "IfhTrace"` reads 3), one `JobHost` per SGBD the run opens, the run's `config` from the job list applied when a job list is given, and one `SharedMemory` for the whole steps file. Waits use a `clock.Fixed`. The `<ECU>` substitution is made on each line the engine wrote before it is compared. `TEST_CFG_FLAGS`'s `cfgis "IfhTrace"` ends `results11`'s reference there, as before: that run counts as followed to the end of its trace.
- [ ] **Step 4: Work the mismatches.** Each first mismatch is a line number in a steps file and two texts; `ediabasd-run follow --trace DIR` with `node dev/trace-diff.ts` shows the registers around it. Fix the port, never the golden file. A mismatch that is a real difference between the engines (decision C's `FILE_OUTSIDE` is the only one expected) is handled by name in the test, with its reason.
- [ ] **Step 5: Run; expect the nine to pass.** Update `run.zig`'s comment "Every `.host` entry is plan 3's" to say where each is handled.
- [ ] **Step 6: Suite and commit.** `git add ediabasd/src/interp/host.zig ediabasd/src/interp/run.zig ediabasd/src/testing/trace_follow.zig ediabasd/src/testing/fixtures.zig ediabasd/src/dev/run_main.zig ediabasd/src/root.zig`; message `interp: the job host; corpus a followed for all 125 runs and 58,920 steps`.

### Task 10: The engine: open, INITIALISIERUNG, the job, ENDE

**Files:**
- Create: `ediabasd/src/interp/engine.zig`
- Modify: `ediabasd/src/interp/run.zig` (`Options.cancel`, `Outcome.cancelled`), `ediabasd/src/interp/container.zig` (folder listing), `ediabasd/src/root.zig`

**Interfaces:**
- Consumes: `container.open`, `container.Program.job`, `JobHost`, `run.runJob`, `errors.sys_0008`, `sys_0010`, `sys_0018`, `bip_0009`.
- Produces:

```zig
// run.zig
pub const Options = struct { host: ?Host = null, trace: ?*std.Io.Writer = null, max_steps: ?u64 = null, cancel: ?*const std.atomic.Value(bool) = null };
// Outcome gains `cancelled`: the flag was set; checked before each instruction (Net:5825).

// engine.zig
pub const Args = union(enum) { text: []const u8, binary: []const u8 };
pub const Failure = union(enum) { raised: errors.Code, failed: []const u8, cancelled };
pub const JobResult = union(enum) { ok: []const results.Set, failure: Failure };
/// Each job the engine runs, in order: the job line and end line of a steps file.
pub const JobSink = struct {
    ctx: *anyopaque,
    beginFn: *const fn (ctx: *anyopaque, file: []const u8, job: []const u8, kind: machine.JobKind, args: []const u8) anyerror!?*std.Io.Writer,
    endFn: *const fn (ctx: *anyopaque, outcome: run.Outcome) anyerror!void,
};
pub const Options = struct {
    loader: container.Loader,
    ecu_path: []const u8,
    files_io: std.Io,
    files_dir: std.Io.Dir,
    interface: iface.Interface,
    clock: clock.Clock,
    shared: *machine.SharedMemory,
    no_init_for_vjobs: bool = false,
    sink: ?JobSink = null,
    cancel: ?*const std.atomic.Value(bool) = null,
    max_steps: ?u64 = null,
};
pub const Engine = struct {
    pub fn init(arena: std.mem.Allocator, options: Options) error{OutOfMemory}!Engine;
    pub fn props(self: *Engine) *props.Props;
    pub fn setArgs(self: *Engine, args: Args) void;               // ArgString / ArgBinary
    pub fn setStdArgs(self: *Engine, args: Args) void;            // ArgStringStd / ArgBinaryStd
    pub fn setResultsRequest(self: *Engine, text: []const u8) error{OutOfMemory}!void;
    pub fn resolveSgbd(self: *Engine, name: []const u8) error{ OutOfMemory, WriteFailed }!?Failure;   // ResolveSgbdFile, Net:5321 (task 11 adds groups)
    pub fn executeJob(self: *Engine, name: []const u8) error{ OutOfMemory, WriteFailed }!JobResult;    // ExecuteJob, Net:5716
    pub fn close(self: *Engine) error{ OutOfMemory, WriteFailed }!void;                                // CloseSgbdFs, Net:3960: runs ENDE
    pub fn errorLast(self: *const Engine) errors.Code;
};
```

- [ ] **Step 1: Write the failing tests** (SGBDs from `sgbd_builder` and `best_asm`, as `trace_follow.zig`'s tests build them):

```zig
test "the first job of an SGBD runs INITIALISIERUNG first; the second does not" {}                    // _requestInit, Net:3926
test "init: DONE missing, 0 or not a number closes the SGBD and raises SYS-0010" {}                   // Review Focus 4; Net:5463
test "init: an error raised inside INITIALISIERUNG ends the job with it, and the next job runs init again" {}
test "a job that asks for !INITIALISIERUNG through ergsysi gets init before the next job" {}          // Ops:597, Net:5750
test "close runs ENDE only if the file has one and init was done; an error inside ENDE is SYS-0018" {} // Net:5507, Machine.raise for kind exit
test "resolving another SGBD closes the first: its ENDE runs inside the next job" {}                  // the steps file's exit lines
test "a job in a base file runs with the base file's code and string size; OBJECT is the base file's name" {}   // Net:5604
test "a job that is in no file is SYS-0008; a file with a newer BIP version than the engine's is BIP-0009" {}   // Net:5604
test "set 0 is first even when the job raised: the sets stored before the error are kept as upstream's finally keeps them" {}   // Net:5750; read what ExecuteJob's caller can see after an exception
test "before a job: flags, strings, stack, traps and progress are cleared; integer and float registers are not" {}
test "transmit_cancel(false) is called before every job" {}                                           // Net:5757
test "cancel: a flag set during a job ends it as cancelled before the next instruction" {}
test "a hostile uses list scans the Ecu folder once per open, not once per name" {}                   // a counting loader
```

- [ ] **Step 2: Run; expect compile failures.**
- [ ] **Step 3: Implement.** Follow `ExecuteJobPrivate(fs, jobInfo, recursive)` (`Net:5750`) line by line for the order of what is cleared, when init runs, and what `finally` does. `resolveSgbd` here handles a `.prg` name and the same-name short cut (`_sgbdFileResolveLast`, `Net:5328`); a group name fails with "not yet" until task 11. `container.zig`: `DirLoader` lists its folder on first use and answers later lookups from the list.
- [ ] **Step 4: Run; expect the thirteen to pass. Suite and commit.** `git add ediabasd/src/interp/engine.zig ediabasd/src/interp/run.zig ediabasd/src/interp/container.zig ediabasd/src/root.zig`; message `interp: the engine: open and close, INITIALISIERUNG and ENDE, base-file jobs, set 0`.

### Task 11: Groups, the virtual jobs, and the follower driven by the engine

**Files:**
- Create: `ediabasd/src/interp/vjobs.zig`
- Modify: `ediabasd/src/interp/engine.zig`, `ediabasd/src/testing/trace_follow.zig`, `ediabasd/src/dev/run_main.zig` (`follow --jobs`), `ediabasd/src/root.zig`, `ediabasd/README.md`

**Interfaces:**
- Consumes: task 10's `Engine`, `JobSink`; `coverage_model.readJobList`, `parseJobString`; `sgbd.zig`'s reading of job comments and version info (what `describe` already reads).
- Produces:

```zig
// vjobs.zig
pub const names = [_][]const u8{ "_JOBS", "_JOBCOMMENTS", "_VERSIONINFO" };
pub fn find(name: []const u8) ?usize;                               // any case, as VJobList is searched (Net:2139)
pub fn run(arena: std.mem.Allocator, which: usize, program: *const container.Program, args: []const []const u8, store: *results.Store) error{ OutOfMemory, TooLarge }!void;

// trace_follow.zig
/// The engine decides which jobs run: each run of `jobs` is executed as `coverage run` executes
/// it, and the job lines, steps and end lines it produces are held to the steps file's.
pub fn followJobs(arena: Allocator, loader: container.Loader, steps_gz: []const u8, jobs: []const coverage_model.CoverageRun, setup: Setup) !Followed;
```

```
ediabasd-run follow STEPS.gz --ecu DIR [--jobs JOBS.json] [--interface offline|capture] [--trace DIR]
```

- [ ] **Step 1: Write the failing tests:**

```zig
test "resolve: a group runs IDENTIFIKATION with the standard arguments and takes VARIANTE and FAMILIE from set 1" {}   // Net:5542
test "resolve: the same name again runs nothing" {}                                                    // Net:5328
test "resolve: a group resolved a second time, after another SGBD, has the name it was asked for by as the family" {}   // the quirk, Net:5368; group_twice's third record
test "resolve: IDENTIFIKATION without VARIANTE, or naming a missing file, fails as upstream does" {}   // Review Focus 4: "No variant found"; read GetFileType, Net:5408, for the missing file
test "resolve: a name with no .prg and no .grp fails as upstream's GetFileType does" {}
test "_JOBS lists a file's own jobs, and with ALL the base file's too, each name once" {}             // Net:5927
test "_JOBCOMMENTS of a job, of a missing job, and with no argument" {}                                // Net:5953; the three shapes results13 and results14 call
test "_VERSIONINFO: BIP_VERSION as a.b.c, AUTHOR, REVISION, FROM, PACKAGE, then the file's comments with ECUCOMMENT and USES numbered" {}   // Net:6159
test "a virtual job runs INITIALISIERUNG first unless no_init_for_vjobs" {}                            // Net:5889
test "_ARGUMENTS, _RESULTS, _TABLES and _TABLE are SYS-0008: not ported" {}                            // decision D
test "followJobs, corpus a: 424 job lines (128 init, 176 own, 119 exit, 1 ident), 58,920 steps, every end line, no mismatch" {}
test "followJobs, the tail and the fixtures, on offline and on capture: no mismatch" {}
```

- [ ] **Step 2: Run; expect failures.**
- [ ] **Step 3: Implement.** `followJobs` does per job what `dev/coverage/Program.cs` does (`Activate`, arguments, standard arguments, results request, `resolveSgbd` with the job's own SGBD if its string names one, `executeJob`), with a `JobSink` that writes `job FILE NAME KIND ARGS` and `end …` exactly as `TraceSteps.cs` writes them. A job `TraceSteps` leaves no line for (it failed before its first step) writes none here either.
- [ ] **Step 4: Run; expect the twelve to pass.** Add the four unported virtual jobs to `ediabasd/README.md`'s differences.
- [ ] **Step 5: Suite and commit.** `git add ediabasd/src/interp/vjobs.zig ediabasd/src/interp/engine.zig ediabasd/src/testing/trace_follow.zig ediabasd/src/dev/run_main.zig ediabasd/src/root.zig ediabasd/README.md`; message `interp: group resolution and the three virtual jobs; the engine's job order held to the reference's 424 job lines`.

### Task 12: `ediabasd-run run`: corpus a identical for all 217 jobs

**Files:**
- Create: `ediabasd/src/dev/run_jobs.zig`
- Modify: `ediabasd/src/dev/run_main.zig`, `ediabasd/src/root.zig`, `ediabasd/src/testing/coverage_model.zig` (only if a writer case is missing)

**Interfaces:**
- Consumes: `Engine`, `coverage_model.readJobList`, `parseJobString`, `writeRecord`, `same`, `JobRecord`; `numbers.formatResult`; `iface_offline.Offline`, `iface_capture.Capture`.
- Produces:

```
ediabasd-run run --out FILE [--jobs FILE] [--ecu DIR] [--interface offline|capture] [--calls FILE] [--trace DIR]
```

`--jobs` defaults to `dev/coverage/jobs.json`, `--ecu` to upstream's test folder, `--interface` to `offline`; `replay` is refused with "plan 4" until then. Exit 0 when every job ran (whatever its result), 1 on an I/O or job-list error, 2 on usage. Records and the calls file are byte for byte `coverage run`'s.

```zig
// run_jobs.zig
pub const Setup = struct { jobs_path: []const u8, ecu_path: []const u8, out_path: []const u8, interface: enum { offline, capture }, calls_path: ?[]const u8, trace_dir: ?[]const u8 };
pub fn runJobs(io: std.Io, gpa: Allocator, setup: Setup, err: *std.Io.Writer) !u8;
pub fn record(arena: Allocator, run_name: []const u8, index: u32, sgbd: []const u8, job: []const u8, result: engine.JobResult, error_last: errors.Code, formats: []const []const u8, volatile_names: []const []const u8, ecu_path: []const u8) !coverage_model.JobRecord;
```

- [ ] **Step 1: Write the failing tests** in `run_jobs.zig` and `run_main.zig`:

```zig
test "record: a result's type name and value as coverage run writes them, one case per ResultType" {}   // char byte integer word long dword real text binary
test "record: a real that is not finite is text; a volatile name's value is <volatile>; the Ecu folder is <ECU>" {}
test "record: a raised error is its code and text; a failed job is 90, SYS-0000: INTERNAL ERROR, with no sets" {}   // coverage's mapping of another exception
test "record: formats give each named result its formatted texts" {}
test "ediabasd-run run, corpus a on offline: 217 records, each the same as coverage-offline.jsonl's" {}
test "ediabasd-run run, the fixtures on offline: every record as fixtures-offline.jsonl's, but FILE_OUTSIDE, which is BIP-0006 here" {}
test "ediabasd-run run, the fixtures and the tail on capture: records and calls files byte for byte the golden files" {}
test "ediabasd-run run, the tail on offline: every record as tail-offline.jsonl's" {}
test "ediabasd-run run without --out, with --calls on offline, or with --interface replay, is exit 2 with usage" {}
```

- [ ] **Step 2: Run; expect failures.**
- [ ] **Step 3: Implement.** One `SharedMemory` for the process; per run a fresh `Engine`, the run's `config` applied through `props().set`; per job the sequence of `Program.cs`. The error of a record is `Engine.errorLast()` when a code was raised, else 90 (`Program.cs`'s order: `ErrorCodeLast`, the exception's code, `SYS_0000`).
- [ ] **Step 4: Work the differences.** `coverage compare --exact` names the first differing result of each job:

```sh
(cd ediabasd && zig build runner)
ediabasd/zig-out/dev/ediabasd-run run --out /tmp/zig-offline.jsonl
$D run --project dev/coverage -- compare dev/golden/coverage-offline.jsonl /tmp/zig-offline.jsonl --labels net,zig --exact
```

Expected at the end: no difference in 217 jobs. Any difference is fixed in the port, or written up for Ryan to rule on as M3 results section 4 did; none is waved through in a test.
- [ ] **Step 5: Run; expect the nine to pass. Suite and commit.** `git add ediabasd/src/dev/run_jobs.zig ediabasd/src/dev/run_main.zig ediabasd/src/root.zig`; message `ediabasd-run: run a job list; corpus a's 217 jobs give the .NET engine's records`.

### Task 13: Corpus c, at the desk

**Files:**
- Modify: `dev/census/ConceptCensus.cs`, `dev/census/Program.cs`, `dev/census.Tests/ConceptCensusTests.cs`, `ediabasd/src/dev/run_main.zig`, `ediabasd/src/root.zig`
- Create: `ediabasd/src/dev/init_census.zig`

**Interfaces:**
- Consumes: `ConceptCensus` (it runs each `.prg`'s `INITIALISIERUNG` on a `CaptureInterface` with `noInitForVJobs: true`), `Engine`, `Capture`, `run_jobs.record`.
- Produces: one JSON line per `.prg`, sorted by file name by byte, the same from both tools:

```
census concepts <ecuPath> --rows FILE
ediabasd-run init-census DIR --out FILE
```

```json
{"file":"cmd_test1.prg","status":"ok","concept":271,"params":[271,115200],"calls":["InterfaceConnect","CommParameter"],"error":null,"sets":[[{"name":"VARIANTE","type":"text","value":"CMD_TEST1","formatted":{}}]]}
```

`status` is the census's (`ok`, `no_xsetpar`, `error`); `error` is null, an EDIABAS error name, `"stopped: <member>"` for a capture stop, or `"failed"`; `sets` are `coverage run`'s (the example's values are illustrative). `FILE` must be outside `DIR`.

- [ ] **Step 1: Write the failing tests.** .NET: `Rows_of_upstreams_folder_have_a_line_per_prg_with_sets` and `A_capture_stop_is_stopped_with_the_member_not_the_exception_text`. Zig:

```zig
test "init-census on upstream's folder writes the rows census concepts --rows writes" {}   // compared with a golden text the .NET test writes: dev/golden/init-rows.jsonl
test "init-census refuses an --out inside the folder it reads" {}
test "init-census: a file that is not an SGBD is a row with status error, and the run goes on" {}
```

- [ ] **Step 2: Run; expect failures. Step 3: Implement both sides.** `dev/golden/init-rows.jsonl` (upstream's folder only) is written by the .NET test and added to `dev/golden/README.md`.
- [ ] **Step 4: Run the owner's folder, outputs outside the repo.**

```sh
mkdir -p ~/m3/c
$D run --project dev/census -- concepts ~/ediabas-ecu/Ecu --rows ~/m3/c/net.jsonl
ediabasd/zig-out/dev/ediabasd-run init-census ~/ediabas-ecu/Ecu --out ~/m3/c/zig.jsonl
cmp ~/m3/c/net.jsonl ~/m3/c/zig.jsonl && wc -l ~/m3/c/net.jsonl
```

Expected: identical, 1,251 lines. The census on file today counts 1,233 `ok`, 17 `no_xsetpar` and 1 `error`, and 147 files whose `INITIALISIERUNG` stops at a transmit; re-measure both and give the totals in the write-up. A differing row is worked as task 12's differences are; rows that differ only because the Zig engine refuses a file by a bound of `ediabasd/README.md` are counted and named by bound, not by file.
- [ ] **Step 5: Corpus b again** (nothing in the listing changed, but `container.zig` did): `ediabasd-run listing-hashes ~/ediabas-ecu/Ecu --out ~/m3/c/listing-zig.txt`, compared with the .NET hashes plan 2 left, or a fresh `census listing-hashes`. Expected: identical for 1,604 files.
- [ ] **Step 6: Suite and commit.** `git add dev/census/ConceptCensus.cs dev/census/Program.cs dev/census.Tests/ConceptCensusTests.cs dev/golden/init-rows.jsonl ediabasd/src/dev/init_census.zig ediabasd/src/dev/run_main.zig ediabasd/src/root.zig`; message `census: INITIALISIERUNG's rows with result sets, from both engines`.

### Task 14: What plan 2's reviews left

**Files:**
- Modify: `ediabasd/src/interp/machine.zig`, `operand.zig`, `ops_core.zig`, `ops_arith.zig`, `ops_convert.zig`, `ops_string.zig`, `ops_args.zig`

**Interfaces:**
- Consumes: the roadmap's "Follow-ups for plan 3", its "Minor notes" bullets.
- Produces: no new public name except `operand.TestRig`'s helpers; `Machine.scratch` is no longer public. One follow-up is answered by leaving it: the listing's time grows with the square of a hostile file's job and table counts, which stays stated in `dev/README.md` and is not fixed (a dev tool).

- [ ] **Step 1: `Machine.scratch`**: make it private, with an accessor that documents the aliasing rule (its bytes must not be passed back to a setter), or remove the hazard; add `test "a setter given the scratch buffer's own bytes copies before it writes"` if the accessor stays.
- [ ] **Step 2: The flags functions fail with a message**: each `error.Failed` from `Flags` sets `Machine.failure` (a test per function that can fail).
- [ ] **Step 3: The copied test helpers** (`step`, `rigOf`, `flagsOf`, the register readers) become methods of `operand.TestRig`; the five `ops_*.zig` files of plan 2 and this plan's five use them. `TestRig` stays public only if a file outside `interp/` needs it.
- [ ] **Step 4: `move`'s two value branches** share their five lines.
- [ ] **Step 5: Error paths without a test**: list the handler and follower branches that return `error.Failed` or a mismatch and have no test (`grep -n "m.fail(" ediabasd/src/interp/*.zig` against the test names), and add one test per branch that an SGBD file's bytes can reach.
- [ ] **Step 6: Suite and commit.** `git add` the seven files by name; message `interp: the minor notes of the core's reviews`.

### Task 15: Write-up

**Files:**
- Modify: `docs/native/m3-results.md` (a new part 4), `dev/README.md`, `dev/golden/README.md`, `ediabasd/README.md`, `docs/superpowers/specs/2026-12-04-native-engine-remaining-roadmap.md`

- [ ] **Step 1: `docs/native/m3-results.md`, part 4, "Jobs and the outside"**: what was built; every pin as measured (the tail and fixture traces' steps and job lines; corpus a's 217 records; corpus c's totals; corpus b's re-run); each difference found and how it ended; the bounds and differences added; what this does not cover (the live interface, failure messages, the four virtual jobs, anything at the car).
- [ ] **Step 2: `dev/README.md`**: `coverage run --interface capture` and `--calls`; `tail-jobs.json`; the job-list key `trace`; `census concepts --rows`; `ediabasd-run run`, `init-census` and `follow --jobs`.
- [ ] **Step 3: `dev/golden/README.md`**: each new golden file, who writes it, and where the new runs fit in the two regeneration orders.
- [ ] **Step 4: `ediabasd/README.md`**: the differences added (file confinement, read-only and size cap; the result caps; the four virtual jobs), and that the interpreter still cannot be reached from the installed binary.
- [ ] **Step 5: The roadmap**: an "Amendments from plan 3" section holding "What this plan changes in the roadmap's P2" as built; strike the stale string-register-cap follow-up; and "Follow-ups for plan 4" and "for plan 5" with at least: the live interface implements `interp/iface.zig`'s table unchanged; `ediabasd-run run --interface replay` is refused until plan 4; `Props.retryComm` is there for `CommRepeats`; the result caps await Ryan; cancel is a flag checked per instruction and a wait is not interruptible (plan 5 decides whether `clock.System.sleep` sleeps in slices); failure messages are still not compared.
- [ ] **Step 6: Suite and commit.** `git add docs/native/m3-results.md dev/README.md dev/golden/README.md ediabasd/README.md docs/superpowers/specs/2026-12-04-native-engine-remaining-roadmap.md`; message `docs: the interpreter's jobs and the outside, as built`.

## Left to the builder

How `JobHost` splits its state between the SGBD's lifetime and one job's; whether `Tables` indexes into the unit's bytes or copies cells; the exact shape of `files.Files`' line cache; how `clock.System` gets the local offset from the C library; whether `followJobs` shares its comparison loop with `follow` or wraps it; the wording of failure messages (they are not compared); the names of the fixture jobs' results; whether `run_jobs.zig` and `init_census.zig` share a record writer.
