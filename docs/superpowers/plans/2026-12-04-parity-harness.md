# Parity Harness (P1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Everything the Zig interpreter, BMW-FAST link and job service will be judged against exists before any of them is written: the .NET engine's answers as committed golden files, a replay that checks every cable call, and the tools that find the first place two engines differ.

**Architecture:** The .NET engine (EdiabasLib on libkline) is the reference. Each golden file is written by a .NET test when `BIMMER_WRITE_FIXTURES=1` and compared by the same test otherwise, as `policy/win1252-cases.json` is today; later plans add the Zig test that reads the same file. libkline's replay learns to check every call against the recording and to record what an engine did on a replay, so a recording of the .NET engine's calls becomes the script the Zig engine must follow exactly. No engine behaviour changes.

**Tech Stack:** Zig 0.16 (`kline/`, `ediabasd/` test support), C# on .NET 10 (`dev/coverage`, `engine/EdiabasLib.Native`, `vm-agent/EdiabasAgent.Core` and their test projects), TypeScript on Node 24 with vitest (`dev/`).

**Spec:** [docs/superpowers/specs/2026-12-04-native-engine-remaining-roadmap.md](../specs/2026-12-04-native-engine-remaining-roadmap.md), phase P1 (units H1 to H8, corpora a and f, decision K), on top of the [native engine design](../specs/2026-11-22-native-engine-design.md).

## What this plan changes in the roadmap's P1

Found while reading the code, and recorded in the roadmap's "Amendments from the P1 plan" section; task 12 checks that section against what was built.

- **Strict replay needs receives recorded with what they asked for.** Trips B and C were recorded before `f7d9768` and have no event for a receive that got nothing, so they cannot be replayed strictly as they are. Instead a replay session can itself be recorded: running the .NET engine on any recording, old ones included, produces a strict-capable recording of every call it made. That derived recording is what the Zig engine replays strictly.
- **H1's Zig executable moves to plan 2.** With no interpreter it could only print failures. This plan fixes its record model in Zig (task 11) and its flags (the same as `coverage run`, task 4).
- **H6 is a shared case file at the interface level** (parameters, requests, a recording; the answers), not job runs: the engine's BMW-FAST code is driven as the existing `KlineInterfaceTests` drive it, with no SGBD.
- **H7 covers request parsing and the error map here.** Result shaping and the batch, timeout and screen cases need the Zig service's test seam and go to plan 5. The number conversions shaping depends on are in task 6.
- **H8 delivers the assembler, the opcode account for corpus a, and the file-op fixture.** Fixtures for the other opcodes corpus a never executes are added by plans 2 and 3 as each opcode is ported.
- **Reference runs over the owner's Ecu folder (corpora b, c, d) and the M2 recordings (corpus e)** are made by the plan that first compares against them (plans 2, 3 and 4), with the tools this plan builds. This plan reads neither `~/ediabas-ecu` nor `~/m2`.

## Global Constraints

- Nothing in this plan talks to a car or opens a device. No task runs `ediabasd job` or `jobs`, the `kline` CLI against a device, or any `bimmer-bridge` MCP tool. Every engine run here uses the offline interface or a replay file.
- Never `ssh ediabas-vm` for EDIABAS or BMW tools. The VM is not used at all.
- `third_party/ediabaslib` stays unmodified at its pinned commit. Its private members are reached by reflection where needed, as `EdiabasFactory` does.
- No BMW file enters the repo (`dev/check-no-bmw-files.sh` before every commit). Golden files hold only output of upstream's five test SGBDs (`cmd_test1.prg`, `cmd_test2.prg`, `base1.prg`, `base2.prg`, `cmd_ident.grp`, used in place from `third_party/ediabaslib/EdiabasLib/Test/Ecu/`) or of SGBD files this repo's own builder writes. Generated `.prg` files live under `zig-out/` and are never tracked.
- No engine behaviour changes: `engine/ediabasd-net`, `policy/policy.json`, `policy/telegrams.json` and the telegram rule are untouched. libkline's device path changes in exactly two ways: the `open` event carries `"v":2`, and a DSR read is recorded.
- The C# result is the reference for every golden file. A golden file is never edited by hand; its `given` part (where it has one) is, and the test rewrites the rest.
- Golden files are machine-independent: no absolute path, no clock value, no process id. A test that writes one proves it by producing it twice under different conditions.
- No Zig artifact is installed when a test fails: every install step depends on the test step, as in `kline/build.zig`.
- Zig conventions of `ediabasd/` (see `ediabasd/src/policy.zig`): typed JSON through wrappers that require a string token where a string is meant; `std.Io` passed from the caller; no `unreachable` or unchecked cast on bytes from a file.
- Zig is `/opt/homebrew/bin/zig` (0.16). .NET is `DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec` with `/opt/homebrew/opt/dotnet@10/bin/dotnet` (called `$D` below).
- Branch `native/zig-3-harness` off the branch that holds the native engine when work starts (`design/native-engine`, or `main` once roadmap P0 has landed); one pull request. Commit messages follow the repo's style: a component, a colon, a plain sentence.
- Suite commands, used by every task's last step:

```sh
(cd kline && zig build test --summary all)
(cd gate && zig build test --summary all)
(cd ediabasd && zig build test -Drequire_test_ecu=true --summary all)   # the option exists from task 11
export DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec; D=/opt/homebrew/opt/dotnet@10/bin/dotnet
$D test engine/EdiabasLib.Native.Tests && $D test engine/ediabasd-net.Tests && $D test vm-agent/EdiabasAgent.Tests && $D test dev/coverage.Tests
(cd mac-mcp && npx vitest run && npm run test:dev)
dev/check-no-bmw-files.sh
```

## Review Focus

Inputs the roadmap implies but does not spell out, most likely first. Each has its test in the task named.

1. **A recording from before 2026-12-04** (no `v`, no `want`, no event for an empty receive): a strict open is refused with a message that says to re-record it through a replay; a lenient open works as before. Task 2.
2. **An engine that stops early or does extra**: a strict replay with events left over, or a call past the end, is a failure the runner reports with the event's index, not a pass. Tasks 2 and 4.
3. **A golden file regenerated on another machine**: the same bytes, whatever the checkout path or the time. Task 5 runs the corpus from two folders and compares.
4. **A result that is not a finite number** (`NaN`, infinity): written and compared as text, never a crash of the runner. Task 4.
5. **A trace that holds no instructions** (wrong file, trace level below 3, an empty file): `trace-diff` exits 2 and says so; two empty traces are never "identical". Task 9.

---

## File structure

```
kline/src/recording.zig        events keep their fields; op dsr; format version      (tasks 1, 2)
kline/src/session.zig          DSR recorded; strict replay; a replay can be recorded (tasks 1, 2)
kline/src/capi.zig, kline/include/kline.h   kline_open_replay_ex, _mismatch, _remaining (task 2)
engine/EdiabasLib.Native/KlineNative.cs, KlineTransport.cs   the same, for .NET       (task 3)
dev/coverage/Program.cs        run: interface, replay, trace; compare: labels, exact; opcodes (tasks 4, 5)
dev/coverage/CoverageModel.cs  stable output, exact comparison                       (task 4)
dev/coverage/fixture-jobs.json the job list for this repo's own fixture SGBDs        (task 10)
dev/golden/                    every golden file (new folder)
  coverage-offline.jsonl, coverage-replay.jsonl, opcodes.json                        (task 5)
  numeric-cases.json                                                                 (task 6)
  link-cases.json                                                                    (task 7)
  request-cases.json, error-cases.json                                               (task 8)
  fixtures-offline.jsonl                                                             (task 10)
dev/trace-lib.ts, trace-diff.ts, trace-opcodes.ts                                    (task 9)
ediabasd/src/testing/best_asm.zig     BEST/2 instruction encoder, tests only         (task 10)
ediabasd/src/testing/sgbd_builder.zig run-time header fields                         (task 10)
ediabasd/src/testing/fixtures.zig     writes the fixture SGBDs                       (task 10)
ediabasd/src/testing/coverage_model.zig  the runner's record model in Zig            (task 11)
docs/native/m3-results.md, dev/README.md, docs/development.md, the roadmap           (task 12)
```

---

### Task 1: libkline recordings keep every field, and DSR reads are recorded

**Files:**
- Modify: `kline/src/recording.zig`, `kline/src/session.zig` (`openDeviceOpts`, `getDsr`)
- Modify: `dev/telegrams-lib.ts` (only if the test below fails)
- Test: tests in both Zig files; `dev/test/telegrams.test.ts`

**Interfaces:**
- Produces, in `recording.zig`:

