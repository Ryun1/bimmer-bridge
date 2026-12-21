# Native Engine Sweep: the Seven Important Findings Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** fix the seven Important findings of the 2026-12-09 safety sweep of the native engine, each with the tests that would have caught it, in one PR onto main.

| Finding | What it is | Task |
|---|---|---|
| 1 | The frame gate does not tie the line (baud, bits, parity) to the concept | 1 |
| 2 | A gate refusal during a request's closing `ENDE` is answered `ok` | 2 |
| 3 | The link's cancel check never fires under the job service | 3 |
| 4 | The engine's worst case (80 s) outlasts the Mac's kill (75 s) | 5 |
| 5 | `ediabas_read_faults` keeps sending after a refusal or a lost request | 6 |
| 6 | Three ways the model is led to run jobs twice | 7 |
| 7 | The pre-flight cache does not notice a changed SGBD file | 8 |

There is no task 4: the numbers are the two planning parts' own (engine 1 to 3, MCP server 5 to 8).

**Architecture:** Part A (tasks 1 to 3) changes the cable library (`kline/`) and the Zig engine (`ediabasd/`): libkline judges a line setting against the declared concept; the runner reports a cable latched at the request's end and the service fails the request; the link reads its own cross-thread cancel flag. Part B (tasks 5 to 8) changes the MCP server (`mac-mcp/`): a longer native request timeout tied to the engine's constants, no detail request after a whole-request failure, wording and hints that do not lead to a second run, and a pre-flight cache keyed by the SGBD file's hash.

**Tech stack:** Zig 0.16 (`kline/`, `ediabasd/`), C# on .NET 10 (one test file in `engine/`), TypeScript on Node with vitest and zod (`mac-mcp/`).

**Source (no separate spec):** the sweep's report and its reviewers' notes, which are git-ignored scratch in the main checkout: `/Users/ryan/projects/bimmer-bridge/.superpowers/sdd/2026-12-09-native-engine-sweep/report.md` and `reviewers/`. The report reviewed the engine at `dd7684d` (main plus the held device opener) and the MCP server at `794d2e8` (the held plan 7 branch). Every cited line also exists on main; line numbers below are **main at `57bb878`**, and tasks after the first find their place by content, since earlier tasks move lines.

## Decisions (the controller's, 2026-12-09)

- **Base.** The fixes land on main. The held branches (`native/zig-9-device-opener`, `native/zig-7-switch-over`) and trip E's pinned build (`dd7684d`) are not touched; they take the fixes when they are next brought up to main, and their replay suites are run then, before the car.
- **Scope.** The seven Important findings and the documents they contradict. Minor findings M1 to M27 are not in this plan.
- **Finding 4** is the time envelope only: the Mac's native request timeout is raised. No engine timing changes and no stdio `cancel` message (a protocol change, the report's "medium" second step); that is a follow-up.
- **Finding 1's list** is the smallest the census supports: BMW-FAST 115200 8N1, KWP2000\* 9600 8E1, D-CAN 115200 8N1. KWP2000\* at 10400 is not on it (no census row); such a file fails closed.
- **Finding 2** changes the Zig engine only. The .NET engine is the reference to be retired after trip E and keeps its answer; the difference is D69.
- **Finding 6(b)** reuses `ediabas_request_lost` instead of a new code, and fixes the VM client's same answer too.
- **Finding 6(c):** `ediabas_describe` loses `idempotentHint` on the VM backend only, where it runs the SGBD's start-up job at the car.
- **Finding 7:** the Mac hashes the SGBD file itself; the engine reports no file hash today, and adding one is a protocol change in two engines.
- **Not done here, listed in the PR as follow-ups:** the stdio `cancel`; one car call in flight per tool and `extra.signal`; a health check of a fresh engine child before its first job; the Mac's own analyser version in the cache stamp; "the job may have run" wording for an engine `internal_error`; the sweep's 10 s per-request reserve against native's 30 s; a skill changelog line (it would conflict with plan 7's).

---

# Part A: the engine and the cable library (findings 1 to 3)

## Global Constraints (engine part)

- Nothing here opens a serial device, calls a `bimmer-bridge` MCP tool, reads `~/m2` or talks to the car. The pty tests in `kline/` are pseudo-terminals, not devices.
- `gate/` (`gate/src/rule.zig`'s `Refusal`, shared with the VM's `XGate32.dll`) is not changed. libkline's new reason is libkline's own (task 1).
- `third_party/ediabaslib` is not touched. `service/device.zig` is not on main and is not touched. The held branches and the trip E pin are not touched.
- Every build and suite goes through `gated.sh`. Before any Zig build: `export ZIG_LOCAL_CACHE_DIR=/tmp/claude-501/zig-cache/sweep-fixes/<kline|ediabasd|gate|dotnet>`. Run `zig fmt --check` on every changed Zig file, and `dev/check-no-bmw-files.sh` before every commit.
- Commits: subject `component: plain sentence`. `git add` names each file. Never `--no-verify`. Prefix every `git commit` with `SSH_AUTH_SOCK=/var/run/com.apple.launchd.vSwLYKZZmX/Listeners`. End every message with the trailer `Claude-Session: https://claude.ai/code/session_019WZ78oPpejJSh3KdCw3w3H`.
- A pinned count in a test changes only with a written reason in the commit message. A timing failure is rerun alone once before anything is concluded. Every place this plan is wrong about the code goes under "Plan deviations" in the task report.

### The line allow-list (task 1)

A line setting is allowed only after an accepted concept has been declared, and only as that concept's one line:

| Concept | Baud | Data bits | Parity | Source |
|---|---|---|---|---|
| `0x010F` BMW-FAST | 115200 | 8 | none | Census, 2026-11-22, 1,251 `.prg` files (`docs/native/m0-results.md:67-85`): all 501 BMW-FAST files ask for 115200, and every E61 module is BMW-FAST at 115200 (`:90-99`). Upstream sets parity none (`third_party/ediabaslib/.../EdInterfaceObd.cs:801-826`). The Zig link sets the same (`ediabasd/src/link/params.zig:241-256`, `bmwFast`). |
| `0x010D` KWP2000\* | 9600 | 8 | even | Census: all 28 KWP2000\* files ask for 9600. Upstream sets parity even (`EdInterfaceObd.cs:774-798`). The Zig link sets the same (`params.zig:213-238`, `kwp2000Star`). |
| `0x0110` D-CAN | 115200 | 8 | none | Upstream fixes the line at 115200 8N1 whatever the block holds (`EdInterfaceObd.cs:828-843`); the block's 500000 (census: 243 files) is the CAN rate, not the cable's. The .NET binding reaches this line (`dev/golden/concept-cases.json`, "0x0110, full block"). The Zig link never sets a line for D-CAN (IFH-0014, decision J, `params.zig:186`). |

- Data bits are always 8: upstream's setter passes 8 (`Obd:476`), and the Zig link hard-codes 8 (`obd.zig:1036`).
- No line with no concept, and nothing for any other concept. A refused concept has already latched.
- Not proved at the desk, and not claimed: what the cable's line driver passes at 1.15 Mbaud, how a module samples it, and whether the FT232R rounds a rate. The check makes those questions moot for every line but the three above.

