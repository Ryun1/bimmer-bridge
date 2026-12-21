# Zig BMW-FAST Link (P3, units L1 to L5) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The Zig interpreter's interface opcodes can talk BMW-FAST and KWP2000\* through `kline.Session`, making exactly the cable calls the .NET engine makes, and a job run on a recording gives the result sets the .NET engine gives on the same recording. The link is only ever given a replay session here; nothing can open a device.

**Architecture:** A new `ediabasd/src/link/` ports the external-transport path of `EdInterfaceObd.cs`: the parameter tables (`params.zig`), the send, receive and transact loops (`obd.zig`), and `live.zig`, which implements plan 3's interface table over them. The link never opens a session: it is handed an `Opener`, and the only opener that exists in this plan opens a recording and lives under `src/testing/`. The proof is strict replay: `dev/golden/link-cases.json` holds every cable call the .NET engine made for each scenario, and the Zig link must make the same calls with the same values, in order. Above that, the dev runner runs job lists on recordings and its records are compared with the .NET engine's.

**Tech Stack:** Zig 0.16 (`ediabasd/`, calling `kline/`'s Zig module directly), C# on .NET 10 for the reference side (`engine/EdiabasLib.Native.Tests`, `dev/coverage`, `dev/gate-screen`), TypeScript on Node 24 (`dev/telegrams*.ts`).

**Spec:** [docs/superpowers/specs/2026-12-04-native-engine-remaining-roadmap.md](../specs/2026-12-04-native-engine-remaining-roadmap.md), phase P3 (units L1 to L5, "Other concepts", its "Pass" line), decision J, the anti-goals, "Amendments from the P1 plan" (H5, H6) and "Follow-ups the P1 reviews left for later plans: Plan 4". It builds on [the jobs-and-outside plan](2026-12-05-zig-interpreter-jobs-outside.md) (plan 3), whose interface table it implements.

## What this plan changes in the roadmap's P3

Found while reading upstream, the .NET binding, the golden files and the recordings. Task 12 records these in the roadmap's amendments.

- **L1's last sentence is wrong.** "Any concept other than `0x010F` is refused here before libkline is asked" contradicts the "Other concepts" paragraph below it and decision J. What is built: every parameter block is declared to libkline first, as `KlineInterface.cs:27` does, then parsed. `0x010F` and `0x010D` have a transport; every other concept answers what EdiabasLib answers for it on this cable, except D-CAN.
- **`xsetpar`'s element width is plan 3's** (`ops_iface.commParams`), with the opcode. L1 here starts at the parsed block.
- **There is no KWP2000\* link case.** All 20 cases of `link-cases.json` are BMW-FAST. Task 1 adds 5, written by hand and answered by the .NET engine.
- **"Other concepts" has no reference either.** Task 1 adds `dev/golden/concept-cases.json`: for each concept number EdiabasLib's setter knows and a few it does not, what the .NET engine answers and which cable calls it makes.
- **Upstream reads a KWP2000\* block one element past the length it checks** (`EdInterfaceObd.cs:775` asks for 7, `:789` reads index 7). A block of exactly 7 ends the job with .NET's own exception. Copied as a failure, with a test named for it.
- **The interface opcodes have no step-level reference on the live interface.** Task 1 adds traces of plan 3's tail job list and fixtures on an empty replay.
- **M2's recordings, as counted on disk today:** 26 sessions in 14 files under `~/m2/b`, `c` and `d` (2, 20 and 4), 8 of the files holding 2 or 3 sessions. The roadmap's "8 of 21" counted files outside the three trips. Only trip D's 4 sessions have receives with a `want`; B and C's 22 are replayed through a recording derived by the .NET engine, as the P1 amendments describe.
- **`coverage run` takes one recording for a whole job list.** Corpus e is one job per session, so both runners gain `--replay-dir` (a recording per run).
- **Corpus d cannot be byte-identical as the gate screen writes it today**: its report carries .NET exception text. `gate-screen` gains `--rows FILE`, a row format both engines can write.
- **Corpus d has one class of expected difference**: an SGBD that sets D-CAN (`0x0110`). The .NET engine runs it; the Zig engine answers `IFH-0014` and sends nothing (decision J). Such rows are counted, and Ryan sees the list.
- **The link gets its session from an opener.** The D1 test is narrowed to "only `src/link/` and `src/testing/replay.zig` name libkline's cable-opening parts", and three tests are added beside it (task 4): nothing names the device open, the replay open is named in one test file, and the installed front does not reach the link.

## Global Constraints

- Nothing in this plan talks to a car or opens a device. No task runs `ediabasd job` or `jobs`, the `kline` CLI against a device, or any `bimmer-bridge` MCP tool. Never `ssh ediabas-vm`. `~/m2` and `~/ediabas-ecu` are read by tasks 10 and 11 only, which write only outside the repo.
- **The roadmap's anti-goals are tested, not promised.** No commit lets the Zig engine open a real device: no file under `ediabasd/src/` names `kline.Session.openDevice` or `openDeviceOpts`. No replay switch reaches the installed binary: the replay open is named only in `ediabasd/src/testing/replay.zig`, and `front.zig`, `main.zig`, `stdio.zig` and `health.zig` name nothing of `link/`, `interp/` or `dev/`, and of `testing/` only the SGBD builder `front.zig`'s tests use today. `job` and `jobs` still answer `no_interpreter`. The latch write, the gate identity check and the holder check belong to plan 5, with the device opener.
- `kline/` and `gate/` are not modified. If a task finds it must change libkline (the recorder's one-file-per-second naming is the known candidate, task 11), stop and report: that is a device-path change.
- `third_party/ediabaslib` stays unmodified at its pinned commit (`5e9efc532`).
- No BMW file enters the repo (`dev/check-no-bmw-files.sh` before every commit). No recording made at the car, no result of one, no VIN and no per-file fact from the owner's Ecu folder enters the repo or a commit message: only totals. Hand-written recordings use the telegrams `link-cases.json` already uses.
- The port is 1:1 from EdiabasLib and from the .NET binding (`engine/EdiabasLib.Native/KlineInterface.cs`, `KlineTransport.cs`), quirks included. Every function's doc comment names its upstream function and line. Line numbers here are for `EdiabasLib/EdiabasLib/EdInterfaceObd.cs` (`Obd:`) and `EdInterfaceBase.cs` (`Base:`) at the pinned commit. Where upstream's behaviour looks wrong, copy it and add a test named for the quirk.
- Wrapping arithmetic is written explicitly. Upstream casts parameters to `int`: a value above `0x7FFFFFFF` is negative there, and the port says what it does with it. No `unreachable`, `@intCast` that can fail, or unchecked slice on anything derived from a parameter block, a request telegram or bytes received.
- Time and sleep go through `interp/clock.zig`. Tests use `clock.Fixed`; no test sleeps.
- The C# result is the reference for every golden file. A golden file's `given` is written by hand; its `expect` only by its .NET test under `BIMMER_WRITE_FIXTURES=1`. Golden files hold no path, clock value or process id.
- A pinned count in a test is changed only together with a written reason. Where this plan says "measured in task N", the builder measures it on the .NET side first and pins it on both.
- Zig is `/opt/homebrew/bin/zig` (0.16). .NET is `DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec` with `/opt/homebrew/opt/dotnet@10/bin/dotnet` (called `$D` below).
- Branch `native/zig-6-bmw-fast-link` off `main` (after plan 3 has merged), in a worktree; one pull request. Commit messages: a component, a colon, a plain sentence. Commit after each task; never `git add -A` (name the files).
- Suite commands, used by every task's last step:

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

1. **An answer that lies about its length**: a header whose length byte promises more than arrives, the 16-bit form with a length up to `0xFFFF` against the 2,048-byte buffer (`Obd:113`), a length of 0, a telegram that ends inside its checksum. The transmit ends in the error upstream gives; nothing is written past the buffer. Task 5, `test "transact: a length the buffer cannot hold, or bytes that never come, end in upstream's error and never write past the buffer"`.
2. **A request the SGBD built badly**: empty (a receive only), shorter than its own header, a length byte that disagrees with the array, longer than the buffer (`IFH-0031`). Nothing is read outside the request. Task 5, `test "transact: a request shorter than its header, or whose length byte disagrees with it, is handled as upstream handles it"`.
3. **`7F xx 78` without end**: pending answers from many source addresses (the dictionary is bounded by the 256 addresses), a module that answers pending past `RetryNr78`, pending and then silence. Task 5, `test "nr78: pending past the limit ends the transmit; the count is per source address"`.
4. **A session that fails or latches in the middle of a job**: a refused send and then further calls, a refused concept and then a transmit, a receive error after a good echo. The first failure's reason is kept; a latched session makes no further cable call that upstream would not make. Tasks 4 and 8, `test "the first failure's reason is kept; a later timeout does not replace it"` and `test "a refused concept latches: the job gets IFH-0041 and the calls are the reference's"`.
5. **Parameter blocks at their edges**: empty, shorter than its concept needs, exactly 7 for KWP2000\*, a baud of 0, a timeout of 0 or above `0x7FFFFFFF`, checksum flags with unknown bits. Task 3, `test "parse: every block of concept-cases.json answers what the .NET engine answers"`.

---

## File structure

```
engine/EdiabasLib.Native.Tests/LinkCasesTests.cs      5 KWP2000* cases: 25 in all                     (task 1)
engine/EdiabasLib.Native.Tests/ConceptCasesTests.cs   writes and checks concept-cases.json            (task 1)
dev/golden/link-cases.json                            regenerated: 25 cases                           (task 1)
dev/golden/concept-cases.json                         new                                              (task 1)
dev/golden/tail-replay.jsonl, fixtures-replay.jsonl,
           trace-tail-replay.txt.gz, trace-fixtures-replay.txt.gz   new: the live interface on an empty replay (task 1)
dev/coverage/Program.cs                               --replay-dir, --strict-replay-dir; the lenient-mismatch warning (task 2)
dev/telegrams-lib.ts, dev/telegrams.ts                split: one file per session                     (task 2)
ediabasd/src/interp/errors.zig                        ifh_0018, ifh_0019, ifh_0031, ifh_0041          (task 3)
ediabasd/src/link/params.zig                          L1: the two concept tables, every other concept's answer (task 3)
ediabasd/src/link/obd.zig                             L2 to L5: the line, send, receive, transact, retries (tasks 4 to 7)
ediabasd/src/link/live.zig                            the interface table over obd.zig                (task 8)
ediabasd/src/testing/replay.zig                       opens recordings for tests and the dev runner   (task 4)
ediabasd/src/testing/link_cases.zig                   reads and runs link-cases.json and concept-cases.json (tasks 3, 4)
ediabasd/src/root.zig                                 the link module; D1 narrowed; the structure tests (task 4)
ediabasd/src/dev/run_jobs.zig, run_main.zig           run --interface replay and its recording flags  (task 9)
ediabasd/src/testing/trace_follow.zig                 Setup.interface gains replay                    (task 9)
dev/gate-screen/Program.cs                            --rows                                           (task 10)
dev/coverage.Tests/GateRowsTests.cs, dev/golden/gate-rows.jsonl   the gate fixtures' rows from the .NET tool (task 10)
ediabasd/src/testing/fixtures.zig                     fix_gate.prg, fix_gate_dcan.prg                 (task 10)
ediabasd/src/dev/gate_screen.zig                      the gate screen on the Zig engine               (task 10)
dev/m2-corpus.ts, dev/test/m2-corpus.test.ts          M2's sessions as a job list with a recording per run (task 11)
ediabasd/README.md, dev/README.md, dev/golden/README.md, docs/native/m3-results.md,
docs/superpowers/specs/2026-12-04-native-engine-remaining-roadmap.md            (task 12)
```

## What is ported, and what judges it

`Obd:` lines are the pinned `EdInterfaceObd.cs`. The link cases are named as `LinkCasesTests.cs` names them.

| Unit | Upstream | Link cases that judge it |
|---|---|---|
| L1 parameters | the setter `Obd:390`; KWP2000\* `:774`; BMW-FAST `:801`; D-CAN `:828`; `EvalChecksumPar` `:3013` | `concept-cases.json` (task 1) |
| L2 link | `SendData` `:3241`, `:3320`; `ReceiveData` `:3381`; `AddRecTimeout` 20 `:158`; `EchoTimeout` 100 `:164`; buffer 0x800 `:113` | the set-up calls of every case (`concept`, `line`, `dtr`, `rts`, `interbyte`); "refused write" |
| L3 transact | `TransmitData` `:1674`; `TransBmwFast` `:3768`; `TransKwp2000` `:4110`; `Nr78DictAdd` `:3719`, `Nr78DictRemove` `:3743` | "ident answered", "800 ms module", "no echo", "wrong echo", "no answer", "short answer", "bad checksum", "length in byte 3", "16-bit length", the four "response pending" cases, "pending from another address", "two functional answers", "header that is not a response" (15) |
| L4 retries, constants | `ObdTrans` `:3632`; `GetDsrState` `:2905`; `BatteryVoltage` `:1113`; `IgnitionVoltage` `:1134`; `State` `:1082`; `KeyBytes` `:1005`; `LoopTest` `:1098`; `InterfaceReset` `:1652` | "a retry that succeeds", "a retry that is not made after an echo failure", "DSR high", "DSR low" (4) |
| L5 KWP2000\* | `TransKwp2000S` `:4762`; `TelLengthKwp2000S` `:4861`; the XOR checksum `:4984` | the 5 cases task 1 adds |

Pins this plan starts from: `link-cases.json` has 20 cases, all with parameters `[271, 115200, 1200, 20, 10, 2, 5000]`; `coverage-replay.jsonl` has 217 records and differs from `coverage-offline.jsonl` in one, `results11`'s `TEST_IFACE_FLAGS` (on the empty replay: `XTYPE` "OBD", `XVERS` 209, `XBATT` 0, `XIGNIT` 0, `XSTATE` `0030`, `XSEND` error 13); the gate screen under policy 5 held 908 jobs of 49 SGBDs (617 let through, 243 refused, 48 sending nothing); the session job lists hold 1, 20 and 2 jobs (`dev/m2/session-b.json`, `session-c.json`, `session-d-warm.json`).

---

### Task 1: The references the link needs and does not have

**Files:**
- Modify: `engine/EdiabasLib.Native.Tests/LinkCasesTests.cs`, `dev/golden/link-cases.json`, `dev/coverage.Tests/GoldenTests.cs`, `dev/coverage.Tests/TraceGoldenTests.cs`
- Create: `engine/EdiabasLib.Native.Tests/ConceptCasesTests.cs`, `dev/golden/concept-cases.json`, `dev/golden/tail-replay.jsonl`, `fixtures-replay.jsonl`, `trace-tail-replay.txt.gz`, `trace-fixtures-replay.txt.gz`

**Interfaces:**
- Consumes: `KlineTransport.Replay(path, strict, recordDir)`, `KlineInterface`, `EdiabasFactory.Create`, `Recordings` (the tests' temp recordings), plan 3's `dev/coverage/tail-jobs.json` and `fixture-jobs.json`, `coverage run --interface replay --trace`.
- Produces: 5 new cases at the end of `link-cases.json`, in this order, with `LinkCasesTests.Names` and its count (25) to match:

```
"KWP2000*: answered"
"KWP2000*: no answer"
"KWP2000*: wrong echo"
"KWP2000*: bad checksum"
"KWP2000*: response pending, then the answer"
```

Their `given.params` is a hand-written block of 8: `[269, 9600, 1200, 20, 10, 5, 2, 5000]` (concept, baud, TimeoutStd, Regen, TelEnd, Interbyte, RetryNr78, TimeoutNr78, as `Obd:774` reads them). Their request is a read the gate lets through under `0x010D`; `gate/src/rule.zig`'s tests near line 171 show the framing (length in byte 3, an XOR checksum).

`dev/golden/concept-cases.json`:

```json
{ "comment": "…", "cases": [
  { "name": "0x010F, full block", "given": { "params": [271, 115200, 1200, 20, 10, 2, 5000] },
    "expect": { "error": "EDIABAS_ERR_NONE", "failed": false, "lastReason": "Ok", "refusal": null,
                "strict": [ { "op": "concept", "params": [271, 115200, 1200, 20, 10, 2, 5000] }, { "op": "line", "baud": 115200, "bits": 8, "parity": "none" } ] } } ] }
```

`error` is `ErrorCodeLast` after `CommParameter = params` on a connected interface over an empty replay; `failed` is true when the setter threw; `refusal` is the gate's reason when the transport latched; `strict` is every cable call, as in `link-cases.json` (the example's values are illustrative).

- [ ] **Step 1: Write `given` for the 5 link cases and for the concept cases.** Concept cases, one or more per row:

| Block | Why |
|---|---|
| empty; `[271]` | the length checks before the switch |
| `0x010F`: 6, 7 and 8 values; checksum flags 0, 1, 2, 3 and 4 at index 7 | `Obd:801`, `:3013` |
| `0x010D`: 6, 7, 8 and 22 values; checksum flags at index 21 | `Obd:774`; exactly 7 is the over-read |
| `0x0110`, full block | D-CAN: the .NET engine accepts it; the Zig engine will not |
| `0x0000`, `0x0001`, `0x0002`, `0x0003`, `0x0005`, `0x0006`, `0x010B`, `0x010C`, each short and long enough | what EdiabasLib answers for a concept the Zig engine has no transport for (`Obd:497` to `:773`) |
| `0x000E`, `0x000F`, `0x0111`, `0xFFFF` | the default branch; the first two occur in the owner's folder |
| `0x010F` with baud 0; with TimeoutStd `0xFFFFFFFF` | Review Focus 5 |

- [ ] **Step 2: Write the failing .NET tests.** `LinkCasesTests`: the count becomes 25 and `Names` gains the five. `ConceptCasesTests`: `Fixture_is_what_the_engine_gives`, `Every_case_name_is_unique`, `A_refused_concept_latches_and_the_job_gets_IFH_0041` (asserts the DS2 and `0x010C` cases' `error` and non-null `refusal`), `An_unknown_concept_is_IFH_0014`. `GoldenTests`: `Tail_replay_is_what_the_engine_gives`, `Fixtures_replay_is_what_the_engine_gives`. `TraceGoldenTests`: `Trace_tail_replay_is_what_the_engine_gives`, `Trace_fixtures_replay_is_what_the_engine_gives`, and a pin test for each with its steps and runs.
- [ ] **Step 3: Run; expect failures. Step 4: Write `expect`** (`BIMMER_WRITE_FIXTURES=1 $D test engine/EdiabasLib.Native.Tests`, then `dev/coverage.Tests`), and put the measured steps and runs into the two pin tests.
- [ ] **Step 5: Read the new references once by eye.** The 5 KWP2000\* cases' `strict` lists show `line` with parity even, `dtr` off, an `interbyte` of 5 before each send, and the checksum the .NET engine appended; "response pending" shows whether `TransKwp2000S` counts pending answers at all (if it does not, rename the case to what it shows and say so in the write-up). In `concept-cases.json`: DS2 and `0x010C` are `EDIABAS_IFH_0041` with a refusal; `0x0001` to `0x0003` are `EDIABAS_IFH_0006`; the default branch is `EDIABAS_IFH_0014`; the 7-value `0x010D` block is `failed`. Any that reads otherwise is right and this plan is wrong: note it for task 12. In the two traces every one of the 23 interface opcodes has a `>` line.
- [ ] **Step 6: Suite and commit.**

```sh
git add engine/EdiabasLib.Native.Tests/LinkCasesTests.cs engine/EdiabasLib.Native.Tests/ConceptCasesTests.cs dev/golden/link-cases.json dev/golden/concept-cases.json dev/coverage.Tests/GoldenTests.cs dev/coverage.Tests/TraceGoldenTests.cs dev/golden/tail-replay.jsonl dev/golden/fixtures-replay.jsonl dev/golden/trace-tail-replay.txt.gz dev/golden/trace-fixtures-replay.txt.gz
git commit -m "golden: KWP2000* link cases, every concept's answer, and the interface opcodes traced on an empty replay"
```

### Task 2: The P1 follow-ups: a warning, a recording per run, a split

**Files:**
- Modify: `dev/coverage/Program.cs`, `dev/coverage.Tests/RunTests.cs`, `dev/telegrams-lib.ts`, `dev/telegrams.ts`, `dev/README.md`
- Create: `dev/test/telegrams-split.test.ts`

**Interfaces:**
- Consumes: `KlineTransport.ReplayMismatch`, `ReplayRemaining`, `ReplayOpens`; `StrictReplay.Problem`; `kline/src/recording.zig`'s event format (an `open` event starts a session).
- Produces:

```
coverage run … [--replay FILE | --strict-replay FILE | --replay-dir DIR | --strict-replay-dir DIR] [--record DIR]
node dev/telegrams.ts split FILE… --out DIR
```

`--replay-dir DIR`: run `R` replays `DIR/R.jsonl`; a run with no file is a failure of that run (exit 1 at the end, the other runs still run). With `--record OUT`, run `R`'s recording is written under `OUT/R/` and, when that folder ends up holding exactly one file with one `open`, moved to `OUT/R.jsonl`; otherwise the run is reported (exit 3). A lenient replay (`--replay` or `--replay-dir`) that ends a run with a mismatch prints, to stderr, `coverage: <run>: the lenient replay mismatched: <text>` and, with `--record`, `the recording written holds only the calls before it`; the exit code stays as it was.

```ts
// telegrams-lib.ts
/** One array of lines per session: a session starts at each "open" event. Lines before the first open go with the first session. */
export function splitSessions(lines: string[]): string[][];
```

`split` writes `DIR/<stem>-s<N>.jsonl` (N from 1) for each input file, including files with one session, and prints one line per input: `<file>: N sessions`.

- [ ] **Step 1: Write the failing tests.** .NET: `A_lenient_replay_that_mismatched_warns_and_names_the_run`, `Replay_dir_gives_each_run_its_own_recording`, `Replay_dir_with_a_missing_recording_fails_that_run_only`, `Record_under_replay_dir_writes_one_recording_per_run`, `Two_recording_options_together_are_a_usage_error`. Vitest: `splitSessions: three opens are three sessions, each starting at its open`, `splitSessions: a file with one open is one session, unchanged`, `splitSessions: a line that is not JSON stays in its session`, `split writes <stem>-s<N>.jsonl and reports the count`.
- [ ] **Step 2: Run; expect failures. Step 3: Implement. Step 4: Run; expect them to pass.**
- [ ] **Step 5: `dev/README.md`**: the re-record recipe's first command now shows its own problem; the two new flags; `telegrams split`.
- [ ] **Step 6: Suite and commit.** `git add dev/coverage/Program.cs dev/coverage.Tests/RunTests.cs dev/telegrams-lib.ts dev/telegrams.ts dev/test/telegrams-split.test.ts dev/README.md`; message `coverage: a recording per run and a warning on a lenient mismatch; telegrams: split a recording by session`.

### Task 3: L1, the parameter tables

**Files:**
- Create: `ediabasd/src/link/params.zig`, `ediabasd/src/testing/link_cases.zig`
- Modify: `ediabasd/src/interp/errors.zig`, `ediabasd/src/root.zig`

**Interfaces:**
- Consumes: `errors.Code`, `errors.ifh_0006`, `ifh_0014`; `dev/golden/concept-cases.json`.
- Produces:

```zig
// errors.zig
pub const ifh_0018: Code = @enumFromInt(28);
pub const ifh_0019: Code = @enumFromInt(29);
pub const ifh_0031: Code = @enumFromInt(41);
pub const ifh_0041: Code = @enumFromInt(51);

// link/params.zig
pub const Concept = enum(u32) { kwp2000_star = 0x010D, bmw_fast = 0x010F };
pub const Parity = enum { none, even };
/// EvalChecksumPar, Obd:3013.
pub const Checksum = struct { by_user: bool = false, no_check: bool = false };
/// The Par* fields the setter fills (Obd:390). Times in milliseconds, as upstream's int.
pub const Params = struct {
    concept: Concept,
    baud: u32,
    parity: Parity,
    dtr: bool,                 // ParSendSetDtr is !HasAdapterEcho; the cable echoes, so DTR on for BMW-FAST (Obd:801), off for KWP2000* (Obd:774)
    timeout_std: i32,
    regen_time: i32,
    timeout_tel_end: i32,
    interbyte_time: i32,       // 0 for BMW-FAST
    retry_nr78: i32,
    timeout_nr78: i32,
    checksum: Checksum,
};
pub const Parsed = union(enum) {
    params: Params,
    /// SetError(code) and nothing more: the line is not touched.
    raise: errors.Code,
    /// A concept EdiabasLib has a transport for and this engine does not, which the gate refuses:
    /// the setter goes on to the line, which the latched session refuses (IFH-0041).
    upstream_only,
    /// The setter threw (the 7-value KWP2000* block).
    failed: []const u8,
};
pub fn parse(block: []const u32) Parsed;

// testing/link_cases.zig
pub const ConceptCase = struct { name: []const u8, params: []const u32, @"error": []const u8, failed: bool, last_reason: []const u8, refusal: ?[]const u8, strict: []const std.json.Value };
pub fn readConceptCases(arena: std.mem.Allocator, json: []const u8) ![]const ConceptCase;
```

- [ ] **Step 1: Write the failing tests** in `params.zig`:

```zig
test "parse: BMW-FAST reads baud, TimeoutStd, Regen, TelEnd, RetryNr78, TimeoutNr78 from 1 to 6; 8N1, DTR on, no inter-byte time" {}   // Obd:801
test "parse: KWP2000* reads TimeoutStd 2, Regen 3, TelEnd 4, Interbyte 5, RetryNr78 6, TimeoutNr78 7; 8E1, DTR off" {}                 // Obd:774
test "parse: a KWP2000* block of exactly 7 fails, as upstream's read of index 7 throws" {}                                            // the quirk, Obd:775 and :789
test "parse: checksum flags: bit 0 clear is by-user, bit 1 set is no-check; a value upstream refuses is IFH-0041" {}                  // Obd:3013
test "parse: D-CAN is IFH-0014 here, where the .NET engine accepts it" {}                                                             // decision J; the one case whose expect this test does not follow
test "parse: every block of concept-cases.json answers what the .NET engine answers" {}                                               // Review Focus 5: error, failed, and upstream_only where the case has a refusal
test "parse: a parameter above 0x7FFFFFFF is the negative number upstream's cast makes" {}
```

- [ ] **Step 2: Run; expect compile failures.**
- [ ] **Step 3: Implement.** For concepts `0x0000` to `0x0006`, `0x010B` and `0x010C`, port only the checks that decide the error (`Obd:497` to `:773`), not their transports. `parse` takes no session and makes no call: what is declared to libkline, and when, is task 4's.
- [ ] **Step 4: Run; expect the seven to pass. Suite and commit.** `git add ediabasd/src/link/params.zig ediabasd/src/testing/link_cases.zig ediabasd/src/interp/errors.zig ediabasd/src/root.zig`; message `link: the BMW-FAST and KWP2000* parameter tables, and every other concept's answer`.

### Task 4: L2, the link over a session; the structure tests

**Files:**
- Create: `ediabasd/src/link/obd.zig`, `ediabasd/src/testing/replay.zig`
- Modify: `ediabasd/src/testing/link_cases.zig`, `ediabasd/src/root.zig`

**Interfaces:**
- Consumes: `kline.Session` (`setConcept(params: []const u32) Reason`, `setLine(LineSettings) Reason`, `setDtr(bool) Reason`, `setRts(bool) Reason`, `setInterByte(ms: u32) Reason`, `purge() Reason`, `send(bytes) Reason`, `receive(buf, timeout_ms, tel_end_ms) Reason`, `getDsr(*bool) Reason`, `cancel(bool)`, `lastError()`, `replayMismatch()`, `replayRemaining()`, `close()`, the fields `latched` and `refusal`), `kline.session.Reason`, `ReplayOptions`, `RefusalInfo`, `kline.port.LineSettings`; `clock.Clock`; `params.Params`, `params.parse`.
- Produces:

```zig
// link/obd.zig
pub const trans_buffer_size = 0x800;     // Obd:113
pub const add_rec_timeout = 20;          // Obd:158
pub const echo_timeout = 100;            // Obd:164
/// EdInterfaceObd's external-transport state over one open session.
pub const Obd = struct {
    pub fn init(arena: std.mem.Allocator, session: *kline.Session, clock: clock.Clock) Obd;
    /// The setter, Obd:390, with KlineInterface.cs:27's order: the block is declared to libkline
    /// first, whatever it is; then parsed; then the line, DTR, RTS off and inter-byte time 0.
    pub fn setCommParameter(self: *Obd, block: []const u32) SetResult;
    pub fn clearCommParameter(self: *Obd) void;                    // CommParameter = null
    pub fn sendData(self: *Obd, bytes: []const u8) bool;           // Obd:3241, :3320: inter-byte time, purge, send
    pub fn receiveData(self: *Obd, buf: []u8, timeout: i32, timeout_tel_end: i32) bool;   // Obd:3381: both timeouts + 20
    pub fn lastReason(self: *const Obd) kline.session.Reason;      // KlineTransport.LastReason
    pub fn refusal(self: *const Obd) ?kline.session.RefusalInfo;
    pub fn params(self: *const Obd) ?params.Params;
};
pub const SetResult = union(enum) { ok, raise: errors.Code, failed: []const u8 };
/// What an opener answers (task 8's Opener; testing/replay.zig's open).
pub const OpenResult = union(enum) { session: *kline.Session, failed: kline.session.Reason };
pub fn reasonName(r: kline.session.Reason) []const u8;       // "Ok", "GateRefused", … as KlineReason spells them

// testing/replay.zig
pub const Options = struct { strict: bool = false, record_dir: ?[]const u8 = null };
/// The only place a recording is opened in place of a cable.
pub const Replay = struct {
    pub fn init(gpa: std.mem.Allocator, path: []const u8, options: Options) Replay;
    pub fn open(self: *Replay) link.obd.OpenResult;   // each call opens the recording from its first event
    pub fn opens(self: *const Replay) u32;
    pub fn mismatch(self: *const Replay) ?[]const u8;
    pub fn remaining(self: *const Replay) usize;
    pub fn deinit(self: *Replay) void;
};

// testing/link_cases.zig
pub const Call = union(enum) { transmit: []const u8, battery, ignition, state };
pub const LinkCase = struct { name: []const u8, params: []const u32, repeats: u32, recording: []const std.json.Value, calls: []const Call, results: []const []const u8, last_reason: []const u8, strict: []const std.json.Value };
pub fn readLinkCases(arena: std.mem.Allocator, json: []const u8) ![]const LinkCase;
pub fn writeRecording(io: std.Io, dir: std.Io.Dir, name: []const u8, events: []const std.json.Value) ![]const u8;   // JSON lines with t_us 0, as LinkCasesTests.JsonLines
```

- [ ] **Step 1: Write the failing tests.** In `root.zig`, replacing "D1: no source file reaches the parts of libkline that open the cable":

```zig
test "D1: only src/link/ and src/testing/replay.zig name the parts of libkline that open the cable" {}   // the same five needles, built from pieces
test "no source file names libkline's device open" {}                                                   // "openDevice", built from pieces
test "the replay open is named only in src/testing/replay.zig" {}                                        // "openReplay", built from pieces
test "front.zig, main.zig, stdio.zig and health.zig name nothing of link, interp or dev, and of testing only sgbd_builder" {}   // as an import path or through the ediabasd module
test "outside link/, interp/, dev/ and testing/, no source file holds the word replay" {}                // today's count is 0
```

In `obd.zig` and `link_cases.zig`:

```zig
test "link-cases.json reads: 25 cases, the names in LinkCasesTests' order" {}
test "setCommParameter, BMW-FAST: concept, line 115200 8N1, DTR on, RTS off, inter-byte 0, in that order" {}     // "ident answered"'s first five strict events, replayed strictly
test "setCommParameter, KWP2000*: concept, line 9600 8E1, DTR off, RTS off, inter-byte 0" {}                     // "KWP2000*: answered"'s first five
test "setCommParameter: a line the session refuses is IFH-0041" {}                                              // Obd: SetConfig's failure
test "setCommParameter: every block of concept-cases.json makes the reference's calls and gives its error" {}   // strict replay of expect.strict; D-CAN excepted by name
test "sendData sets the inter-byte time, purges, then sends" {}
test "receiveData adds 20 ms to both timeouts" {}                                                                // the recv events' timeout_ms and tel_end_ms
test "link case: refused write" {}                                                                               // IFH-0003 is task 5's; here: the calls end at the refusal and lastReason is GateRefused
test "the first failure's reason is kept; a later timeout does not replace it" {}                                // Review Focus 4; KlineTransport.cs:121
```

- [ ] **Step 2: Run; expect failures.**
- [ ] **Step 3: Implement.** For `upstream_only`, the calls after the refused declaration are whatever `concept-cases.json`'s `strict` list holds for DS2 and `0x010C`: if the .NET engine's refused `line` call is in the list, make it (with the baud and parity the block gives that concept); if not, raise `IFH-0041` without it. `obd.reasonName` is the only mapping between Zig's and C#'s reason spellings; `link_cases.zig` never names a libkline type itself (the D1 test would find it).
- [ ] **Step 4: Run; expect the fourteen to pass. Suite and commit.** `git add ediabasd/src/link/obd.zig ediabasd/src/testing/replay.zig ediabasd/src/testing/link_cases.zig ediabasd/src/root.zig`; message `link: the line, send and receive over a session; libkline's session reachable from the link module only`.

### Task 5: L3, transact

**Files:**
- Modify: `ediabasd/src/link/obd.zig`, `ediabasd/src/testing/link_cases.zig`

**Interfaces:**
- Consumes: task 4's `Obd`, `sendData`, `receiveData`; `clock.Clock.monotonicMs`, `sleep`; `errors.ifh_0003`, `ifh_0006`, `ifh_0009`, `ifh_0031`.
- Produces:

```zig
// link/obd.zig
pub const Transmit = union(enum) { response: []const u8, raise: errors.Code };
/// One attempt, without retries: TransBmwFast (Obd:3768) over TransKwp2000 (Obd:4110). An empty
/// request is a receive only. The response is valid until the next call.
pub fn transOnce(self: *Obd, request: []const u8) Transmit;
pub fn telLengthBmwFast(header: []const u8) ?u32;      // the three length forms; null: not enough bytes to tell
pub fn checksumSum(bytes: []const u8) u8;

// testing/link_cases.zig
pub const Outcome = struct { results: []const []const u8, last_reason: []const u8, mismatch: ?[]const u8, remaining: usize, opens: u32 };
/// Runs one case's calls against an Obd over a replay of `events`, as LinkCasesTests.Run does
/// against KlineInterface. A result is spelled as the golden file spells it.
pub fn runCase(arena: std.mem.Allocator, io: std.Io, c: LinkCase, events: []const std.json.Value, strict: bool, through: Through) !Outcome;
pub const Through = enum { obd, live };                // live arrives in task 8
```

- [ ] **Step 1: Write the failing tests:**

```zig
test "telLengthBmwFast: length in the low 6 bits of byte 0; in byte 3 when they are 0; in bytes 4 and 5 when byte 3 is 0 too" {}   // Obd:4110 on
test "the request's checksum is appended unless the block says by-user; the answer's is checked unless it says no-check" {}
test "the regeneration wait is counted from the last response, and slept on the clock" {}                    // clock.Fixed.slept
test "the echo is read with 100 ms and compared; a wrong or missing echo is IFH-0003 after a drain read" {}
test "the header is read with TimeoutStd, or TimeoutNr78 when a pending address is known" {}
test "a first byte whose top two bits are not 10 is IFH-0009" {}
test "nr78: pending past the limit ends the transmit; the count is per source address" {}                    // Review Focus 3
test "transact: a length the buffer cannot hold, or bytes that never come, end in upstream's error and never write past the buffer" {}   // Review Focus 1
test "transact: a request shorter than its header, or whose length byte disagrees with it, is handled as upstream handles it" {}        // Review Focus 2; TransmitData Obd:1674: IFH-0031 for too long
test "transmit before any parameters is IFH-0006" {}                                                         // Obd:1674
test "link cases, L3: the fifteen, each on a strict replay of its expect.strict and on a lenient replay of its given.recording" {
    // "ident answered", "800 ms module", "no echo", "wrong echo", "no answer", "short answer", "bad checksum",
    // "length in byte 3", "16-bit length", "response pending, then the answer",
    // "response pending three times (RetryNr78 2)", "response pending four times (RetryNr78 2)",
    // "pending from another address", "two functional answers", "header that is not a response":
    // results, lastReason, no mismatch, nothing remaining, one open
}
```

- [ ] **Step 2: Run; expect failures.**
- [ ] **Step 3: Implement**, following `TransKwp2000` statement by statement. NR21 and NR23 handling is off on this path (their parameters are 0 for `0x010F`); port the branches as upstream has them and say in their comment that no case reaches them. The comm thread adds nothing for BMW-FAST (`CommThreadFunc`, `Obd:3074`: no idle function): there is no thread here.
- [ ] **Step 4: Work the mismatches.** A strict replay's first mismatch names the event and the call that differed (`Replay.mismatch()`); fix the port, never the golden file.
- [ ] **Step 5: Run; expect the eleven to pass. Suite and commit.** `git add ediabasd/src/link/obd.zig ediabasd/src/testing/link_cases.zig`; message `link: the BMW-FAST transact loop, held to fifteen link cases by strict replay`.

### Task 6: L4, retries and what the cable answers by itself

**Files:**
- Modify: `ediabasd/src/link/obd.zig`, `ediabasd/src/testing/link_cases.zig`

**Interfaces:**
- Consumes: task 5's `transOnce`; `props.Props.retryComm` (plan 3); `errors.ifh_0003`, `ifh_0010`, `ifh_0011`, `ifh_0019`.
- Produces:

```zig
// link/obd.zig
pub const battery_voltage_value = 12000;      // Obd:161
pub const ignition_voltage_value = 12000;     // Obd:162
pub fn setCommRepeats(self: *Obd, repeats: u32) void;
/// ObdTrans, Obd:3632: transOnce up to 1 + repeats times (0 repeats when retry_comm is false).
/// No retry after IFH-0003, after IFH-0011, or for a receive-only call. IFH-0011 is reported as IFH-0010.
pub fn transmit(self: *Obd, request: []const u8, retry_comm: bool) Transmit;
pub const Dsr = union(enum) { state: bool, raise: errors.Code };
pub fn dsr(self: *Obd) Dsr;                                   // GetDsrState, Obd:2905: a failed read is IFH-0019 and false
pub fn stateBytes(self: *Obd) struct { bytes: [2]u8, raise: ?errors.Code };   // State, Obd:1082: { 0x00, dsr ? 0x00 : 0x30 }
```

- [ ] **Step 1: Write the failing tests:**

```zig
test "transmit: repeats 1 makes a second attempt after a timeout; the second attempt's calls start at inter-byte" {}   // "a retry that succeeds"
test "transmit: no retry after an echo failure" {}                                                           // "a retry that is not made after an echo failure"
test "transmit: RetryComm 0 makes one attempt whatever CommRepeats is" {}
test "transmit: IFH-0011 from an attempt is reported as IFH-0010" {}                                         // Obd:3632
test "transmit: a receive-only call is not retried" {}
test "dsr: a read the session fails is IFH-0019 and false" {}
test "link cases, L4: a retry that succeeds; a retry that is not made after an echo failure; DSR high; DSR low" {}   // strict and lenient, as task 5's
```

- [ ] **Step 2: Run; expect failures. Step 3: Implement. Step 4: Run; expect the seven to pass.** With this task all 20 BMW-FAST cases pass through `Through.obd`: add `test "link cases: all 20 BMW-FAST cases"` that runs the whole list, so a case is never left out by a name list.
- [ ] **Step 5: Suite and commit.** `git add ediabasd/src/link/obd.zig ediabasd/src/testing/link_cases.zig`; message `link: retries, and the DSR readings`.

### Task 7: L5, KWP2000\*

**Files:**
- Modify: `ediabasd/src/link/obd.zig`, `ediabasd/src/testing/link_cases.zig`

**Interfaces:**
- Consumes: tasks 4 to 6; `params.Concept.kwp2000_star`.
- Produces:

```zig
// link/obd.zig
pub fn telLengthKwp2000S(header: []const u8) ?u32;     // Obd:4861: byte 3 + 4
pub fn checksumXor(bytes: []const u8) u8;              // Obd:4984
// transOnce dispatches on params.concept: TransKwp2000S, Obd:4762
```

- [ ] **Step 1: Write the failing tests:**

```zig
test "telLengthKwp2000S is byte 3 plus 4, whatever byte 0 holds" {}
test "checksumXor over a telegram" {}
test "KWP2000*: the inter-byte time of the block is set before each send" {}        // the interbyte events of "KWP2000*: answered"
test "link cases, L5: the five KWP2000* cases, strict and lenient" {}
test "link cases: all 25" {}                                                        // replaces task 6's "all 20"
```

- [ ] **Step 2: Run; expect failures. Step 3: Implement** `TransKwp2000S` statement by statement; what it shares with `TransKwp2000` is shared only where upstream's two functions are the same statement for statement.
- [ ] **Step 4: Run; expect the five to pass. Suite and commit.** `git add ediabasd/src/link/obd.zig ediabasd/src/testing/link_cases.zig`; message `link: KWP2000*, held to its five link cases`.

### Task 8: The live interface

**Files:**
- Create: `ediabasd/src/link/live.zig`
- Modify: `ediabasd/src/testing/link_cases.zig`, `ediabasd/src/testing/replay.zig` (its `opener`), `ediabasd/src/root.zig`

**Interfaces:**
- Consumes: plan 3's interface table, exactly as its task 8 defines it:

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
```

  and `Machine.setError`, `Machine.fail`, `props.Props` (`retryComm`), `clock.Clock`, tasks 4 to 7's `Obd`.
- Produces:

```zig
// link/live.zig
/// Where the live interface gets its cable session. Plan 5's opener writes the latch, checks the
/// gate's identity and the cable's other holders, and opens the device; this plan has only
/// testing/replay.zig's.
pub const Opener = struct {
    ctx: *anyopaque,
    openFn: *const fn (ctx: *anyopaque) OpenResult,
    closeFn: *const fn (ctx: *anyopaque, session: *kline.Session) void,
};
pub const OpenResult = obd.OpenResult;
/// EdInterfaceObd as KlineInterface.cs binds it to libkline.
pub const Live = struct {
    pub fn init(arena: std.mem.Allocator, opener: Opener, clock: clock.Clock, props: *const props.Props) Live;
    pub fn interface(self: *Live) iface.Interface;
    pub fn lastReason(self: *const Live) kline.session.Reason;
    pub fn clearReason(self: *Live) void;                         // KlineTransport.ClearReason: before each job
    pub fn refusal(self: *const Live) ?kline.session.RefusalInfo;
    pub fn close(self: *Live) void;                               // Dispose: closes an open session
};
pub const interface_type = "OBD";
pub const interface_name = "STD:OBD";       // Obd:997
pub const interface_version = 209;          // XVERS in coverage-replay.jsonl

// testing/replay.zig
pub fn opener(self: *Replay) link.live.Opener;
```

How each table entry answers (the member, where it is, what it does on this cable):

| Entry | Upstream | On this cable |
|---|---|---|
| `connect` | `Obd:1383`, `Base:159`; `KlineTransport` connect | opens through the opener unless a session is open; resets CommRepeats, CommParameter and CommAnswerLen; a stored concept is declared again; failure is `IFH-0018` and false |
| `disconnect` | `Obd:1607` | closes the session; true |
| `connected` | `Obd:1286` | a session is open |
| `reset`, `boot` | `Obd:1652`, `:1662` | `CommParameter = null`; true |
| `transmit_cancel` | `Obd:2258` | `session.cancel(on)`; true |
| `set_comm_parameter` | `Obd:390` | `Obd.setCommParameter`; `raise` becomes `setError`, `failed` becomes `fail` |
| `set_comm_repeats`, `set_comm_answer_len` | `Base:` properties, `Base:680` | stored |
| `transmit_data` | `Obd:1674` | `Obd.transmit` with `props.retryComm()`; `raise` becomes `setError` and null |
| `transmit_frequent`, `receive_frequent`, `stop_frequent`, `raw_data` | `Obd:2049`, `:2116`, `:2179`, `:2225` | no frequent mode for these concepts: what upstream answers when `ParSupportFrequent` is false (read each: `IFH-0006` or an empty answer) |
| `key_bytes`, `state`, `loop_test` | `Obd:1005`, `:1082`, `:1098` | upstream's constants; `state` from DSR |
| `battery_voltage`, `ignition_voltage` | `Obd:1113`, `:1134` | not connected: `IFH-0056` and null; else DSR high 12000, low 0. No ignition query: `KlineInterface.cs` leaves it unset |
| `get_port`, `set_port`, `set_program_voltage`, `switch_si_relais` | `EdInterfaceObd`'s overrides | read each; none makes a cable call |
| `interface_type`, `interface_name`, `interface_ver_name`, `interface_version` | `Obd:997` and the base class | the constants above; the version name is read from the base class |

- [ ] **Step 1: Write the failing tests:**

```zig
test "connect opens through the opener once; a second connect keeps the session; a failed open is IFH-0018" {}
test "connect declares a stored concept again, as KlineTransport does" {}
test "reset and boot clear the parameters: a transmit after either is IFH-0006" {}
test "a refused concept latches: the job gets IFH-0041 and the calls are the reference's" {}       // Review Focus 4; concept-cases' DS2 case through the table
test "D-CAN: IFH-0014, no line call, no latch, and a later BMW-FAST block still works" {}           // decision J
test "battery and ignition: 12000 with DSR high, 0 with DSR low, IFH-0056 and no value when not connected" {}
test "the frequent-mode members answer what upstream answers without frequent support" {}
test "type OBD, name STD:OBD, version 209, and the version name the base class gives" {}
test "link cases: all 25 through the interface table, strict and lenient" {}                       // Through.live: connect, set_comm_parameter, set_comm_repeats, the calls, disconnect
test "concept cases: every one through the interface table" {}
```

- [ ] **Step 2: Run; expect failures.**
- [ ] **Step 3: Implement**, reading `KlineInterface.cs` and `KlineTransport.cs` member by member for what the binding adds to `EdInterfaceObd` (the adapter echoes; a send asked to set DTR is unsupported; the first non-timeout failure is kept; a refusal latches the transport and `LastReason` reads `GateRefused`).
- [ ] **Step 4: Run; expect the ten to pass. Suite and commit.** `git add ediabasd/src/link/live.zig ediabasd/src/testing/link_cases.zig ediabasd/src/testing/replay.zig ediabasd/src/root.zig`; message `link: the live interface over the interface table`.

### Task 9: The runner on a recording; corpus a on an empty replay

**Files:**
- Modify: `ediabasd/src/dev/run_jobs.zig`, `ediabasd/src/dev/run_main.zig`, `ediabasd/src/testing/trace_follow.zig`, `ediabasd/src/testing/fixtures.zig`

**Interfaces:**
- Consumes: `link.live.Live`, `testing.replay.Replay`, plan 3's `run_jobs.runJobs`, `Engine`, `trace_follow.followJobs`, `Setup`; `dev/golden/coverage-replay.jsonl`, `tail-replay.jsonl`, `fixtures-replay.jsonl`, the two replay traces; `StrictReplay.Problem`'s messages (`dev/coverage/CoverageModel.cs:114`).
- Produces:

```
ediabasd-run run --out FILE [--jobs FILE] [--ecu DIR] [--interface offline|capture|replay]
                 [--replay FILE | --strict-replay FILE | --replay-dir DIR | --strict-replay-dir DIR]
                 [--record DIR] [--calls FILE] [--trace DIR]
ediabasd-run follow STEPS.gz --ecu DIR [--jobs JOBS.json] [--interface offline|capture|replay] [--trace DIR]
```

As `coverage run`: `--interface replay` with no recording replays an empty one; a strict replay that was never opened, mismatched, was opened more than once, or left events is exit 3 with `StrictReplay.Problem`'s message for that run. `follow --interface replay` uses an empty recording. `trace_follow.Setup.interface` gains `.replay`.

- [ ] **Step 1: Write the failing tests:**

```zig
test "ediabasd-run run, corpus a on an empty replay: 217 records, each the same as coverage-replay.jsonl's" {}
test "TEST_IFACE_FLAGS on an empty replay: XTYPE OBD, XVERS 209, XBATT 0, XIGNIT 0, XSTATE 0030, XSEND error 13" {}   // read from the record this run wrote
test "ediabasd-run run, the tail and the fixtures on an empty replay: every record as the golden files'" {}          // FILE_OUTSIDE excepted, as in plan 3
test "followJobs, the tail and the fixtures on an empty replay: the steps task 1 pinned, no mismatch" {}
test "ediabasd-run run --strict-replay: a recording that goes as recorded is exit 0; one event altered is exit 3 with the run and the mismatch" {}   // a link case's strict list as the recording, a one-job fixture list
test "ediabasd-run run --strict-replay: a job that never connects is exit 3, never opened" {}
test "ediabasd-run run --replay-dir: each run replays DIR/<run>.jsonl; a run with no file fails alone" {}
test "ediabasd-run run --record: the recording written replays strictly with the same records" {}
test "ediabasd-run run: two recording options, or one with --interface offline, is exit 2" {}
```

- [ ] **Step 2: Run; expect failures. Step 3: Implement.** Per run a fresh `Replay`, `Live` and `Engine`; `Live.clearReason()` before each job, as `Program.cs` clears the transport's.
- [ ] **Step 4: Work the differences** with `coverage compare --exact` against `dev/golden/coverage-replay.jsonl`, as plan 3's task 12 does against the offline file. Expected at the end: no difference in 217 jobs.
- [ ] **Step 5: Run; expect the nine to pass. Suite and commit.** `git add ediabasd/src/dev/run_jobs.zig ediabasd/src/dev/run_main.zig ediabasd/src/testing/trace_follow.zig ediabasd/src/testing/fixtures.zig`; message `ediabasd-run: jobs on a recording; corpus a on an empty replay gives the .NET engine's records`.

### Task 10: Corpus d, the gate screen, at the desk

**Files:**
- Modify: `dev/gate-screen/Program.cs`, `dev/coverage.Tests/Coverage.Tests.csproj` (a reference to `dev/gate-screen`), `ediabasd/src/testing/fixtures.zig`, `ediabasd/src/dev/run_main.zig`, `ediabasd/src/root.zig`, `dev/README.md`
- Create: `ediabasd/src/dev/gate_screen.zig`, `dev/coverage.Tests/GateRowsTests.cs`, `dev/golden/gate-rows.jsonl`

**Interfaces:**
- Consumes: `dev/gate-screen/Program.cs` (its screen: every job the policy allows by name that takes no argument, plus `--with-args SGBD:JOB`; `INITIALISIERUNG` probed first; a group screened by its identification only); `ediabasd`'s `policy.zig`, `screen.zig`, `sgbd.zig` (which jobs are allowed and take no argument); `Engine`, `Live`, `Replay`; `Live.refusal()`.
- Produces: one JSON line per probe, the same from both tools, sorted by SGBD then job by byte:

```
gate-screen --ecu DIR --out FILE.json [--rows FILE] [--refused FILE.json] [--with-args SGBD:JOB]... SGBD...
ediabasd-run gate-screen --ecu DIR --rows FILE [--with-args SGBD:JOB]... SGBD...
```

```json
{"sgbd":"NVE_65","job":"<init>","outcome":"nothing_sent","frame":null,"service":null,"refusal":null,"error":null}
{"sgbd":"NVE_65","job":"IDENT","outcome":"let_through","frame":"8212F11A801F","service":"1A","refusal":null,"error":"EDIABAS_IFH_0009"}
```

`outcome` is the tool's (`refused`, `let_through`, `nothing_sent`); `refusal` is the gate's reason for a refused frame; `error` is null, an EDIABAS error name, or `"failed"`. A row holds names and service bytes only, as the tool's report does (the example's values are illustrative). The policy version is the first line: `{"policyVersion":5}`.

Two fixture SGBDs give the screen something to judge without a BMW file (`pub fn fixGate`, `pub fn fixGateDcan` in `fixtures.zig`; they are not in `fixture-jobs.json`, so no other golden file changes). `fix_gate.prg`: an `INITIALISIERUNG` that sets the link cases' BMW-FAST block and `DONE` 1; a job the policy allows by name that sends the link cases' ident request (`8212F11A80`); one that sends nothing; one whose first frame is the "refused write" case's request (`8312F114FFFF`); one that takes an argument; one whose name the policy refuses. The job names are chosen from `policy/policy.json`'s patterns. `fix_gate_dcan.prg`: the same, its `INITIALISIERUNG` setting a `0x0110` block.

- [ ] **Step 1: Write the failing tests.** .NET, in `GateRowsTests.cs` (`GateScreen.Program.Main` is public): `Rows_of_the_gate_fixtures_are_what_the_tool_gives` (writes and checks `dev/golden/gate-rows.jsonl`), `Rows_hold_no_exception_text_and_no_path`. Zig, in `gate_screen.zig`:

```zig
test "gate-screen: a job that sends is let through with its first frame and service byte; the empty replay then fails it" {}
test "gate-screen: a job whose first frame the gate refuses is refused with the gate's reason" {}          // a fixture job that sends a write under BMW-FAST
test "gate-screen: a job that sends nothing is nothing_sent" {}
test "gate-screen: an SGBD whose INITIALISIERUNG sends is reported as not screened past it" {}
test "gate-screen: a job the policy refuses by name, or that takes an argument, is not run" {}
test "gate-screen: an SGBD that sets D-CAN is nothing_sent with IFH-0014" {}                              // the expected difference
test "gate-screen rows of fix_gate are gate-rows.jsonl's, byte for byte; fix_gate_dcan's differ only as the D-CAN test says" {}
```

- [ ] **Step 2: Run; expect failures. Step 3: Implement both sides.**
- [ ] **Step 4: Run the car's SGBDs, outputs outside the repo.** The SGBD names and `--with-args` pairs are the ones the last screen used (`dev/README.md`, "Gate screen"; the names are in `~/m2/gate-screen-v5.json`).

```sh
mkdir -p ~/m3/d
DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec dev/gate-screen/bin/Debug/net10.0/gate-screen --ecu ~/ediabas-ecu/Ecu --out ~/m3/d/net.json --rows ~/m3/d/net.jsonl <the same arguments>
ediabasd/zig-out/dev/ediabasd-run gate-screen --ecu ~/ediabas-ecu/Ecu --rows ~/m3/d/zig.jsonl <the same arguments>
diff ~/m3/d/net.jsonl ~/m3/d/zig.jsonl
```

Expected: no difference but rows of SGBDs that set D-CAN. Give the totals in the write-up (rows, by outcome; the count of D-CAN rows); the last screen had 908 jobs of 49 SGBDs. Any other differing row is worked as a port bug. A D-CAN row among the 43 modules of this car is a finding for Ryan, not something to fix here.
- [ ] **Step 5: Suite and commit.** `git add dev/gate-screen/Program.cs dev/coverage.Tests/Coverage.Tests.csproj dev/coverage.Tests/GateRowsTests.cs dev/golden/gate-rows.jsonl ediabasd/src/testing/fixtures.zig ediabasd/src/dev/gate_screen.zig ediabasd/src/dev/run_main.zig ediabasd/src/root.zig dev/README.md`; message `gate-screen: rows both engines write; the Zig engine screened against the .NET engine`.

### Task 11: Corpus e, M2's recordings, at the desk

**Files:**
- Create: `dev/m2-corpus.ts`, `dev/test/m2-corpus.test.ts`
- Modify: `dev/README.md`

**Interfaces:**
- Consumes: task 2's `splitSessions`, `coverage run --replay-dir … --record`, `--strict-replay-dir`; task 9's `ediabasd-run run --strict-replay-dir`; `dev/m2/session-b.json`, `session-c.json`, `session-d-warm.json` (arrays of `{ "ecu", "job" }`); the recordings under `~/m2/b`, `~/m2/c`, `~/m2/d/first`, `second`, `warm`.
- Produces:

```
node dev/m2-corpus.ts build --trip NAME --recordings DIR --jobs FILE.json [--repeat N] --out DIR
```

Splits every `*.jsonl` of `--recordings` by session, in file-name order then session order, and pairs session `k` with job `k` of `--jobs` (the list taken `--repeat` times over; default 1). It refuses to write unless the sessions and jobs are the same number. It writes `OUT/sessions/<trip>-<kk>.jsonl` and `OUT/jobs-<trip>.json`, a `coverage run` job list with one run per session (`run` is `<trip>-<kk>`, `sgbd` the job's `ecu`, `jobs` its one job).

```ts
export function pairSessions(sessions: string[][], jobs: { ecu: string; job: string }[], repeat: number): { run: string; ecu: string; job: string; lines: string[] }[];
```

- [ ] **Step 1: Write the failing vitest tests:** `pairSessions pairs session k with job k`, `pairSessions refuses a count that does not match`, `pairSessions with repeat 2 runs the list twice`, `build writes a job list coverage run reads` (the keys `run`, `sgbd`, `jobs`).
- [ ] **Step 2: Run; expect failures. Step 3: Implement. Step 4: Run; expect them to pass.**
- [ ] **Step 5: Build the corpus, outside the repo.** Counted today: `~/m2/b` 2 sessions (the one job of `session-b.json`, run twice: `--repeat 2`), `~/m2/c` 20 sessions for `session-c.json`'s 20 jobs, `~/m2/d/warm` 2 sessions for `session-d-warm.json`'s 2; `~/m2/d/first` and `second` hold 1 session each, whose job is the one `~/m2/trip-d.sh` ran there (read it; do not guess). Re-count before building; if a trip's counts do not pair, stop and report.

```sh
node dev/m2-corpus.ts build --trip c --recordings ~/m2/c --jobs dev/m2/session-c.json --out ~/m3/e    # and b, d-first, d-second, d-warm
```

- [ ] **Step 6: The .NET reference and the derived recordings**, per trip:

```sh
$D run --project dev/coverage -- run --jobs ~/m3/e/jobs-c.json --ecu ~/ediabas-ecu/Ecu --interface replay --replay-dir ~/m3/e/sessions --record ~/m3/e/derived --out ~/m3/e/net-c.jsonl
$D run --project dev/coverage -- run --jobs ~/m3/e/jobs-c.json --ecu ~/ediabas-ecu/Ecu --interface replay --strict-replay-dir ~/m3/e/derived --out ~/m3/e/net-c-strict.jsonl
```

Expected: the first prints no lenient-mismatch warning (a warning means the pairing is wrong or the job did not run at the car as it runs here: stop and report); the second exits 0 with the same records. One session of trip C holds two concepts, `0x010D` then `0x010F`: `D_PGS`'s KWP2000\* attempt.
- [ ] **Step 7: The Zig engine on the derived recordings:**

```sh
ediabasd/zig-out/dev/ediabasd-run run --jobs ~/m3/e/jobs-c.json --ecu ~/ediabas-ecu/Ecu --interface replay --strict-replay-dir ~/m3/e/derived --out ~/m3/e/zig-c.jsonl
$D run --project dev/coverage -- compare ~/m3/e/net-c.jsonl ~/m3/e/zig-c.jsonl --labels net,zig --exact
```

Expected: exit 0 from the run (every strict replay went as recorded, one open, nothing left) and no difference in the compare, for all 26 sessions, the `D_PGS` one included. Trip D's 4 sessions are also replayed strictly as recorded at the car (`--strict-replay-dir ~/m3/e/sessions`, both engines): those hold the car's own timeouts. The results stay under `~/m3/e`: a `C_FA_LESEN` reply holds the VIN.
- [ ] **Step 8: Suite and commit.** `git add dev/m2-corpus.ts dev/test/m2-corpus.test.ts dev/README.md`; message `dev: M2's recordings as one job and one recording per session`.

### Task 12: Write-up

**Files:**
- Modify: `docs/native/m3-results.md` (a new part 5), `dev/README.md`, `dev/golden/README.md`, `ediabasd/README.md`, `docs/superpowers/specs/2026-12-04-native-engine-remaining-roadmap.md`

- [ ] **Step 1: `docs/native/m3-results.md`, part 5, "The BMW-FAST link"**: what was built; the P3 pass line item by item with its numbers (corpus a on an empty replay, 217; corpus d's rows by outcome and its D-CAN rows; corpus e's 26 sessions, which were strict as recorded and which derived; corpus f's 25 link cases, the concept cases and the fixtures on a replay); each difference found and how it ended; what this does not cover (a device, the latch, timing against a real module, D-CAN, DS2).
- [ ] **Step 2: `dev/golden/README.md`**: the new golden files and who writes them. **`dev/README.md`**: `ediabasd-run run`'s recording flags, `gate-screen --rows`, `m2-corpus`. **`ediabasd/README.md`**: D1 as narrowed; the differences added (D-CAN answers `IFH-0014`; the concepts with no transport).
- [ ] **Step 3: The roadmap**: an "Amendments from plan 4" section holding "What this plan changes in the roadmap's P3" as built, with L1's last sentence corrected; and "Follow-ups for plan 5" with at least: the device opener is the one place the latch write, the gate identity check and the holder check go, and `link/` must still not name the device open (the opener lives outside it); `Live.clearReason` before each job; `Live.refusal` is what `frame_refused` is built from; a wait or a receive in progress is cancelled through `transmit_cancel`; whether libkline should write one recording file per session (a device-path change) instead of `telegrams split`.
- [ ] **Step 4: Suite and commit.** `git add docs/native/m3-results.md dev/README.md dev/golden/README.md ediabasd/README.md docs/superpowers/specs/2026-12-04-native-engine-remaining-roadmap.md`; message `docs: the BMW-FAST link, as built`.

## Left to the builder

How `obd.zig` is split if it grows past what one file reads well; the names of `Obd`'s private state; whether `transOnce` returns its response in the object's buffer or the caller's; how `link_cases.zig` writes its temp recordings; whether `gate_screen.zig` reuses `run_jobs.zig`'s job loop; the wording of failure messages (they are not compared); how `m2-corpus.ts` names its runs beyond `<trip>-<kk>`; whether the D1 scan lists allowed files or allowed folders.