```zig
pub const format_version: u32 = 2;
pub const Op = enum { open, line, dtr, rts, @"break", concept, interbyte, send, recv, purge, refused, close, dsr };
pub const Event = struct {
    t_us: u64,
    op: Op,
    bytes: []const u8 = &.{},          // send, recv, refused
    baud: ?u32 = null,                 // line
    bits: ?u8 = null,                  // line
    parity: ?port.Parity = null,       // line; the enum LineSettings.parity uses
    on: ?bool = null,                  // dtr, rts, break, dsr
    params: []const u32 = &.{},        // concept
    ms: ?u32 = null,                   // interbyte
    want: ?usize = null,               // recv; null in recordings from before 2026-12-04
    timeout_ms: ?u32 = null,           // recv
    tel_end_ms: ?u32 = null,           // recv
    reason: ?[]const u8 = null,        // recv that failed: "timeout", "cancelled", "io"
};
pub const Recording = struct { arena, events: []const Event, version: u32 };  // version 1 when the open event has no "v"
```

- `Session.openDeviceOpts` writes `"v":2` in the `open` event. `Session.getDsr` on a device writes `{"op":"dsr","on":<bool>}` after a successful read.

- [ ] **Step 1: Write the failing tests** in `recording.zig`:

```zig
test "load keeps each op's fields" {
    // one hand-written line per op, then:
    //   line:      baud 115200, bits 8, parity .none
    //   dtr/rts/break/dsr: on == true
    //   concept:   params == { 271, 115200, 1200, 20, 10, 2, 5000 }
    //   interbyte: ms == 5
    //   recv:      bytes, want == 5, timeout_ms == 120, tel_end_ms == 30, reason == null
    //   recv with "reason":"timeout": reason.? == "timeout", bytes.len == 0
}
test "a recording with no v is version 1, with v 2 is version 2" { ... }
test "a field of the wrong type is BadRecording" {
    // {"t_us":0,"op":"line","baud":"fast","bits":8,"parity":"none"}  -> error.BadRecording
    // {"t_us":0,"op":"dtr","on":1}                                    -> error.BadRecording
    // {"t_us":0,"op":"concept","params":[271,"x"]}                    -> error.BadRecording
}
test "an op this version does not know is BadRecording" { ... }   // {"t_us":0,"op":"future"}
test "a line cut off mid-object is BadRecording" { ... }          // {"t_us":0,"op":"send","hex":"82
```

and in `session.zig`, beside "recorder writes every event":

```zig
test "a DSR read on a device is recorded, and the open event carries the format version" {
    // pty session with a record dir; getDsr; close; load the file:
    //   rec.version == 2; exactly one .dsr event; its on == what getDsr returned
}
```

- [ ] **Step 2: Run them and see them fail**

Run: `(cd kline && zig build test --summary all)`
Expected: compile errors (`Event` has no field `baud`, no `Op.dsr`).

- [ ] **Step 3: Implement.** `load` reads the fields per op from the parsed object; an absent optional field stays null, a present field of another JSON type is `BadRecording`. A recv's `want` absent is not an error (old recordings).

- [ ] **Step 4: Check the telegram tool tolerates the new event.** Add to `dev/test/telegrams.test.ts`:

```ts
it("ignores dsr events and the open event's v", () => {
  // a recording text with open {v:2}, a dsr line, one send and its recv:
  // the summary's exchanges are the same as without the dsr line
});
```

Run: `(cd mac-mcp && npm run test:dev)`. Fix `dev/telegrams-lib.ts` only if this fails.

- [ ] **Step 5: Run the kline suite, then commit**

Run: `(cd kline && zig build test --summary all)` — all pass.

```bash
git add kline/src/recording.zig kline/src/session.zig dev/test/telegrams.test.ts dev/telegrams-lib.ts
git commit -m "libkline: recordings keep every event's fields; a DSR read is recorded; format version 2"
```

---

### Task 2: strict replay, and a replay that can be recorded

**Files:**
- Modify: `kline/src/session.zig`, `kline/src/capi.zig`, `kline/include/kline.h`, `kline/README.md` (the replay section)
- Test: tests in `session.zig` and `capi.zig`

**Interfaces:**
- Consumes: task 1's `Event` fields and `Recording.version`.
- Produces:

```zig
pub const ReplayOptions = struct { strict: bool = false, record_dir: ?[]const u8 = null };
pub fn openReplayOpts(alloc: std.mem.Allocator, recording_path: []const u8, opts: ReplayOptions) recording.LoadError!*Session
pub fn replayMismatch(self: *const Session) ?[]const u8   // the first mismatch, else null
pub fn replayRemaining(self: *const Session) usize        // events not yet used; see below
```

```c
#define KLINE_REPLAY_STRICT 1u
int    kline_open_replay_ex(const char *recording_path, unsigned flags, const char *record_dir, kline_t **out);
size_t kline_replay_mismatch(kline_t *k, char *buf, size_t len);  /* text length; writes at most len-1 bytes and a NUL; 0 when none */
size_t kline_replay_remaining(kline_t *k);
```

`openReplay` and `kline_open_replay` keep today's behaviour (`.{}`).

**The rules** (this is the specification; the tests below pin each):