**Refusal shape.**
- A refused line latches the handle, as a refused send, concept or break does.
- `kline_set_line` returns `KLINE_GATE_REFUSED` (5). `kline_refusal` gives `what` `"line"`, `reason` `"no_concept"` (none declared) or `"line_settings"` (another line), `concept` as declared, and `frame_len` 0.
- In `ediabasd` the setter answers `IFH-0041` (`obd.zig:1036`, unchanged). The job then fails with 9005 and latches. The latch message reads "the frame gate refused a line (line_settings)" (`latch.zig:382`'s format, unchanged).
- The .NET binding latches the same way through `KlineTransport.Check` (`KlineTransport.cs:167-189`, unchanged).

### Error shape (task 2)

A cable latched at the request's end turns the whole answer of `job` or `jobs` into the failure that `error_map.failure` makes of `{ code: 9005, text: "(libkline: gate_refused)" }`:
- `code` is `frame_refused` (HTTP 403).
- The message is "The cable layer refused a telegram that could write to the car or reconfigure the cable; nothing more was sent in this request. (EDIABAS error 9005: (libkline: gate_refused))".
- `details` is `{ "errorCode": 9005, "errorText": "(libkline: gate_refused)" }`.
- An answer that already is `frame_refused` is kept as it is.
- For `job`, the audit line is `job 403 frame_refused <ECU> <JOB> -`.
- For `jobs`, the line is `jobs 403 frame_refused - - -`, and each `jobs[i]` line keeps its own code.

### Suite commands

Each task's last step runs the suites it lists, from the worktree root `/Users/ryan/projects/bimmer-bridge/.worktrees/sweep-fixes`:

```sh
G=/Users/ryan/projects/bimmer-bridge/.superpowers/sdd-common/gated.sh
# kline (unit, CLI and C ABI tests)
(cd kline && ZIG_LOCAL_CACHE_DIR=/tmp/claude-501/zig-cache/sweep-fixes/kline $G /opt/homebrew/bin/zig build test --summary all)
# ediabasd (every test root, the job-cases harness and the fixtures included; CI's flags)
(cd ediabasd && ZIG_LOCAL_CACHE_DIR=/tmp/claude-501/zig-cache/sweep-fixes/ediabasd $G /opt/homebrew/bin/zig build test -Drequire_test_ecu=true --summary all)
# .NET: the binding and the .NET engine (they build libkline themselves), then the parity harness
export DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec ZIG_LOCAL_CACHE_DIR=/tmp/claude-501/zig-cache/sweep-fixes/dotnet
$G /opt/homebrew/opt/dotnet@10/bin/dotnet test engine/EdiabasLib.Native.Tests
$G /opt/homebrew/opt/dotnet@10/bin/dotnet test engine/ediabasd-net.Tests
$G /opt/homebrew/opt/dotnet@10/bin/dotnet test dev/coverage.Tests
dev/check-no-bmw-files.sh
```

- `ediabasd` takes `-Dtest-filter=TEXT` (repeatable, `ediabasd/build.zig:6-9`) for a focused red or green run. `kline/build.zig` has no filter, so run its whole suite.
- Run one suite at a time: the load cap is 8 busy processes.
- `gate/` is not touched, so its suite is not run.

## File structure (engine part)

```
kline/src/gate.zig            libkline's own Refusal (rule's + line_settings), allowed_lines, lineRefusal   (task 1)
kline/src/session.zig         RefusalInfo.what gains line; setLine judges the line (1); send checks cancel (3)
kline/src/capi.zig            tests only: concept first; line refusal through kline_refusal                  (task 1)
kline/include/kline.h         kline_set_line, kline_refusal and kline_cancel comments                        (tasks 1, 3)
kline/README.md               frame gate paragraph (line check, what `line`); Cancel paragraph               (tasks 1, 3)
ediabasd/src/latch.zig        Refusal.What gains line, Reason gains line_settings                            (task 1)
ediabasd/src/link/obd.zig     one test reworked (1); atomic cancel_pending read by cancelRequested (3)
ediabasd/src/link/live.zig    header comment, one test's recording                                           (task 3)
ediabasd/src/service/runner.zig          end returns ?EngineError                                             (task 2)
ediabasd/src/service/engine_runner.zig   end_refused, end; tests                                              (task 2)
ediabasd/src/testing/scripted_runner.zig end_refusal                                                          (task 2)
ediabasd/src/service/service.zig         dispose returns the refusal; runJob/runJobs end through endWith      (task 2)
ediabasd/src/testing/job_cases.zig       Allowed.ende_refused; "refused: during ENDE" named                   (task 2)
ediabasd/README.md            D69 (2); the difference paragraph (2); D44 (3)
engine/EdiabasLib.Native.Tests/KlineInterfaceTests.cs  one strict-replay test reworked                       (task 1)
docs/api.md                   latch `what` (1); "The Zig engine" list and the frame_refused row (2)
docs/safety.md                row 3a (tasks 1, 2)
```

---

### Task 1: kline: a line setting must be the declared concept's own line

**Files:**
- Modify: `kline/src/gate.zig` (whole file, 81 lines: `Refusal` at :12, `check` :20-24, `conceptRefusal` :28-32; tests appended)
- Modify: `kline/src/session.zig`
  - `RefusalInfo.what` at :254
  - `setLine` at :417-431
  - tests at :755, :943, :1284-1360 (`strict_exchange`, `callsToSend`, the two strict tests), :1548-1562 (`recordedCalls`), :1599-1604 (its expectations) and :1625-1642
- Modify: `kline/src/capi.zig` tests at :284-318 and :393-403
- Modify: `kline/include/kline.h:80-81`, `kline/README.md:100-114`
- Modify: `ediabasd/src/latch.zig:70-73`
- Modify: `ediabasd/src/link/obd.zig:1364-1386` (test only)
- Modify: `engine/EdiabasLib.Native.Tests/KlineInterfaceTests.cs:429-458` (test only)
- Modify: `docs/api.md:821`, `docs/safety.md:91`

- [ ] **Step 1: Write the failing tests**

`kline/src/gate.zig`, append:

```zig
test "lineRefusal: each accepted concept has its one line; any other line, or none declared, is refused" {
    const fast: port.LineSettings = .{ .baud = 115200, .data_bits = 8, .parity = .none };
    const star: port.LineSettings = .{ .baud = 9600, .data_bits = 8, .parity = .even };
    try expectEqual(@as(?Refusal, null), lineRefusal(0x010F, fast));
    try expectEqual(@as(?Refusal, null), lineRefusal(0x010D, star));
    try expectEqual(@as(?Refusal, null), lineRefusal(0x0110, fast));
    // No concept, and a concept the rule refuses, keep their own reasons.
    try expectEqual(@as(?Refusal, .no_concept), lineRefusal(null, fast));
    try expectEqual(@as(?Refusal, .ds2), lineRefusal(0x0006, star));
    try expectEqual(@as(?Refusal, .unknown_concept), lineRefusal(0x010C, star));
    try expectEqual(@as(?Refusal, .unknown_concept), lineRefusal(0x1_010F, fast));
    // The sweep's K1: BMW-FAST at ten times its rate, where each byte is one bit to a module.
    try expectEqual(@as(?Refusal, .line_settings), lineRefusal(0x010F, .{ .baud = 1_152_000, .data_bits = 8, .parity = .none }));
    // Each field on its own: the rate, the parity, the data bits (7E1 frames as 8N1 does).
    try expectEqual(@as(?Refusal, .line_settings), lineRefusal(0x010F, .{ .baud = 9600, .data_bits = 8, .parity = .none }));
    try expectEqual(@as(?Refusal, .line_settings), lineRefusal(0x010F, .{ .baud = 115200, .data_bits = 8, .parity = .even }));
    try expectEqual(@as(?Refusal, .line_settings), lineRefusal(0x010F, .{ .baud = 115200, .data_bits = 7, .parity = .even }));
    try expectEqual(@as(?Refusal, .line_settings), lineRefusal(0x010D, .{ .baud = 9600, .data_bits = 8, .parity = .none }));
    try expectEqual(@as(?Refusal, .line_settings), lineRefusal(0x010D, .{ .baud = 10400, .data_bits = 8, .parity = .even }));
    try expectEqual(@as(?Refusal, .line_settings), lineRefusal(0x010D, .{ .baud = 115200, .data_bits = 8, .parity = .none }));
    // D-CAN's block carries the CAN rate (500000 in the census); the cable's line is not taken from it.
    try expectEqual(@as(?Refusal, .line_settings), lineRefusal(0x0110, .{ .baud = 500000, .data_bits = 8, .parity = .none }));
}

test "the sweep's K1 frame passes the frame gate: only the line check stops it" {
    // reviewers/01-kline-gate.md K1, scenario A: an allowed BMW-FAST $22 read of 203 bytes that,
    // sent at 1,152,000 baud, a 115200 module reads as 83 12 F1 14 FF FF 98 (clear all faults).
    var f: [4 + 0xC7]u8 = @splat(0xFF);
    f[0] = 0x80;
    f[1] = 0x38;
    f[2] = 0xF1;
    f[3] = 0xC7;
    f[4] = 0x22;
    f[5] = 0x00;
    f[6] = 0x00;
    f[7] = 0x00;
    f[8] = 0xFF;
    f[9] = 0xFF;
    var i: usize = 10;
    for ([_]u8{ 0x12, 0xF1, 0x14, 0xFF, 0xFF, 0x98 }) |b| {
        f[i] = 0x00;
        for (0..8) |k| f[i + 1 + k] = if ((b >> @intCast(k)) & 1 == 1) 0xFF else 0x00;
        f[i + 9] = 0xFF;
        i += 10;
    }
    try expectEqual(@as(?Refusal, null), check(0x010F, &f));
    try expectEqual(@as(?Refusal, .line_settings), lineRefusal(0x010F, .{ .baud = 1_152_000, .data_bits = 8, .parity = .none }));
}

test "the telegram rule's refusals are libkline's of the same name; line_settings is libkline's own" {
    for (std.enums.values(telegram.rule.Refusal)) |r| try std.testing.expectEqualStrings(@tagName(r), @tagName(Refusal.fromRule(r)));
    try std.testing.expect(!@hasField(telegram.rule.Refusal, "line_settings"));
}
```

`kline/src/session.zig`: replace the test at :755 ("with no concept and no latch, line settings and modem lines still work (TMODE, UTILITY)") with these two tests:

```zig
test "a line setting before any concept latches as no_concept and reaches nothing; DTR and RTS still do (TMODE, UTILITY)" {
    var pty = try Pty.open();
    defer pty.close();
    var lock = try TmpDir.create();
    defer lock.cleanup();
    var dsr = false;
    {
        const s = try openPty(&pty, &lock, null);
        defer s.close();
        // A pty has no modem lines: io, never gate_refused.
        try testing.expect(s.setDtr(false) != .gate_refused);
        try testing.expect(s.setRts(false) != .gate_refused);
        try testing.expect(s.getDsr(&dsr) != .gate_refused);
        try testing.expect(s.refusal == null);
    }
    const s = try openPty(&pty, &lock, null);
    defer s.close();
    try testing.expectEqual(Reason.gate_refused, s.setLine(.{ .baud = 115200, .data_bits = 8, .parity = .none }));
    const r = s.refusal.?;
    try testing.expect(r.what == .line and r.reason == .no_concept and r.concept == null and r.frame_len == 0);
    // The line kept is the one the session opened with.
    try testing.expectEqual(@as(u32, 9600), s.line.baud);
    try testing.expectEqual(Reason.gate_refused, s.setConcept(&bmw_fast_params));
}

test "a line the declared concept does not use latches as line_settings, recorded, before the port" {
    var pty = try Pty.open();
    defer pty.close();
    var lock = try TmpDir.create();
    defer lock.cleanup();
    var rec = try TmpDir.create();
    defer rec.cleanup();
    {
        const s = try openPty(&pty, &lock, rec.path);
        defer s.close();
        try testing.expectEqual(Reason.ok, s.setConcept(&bmw_fast_params));
        try testing.expectEqual(Reason.ok, s.setLine(.{ .baud = 115200, .data_bits = 8, .parity = .none }));
        try testing.expectEqual(Reason.gate_refused, s.setLine(.{ .baud = 1_152_000, .data_bits = 8, .parity = .none }));
        const r = s.refusal.?;
        try testing.expect(r.what == .line and r.reason == .line_settings and r.concept.? == 0x010F and r.frame_len == 0);
        try testing.expectEqual(@as(u32, 115200), s.line.baud);
        // Latched: an allowed send is refused too, and nothing was written.
        try testing.expectEqual(Reason.gate_refused, s.send(&ident));
        var buf: [16]u8 = undefined;
        try testing.expectEqual(@as(usize, 0), readMaster(pty.master, &buf, 50));
    }
    const path = (try onlyFile(rec.path)).?;
    defer testing.allocator.free(path);
    var r = try recording.load(testing.allocator, path);
    defer r.deinit();
    const ev = r.events;
    try testing.expect(ev[1].op == .concept and ev[2].op == .line and ev[3].op == .refused);
    try testing.expectEqual(@as(usize, 0), ev[3].bytes.len);
    // The loader keeps no `what` or `reason` for a refused event (recording.zig:103-109): the
    // file's text says them.
    var text: [4096]u8 = undefined;
    const fd = std.c.open(path, .{ .ACCMODE = .RDONLY });
    defer _ = std.c.close(fd);
    const n = std.c.read(fd, &text, text.len);
    try testing.expect(std.mem.indexOf(u8, text[0..@intCast(n)], "\"what\":\"line\",\"reason\":\"line_settings\",\"concept\":271") != null);
}
```

(`Session.line` (:288) is the field `writePaced` reads. The file read mirrors "a replay can be recorded…" at :1606-1609.)

Also `kline/src/recording.zig:13`: "what is send, concept or break;" becomes "what is send, concept, break or line;". Add `kline/src/recording.zig` to this task's files and its `git add`.

Also in `session.zig`, add to the strict-replay section:

```zig
test "strict replay: a refused line latches before the replay and uses no event" {
    var dir = try TmpDir.create();
    defer dir.cleanup();
    const s = try openStrict(&dir, strict_exchange);
    defer s.close();
    try testing.expectEqual(Reason.ok, s.setConcept(&bmw_fast_params));
    const left = s.replayRemaining();
    try testing.expectEqual(Reason.gate_refused, s.setLine(.{ .baud = 9600, .data_bits = 8, .parity = .even }));
    try testing.expectEqual(left, s.replayRemaining());
    try testing.expect(s.replayMismatch() == null);
}
```

`kline/src/capi.zig`, append:

```zig
test "kline_set_line: a line the concept does not use is gate_refused, and kline_refusal says line" {
    var pty = try kline.testing.Pty.open();
    defer pty.close();
    var lock = try kline.testing.TmpDir.create();
    defer lock.cleanup();
    const s = try Session.openDeviceOpts(std.heap.c_allocator, pty.slave_path, null, lock.path, false, 1);
    defer kline_close(s);
    var out: CRefusal = undefined;
    const star = [_]u32{ 0x010D, 9600, 1200, 20, 10, 5, 2, 5000 };
    try std.testing.expectEqual(@as(c_int, 0), kline_set_concept(s, &star, star.len));
    try std.testing.expectEqual(@as(c_int, 0), kline_set_line(s, 9600, 8, 1));
    try std.testing.expectEqual(@as(c_int, 0), kline_refusal(s, &out));
    // Scenario B of the sweep's K1: 7E1, which frames as 8N1 does.
    try std.testing.expectEqual(@as(c_int, 5), kline_set_line(s, 9600, 7, 1));
    try std.testing.expectEqual(@as(c_int, 1), kline_refusal(s, &out));
    try std.testing.expectEqualStrings("line", std.mem.sliceTo(&out.what, 0));
    try std.testing.expectEqualStrings("line_settings", std.mem.sliceTo(&out.reason, 0));
    try std.testing.expect(out.has_concept != 0 and out.concept == 0x010D);
    try std.testing.expectEqual(@as(usize, 0), out.frame_len);
    try std.testing.expectEqual(@as(c_int, 5), kline_set_line(s, 9600, 8, 1));
}
```

- [ ] **Step 2: Run them and see them fail**

Run the kline suite (Global Constraints). Expected: compile errors, because `lineRefusal`, `port`, `Refusal.fromRule` and `RefusalInfo.what`'s `.line` do not exist yet. That is the red for this task. No other existing test fails yet.

- [ ] **Step 3: Implement**

`kline/src/gate.zig`:

- Add to the header comment, after "…when the session sets it.": " A line setting is judged too (lineRefusal): only the declared concept's own line passes, so a frame the gate allowed cannot reach a module at another rate or framing."
- After `const telegram = @import("telegram_policy");`, add `const port = @import("port.zig");`.
- Replace `pub const Refusal = telegram.rule.Refusal;` and `check` and `conceptRefusal` with:

```zig
/// libkline's refusals: the shared telegram rule's (gate/src/rule.zig, also the VM's
/// XGate32.dll, so not changed here), and line_settings, a line the declared concept does not use.
pub const Refusal = enum {
    no_concept,
    unknown_concept,
    ds2,
    malformed,
    adapter,
    service,
    ambiguous,
    line_settings,

    /// The rule's refusal of the same name.
    pub fn fromRule(r: telegram.rule.Refusal) Refusal {
        return switch (r) {
            inline else => |t| @field(Refusal, @tagName(t)),
        };
    }
};

/// Null when the frame may be sent under the declared concept. The concept is the SGBD's
/// CommParameter[0]; concepts are 16-bit, so a larger value is an unknown concept.
pub fn check(concept: ?u32, frame: []const u8) ?Refusal {
    const c = concept orelse return .no_concept;
    if (c > 0xFFFF) return .unknown_concept;
    const r = telegram.rule.check(@intCast(c), frame, &telegram.list) orelse return null;
    return .fromRule(r);
}

/// Null when the concept alone is one the rule accepts (BMW-FAST, KWP2000*, D-CAN). The session
/// judges it here when it is set, so a refused concept latches before any line signal.
pub fn conceptRefusal(concept: ?u32) ?Refusal {
    const c = concept orelse return .no_concept;
    if (c > 0xFFFF) return .unknown_concept;
    const r = telegram.rule.conceptRefusal(@intCast(c)) orelse return null;
    return .fromRule(r);
}

/// The one line each accepted concept uses: EdiabasLib's (EdInterfaceObd.cs:774-843, data bits
/// always 8), and what every SGBD of the 2026-11-22 census asks for (docs/native/m0-results.md):
/// BMW-FAST 115200 8N1, KWP2000* 9600 8E1, D-CAN 115200 8N1 (the cable's line; the block's rate
/// is the CAN bus's).
pub const allowed_lines = [_]struct { concept: u16, line: port.LineSettings }{
    .{ .concept = 0x010F, .line = .{ .baud = 115200, .data_bits = 8, .parity = .none } },
    .{ .concept = 0x010D, .line = .{ .baud = 9600, .data_bits = 8, .parity = .even } },
    .{ .concept = 0x0110, .line = .{ .baud = 115200, .data_bits = 8, .parity = .none } },
};

/// Null when `line` is the declared concept's own line (allowed_lines). No concept is
/// no_concept, a concept the rule refuses keeps its reason, and any other line is line_settings.
pub fn lineRefusal(concept: ?u32, line: port.LineSettings) ?Refusal {
    if (conceptRefusal(concept)) |r| return r;
    for (allowed_lines) |a| {
        if (a.concept == concept.? and std.meta.eql(a.line, line)) return null;
    }
    return .line_settings;
}
```

The existing test "every shared case…" keeps `std.meta.stringToEnum(Refusal, …)`, which still works because the new enum is a superset of the rule's.

`kline/src/session.zig`:

- :254: `what: enum { send, concept, @"break", line },`. The capi compile-time check at :170-174 then also covers `line` (4 characters) and `line_settings` (13).
- Replace the `setLine` doc comment and its first line (:417-420) with:

```zig
    /// Line settings, DTR and RTS reach the port until the gate latches; after that, nothing
    /// but releasing a break does. A line setting is judged first (gate.lineRefusal): with no
    /// concept declared, or not the declared concept's own line, it latches and reaches neither
    /// the port nor the replay.
    pub fn setLine(self: *Session, s: LineSettings) Reason {
        if (self.latched) return self.done(.gate_refused);
        if (gate.lineRefusal(self.concept, s)) |refusal| return self.latch(.line, refusal, self.concept, &.{});
```

The rest of `setLine` is unchanged.

- [ ] **Step 4: Fix the tests that set a line before the concept, or a line the concept does not use**

Each of these tests set a line that the session now refuses. Each is reworked; none is deleted.

`kline/src/session.zig`:
- :943 "recorder writes every event". Swap the first two calls, so the concept is set before the line. Expect `"open,concept,line,send,recv,close"`. The event indices `r.events[3]` (send) and `[4]` (recv) do not change.
- :1287-1299 `strict_exchange`. Move the concept line first and renumber `t_us`:

```zig
    \\{"t_us":1,"op":"concept","params":[271,115200,800,20,10,2,5000]}
    \\{"t_us":2,"op":"line","baud":115200,"bits":8,"parity":"none"}
    \\{"t_us":3,"op":"dtr","on":true}
    \\{"t_us":4,"op":"rts","on":false}
```

  The rest is unchanged, so the receive is still event 8. Its doc comment becomes "(no open event, so the concept is event 1)".
- `callsToSend` (:1308-1316). Call `setConcept` first, then `setLine`, `setDtr`, `setRts` and the rest.
- :1336 "strict replay: other line settings are a mismatch, with the event named". The ask must be a line the gate allows, so the recording holds another line:

```zig
test "strict replay: other line settings are a mismatch, with the event named" {
    var dir = try TmpDir.create();
    defer dir.cleanup();
    // A line the gate allows, against a recording that holds another (as one made before the
    // line check could).
    const other = try std.mem.replaceOwned(u8, testing.allocator, strict_exchange, "\"baud\":115200,\"bits\":8,\"parity\":\"none\"", "\"baud\":9600,\"bits\":8,\"parity\":\"even\"");
    defer testing.allocator.free(other);
    const s = try openStrict(&dir, other);
    defer s.close();
    try testing.expectEqual(Reason.ok, s.setConcept(&bmw_fast_params));
    try testing.expectEqual(Reason.replay_mismatch, s.setLine(.{ .baud = 115200, .data_bits = 8, .parity = .none }));
    try testing.expectEqualStrings("event 2 (line): recorded 9600 8 even, asked 115200 8 none", s.replayMismatch().?);
    // The session is broken: every later call that reaches the replay is a mismatch, and the
    // first mismatch's text stays.
    try testing.expectEqual(Reason.replay_mismatch, s.setLine(.{ .baud = 115200, .data_bits = 8, .parity = .none }));
    try testing.expectEqual(Reason.replay_mismatch, s.setConcept(&bmw_fast_params));
    var buf: [6]u8 = undefined;
    try testing.expectEqual(Reason.replay_mismatch, s.receive(&buf, 120, 30));
    try testing.expectEqual(Reason.replay_mismatch, s.lastError());
    try testing.expectEqualStrings("event 2 (line): recorded 9600 8 even, asked 115200 8 none", s.replayMismatch().?);
    // The concept was taken before the mismatch: the gate allows this send and the broken replay
    // answers it.
    try testing.expectEqual(Reason.replay_mismatch, s.send(&ident_a0));
}
```

- :1355 "a call other than the next event…". Call `setConcept` (ok), then `setLine(115200 8 none)` (ok), then `purge()`. The text becomes `"event 3 (dtr): recorded dtr on, asked purge"`.
- `recordedCalls` (:1548-1550). Call `setConcept` first, then `setLine`. In "a replay can be recorded…":
  - expect `"open,concept,line,purge,dsr,send,recv,recv,recv,close"`;
  - check `ev[1].params` against `bmw_fast_params`;
  - check `ev[2]` for baud 115200, 8 bits, parity none.
  - The later indices do not change.
- :1625 "a mismatched call is not written…". Call `setConcept` (ok), then `setLine(115200 8 none)` (ok), then `setDtr(false)`, which is the mismatch. Expect `r.events.len == 4` and ops open, concept, line, close.

`kline/src/capi.zig`:
- :284 "kline_open_replay_ex strict: a mismatch is reported through the C ABI". Use this content:

```zig
        \\{"t_us":0,"op":"open","path":"/dev/x","v":2}
        \\{"t_us":1,"op":"concept","params":[271,115200,800,20,10,2,5000]}
        \\{"t_us":2,"op":"line","baud":9600,"bits":8,"parity":"none"}
        \\{"t_us":3,"op":"purge"}
        \\{"t_us":4,"op":"close"}
```

  Then:
  - `kline_replay_remaining` is 3 before any call.
  - `kline_set_concept(k, &params, params.len)` returns 0, with `params = [_]u32{ 0x010F, 115200, 800, 20, 10, 2, 5000 }`.
  - `kline_set_line(k, 115200, 8, 0)` returns 9.
  - `want = "event 3 (line): recorded 9600 8 none, asked 115200 8 none"`. The `want[0..15]` prefix check still holds, since "event 3 (line):" is 15 bytes.
- :393 "bad parity value is unsupported". Before the two `kline_set_line` calls, add:

```zig
    const star = [_]u32{ 0x010D, 9600, 1200, 20, 10, 5, 2, 5000 };
    try std.testing.expectEqual(@as(c_int, 0), kline_set_concept(s, &star, star.len));
```

  Then 9600 8 even under KWP2000\* stays 0. The unsupported parity 7 is still 10, because the C ABI maps parity before the session judges anything.

`ediabasd/src/latch.zig`:
- :71 becomes `pub const What = enum { send, concept, @"break", line };`.
- :73 adds `line_settings` at the end of `Reason`.
- Change the comment above `Reason` to "The telegram rule's refusal (gate/src/rule.zig Refusal), and libkline's own line_settings (kline/src/gate.zig)." `engine_runner.toRefusal` (:832-846) maps by name at compile time, so it fails the build until this is done.

`ediabasd/src/link/obd.zig`, test :1364 "setCommParameter given a tail of the block it stored parses that tail, as it declares it". The first block now has a real baud:
- The first `setCommParameter` gets `[_]u32{ 0x010F, 115200 } ++ fast_block`.
- The second gets `o.commParameter().?[2..]`.
- Its first two events become `{"op": "concept", "params": [271, 115200, 271, 115200, 1200, 20, 10, 2, 5000]}` and `{"op": "line", "baud": 115200, "bits": 8, "parity": "none"}`.
- Rewrite the comment to say what the caller's moved slice would read after the copy, from the real buffer layout. Read `setCommParameter`'s copy before writing it, and record it as a deviation if it differs from "[1200, 20, …]: concept 1200, IFH-0014".

`engine/EdiabasLib.Native.Tests/KlineInterfaceTests.cs`, `Strict_replay_keeps_the_first_sessions_mismatch_across_a_reconnect` (:429). The first session's mismatch becomes a send mismatch: a line with no concept now latches, and a latched transport opens nothing at the second connect.

```csharp
            Assert.True(iface.InterfaceConnect());
            iface.CommParameter = (uint[])EdInterfaceBase.CommParameterBmwFast.Clone();
            // Another read than the recorded one: allowed by the gate, a mismatch in the replay.
            Assert.False(Transmit(iface, [0x82, 0x12, 0xF1, 0x1A, 0x81], out _));
            Assert.True(iface.InterfaceDisconnect());
            var first = iface.Transport.ReplayMismatch;
            Assert.Contains("(send)", first);
            Assert.Contains("recorded 8212F11A80", first);
            Assert.Equal(KlineReason.ReplayMismatch, iface.Transport.LastReason);

            // A second session replays the recording from its first event and matches it all.
            // (The transport would declare the kept concept at connect, which the recording does
            // not hold there; clear it so the session starts as the recorded one did.)
            iface.Transport.SetConcept(null);
```

The rest of the test is unchanged. `Strict_replay_with_other_parameters_is_a_mismatch` (:408) is left as it is. Its concept mismatch comes first; the line set after it now latches as `no_concept`, and its asserts (the "(concept)" mismatch text, a failed `Transmit`) still hold.

Before Step 5, search for any other line set before a concept or outside the table, and fix each in the same way:
- `grep -n "setLine\|kline_set_line" kline/src/*.zig`
- `grep -rn '"op": *"line"' ediabasd/src kline/src dev/golden`

All the committed recordings (`dev/golden/*.jsonl`), `link-cases.json`, `concept-cases.json`, `ediabasd/src/dev/run_main.zig:1756-1773` and `Script.setterLine` (`obd.zig:1756-1765`) were checked: each sets its concept first and uses a line from the table.

- [ ] **Step 5: Docs**

`kline/include/kline.h:80` becomes:

```c
/* Line settings, DTR and RTS: KLINE_GATE_REFUSED once latched, and nothing reaches the port. A
 * line setting needs an accepted concept and must be its own line (BMW-FAST and D-CAN 115200 8N1,
 * KWP2000* 9600 8E1); any other is KLINE_GATE_REFUSED and latches, what "line". */
```

`kline/README.md`, the frame gate paragraph:
- After "Setting a break with no accepted concept is refused too.", insert: "A line setting must be the declared concept's own line: 115200 8N1 for BMW-FAST and D-CAN, 9600 8E1 for KWP2000\* (`gate.allowed_lines`). Anything else, or a line before any concept, is `KLINE_GATE_REFUSED` and latches, so a telegram the gate allowed cannot reach a module at another rate or framing."
- Change "`what` (`send`, `concept` or `break`), the rule's `reason`," to "`what` (`send`, `concept`, `break` or `line`), the `reason` (the rule's, or `line_settings` for a line the concept does not use),".

`docs/api.md:821`: change "`what` is `send`, `concept` or `break`;" to "`what` is `send`, `concept`, `break` or `line`;". Change "(`""` for a concept or break)" to "(`""` for a concept, break or line)". Change "`reason` is the rule's reason (as in `policy/telegram-cases.json`);" to "`reason` is the rule's reason (as in `policy/telegram-cases.json`), or `line_settings` for a line the concept does not use;".

`docs/api.md:948` (the `frame_refused` row): change "a concept it does not read, or a break with no accepted concept." to "a concept it does not read, a line other than the concept's own, or a break with no accepted concept."

`docs/safety.md:91` (row 3a): after "…so a refused concept latches before any line signal.", insert: "A line setting is judged with the declared concept too (`gate.lineRefusal`): only BMW-FAST's and D-CAN's 115200 8N1 and KWP2000\*'s 9600 8E1 pass, and a line before any concept, or any other line, is refused and latches, so an allowed telegram cannot reach a module at another rate or framing, where it would read as another telegram."

- [ ] **Step 6: Run the suites and commit**

Run `zig fmt --check` on the four changed Zig files, then the kline, ediabasd and .NET suites, then `dev/check-no-bmw-files.sh`. Expected: all pass. The kline test count rises by 6 (3 gate, 2 session replacing 1, 1 strict replay, 1 capi).

```sh
git add kline/src/gate.zig kline/src/session.zig kline/src/capi.zig kline/src/recording.zig kline/include/kline.h kline/README.md \
  ediabasd/src/latch.zig ediabasd/src/link/obd.zig engine/EdiabasLib.Native.Tests/KlineInterfaceTests.cs \
  docs/api.md docs/safety.md
SSH_AUTH_SOCK=/var/run/com.apple.launchd.vSwLYKZZmX/Listeners git commit -m "kline: a line setting must be the declared concept's own line" -m "…" -m "Claude-Session: https://claude.ai/code/session_019WZ78oPpejJSh3KdCw3w3H"
```

---

### Task 2: ediabasd: a request whose cable the gate latched, ENDE included, is answered frame_refused

**Files:**
- Modify: `ediabasd/src/service/runner.zig:53-54`, `:85-87`
- Modify: `ediabasd/src/service/engine_runner.zig`
  - a field beside `abort` (:143)
  - `end` :352-354
  - `endRequest` :362-387
  - tests at :1320-1332 and :1483-1500, and the REFUSE_WAIT test that ends at :1307
- Modify: `ediabasd/src/testing/scripted_runner.zig`
  - a field beside `ended` (:109)
  - `end` :207-214
- Modify: `ediabasd/src/service/service.zig`
  - `runJob` :139-150
  - `runJobs` :154-190
  - `Session.dispose` :466-469
  - a test after :1146
- Modify: `ediabasd/src/testing/job_cases.zig`: `Allowed` :97-107, `differs` :111-130, `differenceAllowed` :563-585, the comparer test :641-675
- Modify: `ediabasd/README.md` (D69 after D68 at :905, the paragraph at :196-202), `docs/api.md` (:859-880 and :948), `docs/safety.md:91`

**Decision recorded here (confirm, open point 1):** the .NET engine keeps answering such a request `ok` (`NativeEdiabasApi.DisposeLive`, `engine/ediabasd-net/NativeEdiabasApi.cs:152-170`). It is the reference to be retired after trip E. The difference is D69, with a named job case.

- [ ] **Step 1: Write the failing tests**

`ediabasd/src/testing/job_cases.zig`:
- In `Allowed`, add after `d29`:

```zig
    /// D69: the reference answers the request whose ENDE the gate refused as its job ended, and
    /// latches; this engine answers that request frame_refused (errorCode 9005). The first
    /// answer is that failure and the first audit line says so; every later answer and audit
    /// line, the latch, the variants and the opens are the reference's.
    ende_refused,
```

- Append to `differs`:

```zig
    // D69 (ediabasd/README.md): a frame-gate refusal in ENDE fails the request it ends.
    .{ .name = "refused: during ENDE", .reason = "D69: the request whose ENDE the gate refused is answered frame_refused", .allowed = .ende_refused },
```

- In `differenceAllowed`, add a `switch` arm:

```zig
        .ende_refused => {
            const w = want.object.get("responses").?.array.items;
            const g = got.object.get("responses").?.array.items;
            if (w.len != g.len or g.len == 0) return "its answers differ in number";
            const first = try std.json.Stringify.valueAlloc(a, g[0], .{});
            if (std.mem.indexOf(u8, first, "\"code\":\"frame_refused\"") == null or std.mem.indexOf(u8, first, "\"errorCode\":9005") == null) return "its first answer is not D69's frame_refused";
            for (w[1..], g[1..]) |x, y| if (!std.mem.eql(u8, try render(a, x), try render(a, y))) return "an answer after the first differs";
            const wa = want.object.get("audit").?.array.items;
            const ga = got.object.get("audit").?.array.items;
            if (wa.len != ga.len or std.mem.indexOf(u8, ga[0].string, " 403 frame_refused ") == null) return "its audit differs";
            for (wa[1..], ga[1..]) |x, y| if (!std.mem.eql(u8, x.string, y.string)) return "its audit differs";
        },
```

- In the test "a named case may differ only as its name allows…" (:641):
  - Find the D29 case by name: replace `differs[differs.len - 1].name` with `"results: _ARGUMENTS of STATUS_ARGS"`. The ENDE case now comes last in `differs`, because `differs` is in the file's order: case 45, after the D29 cases 36 and 37.
  - Append:

```zig
    // D69: this engine's own answer passes; the reference's ok, or another first code, does not.
    const ende = for (cases) |c| {
        if (std.mem.eql(u8, c.name, "refused: during ENDE")) break c;
    } else return error.NoSuchCase;
    const ende_own = try runCase(a, ende);
    try testing.expectEqual(null, try differenceAllowed(a, .ende_refused, ende.expect, ende_own.expect));
    try testing.expectEqualStrings("this engine answers ok where only a refusal is allowed", (try differenceAllowed(a, .ende_refused, ende.expect, ende.expect)).?);
    const ende_recoded = try std.json.parseFromSliceLeaky(Value, a, try std.mem.replaceOwned(u8, a, try std.json.Stringify.valueAlloc(a, ende_own.expect, .{}), "\"errorCode\":9005", "\"errorCode\":9006"), .{});
    try testing.expectEqualStrings("its first answer is not D69's frame_refused", (try differenceAllowed(a, .ende_refused, ende.expect, ende_recoded)).?);
```

`ediabasd/src/service/service.zig`, after the test ending at :1146:

```zig
test "a cable latched at the request's end fails the whole request as frame_refused, unless it already does (README D69)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const refused: error_map.EngineError = .{ .code = 9005, .text = "(libkline: gate_refused)" };
    // A job answered ok: frame_refused, with 9005's details; end was called once.
    {
        var c = try Case.init(a, try caseNamed(a, "screen: passes"));
        defer c.fixed.deinit();
        c.scripted.end_refusal = refused;
        const got = try runRequest(&c, a, try string(try field(c.given, "method")), try field(c.given, "request"));
        const err = got.expect.object.get("response").?.object.get("error").?.object;
        try testing.expectEqualStrings("frame_refused", err.get("code").?.string);
        try testing.expectEqual(403, err.get("status").?.integer);
        try testing.expectEqual(9005, err.get("details").?.object.get("errorCode").?.integer);
        try testing.expectEqualStrings("(libkline: gate_refused)", err.get("details").?.object.get("errorText").?.string);
        try testing.expectEqual(1, got.expect.object.get("ends").?.integer);
    }
    // A batch: the whole request fails; each item keeps its own code in the audit.
    {
        var c = try Case.init(a, try caseNamed(a, "batch: per-item verdicts in order, one begin and one end"));
        defer c.fixed.deinit();
        c.scripted.end_refusal = refused;
        const got = try runRequest(&c, a, try string(try field(c.given, "method")), try field(c.given, "request"));
        try testing.expectEqualStrings("frame_refused", got.expect.object.get("response").?.object.get("error").?.object.get("code").?.string);
        const want_items = (try field(try field(c.expect, "audit"), "items")).array.items;
        const got_items = got.expect.object.get("audit").?.object.get("items").?.array.items;
        try testing.expectEqual(want_items.len, got_items.len);
        for (want_items, got_items) |w, g| try shaping.expectSameJson(w.object.get("errorCode").?, g.object.get("errorCode").?);
    }
    // Already frame_refused (the job's own 9005), and never begun (refused by name): each is the
    // case's answer, unchanged.
    for ([_][]const u8{ "error: code 9005 fails a single job as frame_refused", "refusal: by name" }) |name| {
        var c = try Case.init(a, try caseNamed(a, name));
        defer c.fixed.deinit();
        c.scripted.end_refusal = refused;
        const got = try runRequest(&c, a, try string(try field(c.given, "method")), try field(c.given, "request"));
        try expectSameExpect(c.name, c.expect, got.expect);
    }
}
```

`ediabasd/src/service/engine_runner.zig`:
- Rename the test at :1320 to "a refusal during ENDE latches with job ENDE, closes the cable, and end answers 9005". Replace `t.rr().end();` with:

```zig
    const refused = t.rr().end().?;
    try testing.expectEqual(native.gate_refused, refused.code);
    try testing.expectEqualStrings("(libkline: gate_refused)", refused.text);
```

- In "the ENDE after a cancelled job keeps its full waits…" (:1483), replace `t.rr().end();` with `try testing.expectEqual(null, t.rr().end());`. No refusal there.
- In the REFUSE_WAIT test that ends "Cancelled, but refused: 9005 all the same." (:1306-1307), append `try testing.expectEqual(native.gate_refused, t.rr().end().?.code);`. This covers the refusal in a job that then ran out of time: `job_timeout` before, `frame_refused` now. Check first that the rig's T has an `ENDE` that the test can end; if not, put the line in the masked-refusal test (:1309) instead and note a deviation.

- [ ] **Step 2: Run and see them fail**

```sh
(cd ediabasd && ZIG_LOCAL_CACHE_DIR=/tmp/claude-501/zig-cache/sweep-fixes/ediabasd $G /opt/homebrew/bin/zig build test -Drequire_test_ecu=true -Dtest-filter="named" -Dtest-filter="frame_refused" -Dtest-filter="ENDE" --summary all)
```

Expected: compile errors for `end_refusal`, and for `end()` returning `void` where an optional is compared. Before the seam changes, the job-cases test "the cases that differ from the reference are exactly the named ones" fails too: 16 named, 15 differ. That is the red that shows the bug end to end through the front.

- [ ] **Step 3: Implement**

`runner.zig`, :53-54:

```zig
        /// apiEnd. Not null when a frame-gate refusal had latched the cable by the request's end,
        /// in ENDE or in any earlier job of the request: the service then fails the whole request
        /// as frame_refused (README D69). The text is the runner's until its next call.
        end: *const fn (ctx: *anyopaque) ?error_map.EngineError,
```

and :85-87:

```zig
    pub fn end(self: Runner) ?error_map.EngineError {
        return self.vtable.end(self.ctx);
    }
```

`engine_runner.zig`:
- Beside `abort` (:143), add:

```zig
    /// Set by endRequest: the cable was latched at the request's end (`end`'s answer).
    end_refused: bool = false,
```

- `end` (:352) becomes:

```zig
    fn end(ctx: *anyopaque) ?error_map.EngineError {
        const self = of(ctx);
        self.endRequest();
        if (!self.end_refused) return null;
        return .{ .code = native.gate_refused, .text = "(libkline: gate_refused)" };
    }
```

- In `endRequest`, make `self.end_refused = false;` the first statement. After `self.latchFrom(&b.cable_live.?, self.live_ecu, "ENDE");`, add:

```zig
        // The cable's reason is sticky once latched (Obd.lastReason), so this is any refusal of
        // the request: ENDE's, or a job's that the job's own answer did not carry (a timeout).
        self.end_refused = b.cable_live.?.lastReason() == .gate_refused;
```

- Add to the doc comment of `endRequest`: " A cable latched by then is `end`'s answer (D69)."
- A stuck request returns before this and answers `null`: its answer is already the stuck one. Write the same text as `mapCableReason` (:801-806) gives a job, `withReason("", .gate_refused)`. Use `withReason` if it can be called here without an arena; otherwise keep the literal, which the test pins.

`scripted_runner.zig`:
- Beside `ended`, add:

```zig
    /// `end`'s answer: a test sets it to stand for a cable latched at the request's end.
    end_refusal: ?error_map.EngineError = null,
```

- `end` returns `?error_map.EngineError` and ends with `return self.end_refusal;`. Import `error_map` the way the file's `failure` does already.

`service.zig`:
- `Session.dispose` (:466-469):

```zig
    /// Dispose (:1498): `end`, unless `begin` was never called or a job never stopped. Its
    /// refusal, when the cable was latched at the end (README D69).
    fn dispose(self: *Session) ?error_map.EngineError {
        if (!self.init_called or self.poisoned) return null;
        return self.service.options.runner.end();
    }
```

- Add, beside `fail`:

```zig
/// The request's answer once its session is disposed: a cable the gate latched during the
/// request, its ENDE included, fails the whole request as frame_refused, unless it already does
/// (README D69). EdiabasService's InSession (EdiabasService.cs:1242-1270) does the same after
/// Dispose with the VM's telegram check.
fn endWith(session: *Session, arena: Allocator, outcome: describe.Outcome(Value)) Allocator.Error!describe.Outcome(Value) {
    const refused = session.dispose() orelse return outcome;
    switch (outcome) {
        .failure => |f| if (std.mem.eql(u8, f.code, frame_refused)) return outcome,
        .ok => {},
    }
    return .{ .failure = try error_map.failure(arena, refused) };
}
```

- `runJob`: replace `defer session.dispose();` with `errdefer _ = session.dispose();`. End with:

```zig
    const outcome: describe.Outcome(Value) = if (run.whole) |whole| .{ .failure = whole } else run.item;
    return endWith(&session, arena, outcome);
```

- `runJobs`:
  - Move everything from `const timeout = …` to the final `return .{ .ok = … }` into `fn runBatch(self: *Service, session: *Session, arena: Allocator, body: request.JobsBody, audit: *Audit, start: u64) Allocator.Error!describe.Outcome(Value)`. Use the type `self.nowMs()` returns for `start`.
  - `runJobs` keeps the size check, then:

```zig
        const start = self.nowMs();
        var session: Session = .init(self);
        errdefer _ = session.dispose();
        const outcome = try self.runBatch(&session, arena, body, audit, start);
        return endWith(&session, arena, outcome);
```

  `durationMs` is still taken before the end, as the reference takes it inside `InSession`.

- [ ] **Step 4: Docs**

`ediabasd/README.md`, after D68's last line:

```
- D69 (proposed, to be confirmed by Ryan; sweep 2026-12-09 I-1, safety): a request at whose end
  the cable is latched by a frame-gate refusal is answered `frame_refused` (403, `errorCode`
  9005), whatever its jobs answered: a refusal in the request's `ENDE`, or in a job that then ran
  out of time (`job_timeout` before). The runner's `end` reports it (`src/service/runner.zig`) and
  the service replaces the answer (`src/service/service.zig`, `endWith`); for `jobs` the whole
  request fails, as the VM's `InSession` fails it after a telegram check. The .NET engine answers
  such a request as its job ended, `ok` included (`NativeEdiabasApi.DisposeLive`), and latches
  all the same. Held by the job case "refused: during ENDE" (named `ende_refused`) and the
  service test "a cable latched at the request's end fails the whole request as frame_refused,
  unless it already does (README D69)". The cost if rejected: a request whose ENDE tried to
  write to the car reads as a success. Kept wrongly: results a job did read are dropped when a
  later ENDE is refused.
```

`ediabasd/README.md:196`, the difference paragraph: after "…the screen reads the SGBD file, not `_JOBCOMMENTS` (D61, D62);", insert "a request whose cable a refusal latched, in `ENDE` or in a job that then timed out, is answered `frame_refused` (D69);".

`docs/api.md`, "The Zig engine" list (after D7, :876): add "- D69: a request at whose end the cable is latched by a frame-gate refusal, in its `ENDE` or in a job that ran out of time, is answered `frame_refused` (`errorCode` 9005), the whole request for `jobs`. The .NET engine answers it as its jobs ended and latches all the same."

`docs/api.md:948`: replace "A refusal in a job that then runs out of time is answered `job_timeout`, not `frame_refused`; the latch is set all the same, and `health` shows it" with "The .NET engine answers a refusal in a job that then runs out of time `job_timeout`, and one in the request's `ENDE` as the job ended; the latch is set all the same, and `health` shows it. The Zig engine answers both `frame_refused` (D69)".

`docs/safety.md:91`: replace "A refusal in a job that then runs out of time is answered `job_timeout`, not `frame_refused`: the latch is set all the same, and `bridge_health` shows it." with "The .NET engine answers a refusal in a job that then runs out of time `job_timeout`, and one in the request's `ENDE` as the job ended: the latch is set all the same, and `bridge_health` shows it. The Zig engine answers both `frame_refused`: its runner reports a cable latched at the request's end, and the service fails the whole request (`ediabasd/src/service/service.zig`, `endWith`; README D69)."

- [ ] **Step 5: Run the suites and commit**

Run `zig fmt --check` on the 6 changed Zig files, then the ediabasd suite and `dev/check-no-bmw-files.sh`. The .NET suites are not affected, since no kline change is made. Expected: all pass, with 16 named job cases, the 47 and 5 service cases unchanged, and the new service test passing. The pinned count in "the cases that differ…" is `differs.len` and grows with the list; its reason is D69.

```sh
git add ediabasd/src/service/runner.zig ediabasd/src/service/engine_runner.zig ediabasd/src/testing/scripted_runner.zig \
  ediabasd/src/service/service.zig ediabasd/src/testing/job_cases.zig ediabasd/README.md docs/api.md docs/safety.md
SSH_AUTH_SOCK=/var/run/com.apple.launchd.vSwLYKZZmX/Listeners git commit -m "ediabasd: a request whose cable the gate latched, ENDE included, is answered frame_refused" -m "…" -m "Claude-Session: https://claude.ai/code/session_019WZ78oPpejJSh3KdCw3w3H"
```

---

### Task 3: ediabasd: the link sees the job service's cancel before a repeat, a wait or a send

**Why:**
- The job service runs a job on a plain `std.Thread` (`engine_runner.spawn`, :538). There, `Io.checkCancel` never reports a cancel: Zig 0.16's `std/Io/Threaded.zig:904-905` returns at once when `Thread.current` is null, and it is set only in the pool's `worker` (:1753).
- So `Obd.cancelRequested` (:1138-1145) is always false under the service. The runner's break reaches the link only through `cancelFromAnyThread`, which sets `cancel_pending` and cancels the open session.
- `regenWait` (:969-979) then spins once `slicedSleep` returns at once.
- The retry loop's check (:666) never fires.
- A send with no inter-byte time still writes (`Session.writePaced`, `kline/src/session.zig:550-553`).

**Files:**
- Modify: `ediabasd/src/link/obd.zig`
  - field :298-300
  - `cancelFromAnyThread` :372-378
  - `take` :361-367
  - `transmitCancel` :403-409
  - `cancelRequested` :1135-1145
  - the `retryLoop` comment :654-660
  - the comment of the test at :1714-1717
  - new tests
- Modify: `ediabasd/src/link/live.zig`: header :38-41, test :1115-1145
- Modify: `kline/src/session.zig`: `send` :532-547, new test; `kline/README.md:122-124`; `kline/include/kline.h:96`
- Modify: `ediabasd/README.md:721-733` (D44)

- [ ] **Step 1: Write the failing tests**

`ediabasd/src/link/obd.zig`, after the test at :2576:

```zig
/// A clock with no std.Io whose sleep returns at once, as the job service's sliced sleep does
/// once the job is cancelled; its time moves on only after `spins` sleeps. A wait that does not
/// look at the link's own cancel spins that many times, then goes on.
const SpinClock = struct {
    t_ms: u64 = 0,
    sleeps: u32 = 0,
    const spins = 1000;

    fn clock_(self: *SpinClock) clock.Clock {
        return .{ .ctx = self, .nowFn = now, .sleepFn = sleep, .monotonicMsFn = mono, .io = null };
    }
    fn of(ctx: *anyopaque) *SpinClock {
        return @ptrCast(@alignCast(ctx));
    }
    fn now(_: *anyopaque) clock.Local {
        return clock.localAt(0, 0);
    }
    fn sleep(ctx: *anyopaque, _: u64) void {
        const self = of(ctx);
        self.sleeps += 1;
        if (self.sleeps == spins) self.t_ms = 1_000_000;
    }
    fn mono(ctx: *anyopaque) u64 {
        return of(ctx).t_ms;
    }
};

test "a cancel from another thread ends the regeneration wait on a job thread with no std.Io cancel: canceled, nothing sent" {
    // Sweep 2026-12-09 F1: the job service runs each job on a std.Thread, where Io.checkCancel
    // never reports one; its break reaches the link only as cancelFromAnyThread. Before the
    // fix the wait spun `SpinClock.spins` times and then sent.
    var b: Bench = undefined;
    try b.init("[]", false);
    defer b.deinit();
    const o = &b.rig.obd;
    var block = fast_block;
    block[3] = 2000;
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&block));
    var spin: SpinClock = .{};
    o.clock = spin.clock_();
    o.last_response_ms = 0;
    o.cancelFromAnyThread();
    try testing.expectEqual(Transmit.canceled, o.transmit(&ident5, true));
    try testing.expectEqual(0, spin.sleeps);
    try testing.expectEqual(Reason.ok, o.lastReason());
    // The next job's start ends it.
    try testing.expect(o.transmitCancel(false));
    try testing.expect(!o.cancelRequested());
}

test "retries: a cancel from another thread is looked at before each repeat" {
    // Sweep 2026-12-09 F1: one attempt, then `canceled`. Without the look, the cap ends the loop
    // after 256 attempts with IFH-0009.
    var b: Bench = undefined;
    try b.init("[]", false);
    defer b.deinit();
    const o = &b.rig.obd;
    o.cancelFromAnyThread();
    const ran = Fake.run(o, &.{.{ .raise = errors.ifh_0009 }}, 6, 0x7FFFFFFF, false);
    try testing.expectEqual(Transmit.canceled, ran.got);
    try testing.expectEqual(1, ran.calls);
}
```

`ediabasd/src/link/live.zig`, test :1115 "cancel from another thread ends a receive that is waiting; …":
- The recording loses the two lone sends:

```zig
    try b.initJson(
        \\[{"op": "send", "hex": "8212F11A801F"}, {"op": "recv", "hex": "8212F11A801F"}, {"op": "recv", "hex": "82F1125A805F"},
        \\ {"op": "send", "hex": "8212F11A801F"}, {"op": "recv", "hex": "8212F11A801F"}, {"op": "recv", "hex": "82F1125A805F"}]
    , false);
```

- Its comment "Each cancelled transmit sends (a recording's send is not cancelled) and stops at the echo read, which libkline answers cancelled before it reads the recording." becomes "A cancelled transmit sends nothing: the link sees the pending cancel before the send (sweep 2026-12-09 F1), and libkline's send answers cancelled too."
- The final `remaining() == 0` now fails before the fix. The test calls `Live.cancel` from a plain `std.Thread`.

`kline/src/session.zig`, after "recorder writes every event":

```zig
test "a send while cancelled writes nothing, paced or not; a refused frame still latches first" {
    var pty = try Pty.open();
    defer pty.close();
    var lock = try TmpDir.create();
    defer lock.cleanup();
    const s = try openPty(&pty, &lock, null);
    defer s.close();
    try testing.expectEqual(Reason.ok, s.setConcept(&bmw_fast_params));
    s.cancel(true);
    try testing.expectEqual(Reason.cancelled, s.send(&ident));
    try testing.expectEqual(Reason.ok, s.setInterByte(5));
    try testing.expectEqual(Reason.cancelled, s.send(&ident));
    var buf: [16]u8 = undefined;
    try testing.expectEqual(@as(usize, 0), readMaster(pty.master, &buf, 50));
    try testing.expectEqual(Reason.gate_refused, s.send(&clear_faults));
    try testing.expect(s.refusal.?.what == .send);
}
```

Use the name of the inter-byte setter that `kline_set_interbyte` calls (`setInterByte`, as `callsToSend` uses).

- [ ] **Step 2: Run and see them fail**

Run the ediabasd suite with `-Dtest-filter="cancel from another thread"`. Expected:
- the regeneration test fails at `spin.sleeps` (1000, not 0);
- the retry test fails (IFH-0009 after 256 calls);
- the live.zig test fails on `remaining()` (2, not 0).

Then run the kline suite. Expected: the new session test fails at its first `send` (`ok`, not `cancelled`).

- [ ] **Step 3: Implement**

`obd.zig`:
- :300 becomes `cancel_pending: std.atomic.Value(bool) = .init(false),`. Add to its comment: "Atomic: the job's thread reads it without the lock (`cancelRequested`)."
- `take`: `if (self.cancel_pending.load(.acquire)) s.cancel(true);`.
- `cancelFromAnyThread`: `self.cancel_pending.store(true, .release);`.
- `transmitCancel`: `if (!on) self.cancel_pending.store(false, .release);`.
- `cancelRequested`:

```zig
    /// Whether the job is cancelled: a cancel from another thread (`cancelFromAnyThread`, the
    /// job service's break, until the next job's `transmitCancel(false)`), or the job's std.Io
    /// cancel request (the clock's Io; none on clock.Fixed). The job service runs a job on a
    /// std.Thread, where Io.checkCancel never reports one, so the first is the one that service
    /// gives (sweep 2026-12-09 F1). A libkline receive is not a cancelation point, so this is
    /// looked at before each cable call; a std.Io request seen is re-armed (Io.recancel), so the
    /// run loop sees it too (R-clockhost).
    fn cancelRequested(self: *Obd) bool {
        if (self.cancel_pending.load(.acquire)) return true;
        const io = self.clock.io orelse return false;
        io.checkCancel() catch {
            io.recancel();
            return true;
        };
        return false;
    }
```

- Replace the `retryLoop` comment sentences from "A later plan's job timeout, cancelling through std.Io, ends the loop sooner:" to "…(ruling P4-F2: `canceled`, never an EDIABAS error)." with: "A cancel ends the loop sooner: the job service's break (`cancelFromAnyThread`) or a job's std.Io cancel is looked at before every repeat and before every cable call of an attempt (ruling P4-F2, sweep 2026-12-09 F1: `canceled`, never an EDIABAS error)."
- The comment of the test at :1714: "libkline answers `cancelled` to a send only when pacing bytes to a port (kline/src/session.zig:554); a replay's send answers ok or a mismatch, so the mapping…" becomes "libkline answers `cancelled` to a send made while cancelled, replay or port (kline/src/session.zig, `send`), so the mapping…".

`kline/src/session.zig`, `send`:
- After the `gate.check` line, before the `switch`, add:

```zig
        if (self.cancelled.load(.acquire)) return self.done(.cancelled);
```

- Its doc comment becomes "Gate first (a refusal latches until close, cancelled or not), then the cancel, then the line: …".
- `writePaced`'s own per-byte check stays: it covers a cancel that comes during a paced send.

`ediabasd/src/link/live.zig:40-41`: replace "A job's own std.Io cancel is looked at before each cable call, not during one: on its own it leaves a receive to wait out its SGBD-given timeout." with "The link looks at that cancel, and a job's own std.Io cancel, before each cable call, each repeat and each slice of a wait; the session's cancel ends a receive already waiting."

- [ ] **Step 4: Docs**

`ediabasd/README.md` D44 (:731): replace "A job's cancel is also looked at before each repeat (ruling P4-F2), which changes nothing on the wire." with "A job's cancel is also looked at before each repeat (ruling P4-F2): under the job service that is the runner's break, which the link keeps until the next job starts (`cancel_pending`), since a job's `std.Thread` gets no std.Io cancel (sweep 2026-12-09 F1); a cancelled transmit then stops before its next send."

`kline/README.md:122`: the Cancel paragraph becomes "**Cancel.** `kline_cancel(k, 1)` makes a send or receive return `KLINE_CANCELLED`: a send made while it is set writes nothing (the gate still judges it first, so a refused frame latches), and a blocked receive or a paced send waiting out a long inter-byte time returns within about 10 ms; `kline_cancel(k, 0)` clears it."

`kline/include/kline.h:96`: `void kline_cancel(kline_t *k, int on);              /* thread-safe; while on, send and receive return KLINE_CANCELLED */`. Keep the column alignment.

- [ ] **Step 5: Run the suites and commit**

Run `zig fmt --check` on `obd.zig`, `live.zig` and `session.zig`, then the kline, ediabasd and .NET suites, then `dev/check-no-bmw-files.sh`. Expected: all pass. `Cancel_FailsTheSend` (`KlineInterfaceTests.cs:133`) now fails at the send instead of the echo receive, and still sees `KlineReason.Cancelled`.

Two groups of tests consumed a replay event with a send that is now cancelled:
- the cancel tests in `obd.zig` (:2543, :3397);
- the cancel tests in `engine_runner.zig` (:1459-1600).

Where such a test fails only because its recording holds a send that is no longer made, drop that send event and write the reason in the commit message. Any other failure is a finding: stop and report it.

```sh
git add ediabasd/src/link/obd.zig ediabasd/src/link/live.zig kline/src/session.zig kline/README.md kline/include/kline.h ediabasd/README.md
SSH_AUTH_SOCK=/var/run/com.apple.launchd.vSwLYKZZmX/Listeners git commit -m "ediabasd: the link sees the job service's cancel before a repeat, a wait or a send" -m "…" -m "Claude-Session: https://claude.ai/code/session_019WZ78oPpejJSh3KdCw3w3H"
```


---

# Part B: the MCP server (findings 4 to 7)

## Global Constraints (MCP server part)

- Work in `/Users/ryan/projects/bimmer-bridge/.worktrees/sweep-fixes` on `fix/native-sweep-important`.
  One PR onto main. The held branches (`794d2e8` plan 7, `dd7684d` device opener) and the trip E pin
  are not touched. House rules: `/Users/ryan/projects/bimmer-bridge/.superpowers/sdd-common/house-rules.md`.
- Nothing talks to a car or a cable; no `bimmer-bridge` MCP tool; no `~/m2`.
- No file under `ediabasd/`, `kline/`, `gate/`, `engine/`, `vm-agent/` or `vm-watch/` is changed by
  these four tasks, except the one sentence in `ediabasd/README.md` (task 5). No engine timing changes;
  no stdio `cancel` message.
- No new error code, no new config key, no tool added or renamed. Every tool keeps `readOnlyHint: true`.
  `dev/serve.py`'s copy of the known config keys therefore does not change (its test still runs).
- **Native request timeout (task 5).** `NATIVE_REQUEST_TIMEOUT_MS = 90_000`, exported from
  `mac-mcp/src/nativeClient.ts` and derived, not written as a literal:
  `ENGINE_MAX_JOB_SECONDS * 1000 + ENGINE_BREAK_GRACE_MS + ENGINE_ENDE_GRACE_MS + NATIVE_TIMEOUT_MARGIN_MS`
  = `60 * 1000 + 10_000 + 10_000 + 10_000`. The three engine numbers are main's
  `ediabasd/src/config.zig:65` (`const max_job_timeout_limit = 60;`),
  `ediabasd/src/service/service.zig:73` (`pub const break_grace_ms = 10_000;`) and
  `ediabasd/src/service/engine_runner.zig:63` (`ende_grace_ms: ?u64 = 10_000,`), and
  `mac-mcp/test/engineTimeout.test.ts` reads them from those files. The worst case they add up to is
  80 s: a request's budget (`Session.budgetLeftMs`, the whole request, `service.zig:437-440`) runs out
  mid-job, the break waits its grace (`breakAndSettle`, `service.zig:354-367`), then `endRequest` runs
  `ENDE` once per request under its grace (`engine_runner.zig:362-387`). The 10 s margin covers what
  lies outside the budget: parsing the line, the front's latch and gate checks, writing the answer
  and the audit line. The queue wait stays `120_000` (`NATIVE_QUEUE_WAIT_MS`), more than one whole
  request. The VM client's 75 s (`agentClient.ts:451`) does not change.
- **Error wordings (task 7).** Exact, character for character:
  - Native, an `ok: true` answer to `job` or `jobs` that fails its schema or has another item count
    (`engineAnswerUnreadable(what)`), code `ediabas_request_lost`:
    `The native engine answered this request (${what}) in a form this server cannot read, so the job ran on the car (in a batch, perhaps not every job) and its result is lost. ediabasd and this server may be different versions. It was not sent again. Do not repeat it unless the user asks; run bridge_health to see the engine's version.`
  - VM, a 200 to a request that runs a job (`runsJob`) that is not JSON or fails its schema, and
    `faults.ts`' item-count check (`agentAnswerUnreadable(what)`), code `ediabas_request_lost`:
    `The agent answered this EDIABAS request (${what}) in a form this server cannot read, so it ran in the VM (in a batch, perhaps not every job) and its result is lost. The agent and this server may be different versions. It was not sent again. Do not repeat it unless the user asks; run vm_health to see both versions.`
  - A `variant_changed` **item** of a `jobs` answer on native (`VARIANT_CHANGED_ITEM`, after the
    engine's own text with its "run the same call once more" clause removed):
    `This is not a refusal. The call's other jobs are not affected and are shown: do not send the whole call again. If this job's result is still needed, ask for it once more on its own (this ECU only).`
    A whole-request `variant_changed` (`ediabas_job`, the sweep, the census) keeps
    `This is not a refusal: run the same call once more.`
  - `bad_response` keeps its text for every request that runs no job (`ecus`, `describe`,
    `describeFile`, `health`, the VM's non-job endpoints).
- **Reuse, not a new code (task 7).** The unreadable answer to a job is `ediabas_request_lost`:
  that code already means "the job may have run; it was not sent again; do not repeat it unless the
  user asks" (`server.ts:70`, `:85`, the skill's `SKILL.md:297`), it is already in the sweep's and
  census's `FINAL_CODES` (`carLoop.ts:92-101`), and task 6 stops `ediabas_read_faults` on it. A new
  code would need the instructions, the docs table, `LOCAL_ERROR_CODES` and every stop list to learn it.
- **`idempotentHint` (task 7).** `false` on the tools that send jobs to the car: `ediabas_job`,
  `ediabas_jobs`, `ediabas_watch`, `ediabas_read_faults`, `ediabas_vehicle_status`, `ediabas_sweep`,
  `ediabas_census` (the set `CAR_TOOLS` at `server.ts:238`), and `ediabas_describe` **on the VM
  backend only** (there `fromFile: false` is `GET /ediabas/describe`, sent with `runsJob: true`,
  `agentClient.ts:506`, `:510`: EDIABAS runs the SGBD's start-up job at the car). `true` on every other
  tool: `vm_health`, `vm_list_windows`, `vm_screenshot`, `vm_logs_list`, `vm_logs_read`,
  `bridge_health`, `bridge_logs_list`, `bridge_logs_read`, `ediabas_list_ecus`, `ediabas_describe` on
  native (the engine reads the file offline, nothing is sent), `ediabas_fault_text`,
  `ediabas_find_jobs`, `ediabas_changes`, `ediabas_session_report`, `ediabas_fault_history`,
  `ediabas_module_check`, `ediabas_trend` (files only; a `save` writes the same file again).
- **Pre-flight cache key (task 8).** The stamp is
  `agent <version>; telegrams <sha256 lower-case>` on the VM, unchanged, and on native
  `agent <engine> <version>; telegrams <sha256>; folder <ecuPath>` (the engine's `health.ecuPath` as
  reported). Each cached entry keeps `{ verdict, detail, variant, results }` as today, plus on native
  `file` (describeFile's `file`: the name of the SGBD file the engine read, e.g. `NVE_65.prg`) and
  `sha256` (that file's SHA-256 as the Mac reads `<ecuPath>/<file>` with `O_NOFOLLOW|O_NONBLOCK`, a
  regular file of at most 32 MiB), and on both backends `via` (the stored variant a group name was
  read through). A cached entry stands only while `via` (if any) is still the stored variant of the
  name, and on native while `<ecuPath>/<file>` still hashes to `sha256`. A verdict whose file the Mac
  cannot hash is returned but not kept. For a group (`.grp`) the verdict is judged from its variant's
  `.prg` (the newest stored read's variant, `preflight.ts:230-232`): that `.prg`'s hash and the variant
  key it; the `.grp`'s own bytes are not part of the Mac's verdict and are not hashed.
- **Suites.** Every task ends with all of these, from the worktree root, one at a time, in the
  foreground, through the gate:

```sh
cd /Users/ryan/projects/bimmer-bridge/.worktrees/sweep-fixes
G=/Users/ryan/projects/bimmer-bridge/.superpowers/sdd-common/gated.sh
$G npm --prefix mac-mcp run typecheck
$G npm --prefix mac-mcp test
$G npm --prefix mac-mcp run typecheck:dev
$G npm --prefix mac-mcp run test:dev
$G python3 -m unittest dev/test_serve.py
dev/check-no-bmw-files.sh
```

  Expected: typecheck prints nothing and exits 0; each vitest run ends `Test Files  N passed (N)` with
  no `failed`; unittest ends `OK`; the BMW check exits 0. A timing-sensitive failure is rerun alone
  once before anything is concluded (house rules). Exit 75 or 76 from the gate: stop and report.
- **Commits.** `Mac: <plain sentence>`; files added by name; then

```sh
SSH_AUTH_SOCK=/var/run/com.apple.launchd.vSwLYKZZmX/Listeners git commit -m "<subject>" -m "Claude-Session: https://claude.ai/code/session_019WZ78oPpejJSh3KdCw3w3H"
```

  No `--no-verify`. A signing failure: stage, report the subject, stop.
- **Merging into plan 7.** Each task has a "Plan 7 merge note". Edits were placed so that git merges
  them cleanly where it could; four places conflict by necessity, and the note says what plan 7's side
  must look like after the merge.

## File structure (MCP server part)

| File | Task | What changes |
|---|---|---|
| `mac-mcp/src/nativeClient.ts` | 5, 7 | the timeout constants and defaults (5); unreadable job answers and the batch item text (7) |
| `mac-mcp/test/engineTimeout.test.ts` | 5 | **new**: ties the Mac's timeout to the engine's three constants (and the .NET engine's two) |
| `mac-mcp/test/nativeClient.test.ts` | 5, 7 | default-timeout behaviour (5); unreadable answers, the golden `variant_changed` item (7) |
| `mac-mcp/src/faults.ts` | 6, 7 | no detail request after a whole-request failure (6); the VM item-count error (7) |
| `mac-mcp/test/faults.test.ts` | 6, 7 | **new**: `readFaults` with a failing later chunk (6); `runBatch` item-count mismatch (7) |
| `mac-mcp/src/errors.ts` | 7 | `engineAnswerUnreadable`, `agentAnswerUnreadable`, `engineItemErrorText`, `VARIANT_CHANGED_ITEM` |
| `mac-mcp/src/agentClient.ts` | 7 | `json()`: an unreadable answer to a `runsJob` request is `agentAnswerUnreadable` |
| `mac-mcp/src/server.ts` | 7, 8 | `SENDS_JOBS` annotations (7); the native stamp through `nativeHealthStamp` (8) |
| `mac-mcp/test/agentClient.test.ts`, `server.test.ts`, `nativeTools.test.ts`, `carLoop.test.ts` | 7 | expectations for the above |
| `mac-mcp/src/sgbdFile.ts` | 8 | **new**: `sgbdFileSha256(folder, file)` |
| `mac-mcp/test/sgbdFile.test.ts` | 8 | **new** |
| `mac-mcp/src/preflight.ts`, `mac-mcp/test/preflight.test.ts` | 8 | file identity and `via` per entry; `StampHealth`, `nativeHealthStamp`, the folder in the stamp |
| `docs/api.md`, `docs/tools.md`, `mac-mcp/README.md`, `ediabasd/README.md` | 5 | the 90 s |
| `docs/tools.md` | 6 | the detail request after a failure |
| `docs/tools.md`, `mac-mcp/README.md`, `skills/bimmer-bridge/references/errors.md` | 7 | hints, `variant_changed` per item, the unreadable answer |
| `docs/safety.md`, `docs/tools.md`, `docs/api.md` | 8 | the cache's key, `safety.md:306-309` reasoning |

---

### Task 5: the native request timeout covers the engine's worst case

Finding 4. Main: `mac-mcp/src/nativeClient.ts:109` (doc), `:154` (`opts.requestTimeoutMs ?? 75_000`),
`:155` (`?? 120_000`), `:252` (the timer), `:347-350` (`drop`: `SIGKILL`). The engine's three numbers:
see Global Constraints.

**What else assumes 75 s or depends on the native timeout (checked):**
- `agentClient.ts:451` (VM, 75 s): unchanged, by decision; `vm-agent/README.md:59`,
  `AgentConfig.cs:53`, `:307`, `docs/api.md:655-658` and `docs/architecture.md:99`, `:145-146` speak
  of the VM and stay.
- The queue wait, 120 s (`nativeClient.ts:155`; `agentClient.ts:453`): still longer than one whole
  native request (90 s), so a call queued behind one request is never `ediabas_busy` for it. Kept;
  the new test asserts `NATIVE_QUEUE_WAIT_MS > NATIVE_REQUEST_TIMEOUT_MS`.
- `carLoop.ts:169-179`, `sweep.ts:19` (`SWEEP_JOB_TIMEOUT_SECONDS = 10`) and the census: the
  per-request reserve is the job's own `timeoutSeconds`, not the Mac's request timeout. Unchanged
  (see open point 5 for what the reserve does not count).
- MCP tool-call budget: there is none in the server (no timer around a handler; handlers ignore
  `extra.signal`). Claude Desktop's own limit is not known (open point 1).
- `server.ts:1489` `DESCRIBE_ENGINE_TIMEOUT_MS = 10_000` (main's describe engine, removed by plan 7):
  file reads only, explicit option; unchanged.
- `dev/car-compare.ts:216` builds a `NativeClient` with the default: it now waits 90 s, which is what
  it should do. `dev/serve.py` and `dev/test_serve.py`: no config key changes.
- Docs naming the Mac's kill on native: `ediabasd/README.md:895` ("until the Mac kills the process at
  75 s"), `docs/tools.md:187-190`, `mac-mcp/README.md:41-43`. `docs/api.md`'s stdio section says
  nothing about the Mac's wait today; a paragraph is added. The skill says nothing about the 75 s.

**Files:**
- Modify: `mac-mcp/src/nativeClient.ts`
- Create: `mac-mcp/test/engineTimeout.test.ts`
- Modify: `mac-mcp/test/nativeClient.test.ts`
- Modify: `docs/api.md`, `docs/tools.md`, `mac-mcp/README.md`, `ediabasd/README.md`

- [ ] **Step 1: Write the failing tests**

Create `mac-mcp/test/engineTimeout.test.ts`:

```ts
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ENGINE_BREAK_GRACE_MS,
  ENGINE_ENDE_GRACE_MS,
  ENGINE_MAX_JOB_SECONDS,
  NATIVE_QUEUE_WAIT_MS,
  NATIVE_REQUEST_TIMEOUT_MS,
  NATIVE_TIMEOUT_MARGIN_MS,
} from "../src/nativeClient.js";

/** The one number `pattern` captures in a file of this repo, as written there (`10_000` included). */
function numberIn(path: string, pattern: RegExp): number {
  const text = readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
  const m = text.match(pattern);
  if (!m) throw new Error(`${path}: ${pattern} not found; the constant moved or was renamed, and NATIVE_REQUEST_TIMEOUT_MS must be checked against it`);
  return Number(m[1]!.replace(/_/g, ""));
}

describe("the native request timeout", () => {
  it("is the Zig engine's worst case, read from its source, plus the margin", () => {
    expect(numberIn("ediabasd/src/config.zig", /^const max_job_timeout_limit = (\d[\d_]*);$/m)).toBe(ENGINE_MAX_JOB_SECONDS);
    expect(numberIn("ediabasd/src/service/service.zig", /^pub const break_grace_ms = (\d[\d_]*);$/m)).toBe(ENGINE_BREAK_GRACE_MS);
    expect(numberIn("ediabasd/src/service/engine_runner.zig", /^\s*ende_grace_ms: \?u64 = (\d[\d_]*),$/m)).toBe(ENGINE_ENDE_GRACE_MS);
    expect(NATIVE_REQUEST_TIMEOUT_MS).toBe(ENGINE_MAX_JOB_SECONDS * 1000 + ENGINE_BREAK_GRACE_MS + ENGINE_ENDE_GRACE_MS + NATIVE_TIMEOUT_MARGIN_MS);
    expect(NATIVE_REQUEST_TIMEOUT_MS).toBe(90_000);
  });

  it("the .NET engine runs the VM agent's service, with the same limit and grace", () => {
    expect(numberIn("vm-agent/EdiabasAgent.Core/AgentConfig.cs", /public const int MaxJobTimeoutLimitSeconds = (\d[\d_]*);/)).toBe(ENGINE_MAX_JOB_SECONDS);
    expect(numberIn("vm-agent/EdiabasAgent.Core/EdiabasService.cs", /public const int BreakGraceMs = (\d[\d_]*);/)).toBe(ENGINE_BREAK_GRACE_MS);
  });

  it("a request queued behind one whole request is still sent", () => {
    expect(NATIVE_QUEUE_WAIT_MS).toBeGreaterThan(NATIVE_REQUEST_TIMEOUT_MS);
  });
});
```

In `mac-mcp/test/nativeClient.test.ts`, change the import at line 13 to
`import { CHILD_ENV_KEYS, NATIVE_REQUEST_TIMEOUT_MS, NativeClient, type SpawnFn } from "../src/nativeClient.js";`
and insert this block between the end of `describe("NativeClient queue")` (line 486, `});`) and
`describe("NativeClient child environment")` (line 488):

```ts
describe("NativeClient request timeout", () => {
  it("by default a job's answer at 89.9 s is taken; with none by 90 s the child is killed and the job is ediabas_request_lost", async () => {
    vi.useFakeTimers();
    const { client: c, children } = memoryClient();
    const late = c.runJob({ ecu: "A", job: "IDENT" });
    await vi.advanceTimersByTimeAsync(89_900);
    const child = children[0]!;
    child.answer(idOf(child.written()[0]!), jobResult);
    expect((await late).job).toBe("IDENT");
    expect(child.proc.killed).toBe(false);

    const lost = rejection(c.runJob({ ecu: "B", job: "IDENT" }));
    await vi.advanceTimersByTimeAsync(NATIVE_REQUEST_TIMEOUT_MS - 1);
    expect(child.proc.killed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await lost).code).toBe("ediabas_request_lost");
    expect(child.proc.killed).toBe(true);
  });
});
```

- [ ] **Step 2: Run them and see them fail**

```sh
$G npm --prefix mac-mcp test -- test/engineTimeout.test.ts test/nativeClient.test.ts
```

Expected: `engineTimeout.test.ts` fails (the constants are not exported: `undefined`), and
"by default a job's answer at 89.9 s is taken" fails (the child was killed at 75 s; `late` rejects
with `ediabas_request_lost`). Everything else in `nativeClient.test.ts` passes.

- [ ] **Step 3: Implement**

`mac-mcp/src/nativeClient.ts`, line 109, the option's doc:

```ts
  /** How long one request may take before the child is killed; default NATIVE_REQUEST_TIMEOUT_MS (90 s), the engine's worst case and a margin. */
```

After line 128 (`const STDERR_CLOSE_WAIT_MS = 250;`), insert:

```ts

/**
 * The Zig engine's worst case for one request (ediabasd/src): a budget of at most
 * `max_job_timeout_limit` seconds for the whole request (config.zig), then `break_grace_ms` for a
 * job broken off at its limit (service/service.zig), then `ende_grace_ms` for the SGBD's ENDE, run
 * once at the request's end (service/engine_runner.zig). test/engineTimeout.test.ts reads the three
 * from the engine's source. The .NET engine has the same limit and grace, and no bound on ENDE.
 */
export const ENGINE_MAX_JOB_SECONDS = 60;
export const ENGINE_BREAK_GRACE_MS = 10_000;
export const ENGINE_ENDE_GRACE_MS = 10_000;
/** What lies outside the engine's budget: reading the line, its latch and gate checks, the answer and the audit line. */
export const NATIVE_TIMEOUT_MARGIN_MS = 10_000;
/**
 * How long the Mac waits for one answer before it kills the child (SIGKILL; a request that runs a
 * job is then ediabas_request_lost): 90 s, so every answer the engine can give arrives, a stuck
 * one's included (it answers, then exits 3). The stdio protocol has no cancel: the Mac cannot ask
 * for a break, only kill. Longer than the VM client's 75 s, whose agent has no ENDE grace.
 */
export const NATIVE_REQUEST_TIMEOUT_MS = ENGINE_MAX_JOB_SECONDS * 1000 + ENGINE_BREAK_GRACE_MS + ENGINE_ENDE_GRACE_MS + NATIVE_TIMEOUT_MARGIN_MS;
/** How long a request may wait behind the ones before it before it is ediabas_busy, as the VM client's: longer than one whole request. */
export const NATIVE_QUEUE_WAIT_MS = 120_000;
```

Lines 154-155:

```ts
    this.requestTimeoutMs = opts.requestTimeoutMs ?? NATIVE_REQUEST_TIMEOUT_MS;
    this.queueWaitMs = opts.queueWaitMs ?? NATIVE_QUEUE_WAIT_MS;
```

- [ ] **Step 4: Run the two files again**

Same command as step 2. Expected: both files pass.

- [ ] **Step 5: Docs**

`docs/api.md`: after the paragraph **A job that does not stop.** (lines 981-985, ending "the next
request starts a fresh one."), add a blank line and:

```md
**How long the Mac waits.** The MCP server waits 90 s for the answer to each request, counted from
when the line is written (`NATIVE_REQUEST_TIMEOUT_MS` in `mac-mcp/src/nativeClient.ts`): the 60 s
`maxJobTimeoutSeconds` can be at most, the 10 s grace after a break, the Zig engine's 10 s grace
for `ENDE` (`ende_grace_ms` in `ediabasd/src/service/engine_runner.zig`), and 10 s to spare
(`mac-mcp/test/engineTimeout.test.ts` reads the three from the engine's source). With no answer by
then it kills the process (`SIGKILL`); a request that runs a job is then `ediabas_request_lost`, and
the next request starts a fresh process. There is no stdio message to cancel a request: the Mac
cannot ask for a break, only kill. The .NET engine bounds a job the same way but not its `ENDE`, so
for it the kill is what ends an `ENDE` that never returns. The VM client waits 75 s
(`POST /ediabas/job`).
```

`docs/tools.md` lines 187-190 become:

```md
- Timeouts: 15 s; 75 s for `ediabas_*` calls to the VM agent, 90 s to the native engine (its longest
  request, 80 s, and 10 s to spare; [api.md](api.md#ediabasd-stdio-native-engine)).
- EDIABAS calls (every `ediabas_*` tool) are sent to the agent one at a time, in the order they
  were made. The timeout starts when a call is sent, not while it waits. A call that waits
  more than 120 s behind another one is not sent (`ediabas_busy`).
```

`mac-mcp/README.md` lines 41-43: replace "15 s per request, 75 s for `/ediabas/*`." with
"15 s per request, 75 s for `/ediabas/*` (90 s for a request to the native engine, `ediabasd`)." and
"the 75 s starts when a call is sent" with "the timeout starts when a call is sent".

`ediabasd/README.md` line 895: "until the Mac kills the process at 75 s." becomes "until the Mac
kills the process at 90 s (`NATIVE_REQUEST_TIMEOUT_MS`, `mac-mcp/src/nativeClient.ts`)."

- [ ] **Step 6: All suites** (Global Constraints). Expected: all green.

- [ ] **Step 7: Commit**

```sh
git add mac-mcp/src/nativeClient.ts mac-mcp/test/engineTimeout.test.ts mac-mcp/test/nativeClient.test.ts docs/api.md docs/tools.md mac-mcp/README.md ediabasd/README.md
```

Subject: `Mac: the native engine gets 90 s per request, its 80 s worst case and a margin, held to the engine's constants by a test`

**Plan 7 merge note.** Clean except one place. 794d2e8 changes `nativeClient.ts:107-108` (removes
`unavailableHint`), next to this task's line 109: after the merge the options read `spawn`, then the
new `requestTimeoutMs` doc line (this task's), then `queueWaitMs`, with no `unavailableHint`. The
constants after `STDERR_CLOSE_WAIT_MS`, the defaults at 154-155, the new test file, the test block
between the two `describe`s, and the four docs are away from plan 7's hunks (plan 7 touches
`docs/api.md:789`, `:939-940`; `ediabasd/README.md:23`; `mac-mcp/README.md:95`, `:106-108`;
`docs/tools.md` not near 187). If the engine planner (findings 1-3) edits `ediabasd/README.md`
(D44, finding 3), it is another line.

---

### Task 6: `ediabas_read_faults` sends nothing more after a request failed as a whole

Finding 5. Main: `mac-mcp/src/faults.ts:149-165` (the chunk loop keeps `failure` and stands it in for
the rest) and `:172-212` (the detail request is built and sent whatever `failure` holds). The
behaviour is the same on 794d2e8 (`faults.ts` is not in plan 7's diff).

**Which codes count: every whole-request failure of a later chunk.** Evidence:
- The sweep stops on two lists (`carLoop.ts:92-101` `FINAL_CODES`: `telegram_not_allowed`,
  `telegram_check_unavailable`, `ediabas_unavailable`, `cable_in_use`, `ediabas_request_lost`,
  `job_timeout`, `frame_refused`; `:107-129` `NOT_SENT_CODES`: the VM/agent/Mac-side failures,
  `engine_unavailable`, `gate_mismatch`, `cable_*`, `variant_changed`). It carries on only for codes
  in neither list (`errorStop`, `:146-152`), which are what a single module answers for itself
  (`ediabas_error`, `not_run`, ...). In `ediabas_read_faults` such per-module outcomes arrive as
  **items** of a `jobs` answer, never as the failure of the whole request; a whole-request failure is
  always the engine, the agent, the cable, the latch or the Mac. So every whole-request failure is one
  the sweep would stop on, or one (`bad_request`, `internal_error`, an unknown code) whose state is
  unknown. Stopping on all of them needs no list and cannot fall out of step with `carLoop.ts`.
- After `ediabas_request_lost` on native the child was killed (`nativeClient.ts:261`), and the detail
  request would start a fresh child whose policy hash and gate the Mac did not check in this call
  (`preflight()` runs once, before the first request). After `frame_refused` the engine's latch
  refuses the detail request, but the Mac still asks. After `ediabas_busy` the detail request would
  wait another 120 s.

**What the result says.** The ECUs of the failed chunk show the error in their place, as today. The
ECUs already read show their fault rows without details. After the report, one line:
`Details not read: a request of this call failed as a whole ([<code>]; its ECUs show the error above), so nothing more was sent and the fault rows above have no details.`
Without `details: true` nothing changes.

**Other multi-request paths (checked; none has the same bug):**
- `runVehicleSplit` (`faults.ts:260-283`, `ediabas_vehicle_status` on native): two requests; a failure
  of the first throws, the second is the last request. Nothing is sent after a failure.
- `ediabas_watch` (`watch.ts:98-106`): the first error after the first read stops the loop (`break`).
- `ediabas_sweep` and `ediabas_census` (`carLoop.ts:384`, `:421`; `sweep.ts:114`, `:138`, `:155`): stop
  on `FINAL_CODES` and `NOT_SENT_CODES`; the sweep's details per module go through the same
  `errorStop`. Task 7's unreadable answer is `ediabas_request_lost`, so it stops them too.
- `ediabas_job`, `ediabas_jobs` (`runBatch`, `faults.ts:221-226`): one request each.
- Value meanings and `ediabas_session_report` (`server.ts:351-364`, `meaningsOf`): `describeFileTable`,
  a file read, after the call's job; no car request.
- `ediabas_module_check`, `ediabas_changes`, `ediabas_fault_history`, `ediabas_trend`: no engine call.
- `ediabas_read_faults`' own chunk loop: after a failure the remaining chunks are not sent
  (`if (!failure)`, `:153`); only the detail request was missing the check.

**Files:**
- Modify: `mac-mcp/src/faults.ts`
- Create: `mac-mcp/test/faults.test.ts`
- Modify: `docs/tools.md`

- [ ] **Step 1: Write the failing test**

Create `mac-mcp/test/faults.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import type { JobResult, JobsResponse } from "../src/agentClient.js";
import { BridgeError, engineRequestLost } from "../src/errors.js";
import { readFaults } from "../src/faults.js";
import { PolicyGuard, type JobRequest } from "../src/policy.js";

const policy = PolicyGuard.load();

/** FS_LESEN or IS_LESEN that read OKAY with one fault, code 42. Synthetic. */
const read = (ecu: string, job: string): JobResult => ({ ecu, job, variant: ecu, jobStatus: "OKAY", sets: [{ JOB_STATUS: "OKAY" }, { F_ORT_NR: 42, F_ORT_TEXT: "Fault 42" }] });

/** A backend whose request number `fail` (0-based) fails as a whole with `error`; every request is recorded. */
function backend(fail: number | null, error?: BridgeError) {
  const sent: JobRequest[][] = [];
  return {
    sent,
    runJobs: async (items: JobRequest[]): Promise<JobsResponse> => {
      sent.push(items);
      if (sent.length - 1 === fail) throw error!;
      return { items: items.map((i) => ({ ok: true, result: read(i.ecu, i.job) })) };
    },
  };
}

// 12 modules with info memory: 24 items, so two requests (20 and 4), then the detail request.
const ECUS = Array.from({ length: 12 }, (_, i) => `M${String(i).padStart(2, "0")}`);

describe("readFaults after a request of the call failed as a whole", () => {
  it("with nothing failing, details: true sends the detail request third", async () => {
    const b = backend(null);
    const text = await readFaults({ client: b, policy }, ECUS, true, true);
    expect(b.sent.map((r) => r.length)).toEqual([20, 4, 20]);
    expect(b.sent[2]!.every((i) => i.job === "FS_LESEN_DETAIL" || i.job === "IS_LESEN_DETAIL")).toBe(true);
    expect(text).not.toContain("Details not read");
  });

  const failures: BridgeError[] = [
    engineRequestLost(),
    new BridgeError("job_timeout", "The job did not finish in time."),
    new BridgeError("frame_refused", "The cable layer's frame gate refused a telegram."),
    new BridgeError("ediabas_busy", "Another EDIABAS request is still running; this one was not sent."),
    new BridgeError("cable_in_use", "Another program on this Mac holds the cable."),
    new BridgeError("internal_error", "ediabasd failed while handling the request."),
  ];
  for (const e of failures) {
    it(`[${e.code}] on the second request: no detail request, and the answer says why`, async () => {
      const b = backend(1, e);
      const text = await readFaults({ client: b, policy }, ECUS, true, true);
      expect(b.sent.map((r) => r.length)).toEqual([20, 4]);
      expect(text).toContain(`[${e.code}] ${e.message}`);
      expect(text).toContain("M00");
      expect(text.trimEnd().endsWith(
        `Details not read: a request of this call failed as a whole ([${e.code}]; its ECUs show the error above), so nothing more was sent and the fault rows above have no details.`,
      )).toBe(true);
    });
  }

  it("without details nothing is added", async () => {
    const b = backend(1, engineRequestLost());
    const text = await readFaults({ client: b, policy }, ECUS, true, false);
    expect(b.sent).toHaveLength(2);
    expect(text).not.toContain("Details not read");
  });

  it("a failure of the first request still fails the call, and nothing more is sent", async () => {
    const b = backend(0, engineRequestLost());
    await expect(readFaults({ client: b, policy }, ECUS, true, true)).rejects.toMatchObject({ code: "ediabas_request_lost" });
    expect(b.sent).toHaveLength(1);
  });
});
```

(If `PolicyGuard.load()` refuses the synthetic names `M00`..`M11`, use any 12 names the policy
allows `FS_LESEN`, `IS_LESEN` and both detail jobs for, and record it as a plan deviation.)

- [ ] **Step 2: Run it and see it fail**

```sh
$G npm --prefix mac-mcp test -- test/faults.test.ts
```

Expected: the six `[code] on the second request` cases fail (`sent` lengths are `[20, 4, 20]`, and
no "Details not read" line); the other three pass.

- [ ] **Step 3: Implement**

`mac-mcp/src/faults.ts`, replace `if (details) {` at line 172 with:

```ts
  // A request of this call failed as a whole (the engine may have been replaced, the bridge may be
  // latched, the cable taken): nothing more is sent, as the sweep stops (carLoop.ts errorStop).
  const notSent = details && failure
    ? `Details not read: a request of this call failed as a whole ([${failure.code}]; its ECUs show the error above), so nothing more was sent and the fault rows above have no details.`
    : null;
  if (details && !failure) {
```

(the block's body, lines 173-211, is unchanged), and lines 213-214 become:

```ts
  const text = formatFaultReport(reports, includeInfo, deps.expectedSilent, { offsets: deps.odometerOffsets });
  return [...warnings, text, ...(notSent ? [notSent] : [])].join("\n\n");
```

- [ ] **Step 4: Run the file again.** Same command. Expected: all nine pass.

- [ ] **Step 5: Docs.** `docs/tools.md`, in the `ediabas_read_faults` paragraph, after "the policy is
checked for both detail jobs before anything is sent." (line 128), insert:

```md
  If the second request of the call fails as a whole (any code), its ECUs show that error and
  the detail request is not sent: the answer ends "Details not read: a request of this call failed
  as a whole ([code]; …)".
```

- [ ] **Step 6: All suites.** Expected: all green.

- [ ] **Step 7: Commit**

```sh
git add mac-mcp/src/faults.ts mac-mcp/test/faults.test.ts docs/tools.md
```

Subject: `Mac: ediabas_read_faults sends no detail request after a request of the call failed as a whole`

**Plan 7 merge note.** Clean: plan 7 does not change `faults.ts`, the new test file is new, and
`docs/tools.md:128` is away from plan 7's hunks (13-87, 331-355).

---

### Task 7: nothing in a result leads the model to run a job twice

Finding 6, (a) to (c).

**(a)** Main `errors.ts:231-232` (`variant_changed`: "This is not a refusal: run the same call once
more."), applied per item at `nativeClient.ts:206`, printed by `formatEdiabas.ts:34`. The engine's own
text ends the same way: `ediabasd/src/service/engine_runner.zig:76`,
`engine/ediabasd-net/NativeEdiabasApi.cs:377`, pinned in `dev/golden/service-cases.json` ("error:
code 9008 is variant_changed": `… g1_b is remembered now: run the same call once more.`). The engine
text is not changed here (engine wording, two engines, golden files); the Mac drops that clause from
a **batch item** and appends `VARIANT_CHANGED_ITEM`. A single job (`ediabas_job`, the sweep, the
census) keeps today's text: re-running it runs nothing else.

**(b)** Main `nativeClient.ts:203` (item count) and `:270-274` (schema) give
`engineBadResponse` (`errors.ts:187-189`); the VM gives `badResponse` from `agentClient.ts:553`, `:558`
(`json()`, also for `runsJob` requests) and `faults.ts:119` (item count). These now give
`ediabas_request_lost` with the wordings in Global Constraints, **only when the request runs a job**
(native `job`/`jobs`; VM `runsJob`: `/ediabas/job`, `/ediabas/jobs`, `/ediabas/describe`). Every other
`bad_response` is unchanged. The sweep and census already stop on `ediabas_request_lost`
(`FINAL_CODES`); a test pins that.

**(c)** Main `server.ts:92-97` (`READ_ONLY`, `idempotentHint: true`, used by every tool).

**Files:**
- Modify: `mac-mcp/src/errors.ts`, `mac-mcp/src/nativeClient.ts`, `mac-mcp/src/agentClient.ts`,
  `mac-mcp/src/faults.ts`, `mac-mcp/src/server.ts`
- Modify tests: `mac-mcp/test/nativeClient.test.ts`, `mac-mcp/test/agentClient.test.ts`,
  `mac-mcp/test/faults.test.ts`, `mac-mcp/test/carLoop.test.ts`, `mac-mcp/test/nativeTools.test.ts`,
  `mac-mcp/test/server.test.ts`
- Docs: `docs/tools.md`, `mac-mcp/README.md`, `skills/bimmer-bridge/references/errors.md`

- [ ] **Step 1: Write the failing tests**

`mac-mcp/test/nativeClient.test.ts`: line 12 becomes
`import { BridgeError, engineAnswerUnreadable, engineError } from "../src/errors.js";`.
Replace the test at lines 166-171 ("a jobs answer with a different number of items is the engine's
bad_response") with these three:

```ts
  it("a jobs answer with a different number of items is ediabas_request_lost: the jobs ran", async () => {
    const c = client([{ answer: { ok: true, result: { items: [{ ok: true, result: jobResult }] } } }]);
    const e = await rejection(c.runJobs([{ ecu: "NVE_65", job: "IDENT" }, { ecu: "CAS", job: "IDENT" }]));
    expect(e.code).toBe("ediabas_request_lost");
    expect(e.message).toBe(
      "The native engine answered this request (jobs) in a form this server cannot read, so the job ran on the car (in a batch, perhaps not every job) and its result is lost. " +
        "ediabasd and this server may be different versions. It was not sent again. Do not repeat it unless the user asks; run bridge_health to see the engine's version.",
    );
  });

  it("a job answer that fails its schema is ediabas_request_lost; a describe's stays bad_response", async () => {
    const c = client([{ answer: { ok: true, result: { ecu: "NVE_65", sets: "nope" } } }, { answer: { ok: true, result: { nonsense: true } } }]);
    const e = await rejection(c.runJob({ ecu: "NVE_65", job: "IDENT" }));
    expect(e.code).toBe("ediabas_request_lost");
    expect(e.message).toBe(engineAnswerUnreadable("job NVE_65 IDENT").message);
    const d = await rejection(c.describeJob({ ecu: "NVE_65", job: "IDENT" }));
    expect(d.code).toBe("bad_response");
  });

  it("a variant_changed item does not tell the model to send the batch again (the engine's text, from dev/golden)", async () => {
    type Golden = { cases: { name: string; expect: { response: { error: { message: string; details: unknown } } } }[] };
    const golden = JSON.parse(readFileSync(new URL("../../dev/golden/service-cases.json", import.meta.url), "utf8")) as Golden;
    const err = golden.cases.find((g) => g.name === "error: code 9008 is variant_changed")!.expect.response.error;
    const c = client([{ answer: { ok: true, result: { items: [{ ok: true, result: jobResult }, { ok: false, result: null, error: { code: "variant_changed", message: err.message, details: err.details } }] } } }]);
    const r = await c.runJobs([{ ecu: "NVE_65", job: "IDENT" }, { ecu: "G1", job: "IDENT" }]);
    const text = r.items[1]!.error!.text!;
    expect(text).toContain("g1_b is remembered now.");
    expect(text).not.toMatch(/same call/i);
    expect(text.endsWith(
      "This is not a refusal. The call's other jobs are not affected and are shown: do not send the whole call again. If this job's result is still needed, ask for it once more on its own (this ECU only).",
    )).toBe(true);
    // A single job's answer keeps "run the same call once more": nothing else ran with it.
    expect(engineError("variant_changed", err.message, err.details, true).message).toMatch(/This is not a refusal: run the same call once more\.$/);
  });
```

(Line 287's "an answer that fails its schema is bad_response" uses `listEcus` and stays as it is.)

`mac-mcp/test/agentClient.test.ts`: line 4 adds `agentAnswerUnreadable` to the import from
`../src/errors.js`. Replace the test at lines 1612-1615 ("rejects a malformed job result as
bad_response") with:

```ts
  it("a job answer it cannot read is ediabas_request_lost: the job ran in the VM", async () => {
    const { client } = await stubbed({ "POST /ediabas/job": () => ({ status: 200, body: { ecu: "X", sets: "nope" } }) });
    const e = await errorOf(client.runJob({ ecu: "X", job: "IDENT" }));
    expect(e.code).toBe("ediabas_request_lost");
    expect(e.message).toBe(
      "The agent answered this EDIABAS request (POST /ediabas/job) in a form this server cannot read, so it ran in the VM (in a batch, perhaps not every job) and its result is lost. " +
        "The agent and this server may be different versions. It was not sent again. Do not repeat it unless the user asks; run vm_health to see both versions.",
    );
    expect(e.message).toBe(agentAnswerUnreadable("POST /ediabas/job").message);
  });
```

(The `listWindows` tests at lines 350-360 and 558-560 keep `bad_response`: no job.)

`mac-mcp/test/faults.test.ts` (from task 6), add the import `runBatch` from `../src/faults.js` and
`agentAnswerUnreadable` from `../src/errors.js`, and append:

```ts
describe("an answer with another number of items than were sent", () => {
  it("is ediabas_request_lost: the jobs ran", async () => {
    const client = { runJobs: async (): Promise<JobsResponse> => ({ items: [{ ok: true, result: read("M00", "FS_LESEN") }] }) };
    const items = [{ ecu: "M00", job: "FS_LESEN" }, { ecu: "M01", job: "FS_LESEN" }];
    await expect(runBatch({ client, policy }, items)).rejects.toMatchObject({ code: "ediabas_request_lost", message: agentAnswerUnreadable("POST /ediabas/jobs").message });
  });
});
```

`mac-mcp/test/carLoop.test.ts`: line 3 becomes
`import { BridgeError, agentAnswerUnreadable, engineAnswerUnreadable } from "../src/errors.js";`, and in
`describe("errorStop on the native backend's codes")` (after the `frame_refused` test, which ends at line 130) add:

```ts
  it("an answer the Mac could not read is a final stop: the job ran and its result is lost", () => {
    for (const e of [engineAnswerUnreadable("job KGM_60 FS_LESEN"), agentAnswerUnreadable("POST /ediabas/job")]) {
      expect(errorStop(e, req)).toMatchObject({ final: true });
    }
  });
```

`mac-mcp/test/nativeTools.test.ts`, lines 605-638: the constant and the two test names change, the
expectations stay:

```ts
  // The engine sends variant_changed per item (error number 9008), not as a whole-request failure.
  const LONG_VARIANT =
    `The group D_MOTOR is now variant N62_TUE2, not N62_TUE ${"(detail) ".repeat(80)}; the job was not run. Run the same call once more.`;
  const variantItem = { ok: false, result: null, error: { code: "variant_changed", message: LONG_VARIANT, details: { errorCode: 9008 } } };
  // A batch's other jobs ran: the item never says to send the call again.
  const VARIANT_END =
    "This is not a refusal. The call's other jobs are not affected and are shown: do not send the whole call again. If this job's result is still needed, ask for it once more on its own (this ECU only).";

  it("a variant_changed item in ediabas_jobs says not to send the call again, and the other items still show", async () => {
```

(the body of that test unchanged), the next test's name becomes
"a variant_changed item in ediabas_read_faults says not to send the call again, and the other ECUs
still show" (body unchanged), and each of the two bodies gains, after its `expect(line).toBeDefined();`:

```ts
    expect(line).not.toMatch(/same call/i);
```

Then insert after line 638 (the end of the `read_faults` test) a new test:

```ts
  it("the tools that send jobs are not idempotent, so a client does not send one again by itself; on native ediabas_describe sends nothing and is", async () => {
    const { client } = await connect({ ediabas: new StubBackend(), nativeHealth: async () => nativeHealth() });
    const sends = ["ediabas_census", "ediabas_job", "ediabas_jobs", "ediabas_read_faults", "ediabas_sweep", "ediabas_vehicle_status", "ediabas_watch"];
    for (const t of (await client.listTools()).tools) {
      expect(t.annotations, t.name).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: !sends.includes(t.name) });
    }
  });
```

`mac-mcp/test/server.test.ts` (VM), test "lists the tools with read-only annotations, titles and
descriptions" (lines 93-112): before the loop add

```ts
    // The tools that send jobs; on the VM ediabas_describe's fromFile: false runs the SGBD at the car.
    const sendsJobs = ["ediabas_census", "ediabas_describe", "ediabas_job", "ediabas_jobs", "ediabas_read_faults", "ediabas_sweep", "ediabas_vehicle_status", "ediabas_watch"];
```

and the annotation expectation becomes

```ts
      expect(t.annotations, t.name).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: !sendsJobs.includes(t.name),
        openWorldHint: false,
      });
```

(`toHaveLength(21)` is unchanged.)

- [ ] **Step 2: Run them and see them fail**

```sh
$G npm --prefix mac-mcp test -- test/nativeClient.test.ts test/agentClient.test.ts test/faults.test.ts test/carLoop.test.ts test/nativeTools.test.ts test/server.test.ts
```

Expected: typecheck-level failures first (`engineAnswerUnreadable`, `agentAnswerUnreadable` not
exported); once those exist as stubs, the new tests fail on their codes and texts, the two
`variant_changed` item tests fail on `/same call/`, and both annotation tests fail on
`idempotentHint`.

- [ ] **Step 3: Implement**

`mac-mcp/src/errors.ts`, after `engineBadResponse` (line 189), insert:

```ts

/**
 * ediabasd answered a request that runs a job (`job`, `jobs`) with ok, but in a form this server
 * cannot read (its schema, or another number of items): the job ran, and its result is lost.
 * ediabas_request_lost, so the model does not repeat it and the sweep and census stop for good
 * (carLoop.ts FINAL_CODES). A request that runs no job keeps engineBadResponse.
 */
export function engineAnswerUnreadable(what: string): BridgeError {
  return new BridgeError(
    "ediabas_request_lost",
    `The native engine answered this request (${what}) in a form this server cannot read, so the job ran on the car (in a batch, perhaps not every job) and its result is lost. ` +
      "ediabasd and this server may be different versions. It was not sent again. Do not repeat it unless the user asks; run bridge_health to see the engine's version.",
  );
}
```

After `engineSaid` (line 245, before `/** An EDIABAS request waited too long …`), insert:

```ts

/** The end of a batch item's variant_changed on native: the call's other items ran. */
export const VARIANT_CHANGED_ITEM =
  "This is not a refusal. The call's other jobs are not affected and are shown: do not send the whole call again. If this job's result is still needed, ask for it once more on its own (this ECU only).";

/**
 * One jobs item's error text on native (nativeClient runJobs): a whole request's text, except
 * variant_changed, whose other items ran, so re-sending the call would run them twice. The
 * engine's own "run the same call once more" (engine_runner.zig variant_changed_fmt) is taken out.
 */
export function engineItemErrorText(code: string | undefined, message: string | undefined, details?: unknown): string {
  if (code !== "variant_changed") return engineError(code, message, details, true).message;
  const said = message?.replace(/[:.]?\s*run the same call once more\.?/gi, ".");
  return `${engineSaid(said, "The group's variant changed since this job was screened, so it was not run.")} ${VARIANT_CHANGED_ITEM}`;
}
```

Lines 533-535, the comment above `case "variant_changed":` in `describeAgentError`, becomes:

```ts
    // Only the native engine sends this. A whole request's text; nativeClient words a batch item's
    // itself (engineItemErrorText).
```

After `badResponse` (line 289), insert:

```ts

/**
 * The agent answered a request that runs an EDIABAS job (`runsJob`) with 200, but in a form this
 * server cannot read, or with another number of items: it ran in the VM, and its result is lost.
 * ediabas_request_lost, as ediabasRequestLost's other cases.
 */
export function agentAnswerUnreadable(what: string): BridgeError {
  return new BridgeError(
    "ediabas_request_lost",
    `The agent answered this EDIABAS request (${what}) in a form this server cannot read, so it ran in the VM (in a batch, perhaps not every job) and its result is lost. ` +
      "The agent and this server may be different versions. It was not sent again. Do not repeat it unless the user asks; run vm_health to see both versions.",
  );
}
```

`mac-mcp/src/nativeClient.ts`: the import at line 29 becomes
`import { BridgeError, configError, ediabasBusy, engineAnswerUnreadable, engineBadResponse, engineError, engineItemErrorText, engineRequestLost, engineUnavailable } from "./errors.js";`;
line 203: `if (r.items.length !== items.length) throw engineAnswerUnreadable("jobs");`; line 206:

```ts
      items: r.items.map((it) => (it.error ? { ...it, error: { ...it.error, text: engineItemErrorText(it.error.code, it.error.message, it.error.details) } } : it)),
```

lines 271-274:

```ts
      if (!parsed.success) {
        this.opts.log(`ediabasd ${what} failed: response does not match the contract`);
        // An answer to a job means the job ran: its result is lost, and it must not be asked again.
        throw runsJob ? engineAnswerUnreadable(what) : engineBadResponse(what);
      }
```

`mac-mcp/src/agentClient.ts`: add `agentAnswerUnreadable` to the import from `./errors.js`
(lines 6-21), and `json()` (lines 545-561) becomes:

```ts
  private json<T>(spec: RequestSpec, schema: z.ZodType<T>): Promise<T> {
    return this.call(spec, (res) => {
      const what = describeRequest(spec);
      // A 200 to a job request means the job ran: its result is lost, and it must not be asked
      // again. The cached address is dropped as for bad_response (dropIfNotTheAgent).
      const unreadable = (): BridgeError => {
        if (!spec.runsJob) return badResponse(what);
        this.locator.invalidate();
        return agentAnswerUnreadable(what);
      };
      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.from(res.bytes).toString("utf8"));
      } catch {
        this.log(`request ${what} failed: response is not JSON`);
        throw unreadable();
      }
      const result = schema.safeParse(parsed);
      if (!result.success) {
        this.log(`request ${what} failed: response does not match the contract`);
        throw unreadable();
      }
      return result.data;
    });
  }
```

(`BridgeError` is already imported there; if not, add it to the same import.)

`mac-mcp/src/faults.ts`: line 5's import swaps `badResponse` for `agentAnswerUnreadable`; line 119:

```ts
  // NativeClient checks the count itself (engineAnswerUnreadable); this catches the agent's.
  if (r.items.length !== chunk.length) throw agentAnswerUnreadable("POST /ediabas/jobs");
```

`mac-mcp/src/server.ts`, after `READ_ONLY` (line 97), insert:

```ts

/**
 * The tools that send jobs to the car: not idempotent, so an MCP client does not send one again
 * by itself (a second call queues behind the first and runs every job again). On the VM backend
 * ediabas_describe is one too: fromFile: false runs the SGBD's start-up job at the car.
 */
const SENDS_JOBS: ToolAnnotations = { ...READ_ONLY, idempotentHint: false };
```

and change these annotation lines from `...READ_ONLY` to `...SENDS_JOBS`: 926 (`"Vehicle status"`),
972 (`"Run one EDIABAS read job"`), 1021 (`"Watch one EDIABAS status job"`), 1089 (`"Run several
EDIABAS read jobs"`), 1117 (`"Read fault memory"`), 1252 (`"Sweep every expected module's fault
memory"`), 1295 (`"Ask each expected module for its ident"`); and line 712 to
`annotations: { title: "Describe an SGBD's jobs", ...(native ? READ_ONLY : SENDS_JOBS) },`.

- [ ] **Step 4: Run the six files again.** Same command as step 2. Expected: all pass.

- [ ] **Step 5: Docs and skill**

`docs/tools.md` line 4: after "Every tool has `readOnlyHint: true`; none is destructive." add:
"The tools that send jobs to the car (`ediabas_job`, `ediabas_jobs`, `ediabas_watch`,
`ediabas_read_faults`, `ediabas_vehicle_status`, `ediabas_sweep`, `ediabas_census`, and on the VM
backend `ediabas_describe`, whose `fromFile: false` runs the SGBD at the car) have
`idempotentHint: false`, so a client does not send one again by itself; every other tool has
`idempotentHint: true`."

`docs/tools.md` line 338 (`wrong_service`, `bad_response`, …): append to the third cell: " A
`bad_response` never follows a job: when the engine or the agent answers a request that runs a job
in a form this server cannot read, the job ran and the code is `ediabas_request_lost`, whose message
says the two may be different versions."

`docs/tools.md` line 350 (`variant_changed`), the third cell becomes: "a job on a group file was
screened against one variant, and the car now answers as another; the job was not run. For a single
job (`ediabas_job`) the message is the engine's (the group, the new and the old variant), then "This
is not a refusal: run the same call once more." In a batch it is one item's error and the other items
are shown; the engine's "run the same call once more" is left out, and the item ends "This is not a
refusal. The call's other jobs are not affected and are shown: do not send the whole call again. If
this job's result is still needed, ask for it once more on its own (this ECU only).""

`mac-mcp/README.md` line 10 becomes: "All read-only (`readOnlyHint: true`); the tools that send jobs
to the car are not marked idempotent. The contract is `docs/tools.md`."

`skills/bimmer-bridge/references/errors.md` lines 63-65 become:

```md
- **`[variant_changed]`**: not a refusal. A group file's variant changed since the job was
  screened (the message names the group and both variants), so the job was not run. For
  `ediabas_job` (one job), run the same call once more. In a batch (`ediabas_jobs`,
  `ediabas_read_faults`) it is one item's error and the other jobs ran: never send the whole call
  again; ask for that one job on its own, once, if its result is still needed. If it comes back
  again, tell the user rather than looping.
```

and lines 167-168 become:

```md
- **`[ediabas_request_lost]`.** Tell the user the job may have run. That includes an answer the
  bridge could not read (the message then says the engine or the agent and this server may be
  different versions): the job ran and its result is lost. Call `vm_health` (`bridge_health` on
  native); repeat the job only if the user asks.
```

- [ ] **Step 6: All suites.** Expected: all green. `errorCodesDoc.test.ts` is unaffected (no new code).

- [ ] **Step 7: Commit**

```sh
git add mac-mcp/src/errors.ts mac-mcp/src/nativeClient.ts mac-mcp/src/agentClient.ts mac-mcp/src/faults.ts mac-mcp/src/server.ts \
  mac-mcp/test/nativeClient.test.ts mac-mcp/test/agentClient.test.ts mac-mcp/test/faults.test.ts mac-mcp/test/carLoop.test.ts \
  mac-mcp/test/nativeTools.test.ts mac-mcp/test/server.test.ts docs/tools.md mac-mcp/README.md skills/bimmer-bridge/references/errors.md
```

Subject: `Mac: a batch's variant_changed item says not to send the call again, an unreadable answer to a job is ediabas_request_lost, and the tools that send jobs are not idempotent`

**Plan 7 merge note.** Clean everywhere except `server.ts:712`: 794d2e8 rewrites the
`ediabas_describe` input schema right above it (main 699-711; its native `fromFile: false` asks the
engine's own describe, "nothing is sent either way"). After the merge: plan 7's schema lines, then
this task's `annotations: { title: "Describe an SGBD's jobs", ...(native ? READ_ONLY : SENDS_JOBS) },`.
Plan 7's edits in `errors.ts` (176, 197-204, 235, 595, 647-650), `nativeClient.ts` (94, 103-108,
262-264, 290-293, 340-343), `nativeClient.test.ts` (248-302, 511-520), `nativeTools.test.ts` (642-644,
654-673) and `docs/tools.md` (331, 335-336, 346, 353, 355) leave at least one unchanged line between
them and this task's. Plan 7's own "Every tool keeps `readOnlyHint: true`" still holds. The
`ediabas_request_lost` row (`docs/tools.md:330`) is deliberately not edited: plan 7 rewrites the row
under it (331).

---

### Task 8: on native, a pre-flight verdict lasts only while its SGBD file is unchanged

Finding 7. Main: `preflight.ts:467-469` (`preflightStamp`: version and telegram hash),
`server.ts:392-393` (the native stamp: `` `${h.engine} ${h.version}` `` and the Mac's telegram hash),
`preflight.ts:211-250` (`check`: a cached `ECU:JOB` is returned without looking at anything),
`docs/safety.md:306-309` ("an SGBD file changes only with an agent or EDIABAS reinstall", true of the
VM, not of a folder on the Mac). On 794d2e8 the same lines are `preflight.ts:471-477`, `server.ts:380`
(`nativeHealthStamp`), `docs/safety.md:300`.

**What the engine reports today.** Nothing that identifies the file's bytes. `describeFile` answers
`file` (the name it opened, `ediabasd/src/describe.zig:212`, `:241`, `:284`; `docs/api.md:608`), and
for one job `descriptionHash` (a hash of the job's description, for approvals, `docs/api.md:586`),
not of the file or the code. The engine hashes a `.grp` internally for its variant cache
(`ediabasd/src/variants.zig:15`), and never reports it. `health` reports `ecuPath`
(`nativeClient.ts:37`).

**Options and the choice.**
1. *The Mac hashes the file* (chosen). The Mac knows the folder (`health.ecuPath`) and, from each
   `describeFile` answer, the file the engine read. It hashes `<ecuPath>/<file>` when it keeps a
   verdict and again on every later use. No engine change, no protocol change, nothing for the .NET
   engine or the golden files. Cost per cached check: one open and one SHA-256 of one SGBD file on the
   Mac, about 1 to 5 ms for files of up to a few MB (the largest, `N62_TUE`, holds about 1.3 MB of code,
   `docs/api.md:617`); no engine round trip. A sweep of 30 modules adds well under a second.
2. *The engine reports a hash in `describeFile`.* Exact (the bytes it parsed), but an engine and
   protocol change in both engines and their golden files, outside this part's scope, and a cached
   check would still need a `describeFile` round trip to learn the current hash, which is what the
   cache saves.
3. *Re-read the job's code on every check and key by its hash.* Correct, but every check becomes a
   `describeFile` round trip: the cache would no longer save anything.
4. *size and mtime.* Cheaper than a hash, but a copy that keeps times (`cp -p`, `rsync -t`) of a
   same-size file would not be seen.

The Mac reads the file with `O_NOFOLLOW|O_NONBLOCK`, as the engine's own reader does
(`ecu_folder.zig`, per the sweep's 07 notes), so a link or a FIFO is never hashed (no verdict kept).
Known window: a file replaced between the engine's read and the Mac's hash (milliseconds) keeps the
older code's verdict under the newer file's hash until the file changes again. The gate still judges
every frame; the cost is a latch the pre-flight could have avoided, as the report weighs the finding.

**Groups.** The Mac asks `describeFile` for the group name, gets `sgbd_unreadable`/`group_file`
(`NO_CODE_ERRORS`, `preflight.ts:432`), and judges the code of the **stored variant's** `.prg`
(`preflight.ts:229-232`), caching under the group's `ECU:JOB`. So the variant's `.prg` (the `file`
of that answer) is what is hashed, and the entry records `via` (the variant read). An entry with
`via` stands only while `snapshots.newestVariant(group)` is still that variant, so a car that now
answers as another variant is judged again (the reviewer's "related, same root"). The `.grp`'s bytes
never reach the Mac's verdict and are not hashed; a changed `.grp` matters to the engine's
`variant_changed` guard, not here. `via` applies on the VM too (same code, same bug); old VM entries
without `via` stand as before.

**Files:**
- Create: `mac-mcp/src/sgbdFile.ts`, `mac-mcp/test/sgbdFile.test.ts`
- Modify: `mac-mcp/src/preflight.ts`, `mac-mcp/test/preflight.test.ts`, `mac-mcp/src/server.ts`
- Docs: `docs/safety.md`, `docs/tools.md`, `docs/api.md`

- [ ] **Step 1: Write the failing tests**

Create `mac-mcp/test/sgbdFile.test.ts`:

```ts
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sgbdFileSha256 } from "../src/sgbdFile.js";

describe("sgbdFileSha256", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sgbd-file-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("hashes a plain file in the folder", () => {
    writeFileSync(join(dir, "CAS.prg"), "abc");
    expect(sgbdFileSha256(dir, "CAS.prg")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("is null for a link, a folder, a missing file, a name with a path, or a folder that is not absolute", () => {
    writeFileSync(join(dir, "CAS.prg"), "abc");
    symlinkSync(join(dir, "CAS.prg"), join(dir, "LINK.prg"));
    mkdirSync(join(dir, "DIR.prg"));
    expect(sgbdFileSha256(dir, "LINK.prg")).toBeNull();
    expect(sgbdFileSha256(dir, "DIR.prg")).toBeNull();
    expect(sgbdFileSha256(dir, "NONE.prg")).toBeNull();
    expect(sgbdFileSha256(dir, "../CAS.prg")).toBeNull();
    expect(sgbdFileSha256(dir, "")).toBeNull();
    expect(sgbdFileSha256("relative/Ecu", "CAS.prg")).toBeNull();
  });
});
```

`mac-mcp/test/preflight.test.ts`:
- Line 1 becomes `import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";`
- Line 5 becomes exactly plan 7's line:
  `import { Preflight, judgeCode, nativeHealthStamp, preflightStamp, wouldLatchError, type PreflightVerdict } from "../src/preflight.js";`
- After line 6 (`import { TelegramRule } …`) add, as separate lines so the merge with plan 7's line 5
  stays clean:

```ts
import type { DescribeFileJob } from "../src/agentClient.js";
import { createPreflight } from "../src/preflight.js";
```

Inside `describe("Preflight")`, after the test "cache survives a new Preflight with the same stamp
and is dropped on a new stamp" (ends line 227), insert:

```ts
  describe("a verdict's SGBD file (native) and a group's variant", () => {
    // What the Mac would hash for each file the engine names (a stand-in for sgbdFile.ts).
    let hashes: Record<string, string>;
    let jobCode: Record<string, number[]>;
    const describeFile = async (ecu: string, job: string) => {
      calls.push(`${ecu}:${job}`);
      const c = jobCode[`${ecu}:${job}`.toUpperCase()];
      return c === undefined ? null : { code: Buffer.from(c).toString("base64"), variant: ecu.toUpperCase(), results, file: `${ecu.toUpperCase()}.prg` };
    };
    const native = (over: Partial<ConstructorParameters<typeof Preflight>[0]> = {}) =>
      make({ describe: describeFile, fingerprint: (file) => hashes[file] ?? null, ...over });
    const saved = (key: string) => (JSON.parse(readFileSync(cachePath, "utf8")) as { entries: Record<string, unknown> }).entries[key];
    beforeEach(() => {
      hashes = { "CAS.prg": "aaa" };
      jobCode = { "CAS:STATUS_X": [...send(READ_IDENT), ...filler] };
    });

    it("a verdict is used while its file hashes the same, and judged again once it does not", async () => {
      expect((await native().check("CAS", "STATUS_X")).verdict).toBe("clear");
      expect(saved("CAS:STATUS_X")).toMatchObject({ verdict: "clear", file: "CAS.prg", sha256: "aaa" });
      const p = native();
      expect(await p.check("CAS", "STATUS_X")).toEqual({ verdict: "clear", detail: expect.any(String), variant: "CAS", results });
      expect(calls).toEqual(["CAS:STATUS_X"]);
      // A newer CAS.prg whose STATUS_X sends $30 01 01.
      hashes["CAS.prg"] = "bbb";
      jobCode["CAS:STATUS_X"] = [...send(CAS_DIAGNOSE), ...filler];
      expect(p.peek("CAS", "STATUS_X")).toBeUndefined();
      expect((await p.check("CAS", "STATUS_X")).verdict).toBe("would_latch");
      expect(calls).toEqual(["CAS:STATUS_X", "CAS:STATUS_X"]);
      expect(saved("CAS:STATUS_X")).toMatchObject({ verdict: "would_latch", sha256: "bbb" });
    });

    it("a verdict whose file the Mac cannot hash is returned and not kept", async () => {
      hashes = {};
      const p = native();
      expect((await p.check("CAS", "STATUS_X")).verdict).toBe("clear");
      expect((await p.check("CAS", "STATUS_X")).verdict).toBe("clear");
      expect(calls).toEqual(["CAS:STATUS_X", "CAS:STATUS_X"]);
      expect(() => readFileSync(cachePath, "utf8")).toThrow();
      expect(logs.join("\n")).toMatch(/CAS\.prg could not be read on this Mac/);
    });

    it("a group's verdict is keyed by its variant's file and by the variant", async () => {
      let stored = "CAS";
      const p = native({ storedVariant: (ecu) => (ecu.toUpperCase() === "D_CAS" ? stored : null) });
      expect((await p.check("D_CAS", "STATUS_X")).verdict).toBe("clear");
      expect(saved("D_CAS:STATUS_X")).toMatchObject({ variant: "CAS", file: "CAS.prg", sha256: "aaa", via: "CAS" });
      await p.check("D_CAS", "STATUS_X");
      expect(calls).toEqual(["D_CAS:STATUS_X", "CAS:STATUS_X"]);
      // The car now answers as CAS2, whose STATUS_X sends $30 01 01.
      stored = "CAS2";
      hashes["CAS2.prg"] = "ccc";
      jobCode["CAS2:STATUS_X"] = [...send(CAS_DIAGNOSE), ...filler];
      expect((await p.check("D_CAS", "STATUS_X")).verdict).toBe("would_latch");
      expect(calls.slice(2)).toEqual(["D_CAS:STATUS_X", "CAS2:STATUS_X"]);
    });

    it("without a fingerprint (the VM) a verdict carries no file and stands as before", async () => {
      const p = make({ describe: describeFile });
      await p.check("CAS", "STATUS_X");
      expect(saved("CAS:STATUS_X")).not.toHaveProperty("sha256");
      hashes["CAS.prg"] = "bbb";
      await p.check("CAS", "STATUS_X");
      expect(calls).toEqual(["CAS:STATUS_X"]);
    });
  });
```

Before `describe("wouldLatchError")` (line 295), insert:

```ts
describe("the native stamp and createPreflight on native", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "preflight-native-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("the stamp names the engine, its version, the telegram hash and the Ecu folder; the VM's is as before", () => {
    const h = { engine: "ediabasd-zig", version: "0.15.0", ecuPath: "/Users/test/Ecu" };
    expect(preflightStamp(nativeHealthStamp(h, "ab".repeat(32)))).toBe(`agent ediabasd-zig 0.15.0; telegrams ${"ab".repeat(32)}; folder /Users/test/Ecu`);
    expect(preflightStamp(nativeHealthStamp({ ...h, ecuPath: "/Users/test/Ecu2" }, "ab".repeat(32)))).not.toBe(preflightStamp(nativeHealthStamp(h, "ab".repeat(32))));
    expect(preflightStamp({ version: "0.14.0", telegramsSha256: "AB" })).toBe("agent 0.14.0; telegrams ab");
  });

  it("reads the file the engine named in the engine's folder, and asks again once it changes", async () => {
    const ecu = join(dir, "Ecu");
    mkdirSync(ecu);
    writeFileSync(join(ecu, "CAS.prg"), "first");
    let reads = 0;
    const client = {
      describeFileJob: async (q: { ecu: string; job: string }) => {
        reads++;
        return { ecu: q.ecu, job: q.job, variant: q.ecu, file: "CAS.prg", source: "file", results: [], code: Buffer.from([...send(READ_IDENT), ...filler]).toString("base64") } as unknown as DescribeFileJob;
      },
    };
    const health = nativeHealthStamp({ engine: "ediabasd-zig", version: "0.15.0", ecuPath: ecu }, "ab".repeat(32));
    const { preflight: p } = createPreflight({ client, snapshots: undefined, rule, dataDir: dir, health, log: () => {} });
    await p.check("CAS", "STATUS_X");
    await p.check("CAS", "STATUS_X");
    expect(reads).toBe(1);
    writeFileSync(join(ecu, "CAS.prg"), "second");
    await p.check("CAS", "STATUS_X");
    expect(reads).toBe(2);
  });
});
```

- [ ] **Step 2: Run them and see them fail**

```sh
$G npm --prefix mac-mcp test -- test/sgbdFile.test.ts test/preflight.test.ts
```

Expected: `sgbdFile.test.ts` fails to import (no module); in `preflight.test.ts` the import of
`nativeHealthStamp` fails (not on main), so the file fails to load. With stubs in place, the new
tests fail on the missing `file`/`sha256`/`via`, on calls counted once where twice is expected, and
on the stamp without `; folder`.

- [ ] **Step 3: Implement**

Create `mac-mcp/src/sgbdFile.ts`:

```ts
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";

/** The largest SGBD file the engine reads (sgbd.max_file_bytes in ediabasd/src/sgbd.zig). */
export const SGBD_MAX_BYTES = 32 * 1024 * 1024;

/**
 * The SHA-256 (lower-case hex) of the SGBD file `file` in the engine's Ecu folder `folder`, as this
 * Mac reads it now; null when it cannot be read as a plain file there. `file` is the name the
 * engine reported (describeFile's `file`), so anything but a plain name is refused. The open
 * follows no link and does not wait on a FIFO, as the engine's own reader (ecu_folder.zig).
 */
export function sgbdFileSha256(folder: string, file: string): string | null {
  if (!isAbsolute(folder) || file === "" || file === "." || file === ".." || basename(file) !== file) return null;
  let fd: number | undefined;
  try {
    fd = openSync(join(folder, file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > SGBD_MAX_BYTES) return null;
    return createHash("sha256").update(readFileSync(fd)).digest("hex");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
```

`mac-mcp/src/preflight.ts`:

Imports (after line 13): `import { sgbdFileSha256 } from "./sgbdFile.js";`

`DescribedJob` (lines 31-36), add:

```ts
  /** The SGBD file the job was read from, as describe-file names it (`NVE_65.prg`); absent from a stub. */
  file?: string | undefined;
```

`PreflightDeps` (lines 38-49), add after `stamp`:

```ts
  /**
   * Native: the SHA-256 of an SGBD file in the engine's Ecu folder, or null when this Mac cannot
   * read it (sgbdFile.ts). A verdict is kept only with its file's hash, and stands only while the
   * file still has it. Absent on the VM, whose files the Mac cannot see.
   */
  fingerprint?: ((file: string) => string | null) | undefined;
```

After `isVerdict` (line 186), add, and make `isVerdict` also require
`optString(o.file) && optString(o.sha256) && optString(o.via)`:

```ts
const optString = (x: unknown) => x === undefined || typeof x === "string";

/**
 * A verdict as cached: on native with the file it was judged from and that file's SHA-256, and,
 * for a name read through its stored variant (a group), that variant (`via`).
 */
interface CacheEntry extends PreflightVerdict {
  file?: string | undefined;
  sha256?: string | undefined;
  via?: string | undefined;
}

const verdictOf = (e: CacheEntry): PreflightVerdict => ({ verdict: e.verdict, detail: e.detail, variant: e.variant, results: e.results });
```

In `class Preflight`, `entries` becomes `new Map<string, CacheEntry>()`. `check` (lines 211-250)
becomes:

```ts
  /** The verdict on one job, reading its code from the agent when it is not cached. Never throws. */
  async check(ecu: string, job: string): Promise<PreflightVerdict> {
    const key = keyOf(ecu, job);
    const cached = this.current(key, ecu);
    if (cached) return cached;
    const stored = this.storedVariant(ecu);
    const miss = this.misses.get(key);
    if (miss && miss.variant === stored) return miss.verdict;
    // Warmed by another process since this one loaded the file.
    this.adopt(this.readFile(false));
    const warmed = this.current(key, ecu);
    if (warmed) return warmed;

    let threw = false;
    const read = async (name: string): Promise<DescribedJob | null> => {
      const r = await this.describe(name, job);
      if (r === "threw") threw = true;
      return r === "threw" ? null : r;
    };
    let described = await read(ecu);
    let via: string | undefined;
    if ((described === null || described.code === null) && stored !== null && stored.toUpperCase() !== ecu.toUpperCase()) {
      described = await read(stored);
      via = stored;
    }
    if (described === null || described.code === null) {
      const verdict: PreflightVerdict = {
        verdict: "not_checked",
        detail: "the job's code could not be read from its SGBD file, and no stored read names its variant",
        variant: "",
        results: [],
      };
      // A failed call (agent unreachable for a moment) is asked again next time; an answer without code is remembered.
      if (!threw) this.misses.set(key, { variant: stored, verdict });
      return verdict;
    }
    const judged = judgeCode(this.deps.rule, Buffer.from(described.code, "base64"));
    const verdict: PreflightVerdict = { ...judged, variant: described.variant, results: described.results };
    const entry: CacheEntry = via === undefined ? { ...verdict } : { ...verdict, via };
    if (this.deps.fingerprint) {
      // Native: kept only with the hash of the file it was judged from (a group's: its variant's .prg).
      const sha256 = described.file === undefined ? null : this.deps.fingerprint(described.file);
      if (sha256 === null) {
        this.deps.log(`pre-flight: ${cleanText(described.file ?? "the SGBD file", 80)} could not be read on this Mac; the verdict on ${cleanText(ecu, 80)} ${cleanText(job, 80)} is not kept.`);
        return verdict;
      }
      entry.file = described.file;
      entry.sha256 = sha256;
    }
    this.entries.set(key, entry);
    this.misses.delete(key);
    this.save();
    return verdict;
  }

  /**
   * The cached verdict for `key` while it still stands, else undefined (and it is forgotten): an
   * entry read through a stored variant (`via`) while that is still the name's stored variant; on
   * native, while its file still hashes the same.
   */
  private current(key: string, ecu: string): PreflightVerdict | undefined {
    const e = this.entries.get(key);
    if (!e) return undefined;
    const variantStands = e.via === undefined || this.storedVariant(ecu)?.toUpperCase() === e.via.toUpperCase();
    const fp = this.deps.fingerprint;
    const fileStands = !fp || (e.file !== undefined && e.sha256 !== undefined && fp(e.file) === e.sha256);
    if (variantStands && fileStands) return verdictOf(e);
    this.entries.delete(key);
    return undefined;
  }
```

`peek` (lines 253-259) becomes:

```ts
  peek(ecu: string, job: string): PreflightVerdict | undefined {
    const key = keyOf(ecu, job);
    const cached = this.current(key, ecu);
    if (cached) return cached;
    const miss = this.misses.get(key);
    return miss && miss.variant === this.storedVariant(ecu) ? miss.verdict : undefined;
  }
```

`adopt` takes `Map<string, CacheEntry>`; `readFile` returns `Map<string, CacheEntry>`, and its line
322 becomes:

```ts
      if (isVerdict(v)) {
        const o = v as CacheEntry;
        found.set(k.toUpperCase(), {
          verdict: o.verdict,
          detail: o.detail,
          variant: o.variant,
          results: o.results.map((r) => ({ name: r.name, comment: r.comment })),
          ...(o.file === undefined ? {} : { file: o.file }),
          ...(o.sha256 === undefined ? {} : { sha256: o.sha256 }),
          ...(o.via === undefined ? {} : { via: o.via }),
        });
      }
```

Before `createPreflight`'s comment (line 434), add:

```ts
/**
 * What the pre-flight cache is stamped with: the agent's version (on native the engine's name and
 * version) and the Mac's telegrams.json hash; on native also the engine's Ecu folder,
 * `sgbdFolder`, whose files the Mac then hashes for each verdict. Never the VM's ecuPath: the Mac
 * cannot read the VM's files.
 */
export type StampHealth = { version?: string | undefined; telegramsSha256?: string | null | undefined; sgbdFolder?: string | undefined };
```

`createPreflight`: its doc says "… under the stamp of the agent version and telegrams.json hash from
/health (on native also the Ecu folder; each verdict then keeps its SGBD file's hash)"; the `health`
parameter's type becomes `StampHealth | null`; after `const stamp = preflightStamp(o.health);` add
`const folder = o.health?.sgbdFolder;`; the `describe` return becomes
`return { code: d.code ?? null, variant: d.variant ?? d.ecu, results: d.results.map((r) => ({ name: r.name, comment: r.comment ?? "" })), file: d.file };`;
and after `log: o.log,` in the `new Preflight({…})` add
`...(folder === undefined ? {} : { fingerprint: (file: string) => sgbdFileSha256(folder, file) }),`.

Replace lines 466-469 (the blank line and `preflightStamp`) with:

```ts

/**
 * The stamp's input on the native backend: the engine's name and version (so the .NET reference
 * engine and the Zig build keep separate caches), the telegram rule this Mac holds, and the
 * engine's Ecu folder, whose SGBD files the Mac hashes for each verdict.
 */
export function nativeHealthStamp(h: { engine: string; version: string; ecuPath?: string | undefined }, telegramsSha256: string | null): StampHealth {
  return { version: `${h.engine} ${h.version}`, telegramsSha256, ...(h.ecuPath === undefined ? {} : { sgbdFolder: h.ecuPath }) };
}

export function preflightStamp(h: StampHealth | null): string {
  const folder = h?.sgbdFolder === undefined ? "" : `; folder ${h.sgbdFolder}`;
  return `agent ${h?.version ?? "unknown"}; telegrams ${h?.telegramsSha256?.toLowerCase() ?? "unknown"}${folder}`;
}
```

`mac-mcp/src/server.ts`:
- The import from `./preflight.js` (line 39 on main) becomes exactly plan 7's:
  `import { Preflight, createPreflight, nativeHealthStamp, preflightStamp, preflightDecision, preflightOrThrow, safeCheck, type PreflightConfig } from "./preflight.js";`
  and add `type StampHealth` to it only if the next line needs the name (it does; if the implementer
  prefers, write the type inline instead and keep the import identical to plan 7's).
- Line 338: `let lastHealth: StampHealth | null = null;`
- Line 393: `lastHealth = nativeHealthStamp(h, macTelegrams);` (the comment at 392 stays). The VM branch's
  `lastHealth = h;` (line 418) stays: the VM's `ecuPath` is not `sgbdFolder`, so the VM gets no
  fingerprint.

- [ ] **Step 4: Run the two files again.** Same command as step 2. Expected: all pass.

- [ ] **Step 5: Docs**

`docs/safety.md` lines 306-309 (from "- **Cache.**" to "an SGBD file changes only with an agent or
EDIABAS reinstall.") become:

```md
- **Cache.** Verdicts are kept in memory and in `<dataDir>/preflight-cache.json`, keyed `ECU:JOB`
  (verdict, detail, variant and the job's result descriptions, which the value meanings use). The
  whole file is dropped when its stamp changes: the agent's version (on native the engine's name and
  version) and the `telegrams.json` hash, and on native the engine's Ecu folder (`ecuPath`). On the
  VM the Mac cannot see the SGBD files, so a file changed in the VM's Ecu folder without a new agent
  version keeps its old verdict; the agent's telegram gate still judges what is sent. On native the
  Ecu folder is an ordinary folder on the Mac that the owner can change at any time, so each verdict
  also keeps the name of the file the engine read for it and that file's SHA-256, as the Mac reads it
  (`mac-mcp/src/sgbdFile.ts`); a verdict whose file now hashes differently, or cannot be read, is
  judged again, and one whose file the Mac cannot read is not kept. A group name's verdict is judged
  from its variant's `.prg` (the newest stored read's variant): that file's hash keys it, and so does
  the variant, so it is judged again when the car answers as another variant; the `.grp` itself
  does not enter the verdict. A file replaced in the moment between the engine's read and the Mac's
  hash keeps the older verdict until it changes again; the frame gate still judges every telegram.
  A cached check on native costs one read and hash of one SGBD file on the Mac.
```

(the rest of the bullet, from "A running server reads the file again …", is unchanged).

`docs/tools.md` line 115-116: "dropped when the agent version or `telegrams.json` hash changes"
becomes "dropped when the agent (or engine) version, the `telegrams.json` hash or, on native, the
engine's Ecu folder changes; on native a verdict is also judged again when its SGBD file's content
changes ([safety.md](safety.md#the-pre-flight-telegram-check-mac-0140))".

`docs/api.md` line 620: "so each `ECU:JOB` is read once per agent version." becomes "so each
`ECU:JOB` is read once per agent version (on native, again whenever the SGBD file it was read from
changes; [safety.md](safety.md#the-pre-flight-telegram-check-mac-0140))."

- [ ] **Step 6: All suites.** Expected: all green. If a test in `nativeTools.test.ts` counted
describe reads after a judged verdict on native, it now sees one per check (the test health's
`ecuPath` is not a real folder, so no verdict is kept); none on main does (checked: the only native
test with code, "a job whose code sends $31 is job_would_latch on native too", judges once). Adjust
such a test by giving it a real temp `ecuPath` with the file, and record it as a deviation.

- [ ] **Step 7: Commit**

```sh
git add mac-mcp/src/sgbdFile.ts mac-mcp/test/sgbdFile.test.ts mac-mcp/src/preflight.ts mac-mcp/test/preflight.test.ts mac-mcp/src/server.ts docs/safety.md docs/tools.md docs/api.md
```

Subject: `Mac: on native a pre-flight verdict lasts only while the SGBD file it was judged from hashes the same, and a group's while its variant does`

**Plan 7 merge note.** Two conflicts, both resolved by taking this task's side:
- `preflight.ts`, between `createPreflight` and `preflightStamp`: 794d2e8 adds its own
  `nativeHealthStamp(h: { engine; version }, telegramsSha256)` returning `{ version, telegramsSha256 }`
  at the same place. After the merge there is one `nativeHealthStamp`, this task's (it takes an
  optional `ecuPath` and returns `StampHealth`), and this task's `preflightStamp`. Plan 7's test
  ("the native stamp is the engine's name and version", `preflight.test.ts` at its end) passes
  unchanged against it: without `ecuPath` the stamp has no `; folder`.
- `server.ts` near main 384-409: plan 7 removes the describe-engine block around the same lines; its
  line `lastHealth = nativeHealthStamp(h, macTelegrams);` is identical to this task's. Keep it.
- Clean: `preflight.test.ts` line 5 is made identical to plan 7's; the new tests sit before
  `describe("wouldLatchError")`, away from plan 7's addition at the file's end.
- After the merge, plan 7's `dev/preflight-check.ts` `openBackend` (native) passes
  `nativeHealthStamp(h, fileSha256())` with the whole `health` answer, which carries `ecuPath`: its
  warm then writes under the server's stamp and keeps file hashes, as wanted. Its return type
  `health: { version?; telegramsSha256? }` should be widened to `StampHealth` (types only; at run time
  the field is already passed through).

---

