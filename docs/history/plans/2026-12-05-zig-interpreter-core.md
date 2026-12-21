# Zig Interpreter Core (P2, units I1 to I5) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The Zig engine can decode and execute the BEST/2 instructions that need nothing outside the machine (97 opcodes), and every one of them is held, instruction by instruction, to what the .NET engine did on the same code.

**Architecture:** A new `ediabasd/src/interp/` holds the machine (registers, flags, stack, traps), the operand decoder, the trace writer and the opcode handlers, ported 1:1 from the pinned EdiabasLib, quirks included. Opcodes that reach outside the machine (results, tables, config, files, the interface, the clock) go through one `Host` seam that plan 3 fills. The proof is the .NET engine's level-3 trace, committed as a golden file: a Zig test runs the same jobs and compares every `>` and `<` line as it executes. Nothing the installed `ediabasd` does changes: `job` and `jobs` still answer `no_interpreter`.

**Tech Stack:** Zig 0.16 (`ediabasd/`), C# on .NET 10 for the reference side (`dev/coverage`, `dev/census` and their tests), TypeScript on Node 24 (`dev/trace-diff.ts`, unchanged).

**Spec:** [docs/superpowers/specs/2026-12-04-native-engine-remaining-roadmap.md](../specs/2026-12-04-native-engine-remaining-roadmap.md), phase P2, units I1 to I5, with its "Amendments from the P1 plan" and "Follow-ups the P1 reviews left for later plans: Plan 2". The harness it uses is described in [docs/native/m3-results.md, part 2](../results/m3-results.md#part-2-the-parity-harness) and [dev/README.md](../../../reference/harness/README.md#parity-harness-m3).

## What this plan changes in the roadmap's P2

Found while reading the code and the reference traces. Task 13 records these in the roadmap's amendments.

- **How the core is judged before results exist.** The roadmap proves I5 by "corpus a (the flag, a2fix, trap and error jobs)", but a job's results need I6 and I7 (plan 3). This plan compares traces instead: the .NET engine's level-3 trace of corpus a and of the fixture SGBDs is committed (`dev/golden/trace-offline.txt.gz`, `trace-fixtures.txt.gz`), and a Zig test follows it step by step. The eleven result-storing opcodes, the three progress opcodes and the two waits change nothing in the machine, so the follower lets them pass as traced no-ops ("quiet" opcodes); their operands are still compared.
- **Arguments and shared memory move from I6 into this plan** (`parb parw parl pars parr pary parn shmset shmget`). 99 of corpus a's 125 runs read an argument within their first few instructions, the a2fix, trap and error jobs among them; without these nine opcodes the core reaches 615 of 58,920 reference steps.
- **Run-time tables move from I1 to plan 3**, with the table opcodes: nothing here reads a table at run time, and corpus a's table jobs are what judge them. I1 here is the uses list, version, string register size, file type and the base-job merge.
- **A run is followed only up to its first opcode outside this plan.** Integer and float registers survive from one job to the next (`ExecuteJobPrivate` clears only flags, strings, the stack and the trap state), so after a skipped instruction nothing later in that run can be trusted. With this plan's 97 opcodes, 122 of the 125 runs are followed to their end and 43,040 of the 58,920 steps are compared; the other three runs stop at a table opcode. Plan 3 takes the pins to 125 and 58,920.
- **22 of the 97 opcodes are not reached that way** (5 corpus a never executes, 17 it executes only after a table opcode). Each gets a job in a new fixture SGBD, `fix_core.prg`, with the quirks the roadmap names; the .NET engine runs it as the reference.
- **The Zig runner (H1) arrives as `ediabasd-run` with `listing`, `listing-hashes` and `follow`.** `run --jobs … --out` (coverage run's flags) needs job orchestration and results, and arrives with plan 3.
- **H4.** `flt2a` and `a2fix`'s clamp are covered by fixture jobs run by the real opcode handlers, not by new entries in `numeric-cases.json`. `date`'s week of year goes to plan 3 with the `date` opcode. `numeric-cases.json` gains `errorNames` (what `ErrorCodes.ToString()` gives for a number with two names) and `trapBits`.

## Global Constraints

- Nothing in this plan talks to a car or opens a device. No task runs `ediabasd job` or `jobs`, the `kline` CLI against a device, or any `bimmer-bridge` MCP tool. Never `ssh ediabas-vm`. `~/m2` is not read.
- The installed `ediabasd` does not change behaviour: `ediabasd/src/front.zig`, `main.zig`, `sgbd.zig`, `describe.zig`, `screen.zig` and `policy.zig` are not modified. The interpreter is reached only from tests and from the dev runner, which is never installed by `zig build`'s default step. No file under `ediabasd/src/interp/` or `ediabasd/src/dev/` imports `kline`.
- `third_party/ediabaslib` stays unmodified at its pinned commit (`5e9efc532`). Private members are reached by reflection, as `dev/coverage` and `dev/census` already do.
- No BMW file enters the repo (`dev/check-no-bmw-files.sh` before every commit). Golden files hold only output of upstream's five test SGBDs or of SGBDs this repo's builder writes. Task 7 reads the owner's `~/ediabas-ecu` and writes only outside the repo.
- The port is 1:1 from EdiabasLib, quirks included. Every handler's doc comment names its upstream function and line (`EdOperations.cs:2365`). Where upstream's behaviour looks wrong, copy it and add a test named for the quirk. The 16 opcodes upstream leaves unimplemented stay unimplemented and fail as upstream does.
- Wrapping arithmetic is written explicitly (`+%`, `-%`, `*%`, masked shifts). No `unreachable`, `@intCast` that can fail, or unchecked slice on anything derived from an SGBD file's bytes, a job argument or a register: a bad value is an `OpError`, never a crash.
- Bounds upstream lacks are added only where their absence is a crash or unbounded memory in Zig: the program counter and every operand stay inside the file, and the stack is capped at 65,536 bytes. Each is listed in `ediabasd/README.md` as a difference.
- Zig conventions of `ediabasd/` (see `src/policy.zig`): typed JSON through wrappers that require a string token where a string is meant; `io: std.Io` passed from the caller; stderr through the streaming writer.
- The C# result is the reference for every golden file. A golden file is never edited by hand; it is written by its .NET test under `BIMMER_WRITE_FIXTURES=1` and compared by the same test otherwise. Golden files hold no path, clock value or process id.
- A pinned count in a test is changed only together with a written reason. If a count this plan gives does not come out, find out why before touching the pin, and report it.
- Zig is `/opt/homebrew/bin/zig` (0.16). .NET is `DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec` with `/opt/homebrew/opt/dotnet@10/bin/dotnet` (called `$D` below).
- Branch `native/zig-4-interp-core` off `main`; one pull request. Commit messages follow the repo's style: a component, a colon, a plain sentence. Commit after each task; never `git add -A` (name the files).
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

## Review Focus

Inputs the roadmap implies but does not spell out, most likely first. Each has its test in the task named.

1. **A corrupt SGBD**: a job offset, a jump target or an operand that runs past the end of the file; a string immediate with a negative or oversized length; an opcode byte above `0xB7`. The run ends as `failed` with a message; no crash, no read outside the file. Tasks 6 and 8.
2. **A job that never ends** (a jump to itself) or pushes without popping: the run loop stops at `max_steps` when one is given, and the stack cap is a failure, not memory growth. Task 8.
3. **A uses list that names its own file, or a file that is missing**: as upstream, uses are read one level deep (`ReadAllJobs`, `EdiabasNet.cs:4842`), a file is loaded once, and a missing used file is left out; none of it is a crash or a loop. Task 5.
4. **Bytes that are not text**: a string register holding `0x00` or bytes above `0x7F` is traced and converted exactly as upstream writes it (corpus a's `TEST_SREG` holds `$FF` bytes). Tasks 6 and 10.
5. **Argument lists at their edges**: no arguments, an empty item (`;;`), an index past the end, binary arguments read by a text opcode and text read by `pary`. Task 9.

---

## File structure

```
dev/coverage/TraceSteps.cs               a level-3 trace as a steps file                (task 1)
dev/coverage.Tests/TraceGoldenTests.cs   writes and checks the two trace golden files   (tasks 1, 2)
dev/coverage.Tests/NumericCasesTests.cs  errorNames, trapBits                           (task 1)
dev/golden/trace-offline.txt.gz, trace-fixtures.txt.gz, bestdis-listings.json   new golden files (tasks 1, 2, 3)
ediabasd/src/testing/fixtures.zig        fix_core.prg; FILE_PRESENT in fix_files.prg    (task 2)
dev/census/Listing.cs, Program.cs        BESTDIS's listing and its hash per file        (task 3)
ediabasd/src/interp/errors.zig           error codes, names, texts, trap bits           (task 4)
ediabasd/src/interp/numbers.zig          parsing, casts, .NET's number formatting       (task 4)
ediabasd/src/interp/container.zig        the run-time view of an SGBD and what it uses  (task 5)
ediabasd/src/interp/machine.zig          registers, flags, stack, traps, errors         (task 6)
ediabasd/src/interp/operand.zig          the 16 addressing modes; instruction decode    (task 6)
ediabasd/src/interp/trace.zig            GetOpText                                      (task 6)
ediabasd/src/dev/listing.zig             BESTDIS's listing in Zig                       (task 7)
ediabasd/src/dev/run_main.zig            ediabasd-run: listing, listing-hashes, follow  (tasks 7, 13)
ediabasd/src/interp/run.zig              the opcode table, the Host seam, the run loop  (task 8)
ediabasd/src/interp/ops_core.zig         moves, jumps, flags, stack, traps              (task 8)
ediabasd/src/interp/ops_args.zig         arguments, shared memory                       (task 9)
ediabasd/src/interp/ops_string.zig       string opcodes                                 (task 10)
ediabasd/src/interp/ops_arith.zig        arithmetic, logic, shifts                      (task 11)
ediabasd/src/interp/ops_convert.zig      conversions, floats                            (task 12)
ediabasd/src/testing/trace_follow.zig    follows a steps file; the quiet host; the pins (tasks 8 to 12)
docs/native/m3-results.md (part 3), dev/README.md, dev/golden/README.md, ediabasd/README.md, the roadmap   (task 13)
```

`ediabasd/src/root.zig` gains `pub const interp = struct { … }` naming each `interp/` file as it lands, and `testing.trace_follow`. `ediabasd/build.zig` gains the golden imports each task names.

Tasks 1 to 3 are the reference side (C# and the fixture writer) and run in order. Tasks 4 and 5 touch only new Zig files and can be built at the same time as tasks 2 and 3 (task 4 reads the two sections task 1 adds to `numeric-cases.json`). Tasks 7 and 8 both need 5 and 6 and are independent of each other. Tasks 8 to 12 run in order.

Zig lets a file belong to one module only, and `testing/fixtures.zig` is the root of its own module (it imports `ediabasd`). So every test that needs a fixture SGBD's bytes (`fixCore`, `fixFiles`) lives in `fixtures.zig`, calls the code under test through `ediabasd.…`, and loads files through a `container.Loader` over those bytes; `build.zig` gives that module the golden imports it needs. Where a task below says "the fixtures: …", that is where its test goes.

## The opcode groups

The 168 opcodes upstream implements, by who runs them. Names are upstream's mnemonics (`dev/golden/opcodes.json`).

| Group | Opcodes | Task |
|---|---|---|
| Core (37) | `move clear swap nop eoj`, `jump jc jae jz jnz jv jnv jmi jpl jt jnt jg jge jl jle ja jbe`, `clrc setc clrv`, `push pop pushf popf atsp`, `gettmr settmr sett clrt eerr generr break` | 8 |
| Arguments, shared memory (9) | `parb parw parl pars parr pary parn shmset shmget` | 9 |
| Strings (13) | `scmp scat scut slen spaste serase srevrs stoken strcat strcmp strlen setspc ssize` | 10 |
| Arithmetic (16) | `comp subb adds mult divs addc subc test and or xor not asr lsl lsr asl` | 11 |
| Conversions, floats (22) | `a2flt a2fix fix2flt fix2hex fix2dez ufix2dez flt2a setflt a2y hex2y y2bcd y2hex flt2fix flt2y4 flt2y8 y42flt y82flt fadd fsub fmul fdiv fcomp` | 12 |
| Quiet in the follower (16), plan 3's | `ergb ergw ergd ergi ergr ergs ergy ergc ergl enewset ergsysi iupdate irange iincpos wait waitex` | host |
| Plan 3's, a stop for the follower (55) | `etag`, the three `cfg*`, the eight `tab*`, the nine plugin opcodes, the 23 interface opcodes, the eight file opcodes, `date time ticks` | host |

The pins below were computed from the reference trace by this rule: a run is compared step by step until its first `>` line whose opcode is neither ported nor quiet; that step and the rest of the run are not compared. "Steps" counts compared `>` lines.

| After task | Runs followed to the end | Steps compared | Ported opcodes seen |
|---|---|---|---|
| 8 | 1 of 125 | 615 | 9 |
| 9 | 108 | 1,447 | 22 |
| 10 | 120 | 1,710 | 25 |
| 11 | 121 | 33,019 | 60 |
| 12 | 122 | 43,040 of 58,920 | 75 |

After task 12 the three runs that stop are `results10`, `results11` and `results32`, each at `tabset` or `tabcols`. The 22 ported opcodes corpus a's followed part never runs: `a2y flt2a flt2fix flt2y4 flt2y8 gettmr hex2y nop scat scmp scut serase setflt setspc slen spaste srevrs stoken strlen swap y42flt y82flt`.

---

### Task 1: the reference trace as golden files

**Files:**
- Create: `dev/coverage/TraceSteps.cs`, `dev/coverage.Tests/TraceGoldenTests.cs`
- Modify: `dev/coverage.Tests/NumericCasesTests.cs`, `dev/coverage.Tests/GoldenTests.cs` (only to share helpers), `vm-agent/EdiabasAgent.Tests` (one new test file, `JsonRealTests.cs`)
- Golden: `dev/golden/trace-offline.txt.gz` (new), `dev/golden/trace-fixtures.txt.gz` (new), `dev/golden/numeric-cases.json` (two new sections)

**Interfaces:**
- Produces the steps file format, read by task 8's follower. UTF-8, `\n` line ends, gzip:

```
run results11
job cmd_test2.prg INITIALISIERUNG init -
>000000A0: ergi #"DONE", #$1.I
<000000AB: ergi #"DONE", #$1.I
>000000AB: eoj
<000000AD: eoj
end ok
job cmd_test1.prg TEST_RAISE_ERROR own 33
>00001C08: clrt
…
SetError: EDIABAS_BIP_0010
>00001C1E: eerr
end error EDIABAS_BIP_0000
```

  - `run NAME`: one per run of the job list, in list order.
  - `job FILE NAME KIND ARGS`: one per job whose code ran at least one instruction, in the order their first instruction ran (an `INITIALISIERUNG` that runs inside a job's `executeJob` comes before that job). `FILE` is the file name in the trace's `executeJob('…')`. `KIND` is `own` (the job asked for), `init` (`INITIALISIERUNG` run by `ExecuteInitJob`), `exit` (`ENDE` run by `ExecuteExitJob`) or `ident` (`IDENTIFIKATION` run by `ExecuteIdentJob` while a group file is resolved; found while building task 1). `ARGS` is the upper-case hex of the bytes `GetActiveArgBinary` returns while that job runs (the job's own arguments, or the standard arguments for the other kinds), `-` when there are none.
  - Then every `>` line, `<` line and `SetError: ` line the trace holds for that job, in order, unchanged except that the Ecu folder's path (as text, or as a string register's `$XX.B` bytes) is written `<ECU>`, as the coverage golden files write it. A path reaches a step only through `cfgsg`, a stop for this plan's follower; plan 3's follower makes the same substitution.
  - `end ok` (trace: `executeJob successfull`), `end error NAME` (an exception line `… Exception: Error occurred: NAME`), `end failed` (any other exception). Stack-trace lines and everything else are dropped. A job that ran no instruction (a virtual job, a job not found) has no `job` line. A job the trace stops inside has no `end` line: `results11`'s `TEST_CFG_FLAGS` sets `IfhTrace`, which closes the trace (`EdiabasNet.cs:3705`), so the reference holds nothing of that run after it.
- `numeric-cases.json` gains `errorNames`: `[{"code": 9, "name": "…"}]`, one per distinct `ErrorCodes` number in ascending order, `name` being `((ErrorCodes)code).ToString()`; and `trapBits`: `[{"name": "EDIABAS_BIP_0002", "bit": 2}]`, EdiabasNet's private `_trapBitDict` in ascending bit order.

- [ ] **Step 1: Write the failing tests** in `TraceGoldenTests.cs` (same collection and helpers as `GoldenTests`, so the two never run at once):

```csharp
[Fact] public void Steps_of_a_trace_are_its_jobs_in_run_order()
// TraceSteps.FromTrace on a hand-written trace text holding: a job with a nested INITIALISIERUNG,
// a SetError line, a job ending in "executeJob Exception: Error occurred: EDIABAS_BIP_0000" followed
// by three "   at …" lines, a virtual job with no step, an ENDE after "ExecuteExitJob".
// Asserts the exact output text: init before its job, kinds init/own/exit, no "at" line, no job line for the virtual job.
[Fact] public void Arguments_are_the_active_bytes()
// "ArgString: ' -5'" -> own 202D35; " (ArgBinary): 12 13 A1 " -> own 1213A1; "ArgStringStd: 'STDARGS'" -> init gets 53544441524753;
// the job after has "-" (ExecuteJob clears both).
[Fact] public void Trace_offline_is_what_the_engine_gives()      // corpus a, --interface offline; Golden.CheckGz("trace-offline.txt.gz", text)
[Fact] public void Trace_fixtures_is_what_the_engine_gives()     // fixture-jobs.json on the fixture Ecu folder; "trace-fixtures.txt.gz"
[Fact] public void The_offline_trace_holds_58920_steps_in_125_runs()  // counts "run " lines and ">" lines of the golden
```

  `Golden.CheckGz(name, text)`: under `BIMMER_WRITE_FIXTURES=1` writes `text` gzipped; otherwise unzips the file and asserts equal text (the comparison is of the text, never of the gzip bytes). The offline trace test also builds the text a second time from a copy of the SGBDs in another folder and asserts it identical, as `Coverage_offline_is_what_the_engine_gives` does.

  In `NumericCasesTests.cs`: the builder adds the two sections; assert `errorNames` has 391 entries and `trapBits` is not empty and every bit is below 32.

  In `vm-agent/EdiabasAgent.Tests/JsonRealTests.cs`: for every `jsonReal` case of `dev/golden/numeric-cases.json`, `JsonSerializer.Serialize(BitConverter.Int64BitsToDouble(bits), ApiJson.Options)` equals the case's `text` (the roadmap's plan 2 follow-up: the service's own options give the text the cases assume).

- [ ] **Step 2: Run them, see them fail**

Run: `$D test dev/coverage.Tests --filter "FullyQualifiedName~TraceGoldenTests|FullyQualifiedName~NumericCasesTests"`
Expected: FAIL (no `TraceSteps`, no golden files).

- [ ] **Step 3: Implement `TraceSteps`**

```csharp
public static class TraceSteps
{
    /// One run's level-3 trace text as that run's part of a steps file ("run NAME\n" then its jobs).
    public static string FromTrace(string runName, string traceText);
}
```

  A stack of open jobs driven by the trace's own lines: `executeJob('F'): 'J' …` opens one; `executeJob successfull` and `executeJob Exception: …` close the top one; `ArgString:`, ` (ArgBinary):`, `ArgStringStd:` and ` (ArgBinaryStd):` set the pending arguments (text is encoded as Windows-1252), which are cleared when a job opened at depth 0 closes. Read `ExecuteInitJob`, `ExecuteExitJob` and `ExecuteJob` (`EdiabasNet.cs:5463`, `:5507`, `:5716`) for which lines mark `init` and `exit`. A job's `job` line is written when its first step arrives.

- [ ] **Step 4: Write the golden files and run again**

Run: `BIMMER_WRITE_FIXTURES=1 $D test dev/coverage.Tests --filter "FullyQualifiedName~TraceGoldenTests|FullyQualifiedName~NumericCasesTests"`, then the same without the variable.
Expected: PASS; `git status` shows the two `.gz` files (the offline one about 0.6 MB) and a changed `numeric-cases.json` whose diff only adds the two sections.

- [ ] **Step 5: Run the whole .NET suite and `dev/check-no-bmw-files.sh`; commit**

```sh
git add dev/coverage/TraceSteps.cs dev/coverage.Tests/TraceGoldenTests.cs dev/coverage.Tests/NumericCasesTests.cs dev/coverage.Tests/GoldenTests.cs vm-agent/EdiabasAgent.Tests/JsonRealTests.cs dev/golden/trace-offline.txt.gz dev/golden/trace-fixtures.txt.gz dev/golden/numeric-cases.json
git commit -m "coverage: the .NET engine's trace of corpus a and the fixtures as golden steps files; error names and trap bits"
```

### Task 2: `fix_core.prg`, the fixture for what corpus a cannot reach

**Files:**
- Modify: `ediabasd/src/testing/fixtures.zig`, `dev/coverage/fixture-jobs.json`, `dev/coverage.Tests/GoldenTests.cs` and `TraceGoldenTests.cs` (counts, the new assertion)
- Golden (rewritten by their tests): `dev/golden/fixtures-offline.jsonl`, `dev/golden/trace-fixtures.txt.gz`

**Interfaces:**
- Produces a second run `fix_core` in `fixture-jobs.json` (before `fix_files`) on a new SGBD `fix_core.prg`, and one more job `FILE_PRESENT` in `fix_files.prg`. The jobs, each using only core, argument, string, arithmetic, conversion and result-storing opcodes with immediate operands, every value it computes stored as a result:

| Job | Must execute (asserted from the trace) | Shows |
|---|---|---|
| `CORE_MISC` | `nop swap gettmr settmr sett clrt jt jnt break` | a trap bit set under a mask and read back with `jt`; `gettmr` after `settmr` |
| `CORE_STRINGS` | `scmp slen strlen scat scut serase spaste srevrs stoken setspc strcat strcmp` | `strcmp` sets Zero when the strings differ; `strcat` counts the terminator; `stoken` with a separator set by `setspc`, a token past the end |
| `CORE_INDEXED` | `move` with each indexed mode, `ssize` | a read past a string's length sees the bytes left there before; a write at the last index of the register and one past it (the capacity off-by-one, both directions upstream has) |
| `CORE_SHIFTS` | `lsl lsr asl asr` | shift counts 0, 31, 32, 33 on `B`, `I` and `L` registers (C#'s 5-bit mask) |
| `CORE_DIVS` | `divs mult` | `divs` with negative operands on `B`, `I` and `L` (zero-extended operands), and a quotient that does not fit |
| `CORE_DIV0` | `divs` | division by zero (the job ends as upstream ends it) |
| `CORE_FLOATS` | `a2flt setflt flt2a flt2fix fix2flt flt2y4 flt2y8 y42flt y82flt fadd fmul fdiv fcomp` | `flt2a` of 0, −0, 0.1, 1/3, 123456.789, 1e15, 1e16, 1e-5, 1e-7, 1e20, −1.5e300 at precisions 1, 4, 8, 15 and 17; `flt2fix` of 2.5, −2.5, 4294967296.0, −1.0 and of a NaN and an infinity made with `fdiv` |
| `CORE_A2FIX` | `a2fix` | `"2147483647"`, `"2147483648"`, `"4294967296"`, `"-2147483649"`, `"0x7FFFFFFF"`, `"0xFFFFFFFF"`, `"0y101"`, `" 12 "`, `"12abc"`, `""` |
| `CORE_BYTES` | `a2y hex2y y2bcd y2hex` | odd-length and non-hex input to `hex2y`; separators in `a2y`; a nibble above 9 in `y2bcd` |
| `FILE_PRESENT` (in `fix_files.prg`) | `fopen jt` | the same `move`/`jt`/`move` as `FILE_MISSING` after a successful `fopen`: `TRAPPED` is 0 |

  The run's jobs are in the table's order, and each `CORE_*` job keeps to the Core group, the result-storing opcodes and the group its row is about (`CORE_MISC`: Core only; `CORE_STRINGS` and `CORE_INDEXED`: strings; `CORE_SHIFTS`, `CORE_DIVS`, `CORE_DIV0`: arithmetic; the last three: conversions and floats). The follower gives up a run at its first opcode it cannot run, so this order is what lets tasks 8, 10, 11 and 12 each reach the jobs of the group they port. Every job sets each register before it reads it.

  Read each handler in `EdOperations.cs` before writing its job: operand order and types are upstream's. Where a job would end in an error before its last result, split it so each error has its own job (name it `CORE_…_ERR`), and list it in the test.

- [ ] **Step 1: Write the failing tests**

  In `fixtures.zig`: `test "fix_core.prg reads back: its jobs, each ending in eoj"` (as the existing one for `fix_files.prg`), and the existing test's count goes from four jobs to five.

  In `GoldenTests.cs`: `Fixture_core_runs_every_opcode_corpus_a_cannot_reach`: from the fixture run's trace (`TracedMnemonics`), the union over `fix_core`'s jobs contains all 22 of `a2y flt2a flt2fix flt2y4 flt2y8 gettmr hex2y nop scat scmp scut serase setflt setspc slen spaste srevrs stoken strlen swap y42flt y82flt`, and each job contains its row of the table above. `Fixture_core_uses_no_opcode_outside_plan_2`: every traced mnemonic of `fix_core` is one of the 97 ported or the 16 quiet opcodes. `FILE_PRESENT`'s record has `TRAPPED` 0 and `FILE_MISSING`'s still 1.

- [ ] **Step 2: Run, see them fail**

Run: `(cd ediabasd && zig build test -Drequire_test_ecu=true --summary all)` and `$D test dev/coverage.Tests --filter "FullyQualifiedName~Fixture"`
Expected: FAIL (no `fix_core.prg`).

- [ ] **Step 3: Write the jobs in `fixtures.zig`**: `pub fn fixCore(arena: std.mem.Allocator) []u8`, each job a function with its mnemonics beside each line as `fileRead` has them; `main` also writes `fix_core.prg`. Add the run to `fixture-jobs.json` with a `note` saying what it is for.

- [ ] **Step 4: Regenerate and check the golden files**

Run: `BIMMER_WRITE_FIXTURES=1 $D test dev/coverage.Tests --filter "FullyQualifiedName~GoldenTests|FullyQualifiedName~TraceGoldenTests"`, then without the variable.
Expected: PASS. Read `git diff dev/golden/fixtures-offline.jsonl`: every `CORE_*` record is there, and each result is what its job's comment says it should be. A result that surprises you is a finding: note it for task 13's write-up, do not "fix" the job to avoid it.

- [ ] **Step 5: Suite, `dev/check-no-bmw-files.sh`, commit**

```sh
git add ediabasd/src/testing/fixtures.zig dev/coverage/fixture-jobs.json dev/coverage.Tests/GoldenTests.cs dev/coverage.Tests/TraceGoldenTests.cs dev/golden/fixtures-offline.jsonl dev/golden/trace-fixtures.txt.gz
git commit -m "fixtures: fix_core.prg runs the 22 opcodes corpus a cannot reach and the named quirks; FILE_PRESENT records an untrapped fopen"
```

### Task 3: BESTDIS's listings as the reference for the decoder

**Files:**
- Create: `dev/census/Listing.cs`; `dev/census.Tests/ListingTests.cs`
- Modify: `dev/census/Program.cs`, `dev/census/OpcodeCensus.cs` (share `Disassemble` and `CheckLayout`)
- Golden: `dev/golden/bestdis-listings.json` (new)

**Interfaces:**
- Produces two `census` commands and the golden file task 7 compares against:

```
census listing FILE                    BESTDIS's listing of one SGBD to stdout, its bytes unchanged (Windows-1252)
census listing-hashes DIR --out FILE   one line per .prg/.grp of DIR (the files SgbdFiles.Find gives `census opcodes`), sorted by file name (ordinal):
                                       "<sha256 hex, lower case>  <file name>\n", or "error  <file name>\n" for a file
                                       CheckLayout refuses or BESTDIS throws on (the reason goes to stderr: the Zig tool
                                       must write the same lines and cannot reproduce .NET's exception text)
```

  The hash is of the listing file's bytes as BESTDIS wrote them. `bestdis-listings.json` is `[{"file": "cmd_test1.prg", "bytes": 123456, "sha256": "…"}]` for upstream's five test SGBDs, sorted by file name; `bytes` is the listing's length. The two fixture SGBDs are not in it: BESTDIS cannot list a file with no version info or no uses list (`dumpInfo` and `dumpUses` seek to a −1 offset, `Program.cs:527` and `:501`; found while building this task), which the builder's files lack. A test pins that as two `error` lines, and the Zig side refuses the same files.

- [ ] **Step 1: Write the failing tests** in `ListingTests.cs`:

```csharp
[Fact] public void Listing_hashes_of_the_test_SGBDs_are_the_golden_file()   // BIMMER_WRITE_FIXTURES=1 writes it
[Fact] public void A_listing_is_the_same_from_another_folder()              // copy the five files elsewhere; same hashes
[Fact] public void A_truncated_file_is_an_error_line_not_a_hash()           // 2-byte file -> "error  x.prg"
[Fact] public void The_fixture_SGBDs_are_error_lines()                      // no version info, no uses list: BESTDIS cannot list them
[Fact] public void Hash_lines_are_sorted_by_file_name()
```

  The fixture SGBDs come from `ediabasd/zig-out/fixtures/Ecu` (`zig build fixtures`, as `Coverage.Tests.csproj` already runs it; give `Census.Tests.csproj` the same build step).

- [ ] **Step 2: Run, see them fail.** Run: `$D test dev/census.Tests --filter "FullyQualifiedName~ListingTests"`. Expected: FAIL.

- [ ] **Step 3: Implement** `Listing.Text(string sgbdPath) : byte[]` (BESTDIS through reflection from a temporary copy, as `OpcodeCensus.Disassemble` does today, returning the bytes) and `Listing.HashLines(string dir) : IEnumerable<string>`; wire the two commands into `Program.cs` with usage text and exit 2 on a usage error.

- [ ] **Step 4: Write the golden file, run again, suite, commit**

```sh
BIMMER_WRITE_FIXTURES=1 $D test dev/census.Tests --filter "FullyQualifiedName~ListingTests" && $D test dev/census.Tests
git add dev/census dev/census.Tests dev/golden/bestdis-listings.json
git commit -m "census: BESTDIS's listing of an SGBD and its hash per file; the test SGBDs' hashes as a golden file"
```

### Task 4: error codes and numbers (I3)

**Files:**
- Create: `ediabasd/src/interp/errors.zig`, `ediabasd/src/interp/numbers.zig`
- Modify: `ediabasd/src/root.zig` (`pub const interp = struct { pub const errors = …; pub const numbers = …; };`)
- Test: in both files, against `numeric_cases` (already imported in `build.zig`)

**Interfaces:**
- Produces, in `errors.zig`:

```zig
/// EdiabasNet.ErrorCodes by number.
pub const Code = enum(u32) { none = 0, _ };
pub fn fromName(name: []const u8) ?Code;      // any of a number's names
pub fn name(code: Code) ?[]const u8;          // what .NET's ToString gives (golden errorNames); null for a number with no name
pub fn text(code: Code) []const u8;           // GetErrorDescription (golden errorTexts); "" for a number with no text
pub fn trapBit(code: Code) u5;                // EdiabasNet._trapBitDict; 0 for a code not in it (SetError, EdiabasNet.cs:4140)
pub const bip_0001: Code = …;                 // one constant per code the handlers of tasks 6 to 12 raise, named as upstream without the EDIABAS_ prefix, lower case
```

  The tables live in the source file; the tests compare every entry with the golden file, both ways (no entry missing, none extra).

- Produces, in `numbers.zig` (all text is Windows-1252 bytes, as a string register holds it):

```zig
pub const Parsed = struct { value: i64, valid: bool };
pub fn stringToValue(s: []const u8) Parsed;                       // EdiabasNet.StringToValue (EdiabasNet.cs, above StringToFloat)
pub const ParsedFloat = struct { value: f64, valid: bool };
pub fn stringToFloat(s: []const u8) ParsedFloat;                  // EdiabasNet.StringToFloat, :7263
pub fn toLong(v: f64) i64;                                        // (long)double as .NET 10 does it: saturating, NaN is 0
pub fn doubleToString(buf: *[32]u8, v: f64) []const u8;           // string.Format(Culture, "{0}", double)
pub fn roundToSignificantDigits(v: f64, digits: u32) f64;         // EdiabasNet.RoundToSignificantDigits, :7186
pub const ResultType = enum { B, W, D, Q, C, I, L, LL, R, S, Y }; // EdiabasNet.ResultType, in its order
pub const Result = union(enum) { integer: i64, real: f64, text: []const u8, binary: []const u8 };
/// EdiabasNet.FormatResult (:4199). null where upstream gives null.
pub fn formatResult(arena: std.mem.Allocator, t: ResultType, v: Result, format: []const u8) std.mem.Allocator.Error!?[]const u8;
```

- [ ] **Step 1: Write the failing tests**

```zig
test "every stringToValue case"      // 40 cases: value and valid
test "every stringToFloat case"      // 31 cases: the bits and valid
test "every casts case"              // 25: toLong, then @truncate to each narrower type as the case names them
test "every formatResult case"       // 7,434: out, or null
test "every error name, text and trap bit is the golden file's"   // 400 texts, 391 names, the trap bits; and fromName(name(c)) == c
test "doubleToString is .NET's"      // 0 "0", -0 "-0", 0.1 "0.1", 1e15 "1E+15", 123456789012345680 "1.2345678901234568E+17", 1e-5 "1E-05", 0.0001 "0.0001", NaN "NaN", inf "Infinity", -inf "-Infinity"
```

  Each golden test reads its section with a typed, strict reader (a string field takes a string token only) and pins the section's count, so an empty read cannot pass. The golden file's own `comment` says how each value is written (integers as decimal strings, doubles as 16 hex digits, a binary as hex). A case whose `in` holds a character outside Windows-1252 cannot be a register's content: convert `in` with `win1252.zig`, count the cases that do not convert, pin that count, and skip only those.

- [ ] **Step 2: Run, see them fail.** Run: `(cd ediabasd && zig build test -Drequire_test_ecu=true --summary all)`. Expected: compile errors for the missing functions.

- [ ] **Step 3: Implement**, reading the upstream function for each. Two things the signatures do not say: .NET formats a double from its exact binary value (`F`, `E` and `R` with a precision round the exact decimal expansion, half away from zero only where the golden cases show it), so do not round the shortest digits; and `doubleToString` is the shortest round-trip digits with .NET's switch to exponent form (`E+15` and above, below `1E-05`), which is not System.Text.Json's (`coverage_model.zig` has that one).

- [ ] **Step 4: Run until every case passes.** Expected: PASS, with the six tests above in the summary's count.

- [ ] **Step 5: Suite (Zig lines), commit**

```sh
git add ediabasd/src/interp/errors.zig ediabasd/src/interp/numbers.zig ediabasd/src/root.zig
git commit -m "ediabasd interp: error codes with their names, texts and trap bits; .NET's number parsing, casts and formatting, against the golden vectors"
```

### Task 5: the run-time view of an SGBD (I1)

**Files:**
- Create: `ediabasd/src/interp/container.zig`
- Modify: `ediabasd/src/root.zig`
- Test: in the file, with `testing/sgbd_builder.zig` and upstream's test SGBDs (`testing/ecu.zig`)

**Interfaces:**
- Consumes: `sgbd.xor`, `sgbd.magic`, `sgbd.max_file_bytes`; `ecu_folder.zig`'s name matching for a used file's name; `win1252.eqlIgnoreCase`.
- Produces:

```zig
pub const Error = error{ NotSgbd, FileNotFound, OutOfMemory };
pub const Diagnostic = struct { message: []const u8 = "" };

/// One file: the SGBD itself or one it uses.
pub const Unit = struct {
    name: []const u8,          // the file's name with its extension, lower-cased as upstream names it
    data: []const u8,          // the whole file, still XORed
    file_type: u32,            // 0x10: 1 a .prg, 0 a group
    string_size: u32,          // 0x18 as EdiabasLib reads it (0 means 1024): a job's ArraySize
    bip_version: u32,          // 0x94, ReadVersionInfos's BipVersion; 0 when absent, and for a used file
    uses: []const []const u8,  // 0x7C, the names as written
    /// The decoded byte at `at`, null past the end. The only way code is read.
    pub fn byte(self: *const Unit, at: u32) ?u8;
};

pub const Job = struct { name: []const u8, unit: u16, offset: u32 };

pub const Program = struct {
    units: []const Unit,       // [0] is the file opened, then the files it uses (one level, NAME.prg only; a missing one is left out)
    jobs: []const Job,         // own jobs first, then each used file's; a name already present is left out, and a used file's INITIALISIERUNG and ENDE always
    pub fn job(self: *const Program, name: []const u8) ?*const Job;   // case-insensitive, as GetJobInfo
};

/// Reads a file of the Ecu folder by the name another file uses for it.
pub const Loader = struct {
    ctx: *anyopaque,
    loadFn: *const fn (ctx: *anyopaque, arena: std.mem.Allocator, name: []const u8) Error![]const u8,
    pub fn dir(d: *DirLoader) Loader;    // DirLoader{ io, dir }: NAME.prg, then NAME.grp, matched as ecu_folder.zig matches names
};

pub fn open(arena: std.mem.Allocator, loader: Loader, name: []const u8, diag: *Diagnostic) Error!Program;
```

  It reads the job table, uses list and header fields itself, as `ReadAllUses`, `ReadVersionInfos`, `ReadAllJobs` and `GetJobList` do (`EdiabasNet.cs:4687` to `:4990`), not through `sgbd.parse`: a file EdiabasLib runs must not be refused because the stricter reader dislikes its info section. Everything it reads is bounds-checked.

- [ ] **Step 1: Write the failing tests**

```zig
test "cmd_test1 uses base1: its own jobs first, then base1's that it does not have"   // job("TEST_SHMID").unit names base1.prg; INITIALISIERUNG and ENDE are cmd_test1's own
test "the job order of a file without uses is its job table's, as sgbd.parse reads it"   // all five upstream files' units[0]
test "string size 0 reads as 1024; a file's own value is kept"                           // builder stringSize(0), stringSize(2048)
test "file type and version are the header's"                                            // builder fileType(0); upstream's cmd_test1: version as the trace prints it, BIP=00070100 EDIABAS=00070100
test "a job name is found whatever its case"
test "a used file that is missing"                 // as upstream: read GetJobList for whether open fails or only the lookup does, and pin that with its upstream line
test "uses are read one level deep, as upstream"                 // as built: A uses B, B uses C; C is never asked for (:4842)
test "an offset outside the file is NotSgbd with a message, for each header field read"  // 0x7C, 0x88, 0x94, a job's code offset
test "a job table count that does not fit the file is NotSgbd"
test "Unit.byte is null past the end and decodes with the XOR before it"
```

- [ ] **Step 2: Run, see them fail.** Expected: compile error, no `container.zig`.
- [ ] **Step 3: Implement** as the Interfaces block says.
- [ ] **Step 4: Run until they pass.**
- [ ] **Step 5: Suite (Zig lines), commit**

```sh
git add ediabasd/src/interp/container.zig ediabasd/src/root.zig
git commit -m "ediabasd interp: the run-time view of an SGBD: uses, version, string size, file type and the base-job merge"
```

### Task 6: the machine, its operands and the trace line (I2, I4)

**Files:**
- Create: `ediabasd/src/interp/machine.zig`, `ediabasd/src/interp/operand.zig`, `ediabasd/src/interp/trace.zig`
- Modify: `ediabasd/src/root.zig`
- Test: in the three files, with `testing/best_asm.zig` for instruction bytes

**Interfaces:**
- Consumes: `container.Unit`, `container.Job`, `errors.Code`, `errors.trapBit`.
- Produces, in `machine.zig` (ported from `EdiabasNet`'s `Register`, `StringData` and `Flags` classes, `:1527` to `:2287`, and `SetError`/`RaiseError`, `:4140`):

```zig
/// Raised: an EDIABAS error ended the job (Machine.raised holds it). Failed: any other upstream exception (Machine.failure holds its message).
/// NotPorted: an opcode this engine does not run yet.
/// WriteFailed: the trace writer failed.
pub const OpError = error{ Raised, Failed, NotPorted, OutOfMemory, WriteFailed };
pub const JobKind = enum { own, init, exit, ident };

pub const Flags = struct {
    carry: bool = false, zero: bool = false, sign: bool = false, overflow: bool = false,
    pub fn update(self: *Flags, value: u32, len: u32) void;                       // UpdateFlags
    pub fn setOverflow(self: *Flags, v1: u32, v2: u32, result: u32, len: u32) void;
    pub fn setCarry(self: *Flags, value: u64, len: u32) void;
    pub fn toValue(self: Flags) u32;
    pub fn fromValue(self: *Flags, v: u32) void;
};

/// The process-wide store shmset writes and shmget reads (EdiabasNet.SharedDataDict): keys upper-cased.
pub const SharedMemory = struct { … pub fn init(gpa) …; pub fn deinit …; pub fn set(key, data) !void; pub fn get(key) ?[]const u8; };

pub const Machine = struct {
    arena: std.mem.Allocator,
    ints: [32]u8,                 // B0-BF then A0-AF; I and L registers are views of it (best_asm.reg has the numbers)
    floats: [8]f64,
    strings: [16]StringReg,       // data, length, capacity (StringData)
    flags: Flags,
    stack: std.ArrayList(u8),     // capped at stack_cap
    trap_mask: u32, trap_bit: i32,        // _errorTrapMask, _errorTrapBitNr (-1 none)
    error_last: errors.Code,
    unit: *const container.Unit, pc: u32, job_end: bool,
    kind: JobKind, args: []const u8,      // the active argument bytes
    shared: *SharedMemory,
    raised: errors.Code, failure: []const u8,
    trace: ?*std.Io.Writer,               // where SetError writes its "SetError: NAME" line; the run loop sets it
    // plus what upstream keeps per instance and the handlers of tasks 8 to 12 read (float precision, token separator, …): add each with its upstream field name in a comment

    pub const stack_cap = 65536;
    pub fn init(arena: std.mem.Allocator, shared: *SharedMemory) Machine;                  // a fresh EdiabasNet's state
    /// What ExecuteJobPrivate resets before a job's first instruction (:5750), and nothing else: the integer and float registers stay.
    pub fn beginJob(self: *Machine, unit: *const container.Unit, job: *const container.Job, kind: JobKind, args: []const u8) OpError!void;
    pub fn setError(self: *Machine, code: errors.Code) OpError!void;                       // SetError: the trap bit, and Raised unless masked
    pub fn raise(self: *Machine, code: errors.Code) OpError;                               // RaiseError: SYS_0018 in an exit job (_jobStdExit)
    pub fn fail(self: *Machine, comptime message: []const u8) OpError;                     // upstream's other exceptions, with upstream's message
};
```

- Produces, in `operand.zig` (`Operand`, `:67` to `:600`, and `GetOpArg`, `:6802`):

```zig
pub const Mode = enum(u4) { none, reg_s, reg_ab, reg_i, reg_l, imm8, imm16, imm32, imm_str, idx_imm, idx_reg, idx_reg_imm, idx_imm_len_imm, idx_imm_len_reg, idx_reg_len_imm, idx_reg_len_reg };
pub const Operand = struct {
    mode: Mode,
    …                                                // what GetOpArg stores in OpData1..3
    pub fn isRegister(self: *const Operand) bool;    // upstream's `OpData1.GetType() == typeof(Register)`
    pub fn dataLen(self: *const Operand, m: *Machine, write: bool) OpError!u32;
    pub fn valueMask(self: *const Operand, m: *Machine) OpError!u32;
    pub fn value(self: *const Operand, m: *Machine) OpError!u32;                 // GetValueData()
    pub fn valueLen(self: *const Operand, m: *Machine, len: u32) OpError!u32;    // GetValueData(len)
    pub fn float(self: *const Operand, m: *Machine) OpError!f64;
    pub fn array(self: *const Operand, m: *Machine) OpError![]const u8;          // GetArrayData; valid until the machine is next written
    pub fn string(self: *const Operand, m: *Machine) OpError![]const u8;         // GetStringData: up to the first zero byte
    pub fn setValue(self: *const Operand, m: *Machine, v: u32) OpError!void;     // SetRawData(EdValueType)
    pub fn setValueLen(self: *const Operand, m: *Machine, v: u32, len: u32) OpError!void;
    pub fn setFloat(self: *const Operand, m: *Machine, v: f64) OpError!void;
    pub fn setArray(self: *const Operand, m: *Machine, data: []const u8) OpError!void;
    pub fn setString(self: *const Operand, m: *Machine, s: []const u8) OpError!void;
};
pub const Instruction = struct { addr: u32, next: u32, opcode: u8, a0: Operand, a1: Operand };
/// Reads the instruction at m.pc as ExecuteJobPrivate does (:5797 to :5822), the near-address adjustment for
/// `near` opcodes included (the caller passes whether this opcode's first operand is one). Does not move m.pc.
pub fn decode(m: *Machine, near: *const fn (opcode: u8) bool) OpError!Instruction;
pub fn argsValueLength(a0: *const Operand, a1: *const Operand, m: *Machine) OpError!u32;   // GetArgsValueLength, :7612
```

- Produces, in `trace.zig`: `pub fn writeOp(w: *std.Io.Writer, m: *Machine, addr: u32, mnemonic: []const u8, a0: *const Operand, a1: *const Operand) OpError!void`, the text of `GetOpText` (`:6997`) without the `>` or `<`.

- [ ] **Step 1: Write the failing tests**

```zig
// machine.zig
test "I and L registers are views of the byte file"        // set L0 = 0x44332211: B0..B3 are 11 22 33 44, I0 is 0x2211, I1 is 0x4433; A0 is byte 16, I8 is A0-A1, L4 is A0-A3
test "flags: update, overflow and carry for lengths 1, 2 and 4"   // the three functions' tables, each case with its upstream line
test "flags to a value and back"                           // carry 1, zero 2, sign 4, overflow 8
test "beginJob clears strings, flags, the stack and the trap state, and keeps the integer and float registers"
test "a job's string registers have its file's string size"
test "setError: a masked error sets the trap bit and returns; an unmasked one is Raised with the code; each writes its SetError line to the trace writer"
test "setError of a code with no trap bit uses bit 0"
test "raise in an exit job is SYS_0018"
test "a string longer than its register is BIP_0001, as StringData.SetData"
test "shared memory: keys are upper-cased; a missing key is null"

// operand.zig: one test per addressing mode, each decoding bytes best_asm wrote and then reading and writing through it
test "mode reg_ab, reg_i, reg_l: value, mask, length; a write keeps the register's other bytes"
test "mode reg_s: array, string (to the first zero), setArray, setString"
test "mode imm8, imm16, imm32, imm_str: values; a write is upstream's failure"
test "modes idx_imm to idx_reg_len_reg: the bytes each selects, and a write through each"     // seven modes, seven tests
test "the operand check that tests the wrong field (EdiabasNet.cs:340) is copied"
test "an indexed read past the string's length sees the bytes left there"
test "decode: an instruction's addr and next; a near opcode's imm32 becomes an absolute address"
test "decode past the end of the file is Failed, for the opcode byte, the mode byte and each operand form"
test "a string immediate with a negative length, or longer than the file, is Failed"

// trace.zig: the exact text for one instruction of each operand shape, copied from the reference trace
test "writeOp is GetOpText: registers with their values, immediates with their suffix, strings as text or bytes"
//   e.g. `000000A0: ergi #"DONE", #$1.I`, `0000033C: subb L4: $2, L5: $4`, `000001DB: clear S0: {$FF.B,$FF.B}`,
//   `000001BB: clear S1: { }`, `00000340: pushf`, and an indexed form `move S0[#$3E8]: {…}`; unzip
//   dev/golden/trace-offline.txt.gz to find a line of each shape GetOpArgText (:7014) has, and cover every branch of it
```

- [ ] **Step 2: Run, see them fail.** Expected: compile errors.
- [ ] **Step 3: Implement the three files.** `Machine.init` takes its defaults from EdiabasNet's field initialisers and constructor; list in a comment at the top of `machine.zig` which upstream fields are per instance, which are reset per job, and which this file leaves to plan 3 (results, tables, files, the interface, config).
- [ ] **Step 4: Run until they pass.**
- [ ] **Step 5: Suite (Zig lines), commit**

```sh
git add ediabasd/src/interp/machine.zig ediabasd/src/interp/operand.zig ediabasd/src/interp/trace.zig ediabasd/src/root.zig
git commit -m "ediabasd interp: the machine (registers, flags, stack, traps), the 16 addressing modes, instruction decode and the trace line"
```

### Task 7: the listing, the dev runner, and corpus b

**Files:**
- Create: `ediabasd/src/dev/listing.zig`, `ediabasd/src/dev/run_main.zig`
- Modify: `ediabasd/build.zig` (import `bestdis_listings` = `../dev/golden/bestdis-listings.json`; step `runner`), `ediabasd/src/root.zig` (`pub const dev = struct { pub const listing = …; };`)
- Test: in `listing.zig`; a CLI test in `run_main.zig` as `main.zig`'s run the built executable

**Interfaces:**
- Consumes: `container` (header fields, uses, the job table), `operand.Mode` and the decoder's operand forms, `census listing` and `bestdis-listings.json` from task 3.
- Produces:

```zig
/// BESTDIS's listing of one SGBD (third_party/ediabaslib/Tools/BESTDIS/Program.cs, Main and what it calls), byte for byte as it writes its .b1v or .b1g file.
pub fn write(w: *std.Io.Writer, arena: std.mem.Allocator, data: []const u8) (std.Io.Writer.Error || error{ NotSgbd, OutOfMemory })!void;
```

```
ediabasd-run listing FILE                    the listing to stdout
ediabasd-run listing-hashes DIR --out FILE   census listing-hashes's lines for the same files, in the same order, with an error line for each file census's CheckLayout refuses
```

  `zig build runner` installs `zig-out/dev/ediabasd-run` and depends on the test step; the default install step does not build it. Exit codes: 0, 1 an error, 2 usage.

- [ ] **Step 1: Write the failing tests**

```zig
test "the listing of each of upstream's five test SGBDs has the golden hash and length"   // pins 5
// and in testing/fixtures.zig:
test "fix_core.prg and fix_files.prg are refused, as BESTDIS refuses a file with no version info or uses list"
test "a file shorter than its header, and one whose job table runs past the end, are NotSgbd"
test "ediabasd-run listing-hashes on upstream's folder writes the golden hashes, sorted"      // CLI test
test "ediabasd-run with no command, or an unknown one, is exit 2 with usage on stderr"
```

- [ ] **Step 2: Run, see them fail.**
- [ ] **Step 3: Implement.** Work against the reference text: `$D run --project dev/census -- listing third_party/ediabaslib/EdiabasLib/Test/Ecu/cmd_test1.prg > /tmp/a.txt`, then `diff` with `ediabasd-run listing`. BESTDIS has its own opcode table and operand printer; port those, not EdiabasNet's `GetOpText`.
- [ ] **Step 4: Run until they pass.**
- [ ] **Step 5: Corpus b, at the desk.** Output stays outside the repo.

```sh
$D run --project dev/census -c Release -- listing-hashes ~/ediabas-ecu --out ~/ediabas-ecu-listings-net.txt
(cd ediabasd && zig build runner -Doptimize=ReleaseSafe) && ediabasd/zig-out/dev/ediabasd-run listing-hashes ~/ediabas-ecu --out ~/ediabas-ecu-listings-zig.txt
diff ~/ediabas-ecu-listings-net.txt ~/ediabas-ecu-listings-zig.txt | head -50; wc -l ~/ediabas-ecu-listings-*.txt
```

  Expected: 1,604 lines each and no difference. For each differing file, diff the two listings and find the cause. A cause in the Zig port is fixed, with a test. A cause in BESTDIS (it ignores short reads, so a truncated file lists from stale buffers) is written down with the file's name and what differs, for task 13 and for Ryan to rule on, as M3 results section 4 did. Report the counts: files, identical, error lines, differing, and the wall time of each side.

- [ ] **Step 6: Suite, commit**

```sh
git add ediabasd/src/dev/listing.zig ediabasd/src/dev/run_main.zig ediabasd/build.zig ediabasd/src/root.zig
git commit -m "ediabasd dev runner: BESTDIS's listing in Zig, against the golden hashes; corpus b compared at the desk"
```

### Task 8: the run loop, the Host seam, the core opcodes and the follower

**Files:**
- Create: `ediabasd/src/interp/run.zig`, `ediabasd/src/interp/ops_core.zig`, `ediabasd/src/testing/trace_follow.zig`
- Modify: `ediabasd/build.zig` (imports `trace_offline_gz`, `trace_fixtures_gz`), `ediabasd/src/root.zig`
- Test: in the three files

**Interfaces:**
- Consumes: tasks 4 to 6; the steps file format of task 1.
- Produces, in `run.zig`:

```zig
pub const Handler = *const fn (m: *Machine, ins: *const Instruction) OpError!void;
pub const Kind = union(enum) { core: Handler, host, unimplemented };
pub const Opcode = struct { code: u8, mnemonic: []const u8, near: bool, kind: Kind };
/// Upstream's OcList (EdiabasNet.cs:1949), all 184 entries in its order; null above 0xB7.
pub fn opcode(code: u8) ?*const Opcode;

/// Everything outside the machine. Plan 3 supplies the real one.
pub const Host = struct {
    ctx: *anyopaque,
    execFn: *const fn (ctx: *anyopaque, m: *Machine, op: *const Opcode, ins: *const Instruction) OpError!void,
};
pub const Options = struct {
    host: ?Host = null,                 // none: every host opcode is NotPorted
    trace: ?*std.Io.Writer = null,      // ">" and "<" lines as ExecuteJobPrivate logs them, and "SetError: NAME" lines
    max_steps: ?u64 = null,
};
pub const Outcome = union(enum) {
    done,
    raised: errors.Code,
    failed: []const u8,                                  // upstream's message
    not_ported: struct { opcode: u8, addr: u32 },
    step_limit,
};
/// Runs from m.pc until eoj, an error or a stop (ExecuteJobPrivate's loop, :5796). The caller has called m.beginJob.
pub fn runJob(m: *Machine, options: Options) error{ OutOfMemory, WriteFailed }!Outcome;
```

  A table entry whose handler a later task has not written yet is `.host` in this task's table with a comment naming its task; `run.zig`'s test pins how many entries are `.core`, and each of tasks 9 to 12 raises that pin. As upstream: the `>` line is written before the handler and the `<` line after it with the new `pc`; a handler that raises leaves no `<` line; an opcode above the table or with no upstream handler fails before any line is written, with upstream's messages. `Machine.setError` writes upstream's `SetError: NAME` line to `Machine.trace`, which the run loop sets from `Options.trace` for the length of the job.

- Produces, in `trace_follow.zig`:

```zig
/// The 16 opcodes that change nothing in the machine: executed as nothing. Anything else is NotPorted.
pub const quiet_host: run.Host;
pub const Mismatch = struct { run: []const u8, job: []const u8, line: u32, expected: []const u8, got: []const u8 };
pub const Followed = struct {
    runs: u32, runs_complete: u32, steps: u32,
    opcodes: std.StaticBitSet(256),          // ported (.core) opcodes that ran under comparison
    stopped_at: []const []const u8,          // "results10: tabset", one per run not followed to its end
    mismatch: ?Mismatch,                     // the first line that differs; following stops there
};
/// Follows a steps file: one Machine and one SharedMemory per run, each job begun as its `job` line says and run with
/// quiet_host, every trace line the run loop writes compared with the file's next line as it is written, the job's outcome
/// with its `end` line. A run stops at its first not_ported outcome and is not complete. A job with no `end` line
/// (the reference trace was closed inside it) is compared as far as its lines go and ends the run.
pub fn follow(arena: std.mem.Allocator, loader: container.Loader, steps_gz: []const u8) !Followed;
```

- [ ] **Step 1: Write the failing tests**

```zig
// run.zig
test "the opcode table is upstream's: 184 entries, each code, mnemonic and implemented flag as dev/golden/opcodes.json"
test "the near flag is set for exactly the opcodes upstream marks"      // jump jtsr jc jae jz jnz jv jnv jmi jpl etag jt jnt jg jge jl jle ja jbe
test "37 opcodes are core after this task"                               // the pin; lists them
test "a job of move, a taken jump and eoj: the trace lines and Outcome.done"            // best_asm + SgbdBuilder; the exact trace text
test "an opcode byte above 0xB7 is failed with upstream's message and writes no trace line"
test "an opcode upstream does not implement is failed: Function not implemented"         // jtsr
test "a host opcode with no host is not_ported with its code and address, after its > line"
test "a jump to itself stops at max_steps"
test "a jump outside the file is failed"
test "push until the stack cap is failed, not memory growth"
test "eerr with a trap bit set raises that bit's error; with none it raises BIP_0000"    // read OpEerr for the rule and pin it with its line
test "a masked error does not end the job: SetError line, trap bit set, jt jumps"

// ops_core.zig: per opcode, at least one test of its effect and, where it has them, its flags and its failure on a wrong operand type, each naming the upstream line

// trace_follow.zig
test "the quiet host accepts exactly the 16 quiet opcodes"
test "follow reports the first differing line, with both texts"          // a two-job steps text made in the test, one line altered
test "follow checks a job's end line: ok against a raised error is a mismatch"
test "corpus a: 1 run followed to its end, 615 steps, no mismatch"       // pins runs 125, runs_complete 1, steps 615, 9 opcodes; skipped without the submodule as testing/ecu.zig does
test "the fixtures: CORE_MISC is followed to its end, with no mismatch"   // in testing/fixtures.zig; the run then stops at CORE_STRINGS's first string opcode
```

- [ ] **Step 2: Run, see them fail.**
- [ ] **Step 3: Implement** `run.zig`, the 37 handlers of the Core group in `ops_core.zig` (each `pub fn name(m: *Machine, ins: *const Instruction) OpError!void` with its upstream line in a doc comment), and the follower. gzip is `std.compress.flate` with the gzip container; the steps text is decoded once per test.
- [ ] **Step 4: Run until they pass.** If corpus a does not give 1, 615 and 9, the first mismatch or the list of stops says why: fix the port, not the pin.
- [ ] **Step 5: Suite (Zig lines), commit**

```sh
git add ediabasd/src/interp/run.zig ediabasd/src/interp/ops_core.zig ediabasd/src/testing/trace_follow.zig ediabasd/build.zig ediabasd/src/root.zig
git commit -m "ediabasd interp: the run loop and Host seam, the 37 core opcodes, and a follower that holds each step to the .NET trace"
```

### Task 9: arguments and shared memory

**Files:**
- Create: `ediabasd/src/interp/ops_args.zig`
- Modify: `ediabasd/src/interp/run.zig` (nine entries become `.core`; the pin 46), `ediabasd/src/testing/trace_follow.zig` (pins), `ediabasd/src/root.zig`

**Interfaces:**
- Consumes: `Machine.args`, `Machine.kind`, `Machine.shared`, `numbers.stringToValue`, `numbers.stringToFloat`.
- Produces: handlers `parb parw parl pars parr pary parn shmset shmget` (`OpParl` serves the first three, as upstream's table has it).

- [ ] **Step 1: Write the failing tests**

```zig
test "parl: the argument's value and Zero clear; a missing or empty argument gives 0 and Zero set"   // "hallo;10;3.5" index 2; ";;" index 1; no arguments; index past the end
test "parl of text that is not a number"              // as StringToValue: the value and flags upstream leaves
test "pars: the argument's text; missing is the empty string and the flag upstream sets"
test "parr: the argument as a float"
test "pary: the binary arguments; text arguments read as their bytes"
test "parn: the number of arguments, for none, one, and a trailing empty item"
test "a text opcode on binary arguments reads them as Windows-1252 text"
test "init and exit jobs read the standard arguments the follower gives them"
test "shmset then shmget in a later job of the same run: the bytes, Carry clear; a missing key: empty, Carry set"
test "corpus a: 108 runs followed to their end, 1,447 steps, no mismatch"    // 22 opcodes
```

- [ ] **Step 2: Run, see them fail.** **Step 3: Implement.** **Step 4: Run until they pass.**
- [ ] **Step 5: Suite (Zig lines), commit** `ediabasd interp: the argument opcodes and shared memory; 108 of corpus a's runs follow to their end`

### Task 10: the string opcodes

**Files:**
- Create: `ediabasd/src/interp/ops_string.zig`
- Modify: `run.zig` (pin 59), `trace_follow.zig` (pins), `root.zig`

**Interfaces:**
- Produces: handlers `scmp scat scut slen spaste serase srevrs stoken strcat strcmp strlen setspc ssize`.

- [ ] **Step 1: Write the failing tests**: one per opcode for its plain effect and flags, and one per quirk, named for it with its upstream line:

```zig
test "strcmp sets Zero when the strings differ (quirk)"
test "strcat counts the terminator (quirk)"
test "stoken: each token, the separator setspc set, a token past the end"
test "a result longer than the register is BIP_0001; the register's capacity edge is upstream's (quirk)"
test "bytes above 0x7F and an embedded zero pass through scat, scut, spaste and srevrs unchanged"
test "corpus a: 120 runs followed to their end, 1,710 steps, no mismatch"   // 25 opcodes
test "the fixtures: CORE_STRINGS and CORE_INDEXED are followed to their end"
```

- [ ] **Step 2: Run, see them fail.** **Step 3: Implement.** **Step 4: Run until they pass.**
- [ ] **Step 5: Suite (Zig lines), commit** `ediabasd interp: the 13 string opcodes, quirks included`

### Task 11: arithmetic, logic and shifts

**Files:**
- Create: `ediabasd/src/interp/ops_arith.zig`
- Modify: `run.zig` (pin 75), `trace_follow.zig` (pins), `root.zig`

**Interfaces:**
- Produces: handlers `comp subb adds mult divs addc subc test and or xor not asr lsl lsr asl`.

- [ ] **Step 1: Write the failing tests**: per opcode, its result and all four flags on `B`, `I` and `L` operands at the edges (0, 1, the sign bit, all ones), and:

```zig
test "shift counts are masked to 5 bits as C# does (quirk)"          // 32 shifts by 0, 33 by 1
test "divs divides zero-extended operands (quirk)"                    // $FF.B / 2 on a byte register
test "divs by zero"                                                   // upstream's error
test "mult: where the high half goes, and its flags"
test "addc and subc take the carry in"
test "an immediate first operand is upstream's Invalid type failure"
test "corpus a: 121 runs followed to their end, 33,019 steps, no mismatch"   // 60 opcodes
test "the fixtures: CORE_SHIFTS, CORE_DIVS and CORE_DIV0 are followed to their end"
```

- [ ] **Step 2: Run, see them fail.** **Step 3: Implement.** **Step 4: Run until they pass.**
- [ ] **Step 5: Suite (Zig lines), commit** `ediabasd interp: arithmetic, logic and shifts with upstream's flags`

### Task 12: conversions and floats

**Files:**
- Create: `ediabasd/src/interp/ops_convert.zig`
- Modify: `run.zig` (pin 97; no `.host` entry is left with a task comment), `trace_follow.zig` (final pins), `root.zig`

**Interfaces:**
- Consumes: all of `numbers.zig`.
- Produces: handlers `a2flt a2fix fix2flt fix2hex fix2dez ufix2dez flt2a setflt a2y hex2y y2bcd y2hex flt2fix flt2y4 flt2y8 y42flt y82flt fadd fsub fmul fdiv fcomp`.

- [ ] **Step 1: Write the failing tests**: per opcode its plain effect and flags, and:

```zig
test "a2fix clamps to 32 bits as OpA2Fix does"                        // the CORE_A2FIX inputs
test "flt2a: precision set by setflt, the digit cut upstream makes"   // the CORE_FLOATS values
test "flt2fix of NaN, infinity and a value beyond 32 bits"
test "fdiv by zero; fcomp's flags for less, equal, greater and NaN"
test "flt2y4 and flt2y8 are little-endian IEEE bytes; y42flt and y82flt read them back"
test "corpus a: 122 runs followed to their end, 43,040 steps, no mismatch"   // 75 opcodes; stopped_at is exactly results10, results11, results32, each at tabset or tabcols
test "the fixtures: fix_core is followed to its end; fix_files stops at its first cfgsg"   // pins fix_core's step count
test "every one of the 97 ported opcodes ran under comparison"        // the union of both files' opcode sets
```

- [ ] **Step 2: Run, see them fail.** **Step 3: Implement.** **Step 4: Run until they pass.**
- [ ] **Step 5: Suite (Zig lines), commit** `ediabasd interp: conversions and floats; all 97 opcodes of the core run against the .NET trace`

### Task 13: `ediabasd-run follow`, and the write-up

**Files:**
- Modify: `ediabasd/src/dev/run_main.zig`
- Modify: `docs/native/m3-results.md` (new "Part 3: the interpreter core"), `dev/README.md`, `dev/golden/README.md`, `ediabasd/README.md`, `docs/development.md` (if it lists suites or tools), `docs/superpowers/specs/2026-12-04-native-engine-remaining-roadmap.md`

**Interfaces:**
- Consumes: `trace_follow.follow`.
- Produces:

```
ediabasd-run follow STEPS.gz --ecu DIR [--trace DIR]
```

  Follows a steps file on the SGBDs of DIR and prints one line per run (`results11: stopped at tabset after 1234 steps`, `results12: 345 steps`) and the totals. With `--trace DIR` it writes each run's own `>` and `<` lines to `DIR/<run>.trc`, to be compared with the .NET trace by `node dev/trace-diff.ts` (which shows the instructions before a difference). Exit 0 no mismatch, 1 a mismatch (printed with both lines), 2 usage.

- [ ] **Step 1: Write the failing CLI tests** in `run_main.zig`: `follow` on `dev/golden/trace-offline.txt.gz` and upstream's folder exits 0 and its totals line reads `122 of 125 runs followed to their end, 43040 steps compared`; with `--trace` it writes 125 files; a steps file with one altered line exits 1 and prints both lines; a missing `--ecu` is exit 2.
- [ ] **Step 2: Run, see them fail.** **Step 3: Implement.** **Step 4: Run until they pass.**
- [ ] **Step 5: The desk check with the tools as a person would use them**

```sh
$D run --project dev/coverage -- run --interface offline --trace /tmp/trc-net --out /tmp/a.jsonl
ediabasd/zig-out/dev/ediabasd-run follow dev/golden/trace-offline.txt.gz --ecu third_party/ediabaslib/EdiabasLib/Test/Ecu --trace /tmp/trc-zig
node dev/trace-diff.ts /tmp/trc-net/results12.trc /tmp/trc-zig/results12.trc      # same: N steps
node dev/trace-diff.ts /tmp/trc-net/results11.trc /tmp/trc-zig/results11.trc      # differs at the Zig trace's end, at tabset
```

- [ ] **Step 6: Write the results and bring the documents in line**

  - `docs/native/m3-results.md`, part 3, in part 2's shape: status and date; commands and versions; the suites table with this branch's counts; what was built; the pins table as measured; corpus b's counts and every difference with its ruling or "open, for Ryan"; what was found while porting (each surprise the implementers reported, each quirk with its test's name); the bounds this engine adds; what this does not cover (results, tables, orchestration, corpus c, the three runs that stop).
  - `dev/README.md`: `ediabasd-run` and its three commands, `census listing` and `listing-hashes`, the trace golden files and how to regenerate them. `dev/golden/README.md`: the three new files and the two new sections.
  - `ediabasd/README.md`: the interpreter core exists and is not reachable from the installed binary; the differences list gains the bounds.
  - The roadmap: a section "Amendments from plan 2 (2026-12-05)" holding this plan's "What this plan changes" as built, the "Where things stand" row for M3.3 updated, and "Follow-ups for plan 3": the pins to raise to 125 and 58,920, run-time tables, `date`'s week of year, `run --jobs … --out` for the runner, a reference for the jobs of `results11` after `TEST_CFG_FLAGS` (the trace closes there), the `<ECU>` substitution in the follower, and anything the reviews of this plan leave.
  - Check every count in those documents against a command's output run in this step.

- [ ] **Step 7: The whole suite, every line of it; `dev/check-no-bmw-files.sh`; commit**

```sh
git add ediabasd/src/dev/run_main.zig docs/native/m3-results.md dev/README.md dev/golden/README.md ediabasd/README.md docs/development.md docs/superpowers/specs/2026-12-04-native-engine-remaining-roadmap.md
git commit -m "M3 results, part 3: the interpreter core; ediabasd-run follow; dev README and roadmap brought in line"
```

---

## Left to the builder

How the opcode handlers share helpers; the layout of `Operand`'s private fields; whether `SharedMemory` copies or borrows; the listing writer's internal structure; how the follower decodes gzip; test helper names.