1. *Recording a replay.* With `record_dir`, a replay session writes the same events a device session writes, through the same code: an `open` event (`"path":"replay","v":2`), then one event per call. So a recorded replay of any recording is a version-2 recording in which every receive has `want`, `timeout_ms`, `tel_end_ms`, and a failed receive has its `reason`.
2. *Lenient replay* (today's): unchanged for send and receive. New: `getDsr` returns the `on` of the next unused `dsr` event, in order, and false when none is left.
3. *Strict replay.* Opening is refused with `error.BadRecording` unless every `recv` event has `want` (a recording made by this version). A cursor walks the events; `open`, `close` and `refused` are skipped. Each call must be the next event:

   | Call | Event | Must be equal |
   |---|---|---|
   | `setLine` | `line` | baud, bits, parity |
   | `setDtr` / `setRts` / `setBreak` | `dtr` / `rts` / `break` | on |
   | `setConcept` (accepted by the gate) | `concept` | params |
   | `setInterByte` | `interbyte` | ms |
   | `purge` | `purge` | |
   | `send` (accepted by the gate) | `send` | bytes |
   | `receive` | `recv` | want = buffer length, timeout_ms, tel_end_ms |
   | `getDsr` | `dsr` | (returns the event's `on`) |

   A matching `recv` with no reason copies its bytes and returns ok (its byte count must be `want`, else the recording is bad: mismatch). One with a reason copies the bytes it holds to the start of the buffer and returns that reason (`timeout`, `cancelled`; any other name returns `io`).
4. *A mismatch* (another op, another value, or no event left) returns `replay_mismatch`, breaks the session (every later call that reaches the replay returns `replay_mismatch`), and keeps the first mismatch's text:
   `event 7 (line): recorded 9600 8 even, asked 115200 8 none`, or `recording ended: asked send 8212F11A80A0`. The index is the event's 1-based position in the file. Values print as: line `baud bits parity`; on/off; concept params comma-separated; `interbyte` its ms; bytes upper-case hex; recv `want N timeout T tel_end E`.
5. The gate runs before the replay in both modes, as now: a refused send or concept consumes no event.
6. `replayRemaining`: strict, the count of events after the cursor other than `open`, `close`, `refused`; lenient, the count of unused `send` events. 0 on a device session.

- [ ] **Step 1: Write the failing tests** in `session.zig`. Each builds its recording as text in a temp file (helper beside the existing replay tests):

```zig
test "strict replay follows a recording call for call, and nothing remains" {
    // recording: line 115200 8 none; dtr on; rts off; concept 271,...; interbyte 0; purge;
    //            send 8212F11A80A0; recv (want 6, 120, 30) = the echo; recv (want 4, 1220, 30) = 82F1125A
    // make exactly those calls: every result .ok, bytes as recorded, replayRemaining() == 0, replayMismatch() == null
}
test "strict replay: other line settings are a mismatch, with the event named" {
    // setLine(9600, 8, .even) against line 115200 8 none
    // -> .replay_mismatch; replayMismatch().? == "event 1 (line): recorded 115200 8 none, asked 9600 8 even"
    // a later send -> .replay_mismatch
}
test "strict replay: a receive that asks for another length or timeout is a mismatch" { ... }
test "strict replay: a recorded timeout replays as a timeout, with the bytes that did arrive" {
    // recv want 6, hex "8212", reason "timeout" -> receive returns .timeout and buf[0..2] == 82 12
}
test "strict replay: a call past the end is a mismatch that says the recording ended" { ... }
test "strict replay: events left over are counted" { ... }             // stop after the send: replayRemaining() == 2
test "strict replay returns recorded DSR reads; lenient returns them in order, then false" { ... }
test "a strict open of a recording whose receives have no want is BadRecording" { ... }   // review focus 1
test "a refused send consumes no event in strict replay" { ... }       // concept 271, send 8312F114FFFF.. -> gate_refused; the next allowed send still matches
test "a replay can be recorded, and that recording replays strictly" {
    // lenient recording: send A, recv echo, recv answer (no want fields).
    // open lenient with record_dir; setLine, setConcept, purge, send, receive x2, one receive that times out.
    // close; load the written file: version 2, every recv has want; the timed-out one has reason "timeout".
    // open that file strict, make the same calls: all match, replayRemaining() == 0.
}
```

and in `capi.zig`:

```zig
test "kline_open_replay_ex strict: a mismatch is reported through the C ABI" {
    // flags KLINE_REPLAY_STRICT; kline_set_line with the wrong baud -> KLINE_REPLAY_MISMATCH;
    // kline_replay_mismatch into a 16-byte buffer returns the full length and writes 15 bytes + NUL
}
```

- [ ] **Step 2: Run them and see them fail**

Run: `(cd kline && zig build test --summary all)`
Expected: compile errors (`openReplayOpts` not found).

- [ ] **Step 3: Implement** in `Replay` (a `strict` flag, the cursor, the mismatch text in the session's allocator) and in `Session` (each call consults the replay before recording, so a mismatched call is not written to a recording of the replay). Update `kline.h` and the replay section of `kline/README.md` with the six rules.

- [ ] **Step 4: Run the kline suite, then commit**

```bash
git add kline/src/session.zig kline/src/capi.zig kline/include/kline.h kline/README.md
git commit -m "libkline: strict replay checks every call against the recording; a replay can be recorded"
```

---

### Task 3: the .NET binding for strict and recorded replays

**Files:**
- Modify: `engine/EdiabasLib.Native/KlineNative.cs`, `engine/EdiabasLib.Native/KlineTransport.cs`
- Test: `engine/EdiabasLib.Native.Tests/KlineInterfaceTests.cs`, `Recordings.cs` (helpers)

**Interfaces:**
- Consumes: task 2's three C functions.
- Produces:

```csharp
public static KlineTransport Replay(string recordingPath, bool strict = false, string recordDir = null);
public string ReplayMismatch { get; }   // null when there is none; kept after Disconnect
public int ReplayRemaining { get; }     // kept after Disconnect
public bool WasOpened { get; }          // true once Connect has opened the device or the recording
```

- [ ] **Step 1: Write the failing tests** in `KlineInterfaceTests.cs`:

```csharp
[Fact] public void Replay_recorded_then_strict_BmwFastIdent_matches_call_for_call()
// lenient replay of _rec.BmwFastExchange(Ident, IdentResponse) with recordDir = a temp folder:
// InterfaceConnect, CommParameter = CommParameterBmwFast, Transmit(Ident) is true; Disconnect.
// The one file written there, opened with strict: true, the same calls: Transmit true, same response,
// ReplayMismatch == null, ReplayRemaining == 0.

[Fact] public void Strict_replay_with_other_parameters_is_a_mismatch()
// the strict file from above, but CommParameter with baud 9600 in place of 115200:
// Transmit is false; ReplayMismatch contains "(line)" and "recorded 115200 8 none"

[Fact] public void Strict_replay_stopped_early_leaves_events()
// connect and set parameters only, then Disconnect: ReplayRemaining > 0

[Fact] public void A_transport_never_connected_was_not_opened()
// KlineTransport.Replay(file, strict: true): WasOpened is false; after InterfaceConnect it is true
```

- [ ] **Step 2: Run and see them fail**

Run: `$D test engine/EdiabasLib.Native.Tests --filter "FullyQualifiedName~Replay"`
Expected: compile error (`Replay` takes one argument).

- [ ] **Step 3: Implement.** `Connect` opens a replay with `kline_open_replay_ex`; `Disconnect` reads the mismatch text and the remaining count before `kline_close` and keeps them.

- [ ] **Step 4: Run the project's tests, then commit**

Run: `$D test engine/EdiabasLib.Native.Tests` — all pass.

```bash
git add engine/EdiabasLib.Native engine/EdiabasLib.Native.Tests
git commit -m "EdiabasLib.Native: strict and recorded replays through KlineTransport"
```

---

### Task 4: `coverage run` chooses its interface, writes traces and stable output; `compare` can be exact

**Files:**
- Modify: `dev/coverage/Program.cs`, `dev/coverage/CoverageModel.cs`, `dev/coverage/jobs.json` (only the `volatile` key, if step 6 finds a need)
- Test: `dev/coverage.Tests/CoverageModelTests.cs`, new `dev/coverage.Tests/RunTests.cs`

**Interfaces:**
- Consumes: task 3's `KlineTransport.Replay(path, strict, recordDir)`.
- Produces the command line every later plan uses (the Zig runner of plan 2 takes the same flags):

```
coverage run --out FILE [--jobs FILE] [--ecu DIR]
             [--interface replay|offline]        default replay: an empty replay, as today
             [--replay FILE | --strict-replay FILE]  a recording in place of the empty one
             [--record DIR]                      record what the engine did on the replay
             [--trace DIR]                       IfhTrace 3, one file DIR/<run>.trc per run
coverage compare A.jsonl B.jsonl [--labels a,b] [--exact]
```

  Exit codes of `run`: 0 written; 1 error; 2 usage; 3 a strict replay did not go as recorded: a mismatch, events left over, or a recording no job ever opened (the message names the run and prints `ReplayMismatch`, the count, or "never opened").
- Produces in `CoverageModel.cs`:

```csharp
public sealed record CoverageRun(string Run, string Sgbd, List<string> Jobs, List<string>? Formats = null,
    Dictionary<string, string>? Config = null, string? Note = null, List<string>? Volatile = null);
public static class Stable {
    public static string Text(string value, string ecuPath);   // every occurrence of ecuPath, with or without a trailing separator, becomes "<ECU>"
    public const string VolatileMark = "<volatile>";
}
public static ComparisonReport Run(IEnumerable<JobRecord> a, IEnumerable<JobRecord> b, string labelA = "vm", string labelB = "mac", bool exact = false);
public static IReadOnlyList<CoverageRun> Load(string path, bool checkSgbds = true);
public static class StrictReplay {
    /// null when the replay went as recorded, else the message for exit code 3.
    public static string? Problem(string run, bool wasOpened, string? mismatch, int remaining);
}
```

**Rules:**
- The record shape (`JobRecord`, `ResultValue`) does not change.
- *Stable output.* Every text value, formatted text and error text goes through `Stable.Text`. A result named in its run's `volatile` list (case-insensitive) is written with value `"<volatile>"` and no formatted texts. A real that is not finite is written as the string `"NaN"`, `"Infinity"` or `"-Infinity"`.
- *The SGBD guard.* `Sgbds.Check` applies when the Ecu folder is upstream's (no `--ecu`, or one that resolves to the submodule's `Test/Ecu`). Another `--ecu` lifts it: that is how this repo's fixtures (task 10) and, at the desk, other folders are run. Nothing a run can name opens a device: the interface is offline or a replay.
- *Comparison.* A `real` is compared as a double (both sides parsed; `1E+20` equals `1e20`; the three strings above compare as text). `--exact` also compares, per set, the order of results, the spelling of each name, and the error text. Differences print with the two labels.

- [ ] **Step 1: Write the failing model tests** in `CoverageModelTests.cs`:

```csharp
[Fact] public void Stable_text_replaces_the_ecu_path_with_or_without_its_separator()
// Stable.Text("/tmp/x/Ecu/base1.prg and /tmp/x/Ecu", "/tmp/x/Ecu/") == "<ECU>/base1.prg and <ECU>"

[Fact] public void Compare_treats_reals_as_numbers()
// value 1E+20 against 1e20: matched; 0.1 against 0.10000000000000002: one difference

[Fact] public void Exact_compare_sees_order_name_case_and_error_text()
// same two results in another order: matched without exact, a difference with it;
// "Done" against "DONE": likewise; error code equal, text different: likewise

[Fact] public void Compare_prints_the_labels_it_was_given()
// labels net,zig: a difference line contains "net=" and "zig="

[Fact] public void A_job_list_outside_upstreams_folder_may_name_any_sgbd()
// JobList.Load(path, checkSgbds: false) accepts sgbd "fix_files"; with true it throws

[Fact] public void Strict_replay_problem_names_the_run_and_what_went_wrong()   // review focus 2
// Problem("r1", true, null, 0) == null
// Problem("r1", true, "event 3 (send): ...", 0) contains "r1" and "event 3 (send)"
// Problem("r1", true, null, 2) contains "2 events"
// Problem("r1", false, null, 0) contains "never opened"
```

- [ ] **Step 2: Write the failing run tests** in `RunTests.cs` (they run the engine on upstream's test SGBDs, in place; the assembly already disables parallel tests):

```csharp
[Fact] public void Offline_run_writes_one_record_per_job()
// run --interface offline on a job list of cmd_test1: TEST_MATH, _JOBS -> 2 records, both ok

[Fact] public void Trace_writes_one_file_per_run_with_instruction_lines()
// --trace DIR: DIR/<run>.trc exists and has a line matching ^>[0-9A-F]{8}: 

[Fact] public void A_non_finite_real_is_written_as_text()            // review focus 4
// Program's value conversion given a TypeR ResultData holding double.NaN -> JSON string "NaN"
// (make the conversion method internal and reachable from the tests)

[Fact] public void A_strict_replay_no_job_opened_exits_3()           // review focus 2
// --strict-replay a recording holding one purge event; the job is cmd_test1 TEST_MATH, which never
// connects -> exit code 3, stderr names the run and "never opened"
```

- [ ] **Step 3: Run and see them fail**

Run: `$D test dev/coverage.Tests`
Expected: compile errors (`Stable` not found; `Run` has no `labelA`).

- [ ] **Step 4: Implement** the options, `Stable`, the guard rule, the trace config (`TracePath`, `IfhTraceName` = `<run>.trc`, `IfhTrace` = `3`, set per run before its first job) and the exact comparison. `InternalsVisibleTo` the test project for the conversion method.

- [ ] **Step 5: Run the project's tests**

Run: `$D test dev/coverage.Tests` — all pass.

- [ ] **Step 6: Find what is not stable.** Run the whole list twice, a minute apart, once on the submodule's folder and once on a copy of the five allowed files plus `test_file1.txt` and `test_file2.txt` in a temp folder:

```sh
$D run --project dev/coverage -- run --interface offline --out /tmp/a.jsonl
sleep 60
$D run --project dev/coverage -- run --interface offline --ecu "$COPY" --jobs dev/coverage/jobs.json --out /tmp/b.jsonl
diff /tmp/a.jsonl /tmp/b.jsonl
```

Expected: no difference. For each differing result, add its name to that run's `"volatile"` list in `dev/coverage/jobs.json` and say why in the run's `"note"`; repeat until the diff is empty.

- [ ] **Step 7: Commit**

```bash
git add dev/coverage dev/coverage.Tests
git commit -m "coverage: offline, replay and trace runs; output free of paths and times; exact comparison"
```

---

### Task 5: the golden corpus and the opcode table

**Files:**
- Modify: `dev/coverage/Program.cs` (command `opcodes`)
- Create: `dev/golden/README.md`, `dev/golden/coverage-offline.jsonl`, `dev/golden/coverage-replay.jsonl`, `dev/golden/opcodes.json`
- Test: `dev/coverage.Tests/GoldenTests.cs`

**Interfaces:**
- Consumes: task 4's run options.
- Produces:
  - `coverage opcodes --out FILE`: upstream's opcode table, read from `EdiabasNet`'s private static `OcList` by reflection: a JSON array, in table order, of `{"code":"00","mnemonic":"move","implemented":true}` (`implemented` is whether the entry has a handler).
  - `dev/golden/coverage-offline.jsonl`: `dev/coverage/jobs.json` on the offline interface. `dev/golden/coverage-replay.jsonl`: the same on an empty replay (the M1 configuration; P3 compares against it).
  - `Golden.Path(string name)` in the test project: `dev/golden/<name>`, found by walking up from the binary, for the other golden tests in this project.

- [ ] **Step 1: Write the tests** in `GoldenTests.cs`. Each builds the text, writes it when `BIMMER_WRITE_FIXTURES` is `1`, and otherwise asserts it equals the file, exactly as `vm-agent/EdiabasAgent.Tests/Win1252CasesTests.cs` does:

```csharp
[Fact] public void Coverage_offline_is_what_the_engine_gives()
// 217 lines in 125 runs; and (review focus 3) the same text when the run is repeated on a temp copy
// of the five test SGBDs and the two test text files: Assert.Equal(fromSubmodule, fromCopy)

[Fact] public void Coverage_on_an_empty_replay_is_what_the_engine_gives()

[Fact] public void Opcode_table_is_upstreams()
// 184 entries, codes 00..B7 in order; exactly 16 not implemented, and they are
// jtsr ret tosp xdownl xstoptr xsendr xrecv xinfo xparraw pcall xopen xclose xcloseex xswitch xsendex xrecvex
```

- [ ] **Step 2: Run and see them fail**

Run: `$D test dev/coverage.Tests --filter "FullyQualifiedName~GoldenTests"`
Expected: FAIL, the files do not exist.

- [ ] **Step 3: Implement** the `opcodes` command and the test's builders, then write the files:

Run: `BIMMER_WRITE_FIXTURES=1 $D test dev/coverage.Tests --filter "FullyQualifiedName~GoldenTests"`

- [ ] **Step 4: Read what was written.** `wc -l dev/golden/coverage-*.jsonl` gives 217 each. `grep -c '<ECU>' dev/golden/coverage-offline.jsonl` is above 0 (`TEST_SREG`'s `CFGSG_ECUPATH`), and `grep -n '/Users/\|/tmp/\|/private/' dev/golden/*` prints nothing. Write `dev/golden/README.md`: what each file is, that the .NET tests write them (`BIMMER_WRITE_FIXTURES=1`), never by hand, and that the corpus is upstream's own test SGBDs only.

- [ ] **Step 5: Run without the variable, then commit**

Run: `$D test dev/coverage.Tests` — all pass. `dev/check-no-bmw-files.sh` — exit 0.

```bash
git add dev/coverage dev/coverage.Tests dev/golden
git commit -m "golden: the .NET engine's answers to upstream's coverage jobs, and upstream's opcode table"
```

---

### Task 6: golden vectors for what .NET formats and parses

**Files:**
- Create: `dev/golden/numeric-cases.json`
- Test: `dev/coverage.Tests/NumericCasesTests.cs`

**Interfaces:**
- Consumes: `Golden.Path` (task 5); EdiabasLib's public `EdiabasNet.StringToValue(string, out bool)`, `StringToFloat(string, out bool)`, `FormatResult(ResultData, string)`, `GetErrorDescription(ErrorCodes)`.
- Produces `dev/golden/numeric-cases.json`, read by plan 2's Zig tests. Every integer is a decimal string and every double its 16 hex digits (`BitConverter.DoubleToInt64Bits`, upper case), so no JSON reader's number handling is involved:

```json
{
  "comment": "...",
  "stringToValue": [{ "in": "0x10 ", "value": "16", "valid": true }],
  "stringToFloat": [{ "in": "1,5", "bits": "3FF8000000000000", "valid": true }],
  "formatResult":  [{ "type": "W", "value": "65535", "format": "5D", "out": "65535" }],
  "jsonReal":      [{ "bits": "3FB999999999999A", "text": "0.1" }],
  "casts":         [{ "bits": "41E0000000000000", "long": "2147483648", "int": "-2147483648", "uint": "2147483648",
                      "short": "0", "ushort": "0", "sbyte": "0", "byte": "0" }],
  "errorTexts":    [{ "code": 10, "name": "EDIABAS_IFH_0000", "text": "IFH-0000: INTERNAL ERROR" }]
}
```

  (The values above show the shape; the test computes them.)

**The inputs** (fixed in the test's source; the outputs are whatever .NET gives):

- `stringToValue`: `""`, `" "`, `"0"`, `"7"`, `"-5"`, `" -5"`, `"-5 "`, `"+5"`, `"--5"`, `"-"`, `"0x10 "`, `"0X1f"`, `"0x"`, `"0xG"`, `"-0x10"`, `"0xFFFFFFFF"`, `"0xFFFFFFFFFFFFFFFF"`, `"0x10000000000000000"`, `"0y011001 "`, `"0Y1"`, `"0y"`, `"0y2"`, `"4294967295"`, `"4294967296"`, `"-2147483649"`, `"9223372036854775807"`, `"9223372036854775808"`, `"1e3"`, `"1.9"`, `"1,5"`, `"12abc"`, `"abc"`, `"a1"`, `"7 8"`, `"\t7"`, `"7\n"`, `"０"` (U+FF10), `"٣"` (U+0663), `"0b101"`, `"017"`.
- `stringToFloat`: `""`, `" "`, `"1"`, `"-1"`, `"+1"`, `"--1"`, `"1.5"`, `"1,5"`, `"1,5,5"`, `".5"`, `"5."`, `"-.5"`, `"1e3"`, `"1E-5"`, `"1e"`, `"1e+"`, `"1.2e308"`, `"1e309"`, `"-1e309"`, `"4.9e-324"`, `"1e-400"`, `"NaN"`, `"Infinity"`, `"-0"`, `"0x10"`, `" 1 "`, `"1 2"`, `"abc"`, `"1abc"`, `"ä1"`, `"１"` (U+FF11).
- `formatResult`: for each result type `B W D C I L R S Y`, each value of that type's list below, each format of: `""` and every distinct format string in `dev/coverage/jobs.json`'s `formats` lists (the text after `=`), plus `"D"`, `"5D"`, `"-5D"`, `"05D"`, `"X"`, `"08X"`, `"-8X"`, `"5.2R"`, `"E"`, `"12.4E"`, `"10T"`, `"-10T"`, `"3T"`, `"Q"`, `"5"`, `" 5 D "`. `out` is null when `FormatResult` returns null.
  - integers (B W D C I L, as the Int64 the engine stores): `0`, `1`, `-1`, `127`, `128`, `255`, `256`, `32767`, `32768`, `65535`, `65536`, `2147483647`, `2147483648`, `4294967295`, `-2147483648`.
  - R: `0`, `-0`, `1`, `-1`, `0.1`, `1.5`, `2.5`, `1e20`, `1e21`, `1e-5`, `1e-7`, `123456789.125`, `1.7976931348623157e308`, `5e-324`, `NaN`, `+Infinity`, `-Infinity`.
  - S (`value` is the text): `""`, `"abc"`, `"12"`, `" 12 "`, `"0x1F"`, `"1.5"`, `"äöü"`.
  - Y (`value` is upper-case hex): empty, `00`, `41424300`, `FF`.
- `jsonReal` (`System.Text.Json`'s text for a finite double, as the service writes a real result): the finite R values, plus `100`, `1e15`, `1e16`, `1e17`, `123456789012345680`, `0.000001`, `1/3`, `2/3`, `12.5`.
- `casts` (a double to `long`, then that `long` narrowed unchecked to each type, as `NativeEdiabasApi` and `dev/coverage` do): every R value, plus `255.9`, `-0.5`, `2147483648`, `-2147483649`, `4294967296`, `1e19`, `-1e19`, `9.3e18`.
- `errorTexts`: every member of `EdiabasNet.ErrorCodes`, in numeric order.

- [ ] **Step 1: Write the test**

```csharp
[Fact] public void Fixture_is_what_dotnet_gives()
// builds the document above from the input lists; writes it under BIMMER_WRITE_FIXTURES=1; otherwise Assert.Equal with the file.
// The text is built by hand (StringBuilder, "\n" line ends, UTF-8 without BOM), one case per line, so a diff reads well.

[Fact] public void The_input_lists_are_all_there()
// counts: 40 stringToValue, 31 stringToFloat, 23 jsonReal, 25 casts; errorTexts.Count == Enum.GetValues<ErrorCodes>().Length
```

- [ ] **Step 2: Run and see it fail**

Run: `$D test dev/coverage.Tests --filter "FullyQualifiedName~NumericCasesTests"`
Expected: FAIL, the file does not exist.

- [ ] **Step 3: Write the file and read it**

Run: `BIMMER_WRITE_FIXTURES=1 $D test dev/coverage.Tests --filter "FullyQualifiedName~NumericCasesTests"`

Read `dev/golden/numeric-cases.json` once, whole: an input that made a helper throw should appear as its own outcome (`"valid": false`, or `"out": null`), not abort the file; if one aborts, catch it per case and record `"throws": "<exception type name>"`.

- [ ] **Step 4: Run without the variable, then commit**

```bash
git add dev/coverage.Tests/NumericCasesTests.cs dev/golden/numeric-cases.json
git commit -m "golden: .NET's number parsing, result formats, casts and error texts as shared cases"
```

---

### Task 7: BMW-FAST link cases

**Files:**
- Create: `dev/golden/link-cases.json`
- Test: `engine/EdiabasLib.Native.Tests/LinkCasesTests.cs`

**Interfaces:**
- Consumes: task 3's `KlineTransport.Replay(path, strict, recordDir)`, `ReplayMismatch`, `ReplayRemaining`.
- Produces `dev/golden/link-cases.json`, read by plan 4's Zig link tests. `given` is written by hand; `expect` by the test:

```json
{
  "comment": "...",
  "cases": [{
    "name": "ident answered",
    "given": {
      "params": [271, 115200, 1200, 20, 10, 2, 5000],
      "repeats": 0,
      "recording": [ { "op": "send", "hex": "8212F11A801F" }, { "op": "recv", "hex": "8212F11A801F" }, { "op": "recv", "hex": "82F1125A805F" } ],
      "calls": [ { "transmit": "8212F11A80" } ]
    },
    "expect": {
      "results": [ { "ok": true, "hex": "82F1125A805F" } ],
      "lastReason": "Ok",
      "strict": [ { "op": "line", "baud": 115200, "bits": 8, "parity": "none" }, "..." ]
    }
  }]
}
```

  A call is `{"transmit": "<hex>"}` (empty hex: receive only), `{"battery": true}`, `{"ignition": true}` or `{"state": true}`. A result is `{"ok": true, "hex": ...}`, `{"ok": false, "error": "EDIABAS_IFH_0009"}` (the engine's `ErrorCodeLast` name), or `{"value": "12000"}` for the three reads. `expect.strict` is the recording of the engine's calls on the lenient replay, with `t_us` and `start_us` removed and the `open` and `close` events dropped.

**The cases** (hand-written `given`; checksums are the byte sum, as `Recordings.WithChecksum` computes):

| Name | What the recording holds | Calls |
|---|---|---|
| ident answered | send, echo, answer | one transmit |
| 800 ms module | the same, params `271,115200,800,20,10,2,5000` | one transmit |
| no echo | send only | one transmit |
| wrong echo | send, an echo with one byte changed, the answer | one transmit |
| no answer | send, echo | one transmit |
| short answer | send, echo, the answer's first 3 bytes | one transmit |
| bad checksum | send, echo, the answer with its checksum + 1 | one transmit |
| length in byte 3 | request `80 12 F1 02 1A 80`, an answer `80 F1 12 03 5A 80 00` | one transmit |
| 16-bit length | an answer `80 F1 12 00 01 04` then 260 data bytes | one transmit |
| response pending, then the answer | send, echo, `83 F1 12 7F 1A 78`, the answer | one transmit |
| response pending three times (RetryNr78 2) | send, echo, three pending answers | one transmit |
| pending from another address | send, echo, a pending answer from `13`, the answer from `12` | one transmit |
| two functional answers | request `82 EF F1 1A 80`, echo, two answers | one transmit, then one empty transmit |
| a retry that succeeds | `repeats` 1: send, echo, nothing; then send, echo, answer | one transmit |
| a retry that is not made after an echo failure | `repeats` 1: send only | one transmit |
| header that is not a response | send, echo, `02 F1 12 5A` | one transmit |
| DSR high | `dsr` events with `on` true, as many as the three reads consume (run it once to see) | battery, ignition, state |
| DSR low | no `dsr` event | battery, ignition, state |
| refused write | send of the ident only | transmit `83 12 F1 14 FF FF` |

- [ ] **Step 1: Write the test**

```csharp
[Fact] public void Fixture_is_what_the_engine_gives()
// for each case: write given.recording as JSON lines (t_us 0) to a temp file; a KlineInterface on
// KlineTransport.Replay(file, strict: false, recordDir: temp); InterfaceConnect; CommParameter = params;
// CommRepeats = repeats; make the calls as KlineInterfaceTests.Transmit does; collect results and
// Transport.LastReason; Disconnect; read the recording written to temp into expect.strict.
// Then replay expect.strict with strict: true and the same calls: the same results,
// ReplayMismatch == null and ReplayRemaining == 0 (asserted for every case, in both modes).
// Writes the file under BIMMER_WRITE_FIXTURES=1 (given kept as it is, expect replaced); otherwise Assert.Equal.

[Fact] public void Every_case_name_is_unique_and_the_table_is_complete()
// 19 cases, the names of the table above
```

The "refused write" case expects `lastReason` `GateRefused` and an `expect.strict` with no send event.

- [ ] **Step 2: Write `given` for the 19 cases** into `dev/golden/link-cases.json` with `"expect": {}`.

- [ ] **Step 3: Run and see it fail**

Run: `$D test engine/EdiabasLib.Native.Tests --filter "FullyQualifiedName~LinkCasesTests"`
Expected: FAIL (`expect` differs).

- [ ] **Step 4: Write the file and read it.** `BIMMER_WRITE_FIXTURES=1 $D test ... --filter "FullyQualifiedName~LinkCasesTests"`. Then check against the roadmap's inventory: "ident answered" has receives of `want` 6 with timeouts 120 and 30, then 4 with 1220 and 30; "800 ms module" has 820 in place of 1220; "no echo" ends with a drain; "response pending three times" returns ok with the third pending telegram; "DSR high" gives battery `12000`. Anything else: stop and report it, do not edit the file.

- [ ] **Step 5: Run without the variable, then commit**

```bash
git add engine/EdiabasLib.Native.Tests/LinkCasesTests.cs dev/golden/link-cases.json
git commit -m "golden: BMW-FAST link cases, with every cable call the .NET engine makes"
```

---

### Task 8: request and error-map cases

**Files:**
- Create: `dev/golden/request-cases.json`, `dev/golden/error-cases.json`
- Test: `vm-agent/EdiabasAgent.Tests/RequestCasesTests.cs`, `vm-agent/EdiabasAgent.Tests/ErrorCasesTests.cs`

**Interfaces:**
- Consumes: `RequestParsing.ParseJob`, `ParseJobs` (`vm-agent/EdiabasAgent.Core/RequestParsing.cs:33,48`), `EdiabasErrorMap.Failure(int, string)` (`EdiabasErrorMap.cs:50`).
- Produces, for plan 5's Zig tests:

```json
{ "comment": "...", "cases": [
  { "name": "job: minimal", "method": "job", "given": { "body": "{\"ecu\":\"NVE_65\",\"job\":\"IDENT\"}" },
    "expect": { "ok": { "ecu": "NVE_65", "job": "IDENT", "args": null, "results": null, "timeoutSeconds": null } } },
  { "name": "jobs: 21 items", "method": "jobs", "given": { "body": "..." },
    "expect": { "error": { "status": 400, "code": "bad_request", "message": "items must hold 1 to 20 jobs.", "details": { } } } }
] }
```

  A body that is not valid UTF-8 is given as `"bodyHex"`. `expect.error` is the failure serialised as the stdio front writes an error (`engine/ediabasd-net/Front.cs`), plus its HTTP status. `expect.ok` for `jobs` is `{ "items": [...], "timeoutSeconds": ... }`.

```json
{ "comment": "...", "cases": [ { "code": 28, "text": "T", "expect": { "status": 0, "code": "...", "message": "...", "details": { } } } ] }
```

  One case for every code from 0 to 400 and from 9000 to 9010, each with text `T`. (The `expect` shown is the shape; the values are whatever .NET gives.)

- [ ] **Step 1: Write `given`** for the request cases: every case of `vm-agent/EdiabasAgent.Tests/RequestParsingTests.cs` that calls `ParseJob` or `ParseJobs`, under that test's name, plus these if not already there: an empty body; a body of 64 KiB + 1; `[]`; `null`; a duplicate key; an unknown key; `"ecu": 5`; `"ecu": ""`; `"ecu": [78, 86]` (an array of integers where a string is meant); `timeoutSeconds` `0`, `-1`, `1.5`, `"5"`, `61`; `items` empty, of 20, of 21, holding `null`, holding an item with `timeoutSeconds`; nesting deeper than 8; a lone surrogate escape `"\ud800"` in a value; a UTF-8 BOM before the body; invalid UTF-8 (`bodyHex`).

- [ ] **Step 2: Write the two tests**, each `Fixture_is_what_dotnet_gives` in the write-or-compare form of task 5, and `ErrorCasesTests` also:

```csharp
[Fact] public void The_native_codes_map_as_documented()
// 9001 cable_not_found, 9002 cable_in_use, 9003 cable_unsupported, 9004 cable_permission,
// 9005 frame_refused, 9006 needs_car, 9007 ediabas_error, 9008 variant_changed; 9000, 9009 and 9010 ediabas_error
```

- [ ] **Step 3: Run and see them fail**, write the files (`BIMMER_WRITE_FIXTURES=1`), read `request-cases.json` once for a case whose outcome surprises (report it; the file is the reference, not the surprise), run again without the variable.

Run: `$D test vm-agent/EdiabasAgent.Tests --filter "FullyQualifiedName~CasesTests"`

- [ ] **Step 4: Commit**

```bash
git add vm-agent/EdiabasAgent.Tests/RequestCasesTests.cs vm-agent/EdiabasAgent.Tests/ErrorCasesTests.cs dev/golden/request-cases.json dev/golden/error-cases.json
git commit -m "golden: job request parsing and the error map as shared cases"
```

---

### Task 9: trace tools

**Files:**
- Create: `dev/trace-lib.ts`, `dev/trace-diff.ts`, `dev/trace-opcodes.ts`
- Test: `dev/test/trace.test.ts`

**Interfaces:**
- Consumes: the trace format of EdiabasLib at `IfhTrace` 3 (`EdiabasNet.cs:5841-5847`, `GetOpText` at `:6997`): a line `>XXXXXXXX: mnemonic arg0, arg1` before each instruction and `<XXXXXXXX: …` after it, among other lines; UTF-8, perhaps with a BOM. Task 5's `dev/golden/opcodes.json`.
- Produces:

```ts
export interface TraceStep { line: number; phase: ">" | "<"; address: string; text: string }  // text: what follows "XXXXXXXX: "
export function parseTrace(text: string): TraceStep[];
export function firstDivergence(a: TraceStep[], b: TraceStep[]): { index: number; a?: TraceStep; b?: TraceStep } | null;
export function opcodeCounts(steps: TraceStep[]): Map<string, number>;   // ">" steps; the mnemonic is the text's first word
export function neverExecuted(counts: Map<string, number>, table: { mnemonic: string; implemented: boolean }[]): string[];
```

```
node dev/trace-diff.ts A.trc B.trc [--context N]     exit 0 the same; 1 different; 2 unusable input
node dev/trace-opcodes.ts --table dev/golden/opcodes.json [--json] TRACE...   counts, then the implemented opcodes never executed
```

`trace-diff` prints the `N` (default 5) steps before the first differing step from A, then that step from each side with its file's line number. Steps compare by phase, address and text. One trace being a prefix of the other is a difference at the shorter one's end.

- [ ] **Step 1: Write the failing tests** in `dev/test/trace.test.ts`:

```ts
it("reads only instruction lines, with or without a BOM and CRLF", ...);
// "﻿Date: x\r\n>00000A10: move S1, #0x05\r\n<00000A16: move S1, #0x05\r\nexecuteJob ok\r\n" -> 2 steps;
// steps[0] = { line: 2, phase: ">", address: "00000A10", text: "move S1, #0x05" }
it("two equal traces have no divergence", ...);
it("names the first step that differs, by register text", ...);
// same addresses, B's third step text differs -> { index: 2 }
it("a trace that is a prefix of the other diverges at its end", ...);
it("counts opcodes from the before lines only", ...);
it("lists implemented opcodes that never ran, not the unimplemented ones", ...);
it("trace-diff exits 2 when a file holds no instruction", ...);    // review focus 5: runs the CLI on an empty file and on a text file
it("trace-diff exits 1 and prints both steps with line numbers", ...);
```

- [ ] **Step 2: Run and see them fail**

Run: `(cd mac-mcp && npm run test:dev -- trace)`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement** the three files, in the style of `dev/engine-diff-lib.ts` and `dev/engine-diff.ts` (pure functions in the lib, a thin CLI).

- [ ] **Step 4: Run on a real trace.** With task 4's runner:

```sh
$D run --project dev/coverage -- run --interface offline --trace /tmp/trc --out /tmp/a.jsonl
node dev/trace-diff.ts /tmp/trc/results10.trc /tmp/trc/results10.trc; echo $?    # 0
node dev/trace-opcodes.ts --table dev/golden/opcodes.json /tmp/trc/*.trc | tail -30
```

Expected: exit 0 for a file against itself; a list of implemented opcodes that corpus a never executes (kept for task 12). If `parseTrace` finds no steps in a real trace, the line format differs from this plan's reading: fix the parser to the real lines and add one of them to the first test.

- [ ] **Step 5: Run the dev tests, then commit**

```bash
git add dev/trace-lib.ts dev/trace-diff.ts dev/trace-opcodes.ts dev/test/trace.test.ts
git commit -m "dev: trace-diff finds the first instruction two engines disagree on; trace-opcodes counts what ran"
```

---

### Task 10: hand-assembled SGBD fixtures, and the file ops

**Files:**
- Create: `ediabasd/src/testing/best_asm.zig`, `ediabasd/src/testing/fixtures.zig`, `dev/coverage/fixture-jobs.json`, `dev/golden/fixtures-offline.jsonl`
- Modify: `ediabasd/src/testing/sgbd_builder.zig`, `ediabasd/build.zig` (step `fixtures`; embed `dev/golden/opcodes.json` for the test), `ediabasd/src/root.zig` (name the new test modules), `dev/coverage.Tests/Coverage.Tests.csproj` (build the fixtures before the tests), `dev/coverage.Tests/GoldenTests.cs`
- Test: tests in `best_asm.zig` and `sgbd_builder.zig`; `GoldenTests.Fixtures_offline_is_what_the_engine_gives`

**Interfaces:**
- Consumes: task 4's runner with `--ecu`; task 5's `opcodes.json` and `Golden.Path`.
- Produces, for plans 2 and 3 (which add fixtures for the opcodes they port):

```zig
// best_asm.zig
pub const Arg = union(enum) {
    none,
    reg_s: u8, reg_ab: u8, reg_i: u8, reg_l: u8,
    imm8: u8, imm16: u16, imm32: u32,
    imm_str: []const u8,                                    // the bytes as given; the caller adds a terminator where the op wants one
    idx_imm: struct { r: u8, idx: u16 },
    idx_reg: struct { r: u8, ri: u8 },
    idx_reg_imm: struct { r: u8, ri: u8, inc: u16 },
    idx_imm_len_imm: struct { r: u8, idx: u16, len: u16 },
    idx_imm_len_reg: struct { r: u8, idx: u16, rl: u8 },
    idx_reg_len_imm: struct { r: u8, ri: u8, len: u16 },
    idx_reg_len_reg: struct { r: u8, ri: u8, rl: u8 },
};
pub const reg = struct { pub const B0: u8 = 0x00; pub const I0: u8 = 0x10; pub const L0: u8 = 0x18; pub const S0: u8 = 0x1C; /* ... the full register map */ };
pub const Asm = struct {
    pub fn init(arena: std.mem.Allocator) Asm;
    pub fn op(self: *Asm, mnemonic: []const u8, a0: Arg, a1: Arg) *Asm;   // panics on a mnemonic the table does not have
    pub fn bytes(self: *const Asm) []const u8;                            // plain; the builder applies the XOR
};
```

```zig
// sgbd_builder.zig, added
pub fn fileType(self: *SgbdBuilder, t: u32) *SgbdBuilder;      // header 0x10; default 1 (a .prg); 0 is a group
pub fn stringSize(self: *SgbdBuilder, n: u32) *SgbdBuilder;    // header 0x18; default 0, which EdiabasLib reads as 1024
pub fn uses(self: *SgbdBuilder, names: []const []const u8) *SgbdBuilder;  // header 0x7C; default none
```

  `build()` now writes what EdiabasLib needs to open the file: `-1` at `0x7C` when there are no uses, `1` at `0x10`, and at `0x94` whatever `ReadVersionInfos` (`EdiabasNet.cs:4727`) accepts as "none" (read it; if it has no such value, write a minimal valid block).
  - `zig build fixtures` writes `ediabasd/zig-out/fixtures/Ecu/fix_files.prg` and `ediabasd/zig-out/fixtures/Ecu/fixture.txt` (the 18 bytes `line one\nline two\n`).

**The encoding** (as `EdiabasNet.GetOpArg` reads it, `EdiabasNet.cs:6802`; `mac-mcp/src/sgbdCode.ts:141-183` is the same thing in this repo): an instruction is the opcode byte, a mode byte (arg 0's mode in the high nibble, arg 1's in the low), then arg 0's operand bytes, then arg 1's. Modes 0 to 15 in the order of `Arg`'s fields. Operands: a register is 1 byte; `imm16`/`imm32` little-endian; `imm_str` a little-endian i16 length then the bytes; the index forms as the TypeScript reads them. Opcode numbers come from `dev/golden/opcodes.json`, embedded. Register numbers: `EdiabasNet.cs:1865` (`RegisterList`) and `sgbdCode.ts:193-207`.

- [ ] **Step 1: Write the failing tests** in `best_asm.zig`:

```zig
test "move S1, \"AB\" encodes as opcode, mode byte, register, length, bytes" {
    // a.op("move", .{ .reg_s = reg.S0 + 1 }, .{ .imm_str = "AB" }).bytes() == { 0x00, 0x18, 0x1D, 0x02, 0x00, 'A', 'B' }
}
test "each operand form has the length the decoder expects" {
    // none 0; registers 1; imm8 1; imm16 2; imm32 4; imm_str 2+n; idx_imm 3; idx_reg 2; idx_reg_imm 4;
    // idx_imm_len_imm 5; idx_imm_len_reg 4; idx_reg_len_imm 4; idx_reg_len_reg 3   (plus 2 for opcode and mode)
}
test "every mnemonic in the golden opcode table assembles to its code" { ... }   // loops over the embedded table
```

and in `sgbd_builder.zig`:

```zig
test "a built file has the run-time header: file type 1, no uses, and the reader still reads it" {
    // bytes at 0x10 == 1 (LE u32); at 0x7C == -1 (LE i32); sgbd.zig's reader lists the same jobs as before
}
```

- [ ] **Step 2: Run and see them fail**

Run: `(cd ediabasd && zig build test --summary all)`
Expected: compile error, `best_asm.zig` not found.

- [ ] **Step 3: Implement** `best_asm.zig` and the builder's header fields. Before writing a string immediate, look at one in `cmd_test1.prg` (decode a job with `sgbdCode.ts`, or read `GetStringData` in `EdiabasNet.cs`) to see whether upstream's string immediates carry their terminating zero inside the length, and write fixtures the same way.

- [ ] **Step 4: Write the fixture SGBD** in `fixtures.zig` (a `main` that takes the output folder; each job's code as an `Asm` listing with the BEST mnemonics in a comment beside it). `fix_files.prg` has four jobs; operand order for each op is as its handler in `EdOperations.cs` reads it (`OpFopen` at `:1016`, then `OpFread`, `OpFreadln`, `OpFseek`, `OpFseekln`, `OpFtell`, `OpFtellln`, `OpFclose`):

| Job | What it does | Results |
|---|---|---|
| `INITIALISIERUNG` | sets `DONE` to 1 | `DONE` (the engine needs it, `EdiabasNet.cs:5483`) |
| `FILE_READ` | `cfgsg` the `EcuPath`, append `/fixture.txt`, `fopen`, `freadln` twice, `ftell`, `ftellln`, `fseek` to 0, `fread` one byte, `fseekln` to line 1, `freadln`, `fclose` | `HANDLE`, `LINE1`, `LINE2`, `POS`, `LINEPOS`, `BYTE0`, `LINE2_AGAIN` |
| `FILE_MISSING` | `fopen` of `EcuPath` + `/no-such-file.txt` under a trap mask that masks the file error, then reads the trap bit | `HANDLE`, `TRAPPED` |
| `FILE_OUTSIDE` | `fopen` of `/etc/hosts`, `fclose` | `HANDLE` |

`FILE_OUTSIDE` records what EdiabasLib does with a path outside the Ecu folder; roadmap decision C makes the Zig engine refuse it, and plan 3 lists that as its one expected difference in this file.

Add the `fixtures` step to `build.zig` (it depends on the test step, like the install).

- [ ] **Step 5: Write `dev/coverage/fixture-jobs.json`** (one run `fix_files` on SGBD `fix_files` with the three `FILE_` jobs in the order above) and the golden test:

```csharp
[Fact] public void Fixtures_offline_is_what_the_engine_gives()
// coverage run --interface offline --ecu <repo>/ediabasd/zig-out/fixtures/Ecu --jobs dev/coverage/fixture-jobs.json --trace <temp>
// write-or-compare dev/golden/fixtures-offline.jsonl; and, from the trace of FILE_READ, the ">" mnemonics in order
// are exactly the listing's: cfgsg, scat, fopen, freadln, ergs, freadln, ergs, ftell, ..., fclose, eoj
// (the assembler's proof: upstream's own decoder read back what it wrote).
```

In `Coverage.Tests.csproj`, a target before build runs `zig build fixtures` in `ediabasd/`, in the form of `BuildKline` in `engine/EdiabasLib.Native/EdiabasLib.Native.csproj`.

- [ ] **Step 6: Write the golden file and read it**

Run: `BIMMER_WRITE_FIXTURES=1 $D test dev/coverage.Tests --filter "FullyQualifiedName~Fixtures"`

Expected in `dev/golden/fixtures-offline.jsonl`: `FILE_READ` ok with `LINE1` `line one`, `LINE2` and `LINE2_AGAIN` `line two`; `FILE_MISSING` ok with `TRAPPED` set; `FILE_OUTSIDE` ok with a handle of 0 or more; no absolute path anywhere. If the .NET engine fails to load the file, the header is still wrong: the engine's error and `OpenSgbdFs` (`EdiabasNet.cs:3926`) say which field.

- [ ] **Step 7: Run the suites, then commit**

Run: `(cd ediabasd && zig build test --summary all)`, `$D test dev/coverage.Tests`, `git status --short | grep -i '\.prg'` (prints nothing), `dev/check-no-bmw-files.sh`.

```bash
git add ediabasd/src/testing ediabasd/build.zig ediabasd/src/root.zig dev/coverage/fixture-jobs.json dev/coverage.Tests dev/golden/fixtures-offline.jsonl
git commit -m "ediabasd tests: a BEST/2 assembler and a file-op fixture SGBD, run by the .NET engine as the reference"
```

---

### Task 11: the Zig side reads the golden corpus, and builds without the submodule

**Files:**
- Create: `ediabasd/src/testing/coverage_model.zig`
- Modify: `ediabasd/build.zig` (option `require_test_ecu`; embed the two coverage golden files and `dev/coverage/jobs.json`), `ediabasd/src/root.zig`, every Zig test that opens `build_options.test_ecu_dir` (`ediabasd/src/sgbd.zig:779` and any other `grep -rn test_ecu_dir ediabasd/src` finds), `ediabasd/README.md`
- Test: tests in `coverage_model.zig`

**Interfaces:**
- Consumes: task 5's golden files.
- Produces, for plan 2's runner (`ediabasd-run`, with task 4's flags):

```zig
pub const JobSpec = struct { job: []const u8, args: ?[]const u8, args_binary: ?[]const u8, results: []const u8,
                             std_args: ?[]const u8, std_args_binary: ?[]const u8, sgbd: ?[]const u8 };
pub fn parseJobString(arena: std.mem.Allocator, s: []const u8) error{ EmptyJobName, BadHex, OutOfMemory }!JobSpec;

pub const Value = union(enum) { integer: i64, real: f64, text: []const u8, none };   // a JSON number with no fraction or exponent is integer; JSON null is none
pub const ResultValue = struct { name: []const u8, type: []const u8, value: Value, formatted: []const Formatted };
pub const Formatted = struct { format: []const u8, text: ?[]const u8 };
pub const ErrorInfo = struct { code: i64, text: []const u8 };
pub const JobRecord = struct { run: []const u8, index: u32, sgbd: []const u8, job: []const u8, ok: bool,
                               @"error": ?ErrorInfo, sets: []const []const ResultValue };
pub fn readRecord(arena: std.mem.Allocator, line: []const u8) !JobRecord;
pub fn writeRecord(w: *std.Io.Writer, r: JobRecord) !void;   // keys in the order the C# writes them
pub fn same(a: JobRecord, b: JobRecord) bool;                // coverage compare --exact's rule: a result of type "real" as a double
                                                             // (whichever variant its number parsed to), everything else exactly
```

  - Build option `-Drequire_test_ecu=true`: a test that needs upstream's test SGBDs fails when the folder is missing. Without it (the default) such a test prints one line naming the submodule and returns `error.SkipZigTest`.

- [ ] **Step 1: Write the failing tests** in `coverage_model.zig`:

```zig
test "job strings parse as the C# reads them" {
    // "TEST_PARY#|12131415A1A2A3A4A5" -> args_binary 9 bytes, args null
    // "TEST_PARY#|"                   -> args_binary empty (not null)
    // "TEST_SHMID#ARGS##STDARGS"      -> args "ARGS", results "", std_args "STDARGS"
    // "TEST_SHMID###STDARG1"          -> args "", std_args "STDARG1"
    // "JOB#A#R#S#dir/cmd_test2.prg"   -> sgbd "cmd_test2"
    // "#x"                            -> error.EmptyJobName;  "J#|1"  -> error.BadHex
}
test "every record of both golden files survives reading and writing" {
    // for each line of coverage-offline.jsonl and coverage-replay.jsonl:
    //   r = readRecord(line); w = writeRecord(r); same(r, readRecord(w)); 217 records each
}
test "same: a real compares as a number, a name by its exact spelling, sets in order" { ... }
test "the job list names 217 jobs in 125 runs" { ... }   // parses the embedded dev/coverage/jobs.json
```

- [ ] **Step 2: Run and see them fail**

Run: `(cd ediabasd && zig build test --summary all)`
Expected: compile error, `coverage_model.zig` not found.

- [ ] **Step 3: Implement** `coverage_model.zig`, following the JSON conventions of `ediabasd/src/policy.zig` (a string field requires a string token).

- [ ] **Step 4: Make the submodule optional.** Add the build option; route every use of `test_ecu_dir` through one helper `testing/ecu.zig: pub fn openTestEcu(io) !std.Io.Dir` that skips or fails per the option. Check both ways:

```sh
(cd ediabasd && zig build test -Drequire_test_ecu=true --summary all)                       # all pass, 0 skipped
(cd ediabasd && zig build test -Dtest_ecu_dir=/nonexistent --summary all)                   # passes, with skips
(cd ediabasd && zig build test -Dtest_ecu_dir=/nonexistent -Drequire_test_ecu=true)         # fails, naming the submodule
```

Update `ediabasd/README.md`'s "Build and test" with the option and when to use it (always, in this checkout and in CI; never needed by someone building only to install).

- [ ] **Step 5: Commit**

```bash
git add ediabasd
git commit -m "ediabasd tests: the coverage record model in Zig reads both golden files; the submodule is optional for a plain build"
```

---

### Task 12: write-up, and the whole suite

**Files:**
- Modify: `docs/native/m3-results.md` (new "Part 2: the parity harness"), `dev/README.md`, `docs/development.md`, `docs/superpowers/specs/2026-12-04-native-engine-remaining-roadmap.md`

- [ ] **Step 1: Run every suite command** from Global Constraints. All pass. Note each suite's pass and skip counts.

- [ ] **Step 2: Produce the opcode account for corpus a**

```sh
$D run --project dev/coverage -- run --interface offline --trace /tmp/trc-a --out /tmp/a.jsonl
node dev/trace-opcodes.ts --table dev/golden/opcodes.json --json /tmp/trc-a/*.trc > /tmp/opcodes-a.json
```

- [ ] **Step 3: Write "Part 2: the parity harness"** in `docs/native/m3-results.md`, in the form of the file's part 1: commands and versions; the golden files with their counts (217 records twice, 184 opcodes, the numeric case counts, 19 link cases, the request and error case counts, the fixture jobs); the opcode account (how many of the 168 implemented opcodes corpus a executes, and the list it never executes, which plans 2 and 3 cover with fixtures); what was found and decided along the way (each `volatile` entry and why, each surprise reported in tasks 6 to 8, the answer on string terminators from task 10); and "what this does not cover": corpora b to e, timing (replay is not a clock), and anything the .NET engine does only at a device.

- [ ] **Step 4: Document the tools.** `dev/README.md`: sections for `coverage run`/`compare`/`opcodes` with every flag and exit code, `dev/golden/` and how to regenerate it, `trace-diff`, `trace-opcodes`, and the recipe "make a strict recording from an old one" (`coverage run --replay OLD --record DIR`). `docs/development.md`: the suite commands as in Global Constraints, with `-Drequire_test_ecu=true`.

- [ ] **Step 5: Check the roadmap's "Amendments from the P1 plan" section** against what was built, line by line; correct it where the work went another way, and say so in part 2 of the results.

- [ ] **Step 6: Check the docs' links and commit**

Run: `(cd mac-mcp && npm run test:dev -- doc-links)` — passes. `dev/check-no-bmw-files.sh` — exit 0.

```bash
git add docs dev/README.md
git commit -m "M3 results, part 2: the parity harness; dev README and roadmap brought in line"
```

---

## Self-review notes

- **Roadmap coverage.** H1: tasks 4 and 11 (the Zig executable itself moves to plan 2). H2: task 4. H3: task 9. H4: task 6. H5: tasks 1 to 3. H6: task 7. H7: task 8 (parsing and error map; the rest in plan 5). H8: tasks 9 and 10 (the account in task 12). Corpus a and decision K: task 5 and task 11's optional submodule. Corpus f: tasks 7 and 10. Corpora b to e: not here, by the changes listed at the top.
- **Names used across tasks.** `KlineTransport.Replay(path, strict, recordDir)`, `ReplayMismatch`, `ReplayRemaining` (3, used by 4 and 7); `Golden.Path` (5, used by 6 and 10); `dev/golden/opcodes.json` (5, used by 9 and 10); `coverage run` flags (4, used by 5, 9, 10, 12); `Recording.version` and `Event` fields (1, used by 2).
- **Review focus.** 1: task 2. 2: tasks 2 and 4. 3: task 5. 4: task 4. 5: task 9.
