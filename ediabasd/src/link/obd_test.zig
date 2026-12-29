//! The tests of link/obd.zig, the link over a session (L2 to L5, the sent log), split out of it
//! (m3-results section 37, task 5 Minor 6). They reach Obd's private methods through
//! `obd.for_tests`, which a non-test build does not have.

const std = @import("std");
const clock = @import("../interp/clock.zig");
const errors = @import("../interp/errors.zig");
const params = @import("params.zig");
const obd = @import("obd.zig");
const link_cases = @import("../testing/link_cases.zig");
const replay = @import("../testing/replay.zig");

const testing = std.testing;

const Obd = obd.Obd;
const Reason = obd.Reason;
const RefusalInfo = obd.RefusalInfo;
const SentStatus = obd.SentStatus;
const SetResult = obd.SetResult;
const Done = obd.Done;
const Transmit = obd.Transmit;
const Dsr = obd.Dsr;
const StateBytes = obd.StateBytes;
const trans_buffer_size = obd.trans_buffer_size;
const max_comm_parameters = obd.max_comm_parameters;
const latches = obd.latches;
const reasonName = obd.reasonName;
const telLengthBmwFast = obd.telLengthBmwFast;
const checksumSum = obd.checksumSum;
const telLengthKwp2000S = obd.telLengthKwp2000S;
const checksumXor = obd.checksumXor;

const fast_block = [_]u32{ 0x010F, 115200, 1200, 20, 10, 2, 5000 };
const fast_setter =
    \\[{"op": "concept", "params": [271, 115200, 1200, 20, 10, 2, 5000]},
    \\ {"op": "line", "baud": 115200, "bits": 8, "parity": "none"},
    \\ {"op": "dtr", "on": true}, {"op": "rts", "on": false}, {"op": "interbyte", "ms": 0}
;

/// A test's Obd over a replay of `events` (a JSON array), connected.
const Bench = struct {
    arena: std.heap.ArenaAllocator,
    tmp: testing.TmpDir,
    rig: *link_cases.Rig,

    fn init(b: *Bench, events: []const u8, strict: bool) !void {
        b.arena = .init(testing.allocator);
        errdefer b.arena.deinit();
        b.tmp = testing.tmpDir(.{});
        errdefer b.tmp.cleanup();
        const a = b.arena.allocator();
        b.rig = try link_cases.Rig.create(testing.allocator, a, testing.io, b.tmp.dir, "r.jsonl", try link_cases.parseEvents(a, events), strict);
        errdefer b.rig.deinit();
        try testing.expect(b.rig.obd.connect());
    }

    fn deinit(b: *Bench) void {
        b.rig.deinit();
        b.tmp.cleanup();
        b.arena.deinit();
    }

    /// The strict replay used every event and met no mismatch.
    fn expectAllUsed(b: *Bench) !void {
        try testing.expectEqual(null, b.rig.replay.mismatch());
        try testing.expectEqual(0, b.rig.replay.remaining());
    }
};

test "reasonName spells every reason as KlineReason does, by number" {
    // reference/engine/EdiabasLib.Native/KlineNative.cs:11-25.
    const names = [_][]const u8{ "Ok", "NoDevice", "Locked", "NotFtdi", "Permission", "GateRefused", "Io", "Timeout", "Cancelled", "ReplayMismatch", "Unsupported", "NotRecorded" };
    try testing.expectEqual(names.len, std.enums.values(Reason).len);
    for (names, 0..) |n, i| try testing.expectEqualStrings(n, reasonName(@enumFromInt(i)));
}

test "setCommParameter: a line the session refuses is IFH-0041" {
    // The line refused (Obd:871, :883): no DTR, RTS or inter-byte call follows.
    {
        var b: Bench = undefined;
        try b.init(
            \\[{"op": "concept", "params": [271, 115200, 1200, 20, 10, 2, 5000]},
            \\ {"op": "line", "baud": 9600, "bits": 8, "parity": "none"}, {"op": "dtr", "on": true}]
        , true);
        defer b.deinit();
        try testing.expectEqual(SetResult{ .raise = errors.ifh_0041 }, try b.rig.obd.setCommParameter(&fast_block));
        try testing.expect(b.rig.replay.mismatch() != null);
        try testing.expectEqual(Reason.replay_mismatch, b.rig.obd.lastReason());
        // The line event is still the next one: nothing after it was asked.
        try testing.expectEqual(2, b.rig.replay.remaining());
        // Upstream's Par* fields were set before the line call (Obd:813-819) and stay.
        try testing.expectEqual(params.parse(&fast_block).params.par(), b.rig.obd.par());
    }
    // DTR refused (Obd:886), then RTS (Obd:892), then the inter-byte time (Obd:900).
    const tails = [_][]const u8{
        \\ {"op": "dtr", "on": false}]
        ,
        \\ {"op": "dtr", "on": true}, {"op": "rts", "on": true}]
        ,
        \\ {"op": "dtr", "on": true}, {"op": "rts", "on": false}, {"op": "interbyte", "ms": 1}]
        ,
    };
    for (tails) |tail| {
        const events = try std.mem.concat(testing.allocator, u8, &.{
            \\[{"op": "concept", "params": [271, 115200, 1200, 20, 10, 2, 5000]},
            \\ {"op": "line", "baud": 115200, "bits": 8, "parity": "none"},
            ,
            tail,
        });
        defer testing.allocator.free(events);
        var b: Bench = undefined;
        try b.init(events, true);
        defer b.deinit();
        try testing.expectEqual(SetResult{ .raise = errors.ifh_0041 }, try b.rig.obd.setCommParameter(&fast_block));
        try testing.expectEqual(Reason.replay_mismatch, b.rig.obd.lastReason());
        try testing.expectEqual(1, b.rig.replay.remaining());
    }
}

test "setCommParameter: the binding refuses a baud of 0 or below, and data bits outside 5 to 8, with no call and no reason kept" {
    // KlineTransport.SetConfig (KlineTransport.cs:297): a config error before libkline is called,
    // so the setter's IFH-0041 comes with lastReason Ok (concept-cases.json "0x010F, baud 0").
    for ([_]u32{ 0, 0x80000000, 0xFFFFFFFF }) |baud| {
        const events = try std.fmt.allocPrint(testing.allocator,
            \\[{{"op": "concept", "params": [271, {d}, 1200, 20, 10, 2, 5000]}}]
        , .{baud});
        defer testing.allocator.free(events);
        var b: Bench = undefined;
        try b.init(events, true);
        defer b.deinit();
        var block = fast_block;
        block[1] = baud;
        try testing.expectEqual(SetResult{ .raise = errors.ifh_0041 }, try b.rig.obd.setCommParameter(&block));
        try b.expectAllUsed();
        try testing.expectEqual(Reason.ok, b.rig.obd.lastReason());
        // The BMW-FAST branch set its Par* fields before the line call.
        try testing.expectEqual(@as(?params.Concept, .bmw_fast), b.rig.obd.par().transmit);
    }
    // Data bits: always 8 from the setter (Obd:476); the binding's guard, held all the same.
    var b: Bench = undefined;
    try b.init("[]", true);
    defer b.deinit();
    for ([_]i32{ 4, 9, -1, std.math.minInt(i32) }) |bits| try testing.expect(!obd.for_tests.setConfig(&b.rig.obd, 115200, bits, .none));
    try b.expectAllUsed();
    try testing.expectEqual(Reason.ok, b.rig.obd.lastReason());
}

test "setCommParameter: raise and failed hold upstream's state after its reset and make no line call" {
    // Ruling P4-R8: the reset (Obd:417-457) runs before every check.
    var b: Bench = undefined;
    try b.init(fast_setter ++
        \\, {"op": "concept", "params": [269, 9600, 1200, 20, 10, 5, 2]},
        \\ {"op": "concept", "params": [271]},
        \\ {"op": "concept", "params": [272, 0]}]
    , true);
    defer b.deinit();
    const o = &b.rig.obd;
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&fast_block));
    // The 7-value KWP2000* block throws at Obd:795: the Par* fields set before the throw stay.
    const seven = [_]u32{ 0x010D, 9600, 1200, 20, 10, 5, 2 };
    const r = try o.setCommParameter(&seven);
    try testing.expect(r == .failed);
    const f = r.failed;
    try testing.expectEqualStrings("Index was outside the bounds of the array.", f.exception);
    try testing.expectEqual(params.parse(&seven).failed.left, o.par());
    try testing.expectEqual(@as(?params.Concept, .kwp2000_star), o.par().transmit);
    // Too short: IFH-0041 and the reset.
    try testing.expectEqual(SetResult{ .raise = errors.ifh_0041 }, try o.setCommParameter(&.{0x010F}));
    try testing.expectEqual(params.cleared, o.par());
    // D-CAN: declared (the gate accepts it), IFH-0014 (decision J), no line call, no latch.
    try testing.expectEqual(SetResult{ .raise = errors.ifh_0014 }, try o.setCommParameter(&.{ 0x0110, 0 }));
    try testing.expect(!o.isLatched());
    try b.expectAllUsed();
    try testing.expectEqual(Reason.ok, o.lastReason());
    try testing.expectEqualSlices(u32, &.{ 0x0110, 0 }, o.commParameter().?);
}

test "setCommParameter: a block of more than 1,024 elements is IFH-0041, nothing reset, declared or copied (ruling P4-R14, D40)" {
    // A BMW-FAST block padded to 1,024 elements passes as before (upstream reads at most index
    // 33 of any block and ignores the rest); one more element is refused before the reset and
    // before the concept is declared, and the link's state is the one the last setter left.
    const max = max_comm_parameters;
    try testing.expectEqual(1024, max);
    var big = [_]u32{0} ** (max + 1);
    @memcpy(big[0..fast_block.len], &fast_block);
    var events: std.ArrayList(u8) = .empty;
    defer events.deinit(testing.allocator);
    try events.appendSlice(testing.allocator, "[{\"op\": \"concept\", \"params\": [");
    for (big[0..max], 0..) |v, i| {
        if (i > 0) try events.appendSlice(testing.allocator, ", ");
        try events.print(testing.allocator, "{d}", .{v});
    }
    try events.appendSlice(testing.allocator,
        \\]},
        \\ {"op": "line", "baud": 115200, "bits": 8, "parity": "none"},
        \\ {"op": "dtr", "on": true}, {"op": "rts", "on": false}, {"op": "interbyte", "ms": 0},
    );
    // The next valid block after the refusal.
    try events.appendSlice(testing.allocator, fast_setter[1..]);
    try events.appendSlice(testing.allocator, "]");
    var b: Bench = undefined;
    try b.init(events.items, true);
    defer b.deinit();
    const o = &b.rig.obd;
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(big[0..max]));
    try testing.expectEqual(max, o.commParameter().?.len);
    const par_before = o.par();
    const remaining_before = b.rig.replay.remaining();
    o.last_response_ms = 1234;
    try testing.expectEqual(SetResult{ .raise = errors.ifh_0041 }, try o.setCommParameter(&big));
    // Nothing declared (the strict replay's next event is still the valid block's concept),
    // nothing reset, nothing copied.
    try testing.expectEqual(remaining_before, b.rig.replay.remaining());
    try testing.expectEqual(null, b.rig.replay.mismatch());
    try testing.expectEqual(par_before, o.par());
    try testing.expectEqual(1234, o.last_response_ms);
    try testing.expectEqual(max, o.commParameter().?.len);
    try testing.expectEqualSlices(u32, big[0..max], o.commParameter().?);
    try testing.expectEqual(Reason.ok, o.lastReason());
    try testing.expect(!o.isLatched());
    // The next valid block works.
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&fast_block));
    try testing.expectEqualSlices(u32, &fast_block, o.commParameter().?);
    try b.expectAllUsed();
}

test "setCommParameter keeps its own copy of the block" {
    // R-seamlife: the block an opcode hands over lives only during the call.
    var b: Bench = undefined;
    try b.init(fast_setter ++ "]", true);
    defer b.deinit();
    var block = fast_block;
    try testing.expectEqual(SetResult.ok, try b.rig.obd.setCommParameter(&block));
    block[0] = 0;
    try testing.expectEqualSlices(u32, &fast_block, b.rig.obd.commParameter().?);
}

test "setCommParameter given a tail of the block it stored parses that tail, as it declares it" {
    // The tail (from index 2) is a BMW-FAST block. The copy moves it to the buffer's start, so
    // the caller's (moved) slice, still at index 2, would read [1200, 20, 10, 2, 5000, …]:
    // concept 1200, IFH-0014.
    var b: Bench = undefined;
    try b.init(
        \\[{"op": "concept", "params": [271, 115200, 271, 115200, 1200, 20, 10, 2, 5000]},
        \\ {"op": "line", "baud": 115200, "bits": 8, "parity": "none"},
        \\ {"op": "dtr", "on": true}, {"op": "rts", "on": false}, {"op": "interbyte", "ms": 0},
        \\ {"op": "concept", "params": [271, 115200, 1200, 20, 10, 2, 5000]},
        \\ {"op": "line", "baud": 115200, "bits": 8, "parity": "none"},
        \\ {"op": "dtr", "on": true}, {"op": "rts", "on": false}, {"op": "interbyte", "ms": 0},
        \\ {"op": "concept", "params": [271, 115200, 1200, 20, 10, 2, 5000]},
        \\ {"op": "line", "baud": 115200, "bits": 8, "parity": "none"},
        \\ {"op": "dtr", "on": true}, {"op": "rts", "on": false}, {"op": "interbyte", "ms": 0}]
    , true);
    defer b.deinit();
    const o = &b.rig.obd;
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&([_]u32{ 0x010F, 115200 } ++ fast_block)));
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(o.commParameter().?[2..]));
    try testing.expectEqualSlices(u32, &fast_block, o.commParameter().?);
    try testing.expectEqual(params.parse(&fast_block).params.par(), o.par());
    // The whole stored block, given back: the same.
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(o.commParameter().?));
    try testing.expectEqualSlices(u32, &fast_block, o.commParameter().?);
    try b.expectAllUsed();
}

test "clearCommParameter declares the empty block and holds the reset; the latch is not cleared" {
    // KlineInterface's setter given null (KlineInterface.cs:27, KlineTransport.cs:160): libkline
    // clears the concept, never the latch (ruling P4-F14).
    var b: Bench = undefined;
    try b.init(fast_setter ++
        \\, {"op": "concept", "params": []}]
    , true);
    defer b.deinit();
    const o = &b.rig.obd;
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&fast_block));
    o.clearCommParameter();
    try testing.expectEqual(null, o.commParameter());
    try testing.expectEqual(params.cleared, o.par());
    try b.expectAllUsed();
    // A refused concept, then a clear: still latched.
    var l: Bench = undefined;
    try l.init("[]", false);
    defer l.deinit();
    try testing.expectEqual(SetResult{ .raise = errors.ifh_0041 }, try l.rig.obd.setCommParameter(&.{ 6, 9600, 0, 0, 0, 1200, 20, 10 }));
    l.rig.obd.clearCommParameter();
    try testing.expect(l.rig.obd.isLatched());
    try testing.expectEqual(Reason.gate_refused, l.rig.obd.lastReason());
}

test "connect declares a block set before it again, as KlineTransport does; with no session a cable call is Io" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const r = try link_cases.Rig.create(testing.allocator, a, testing.io, tmp.dir, "r.jsonl", try link_cases.parseEvents(a,
        \\[{"op": "concept", "params": [271, 115200, 1200, 20, 10, 2, 5000]}]
    ), true);
    defer r.deinit();
    // Not connected: nothing is declared (KlineTransport.cs:155), and the setter's line call
    // reaches libkline's null handle: Io (KlineTransport.cs:307), IFH-0041.
    try testing.expectEqual(SetResult{ .raise = errors.ifh_0041 }, try r.obd.setCommParameter(&fast_block));
    try testing.expectEqual(Reason.io, r.obd.lastReason());
    try testing.expectEqual(0, r.replay.opens());
    // At connect the block is declared (KlineTransport.cs:258).
    try testing.expect(r.obd.connect());
    try testing.expectEqual(null, r.replay.mismatch());
    try testing.expectEqual(0, r.replay.remaining());
    // A second connect keeps the session (KlineTransport.cs:243).
    try testing.expect(r.obd.connect());
    try testing.expectEqual(1, r.replay.opens());
    // The first failure is kept.
    try testing.expectEqual(Reason.io, r.obd.lastReason());
}

test "a concept with no transport here, set before a connect: a baud of 0 or below keeps no reason, as the binding's SetConfig" {
    // Final review A1, Minor 1. Not connected, nothing is declared (KlineTransport.cs:155), so
    // nothing latches; upstream's setter goes on to SetConfig, which refuses a baud <= 0 as a
    // config error before libkline is called, keeping no reason (KlineTransport.cs:297), and
    // calls libkline's null handle otherwise (Io). IFH-0041 either way (Obd:883).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    for ([_]u32{ 0, 0x80000000 }) |baud| {
        const r = try link_cases.Rig.create(testing.allocator, a, testing.io, tmp.dir, if (baud == 0) "r0.jsonl" else "r1.jsonl", &.{}, true);
        defer r.deinit();
        for ([_]u32{ 5, 6 }) |concept| {
            try testing.expectEqual(SetResult{ .raise = errors.ifh_0041 }, try r.obd.setCommParameter(&.{ concept, baud, 0, 0, 0, 1200, 20, 10 }));
        }
        try testing.expectEqual(SetResult{ .raise = errors.ifh_0041 }, try r.obd.setCommParameter(&([_]u32{ 0x010C, baud } ++ [_]u32{0} ** 31)));
        try testing.expectEqual(Reason.ok, r.obd.lastReason());
        try testing.expect(!r.obd.isLatched());
        try testing.expectEqual(0, r.replay.opens());
    }
    const r = try link_cases.Rig.create(testing.allocator, a, testing.io, tmp.dir, "r2.jsonl", &.{}, true);
    defer r.deinit();
    try testing.expectEqual(SetResult{ .raise = errors.ifh_0041 }, try r.obd.setCommParameter(&.{ 6, 9600, 0, 0, 0, 1200, 20, 10 }));
    try testing.expectEqual(Reason.io, r.obd.lastReason());
}

test "connect: a failed open keeps its reason; a refused declaration disconnects" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    // A recording that is not there: NoDevice (libkline's open of a missing file).
    var missing = replay.Replay.init(testing.allocator, testing.io, try std.fs.path.join(a, &.{ try tmp.dir.realPathFileAlloc(testing.io, ".", a), "none.jsonl" }), .{});
    defer missing.deinit();
    var fixed: clock.Fixed = .{ .gpa = a, .local = .{ .year = 2026, .month = 1, .day = 1, .hour = 0, .minute = 0, .second = 0, .ticks_ms = 0 } };
    var o = Obd.init(a, missing.opener(), fixed.clock());
    try testing.expect(!o.connect());
    try testing.expectEqual(Reason.no_device, o.lastReason());
    try testing.expect(!o.isOpen());
    // A refused block set before the connect: declared at connect, refused, disconnected.
    const r = try link_cases.Rig.create(testing.allocator, a, testing.io, tmp.dir, "r.jsonl", &.{}, false);
    defer r.deinit();
    try testing.expectEqual(SetResult{ .raise = errors.ifh_0041 }, try r.obd.setCommParameter(&.{ 6, 9600, 0, 0, 0, 1200, 20, 10 }));
    try testing.expect(!r.obd.connect());
    try testing.expect(!r.obd.isOpen());
    try testing.expectEqual(1, r.replay.opens());
    try testing.expectEqual(Reason.gate_refused, r.obd.lastReason());
    try testing.expectEqualStrings("ds2", @tagName(r.obd.refusal().?.reason));
}

test "a refusal outlives the session: after a disconnect a connect opens nothing, and nothing moves a line" {
    // Ruling P4-F3 (KlineTransport.cs:240-242): the latch and the refusal are the interface's.
    var b: Bench = undefined;
    try b.init("[]", false);
    defer b.deinit();
    const o = &b.rig.obd;
    try testing.expectEqual(SetResult{ .raise = errors.ifh_0041 }, try o.setCommParameter(&([_]u32{ 0x010C, 10400 } ++ [_]u32{0} ** 31)));
    const info = o.refusal().?;
    try testing.expectEqual(@as(?u32, 0x010C), info.concept);
    try testing.expect(o.disconnect());
    for (0..3) |_| try testing.expect(!o.connect());
    try testing.expectEqual(1, b.rig.replay.opens());
    try testing.expect(!o.isOpen());
    try testing.expectEqual(Reason.gate_refused, o.lastReason());
    try testing.expectEqual(info, o.refusal().?);
    // A BMW-FAST block now: no session is open, and the line is refused before any call.
    try testing.expectEqual(SetResult{ .raise = errors.ifh_0041 }, try o.setCommParameter(&fast_block));
    try testing.expectEqual(Done.failed, o.sendData(&.{0x00}, 0));
    try testing.expectEqual(info, o.refusal().?);
}

/// The ident request with its checksum: a frame the gate lets through under BMW-FAST.
const ident = [_]u8{ 0x82, 0x12, 0xF1, 0x1A, 0x80, 0x1F };

test "sendData sets the inter-byte time, purges, then sends" {
    var b: Bench = undefined;
    try b.init(fast_setter ++
        \\, {"op": "interbyte", "ms": 5}, {"op": "purge"}, {"op": "send", "hex": "8212F11A801F"},
        \\ {"op": "interbyte", "ms": 0}, {"op": "purge"}, {"op": "send", "hex": "8212F11A801F"}]
    , true);
    defer b.deinit();
    const o = &b.rig.obd;
    // The gate needs the concept declared before a send.
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&fast_block));
    try testing.expectEqual(Done.ok, o.sendData(&ident, 5));
    // A negative inter-byte time is 0 (`Math.Max(0, ms)`, KlineTransport.cs:222).
    try testing.expectEqual(Done.ok, o.sendData(&ident, -5));
    // Nothing to send: no call at all (Obd:3243).
    try testing.expectEqual(Done.ok, o.sendData(&.{}, 5));
    try b.expectAllUsed();
}

test "receiveData adds 20 ms to both timeouts" {
    var b: Bench = undefined;
    try b.init(
        \\[{"op": "recv", "hex": "AABB", "want": 2, "timeout_ms": 1220, "tel_end_ms": 30},
        \\ {"op": "recv", "hex": "01", "want": 1, "timeout_ms": 0, "tel_end_ms": 0},
        \\ {"op": "recv", "hex": "02", "want": 1, "timeout_ms": 0, "tel_end_ms": 2147483647},
        \\ {"op": "recv", "hex": "", "want": 1, "timeout_ms": 120, "tel_end_ms": 30, "reason": "timeout"}]
    , true);
    defer b.deinit();
    const o = &b.rig.obd;
    var two: [2]u8 = undefined;
    try testing.expectEqual(Done.ok, o.receiveData(&two, 1200, 10));
    try testing.expectEqualSlices(u8, &.{ 0xAA, 0xBB }, &two);
    var one: [1]u8 = undefined;
    // Negative after the 20 ms: 0 (`Math.Max(0, …)`, KlineTransport.cs:343).
    try testing.expectEqual(Done.ok, o.receiveData(&one, -100, -21));
    try testing.expectEqual(0x01, one[0]);
    // Quirk: int.MaxValue + 20 wraps negative in C# (unchecked), so the binding clamps it to 0;
    // int.MaxValue - 20 + 20 does not wrap.
    try testing.expectEqual(Done.ok, o.receiveData(&one, std.math.maxInt(i32), std.math.maxInt(i32) - 20));
    try testing.expectEqual(0x02, one[0]);
    // A receive that times out fails; nothing to receive is no call at all (Obd:3383).
    try testing.expectEqual(Done.failed, o.receiveData(&one, 100, 10));
    try testing.expectEqual(Done.ok, o.receiveData(&.{}, 100, 10));
    try b.expectAllUsed();
    // A timeout is never the first failure.
    try testing.expectEqual(Reason.ok, o.lastReason());
}

test "the first failure's reason is kept; a later timeout does not replace it" {
    // KlineTransport.cs:121, :187.
    var b: Bench = undefined;
    try b.init("[]", false);
    defer b.deinit();
    const o = &b.rig.obd;
    var one: [1]u8 = undefined;
    // An empty lenient replay times out: not kept.
    try testing.expectEqual(Done.failed, o.receiveData(&one, 0, 0));
    try testing.expectEqual(Reason.ok, o.lastReason());
    // With no session a call is Io (libkline's null handle): kept.
    try testing.expect(o.disconnect());
    try testing.expectEqual(Done.failed, o.sendData(&.{0x00}, 0));
    try testing.expectEqual(Reason.io, o.lastReason());
    try testing.expect(o.connect());
    try testing.expectEqual(Done.failed, o.receiveData(&one, 0, 0));
    try testing.expectEqual(Reason.io, o.lastReason());
    // ClearReason forgets it; a timeout still is not kept.
    o.clearReason();
    try testing.expectEqual(Done.failed, o.receiveData(&one, 0, 0));
    try testing.expectEqual(Reason.ok, o.lastReason());
    // A refusal is GateRefused from then on, whatever ClearReason does.
    try testing.expectEqual(SetResult{ .raise = errors.ifh_0041 }, try o.setCommParameter(&.{ 5, 9600, 0, 0, 0, 1200, 20, 10 }));
    try testing.expectEqual(Reason.gate_refused, o.lastReason());
    o.clearReason();
    try testing.expectEqual(Reason.gate_refused, o.lastReason());
}

test "a cancelled receive is canceled: not a failure, not the first failure" {
    // Ruling P4-F2. libkline's cancel (TransmitCancel, KlineTransport.cs:281) on the open session.
    {
        var b: Bench = undefined;
        try b.init("[]", false);
        defer b.deinit();
        const o = &b.rig.obd;
        var one: [1]u8 = undefined;
        try testing.expect(o.transmitCancel(true));
        try testing.expectEqual(Done.canceled, o.receiveData(&one, 1000, 10));
        try testing.expectEqual(Reason.ok, o.lastReason());
        try testing.expect(o.transmitCancel(false));
        try testing.expectEqual(Done.failed, o.receiveData(&one, 1000, 10));
    }
    // A receive a recording says was cancelled.
    var b: Bench = undefined;
    try b.init(
        \\[{"op": "recv", "hex": "", "want": 4, "timeout_ms": 1220, "tel_end_ms": 30, "reason": "cancelled"}]
    , true);
    defer b.deinit();
    var four: [4]u8 = undefined;
    try testing.expectEqual(Done.canceled, b.rig.obd.receiveData(&four, 1200, 10));
    try testing.expectEqual(Reason.ok, b.rig.obd.lastReason());
    try b.expectAllUsed();
}

/// Waits through clock.System's sleep, as a wait opcode does (a cancel request ends it and is
/// re-armed), then receives: the request must be seen before the cable call.
fn receiveAfterWait(o: *Obd) Done {
    o.clock.sleep(clock.max_wait_ms);
    var one: [1]u8 = undefined;
    return o.receiveData(&one, 0, 0);
}

test "a job's std.Io cancel request is seen before a cable call: canceled, nothing received" {
    // Ruling P4-F2: a libkline receive is not a cancelation point. Only the outcome is asserted
    // (ruling P4-R3); a lost request would wait 60 s and then fail the test.
    var b: Bench = undefined;
    try b.init(
        \\[{"op": "send", "hex": "8212F11A801F"}, {"op": "recv", "hex": "55"}]
    , false);
    defer b.deinit();
    var system: clock.System = .{ .io = testing.io };
    b.rig.obd.clock = system.clock();
    // The recording would answer a receive.
    try testing.expectEqual(SetResult.ok, try b.rig.obd.setCommParameter(&fast_block));
    try testing.expectEqual(Done.ok, b.rig.obd.sendData(&ident, 0));
    var f = try testing.io.concurrent(receiveAfterWait, .{&b.rig.obd});
    try testing.expectEqual(Done.canceled, f.cancel(testing.io));
    try testing.expectEqual(Reason.ok, b.rig.obd.lastReason());
    var one: [1]u8 = undefined;
    try testing.expectEqual(Done.ok, b.rig.obd.receiveData(&one, 0, 0));
    try testing.expectEqual(0x55, one[0]);
}

fn sendAfterWait(o: *Obd) Done {
    o.clock.sleep(clock.max_wait_ms);
    return o.sendData(&ident, 0);
}

test "a job's std.Io cancel request is seen before a send: canceled, nothing sent" {
    // Ruling P4-F2, as for the receive above: the send looks at the job's cancel before its
    // first cable call (the inter-byte time), so a cancel re-armed by a wait ends it with no
    // call. A strict replay holds only the setter: any call would be a mismatch. Outcome only
    // (ruling P4-R3).
    var b: Bench = undefined;
    try b.init(fast_setter ++ "]", true);
    defer b.deinit();
    var system: clock.System = .{ .io = testing.io };
    b.rig.obd.clock = system.clock();
    try testing.expectEqual(SetResult.ok, try b.rig.obd.setCommParameter(&fast_block));
    var f = try testing.io.concurrent(sendAfterWait, .{&b.rig.obd});
    try testing.expectEqual(Done.canceled, f.cancel(testing.io));
    try b.expectAllUsed();
    try testing.expectEqual(Reason.ok, b.rig.obd.lastReason());
}

test "latched with a session still open, SetConfig, DTR, RTS and send make no libkline call" {
    // KlineTransport.cs:218, :219, :292, :328: the binding's own latch guards, which hold even
    // where libkline's session would not refuse (a session that did not see the refusal). The
    // latch is set by hand on a fresh session, so each call would reach the recording but for
    // its guard: a call that got through would use an event (or mismatch the next one).
    {
        var b: Bench = undefined;
        try b.init(
            \\[{"op": "line", "baud": 115200, "bits": 8, "parity": "none"},
            \\ {"op": "dtr", "on": true}, {"op": "rts", "on": false}]
        , true);
        defer b.deinit();
        const o = &b.rig.obd;
        o.latched = true;
        try testing.expect(!obd.for_tests.setConfig(o, 115200, 8, .none));
        try testing.expectEqual(null, b.rig.replay.mismatch());
        try testing.expectEqual(3, b.rig.replay.remaining());
        try testing.expectEqual(Done.failed, obd.for_tests.setDtr(o, true));
        try testing.expectEqual(null, b.rig.replay.mismatch());
        try testing.expectEqual(3, b.rig.replay.remaining());
        try testing.expectEqual(Done.failed, obd.for_tests.setRts(o, false));
        try testing.expectEqual(null, b.rig.replay.mismatch());
        try testing.expectEqual(3, b.rig.replay.remaining());
        try testing.expectEqual(Reason.gate_refused, o.lastReason());
    }
    // The send: the concept is declared at connect, so libkline's gate would let the frame
    // through; the inter-byte time and the purge are not guarded (KlineTransport.cs:222-223).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const r = try link_cases.Rig.create(testing.allocator, a, testing.io, tmp.dir, "r.jsonl", try link_cases.parseEvents(a,
        \\[{"op": "concept", "params": [271, 115200, 1200, 20, 10, 2, 5000]},
        \\ {"op": "interbyte", "ms": 0}, {"op": "purge"}, {"op": "send", "hex": "8212F11A801F"}]
    ), true);
    defer r.deinit();
    _ = try r.obd.setCommParameter(&fast_block);
    try testing.expect(r.obd.connect());
    r.obd.latched = true;
    try testing.expectEqual(Done.failed, r.obd.sendData(&ident, 0));
    try testing.expectEqual(null, r.replay.mismatch());
    try testing.expectEqual(1, r.replay.remaining());
}

test "a cancelled send is canceled, as a cancelled receive is" {
    // libkline answers `cancelled` to a send made while cancelled, replay or port
    // (kline/src/session.zig, `send`), so the mapping is held at the call every send's answer
    // goes through.
    var b: Bench = undefined;
    try b.init("[]", false);
    defer b.deinit();
    const o = &b.rig.obd;
    try testing.expectEqual(Done.canceled, obd.for_tests.checkOn(o, o.session.?, .cancelled));
    try testing.expectEqual(Reason.ok, o.lastReason());
    try testing.expect(!o.isLatched());
    try testing.expectEqual(Done.failed, obd.for_tests.checkOn(o, o.session.?, .io));
    try testing.expectEqual(Done.canceled, obd.for_tests.checkOn(o, o.session.?, .cancelled));
    try testing.expectEqual(Reason.io, o.lastReason());
}

// L3 tests (task 5)

/// A strict recording written event by event: the setter's calls for `block`, then what each
/// transmit makes. Allocated in the test's arena.
const Script = struct {
    a: std.mem.Allocator,
    events: std.ArrayList([]const u8) = .empty,

    fn init(a: std.mem.Allocator) Script {
        return .{ .a = a };
    }

    fn add(s: *Script, comptime fmt: []const u8, args: anytype) !void {
        try s.events.append(s.a, try std.fmt.allocPrint(s.a, fmt, args));
    }

    /// The BMW-FAST setter's five calls for `block` (115200 8N1, DTR on).
    fn setter(s: *Script, block: []const u32) !void {
        try s.setterLine(block, "none", true);
    }

    /// The KWP2000* setter's five calls for `block` (8E1, DTR off).
    fn setterStar(s: *Script, block: []const u32) !void {
        try s.setterLine(block, "even", false);
    }

    /// A setter's five calls (Obd:869-905): the declaration, the line at `block[1]` baud with
    /// eight data bits and `parity`, DTR `dtr`, RTS off, an inter-byte time of 0.
    fn setterLine(s: *Script, block: []const u32, parity: []const u8, dtr: bool) !void {
        var list: std.ArrayList(u8) = .empty;
        for (block, 0..) |v, i| try list.print(s.a, "{s}{d}", .{ if (i == 0) "" else ", ", v });
        try s.add("{{\"op\": \"concept\", \"params\": [{s}]}}", .{list.items});
        try s.add("{{\"op\": \"line\", \"baud\": {d}, \"bits\": 8, \"parity\": \"{s}\"}}", .{ block[1], parity });
        try s.add("{{\"op\": \"dtr\", \"on\": {}}}", .{dtr});
        try s.add("{{\"op\": \"rts\", \"on\": false}}", .{});
        try s.add("{{\"op\": \"interbyte\", \"ms\": 0}}", .{});
    }

    /// SendData's calls (Obd:3241): the inter-byte time, the purge, the send.
    fn send(s: *Script, hex: []const u8) !void {
        try s.sendBy(hex, 0);
    }

    /// SendData's calls with the inter-byte time `ms` as the binding passes it to libkline.
    fn sendBy(s: *Script, hex: []const u8, ms: u32) !void {
        try s.add("{{\"op\": \"interbyte\", \"ms\": {d}}}", .{ms});
        try s.add("{{\"op\": \"purge\"}}", .{});
        try s.add("{{\"op\": \"send\", \"hex\": \"{s}\"}}", .{hex});
    }

    /// A receive that gets `hex` (its length is `want`), with the timeouts the binding is given.
    fn recv(s: *Script, hex: []const u8, timeout: i64, tel_end: i64) !void {
        try s.add("{{\"op\": \"recv\", \"hex\": \"{s}\", \"want\": {d}, \"timeout_ms\": {d}, \"tel_end_ms\": {d}}}", .{ hex, hex.len / 2, timeout, tel_end });
    }

    /// A receive of `want` bytes that times out.
    fn miss(s: *Script, want: usize, timeout: i64, tel_end: i64) !void {
        try s.add("{{\"op\": \"recv\", \"hex\": \"\", \"want\": {d}, \"timeout_ms\": {d}, \"tel_end_ms\": {d}, \"reason\": \"timeout\"}}", .{ want, timeout, tel_end });
    }

    /// The request sent and echoed (echo: 120 ms and 30 ms with the link cases' block).
    fn sendEchoed(s: *Script, hex: []const u8) !void {
        try s.send(hex);
        try s.recv(hex, 120, 30);
    }

    /// A KWP2000* request sent with the link cases' inter-byte time (5 ms) and echoed.
    fn sendEchoedStar(s: *Script, hex: []const u8) !void {
        try s.sendBy(hex, 5);
        try s.recv(hex, 120, 30);
    }

    /// An answer read as the transmit reads it: the header with `timeout`, the rest with 30 ms.
    fn answer(s: *Script, hex: []const u8, timeout: i64) !void {
        try s.recv(hex[0..8], timeout, 30);
        try s.recv(hex[8..], 30, 30);
    }

    fn json(s: *const Script) ![]const u8 {
        const body = try std.mem.join(s.a, ",\n", s.events.items);
        return std.mem.concat(s.a, u8, &.{ "[", body, "]" });
    }
};

/// Hex digits of `bytes`, upper case.
fn hexOf(a: std.mem.Allocator, bytes: []const u8) ![]const u8 {
    const out = try a.alloc(u8, bytes.len * 2);
    for (bytes, 0..) |b, i| {
        out[2 * i] = "0123456789ABCDEF"[b >> 4];
        out[2 * i + 1] = "0123456789ABCDEF"[b & 0x0F];
    }
    return out;
}

/// A response telegram: `head`, `n` data bytes counting from 0, its checksum.
fn telegram(a: std.mem.Allocator, head: []const u8, n: usize) ![]const u8 {
    const t = try a.alloc(u8, head.len + n + 1);
    @memcpy(t[0..head.len], head);
    for (t[head.len..][0..n], 0..) |*b, i| b.* = @truncate(i);
    t[t.len - 1] = checksumSum(t[0 .. t.len - 1]);
    return t;
}

const ident_answer = "82F1125A805F";

fn expectResponse(want_hex: []const u8, got: Transmit) !void {
    var buf: [2 * trans_buffer_size]u8 = undefined;
    const r = switch (got) {
        .response => |r| r,
        else => {
            std.debug.print("expected a response, got {any}\n", .{got});
            return error.TestUnexpectedResult;
        },
    };
    try testing.expect(r.len * 2 <= buf.len);
    for (r, 0..) |b, i| {
        buf[2 * i] = "0123456789ABCDEF"[b >> 4];
        buf[2 * i + 1] = "0123456789ABCDEF"[b & 0x0F];
    }
    try testing.expectEqualStrings(want_hex, buf[0 .. r.len * 2]);
}

fn expectRaise(code: errors.Code, got: Transmit) !void {
    try testing.expectEqual(Transmit{ .raise = code }, got);
}

test "telLengthBmwFast: length in the low 6 bits of byte 0; in byte 3 when they are 0; in bytes 4 and 5 when byte 3 is 0 too" {
    // Base:881 (the caller is TransKwp2000, Obd:4119 and :4190): the length without the
    // checksum, clamped to the buffer it reads.
    var b: [trans_buffer_size]u8 = @splat(0);
    b[0..5].* = .{ 0x82, 0x12, 0xF1, 0x1A, 0x80 };
    try testing.expectEqual(5, telLengthBmwFast(&b));
    // The top two bits play no part.
    b[0] = 0x02;
    try testing.expectEqual(5, telLengthBmwFast(&b));
    b[0] = 0xBF;
    try testing.expectEqual(0x3F + 3, telLengthBmwFast(&b));
    // Byte 3.
    b[0] = 0x80;
    b[3] = 0x02;
    try testing.expectEqual(6, telLengthBmwFast(&b));
    b[3] = 0xFF;
    try testing.expectEqual(0xFF + 4, telLengthBmwFast(&b));
    // Bytes 4 and 5, big-endian; a length of 0 is the 6-byte header alone.
    b[3] = 0x00;
    b[4] = 0x00;
    b[5] = 0x00;
    try testing.expectEqual(6, telLengthBmwFast(&b));
    b[4] = 0x01;
    b[5] = 0x04;
    try testing.expectEqual(0x104 + 6, telLengthBmwFast(&b));
    b[4] = 0x07;
    b[5] = 0xF9;
    try testing.expectEqual(0x7FF, telLengthBmwFast(&b));
    // Clamped (Base:900): 0x7FA and above say 0x800 or more.
    b[5] = 0xFA;
    try testing.expectEqual(0x800, telLengthBmwFast(&b));
    b[4] = 0xFF;
    b[5] = 0xFF;
    try testing.expectEqual(0x800, telLengthBmwFast(&b));
}

test "checksumSum is the byte sum, wrapping" {
    // CalcChecksumBmwFast, Base:933.
    try testing.expectEqual(0x1F, checksumSum(&.{ 0x82, 0x12, 0xF1, 0x1A, 0x80 }));
    try testing.expectEqual(0x01, checksumSum(&.{ 0xFF, 0x02 }));
    try testing.expectEqual(0x00, checksumSum(&.{}));
}

test "the request's checksum is appended unless the block says by-user; the answer's is checked unless it says no-check" {
    // EvalChecksumPar, Obd:3013: bit 0 clear is by-user, bit 1 set is no-check (element 7).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const Case = struct { flags: u32, request: []const u8, sent: []const u8, got: []const u8, want: ?[]const u8 };
    for ([_]Case{
        // Appended and checked: a bad checksum is IFH-0009 after a drain read.
        .{ .flags = 1, .request = &.{ 0x82, 0x12, 0xF1, 0x1A, 0x80 }, .sent = "8212F11A801F", .got = "82F1125A8060", .want = null },
        // By-user: the request's last byte is sent as it is.
        .{ .flags = 0, .request = &.{ 0x82, 0x12, 0xF1, 0x1A, 0x80, 0xAA }, .sent = "8212F11A80AA", .got = ident_answer, .want = ident_answer },
        // No-check: a bad checksum is taken.
        .{ .flags = 3, .request = &.{ 0x82, 0x12, 0xF1, 0x1A, 0x80 }, .sent = "8212F11A801F", .got = "82F1125A8060", .want = "82F1125A8060" },
        // Both.
        .{ .flags = 2, .request = &.{ 0x82, 0x12, 0xF1, 0x1A, 0x80, 0x00 }, .sent = "8212F11A8000", .got = "82F1125A8000", .want = "82F1125A8000" },
    }) |c| {
        const block = [_]u32{ 0x010F, 115200, 1200, 20, 10, 2, 5000, c.flags };
        var s: Script = .init(a);
        try s.setter(&block);
        try s.sendEchoed(c.sent);
        try s.answer(c.got, 1220);
        if (c.want == null) try s.miss(trans_buffer_size, 1220, 30);
        var b: Bench = undefined;
        try b.init(try s.json(), true);
        defer b.deinit();
        try testing.expectEqual(SetResult.ok, try b.rig.obd.setCommParameter(&block));
        const got = b.rig.obd.transmit(c.request, true);
        if (c.want) |w| try expectResponse(w, got) else try expectRaise(errors.ifh_0009, got);
        try b.expectAllUsed();
        try testing.expectEqual(Reason.ok, b.rig.obd.lastReason());
    }
}

test "the regeneration wait is counted from the last response, and slept on the clock" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var s: Script = .init(a);
    try s.setter(&fast_block);
    for (0..3) |_| {
        try s.sendEchoed("8212F11A801F");
        try s.answer(ident_answer, 1220);
    }
    try s.setter(&fast_block);
    try s.sendEchoed("8212F11A801F");
    try s.answer(ident_answer, 1220);
    var b: Bench = undefined;
    try b.init(try s.json(), true);
    defer b.deinit();
    const o = &b.rig.obd;
    const fixed = &b.rig.fixed;
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&fast_block));
    // Quirk: after the setter the last response is DateTime.MinValue's 0 ticks (Obd:451), so the
    // first request waits until the clock reads RegenTime (20 ms): from 0 here.
    try expectResponse(ident_answer, o.transmit(&ident5, true));
    try testing.expectEqualSlices(u64, &.{20}, fixed.slept.items);
    // 5 ms after the response: 15 more.
    fixed.mono_ms += 5;
    try expectResponse(ident_answer, o.transmit(&ident5, true));
    try testing.expectEqualSlices(u64, &.{ 20, 15 }, fixed.slept.items);
    // 30 ms after: none.
    fixed.mono_ms += 30;
    try expectResponse(ident_answer, o.transmit(&ident5, true));
    try testing.expectEqual(2, fixed.slept.items.len);
    // The setter's reset puts the last response back at 0 (Obd:451): 10 ms after a response
    // the next request does not wait, as the clock reads more than 20.
    fixed.mono_ms += 10;
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&fast_block));
    try expectResponse(ident_answer, o.transmit(&ident5, true));
    try testing.expectEqual(2, fixed.slept.items.len);
    try b.expectAllUsed();

    // A RegenTime of 0 or below (0xFFFFFFFF is -1 to upstream's int) waits nothing; a long one is
    // waited out whole, in sleeps of at most clock.max_wait_ms.
    for ([_]struct { regen: u32, slept: []const u64 }{
        .{ .regen = 0, .slept = &.{} },
        .{ .regen = 0xFFFFFFFF, .slept = &.{} },
        .{ .regen = 0x80000000, .slept = &.{} },
        .{ .regen = 150_000, .slept = &.{ 60_000, 60_000, 30_000 } },
    }) |c| {
        var l: Bench = undefined;
        try l.init("[]", false);
        defer l.deinit();
        var block = fast_block;
        block[3] = c.regen;
        try testing.expectEqual(SetResult.ok, try l.rig.obd.setCommParameter(&block));
        _ = l.rig.obd.transmit(&ident5, true);
        try testing.expectEqualSlices(u64, c.slept, l.rig.fixed.slept.items);
    }
}

test "the regeneration wait counts from the last response: a receive-only answer restarts it, a failed transmit does not" {
    // Obd:4127 compares the clock with LastResponseTick, which only a transmit that ends with a
    // response sets (Obd:4261), a receive-only one too; a send sets nothing it reads (LastCommTick,
    // Obd:4131, is other concepts'). So neither the last send nor a failed transmit restarts the
    // wait.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var s: Script = .init(a);
    try s.setter(&fast_block);
    try s.sendEchoed("8212F11A801F");
    try s.answer(ident_answer, 1220);
    // No answer: IFH-0009.
    try s.sendEchoed("8212F11A801F");
    try s.miss(4, 1220, 30);
    try s.sendEchoed("8212F11A801F");
    try s.answer(ident_answer, 1220);
    // A receive only, answered.
    try s.answer(ident_answer, 1220);
    try s.sendEchoed("8212F11A801F");
    try s.answer(ident_answer, 1220);
    var b: Bench = undefined;
    try b.init(try s.json(), true);
    defer b.deinit();
    const o = &b.rig.obd;
    const fixed = &b.rig.fixed;
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&fast_block));
    // The clock reads 0: 20 ms, and the response at 20.
    try expectResponse(ident_answer, o.transmit(&ident5, true));
    try testing.expectEqualSlices(u64, &.{20}, fixed.slept.items);
    // At 25: 15 ms, sent at 40, no answer.
    fixed.mono_ms += 5;
    try expectRaise(errors.ifh_0009, o.transmit(&ident5, true));
    try testing.expectEqualSlices(u64, &.{ 20, 15 }, fixed.slept.items);
    // At 45: 25 ms since the response at 20, so no wait, though the failed one was sent 5 ms
    // ago. Answered at 45.
    fixed.mono_ms += 5;
    try expectResponse(ident_answer, o.transmit(&ident5, true));
    try testing.expectEqual(2, fixed.slept.items.len);
    // At 95, a receive only, answered: no wait (nothing is sent), and the last response is 95.
    fixed.mono_ms += 50;
    try expectResponse(ident_answer, o.transmit(&.{}, true));
    try testing.expectEqual(2, fixed.slept.items.len);
    // At 100: 5 ms since that response, 55 since the last send: 15 ms.
    fixed.mono_ms += 5;
    try expectResponse(ident_answer, o.transmit(&ident5, true));
    try testing.expectEqualSlices(u64, &.{ 20, 15, 15 }, fixed.slept.items);
    try b.expectAllUsed();
}

/// The ident request without its checksum, as an SGBD hands it over.
const ident5 = [_]u8{ 0x82, 0x12, 0xF1, 0x1A, 0x80 };

test "the echo is read with 100 ms and compared; a wrong or missing echo is IFH-0003 after a drain read" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var s: Script = .init(a);
    try s.setter(&fast_block);
    // Missing: the drain read has EchoTimeout too (Obd:4143).
    try s.send("8212F11A801F");
    try s.miss(6, 120, 30);
    // The first exchange of the open: read once more (README D80).
    try s.miss(6, 180, 30);
    try s.miss(trans_buffer_size, 120, 30);
    // Wrong (one byte): the drain read has TimeoutStd (Obd:4152).
    try s.send("8212F11A801F");
    try s.recv("8212F11A811F", 120, 30);
    try s.miss(trans_buffer_size, 1220, 30);
    var b: Bench = undefined;
    try b.init(try s.json(), true);
    defer b.deinit();
    const o = &b.rig.obd;
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&fast_block));
    try expectRaise(errors.ifh_0003, o.transmit(&ident5, true));
    try expectRaise(errors.ifh_0003, o.transmit(&ident5, true));
    try b.expectAllUsed();
    // Timeouts are not kept as the first failure.
    try testing.expectEqual(Reason.ok, o.lastReason());
}

test "the header is read with TimeoutStd, or TimeoutNr78 when a pending address is known" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var s: Script = .init(a);
    try s.setter(&fast_block);
    // A pending answer from 0x13, then 0x12's answer: 0x13 is still pending afterwards.
    try s.sendEchoed("8212F11A801F");
    try s.answer("83F1137F1A7898", 1220);
    try s.answer(ident_answer, 5020);
    // Quirk: a receive-only call does not forget the pending addresses (only a request does,
    // Obd:4118), so it waits TimeoutNr78 for 0x13's answer.
    try s.answer("82F1135A8060", 5020);
    // A request forgets them: TimeoutStd again.
    try s.sendEchoed("8212F11A801F");
    try s.answer(ident_answer, 1220);
    // A pending address left by one request, then the setter's reset (Obd:447).
    try s.sendEchoed("8212F11A801F");
    try s.answer("83F1137F1A7898", 1220);
    try s.answer(ident_answer, 5020);
    try s.setter(&fast_block);
    try s.miss(4, 1220, 30);
    var b: Bench = undefined;
    try b.init(try s.json(), true);
    defer b.deinit();
    const o = &b.rig.obd;
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&fast_block));
    try expectResponse(ident_answer, o.transmit(&ident5, true));
    try expectResponse("82F1135A8060", o.transmit(&.{}, true));
    try expectResponse(ident_answer, o.transmit(&ident5, true));
    try expectResponse(ident_answer, o.transmit(&ident5, true));
    try testing.expect(obd.for_tests.nr78Any(o));
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&fast_block));
    try testing.expect(!obd.for_tests.nr78Any(o));
    try expectRaise(errors.ifh_0009, o.transmit(&.{}, true));
    try b.expectAllUsed();
}

test "a first byte whose top two bits are not 10 is IFH-0009" {
    // Obd:4171, after a drain read with the header's timeout.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var s: Script = .init(a);
    try s.setter(&fast_block);
    for ([_][]const u8{ "02F1125A", "42F1125A", "C2F1125A" }) |head| {
        try s.sendEchoed("8212F11A801F");
        try s.recv(head, 1220, 30);
        try s.miss(trans_buffer_size, 1220, 30);
    }
    // A header that does not come: IFH-0009, no drain.
    try s.sendEchoed("8212F11A801F");
    try s.miss(4, 1220, 30);
    var b: Bench = undefined;
    try b.init(try s.json(), true);
    defer b.deinit();
    try testing.expectEqual(SetResult.ok, try b.rig.obd.setCommParameter(&fast_block));
    for (0..4) |_| try expectRaise(errors.ifh_0009, b.rig.obd.transmit(&ident5, true));
    try b.expectAllUsed();
}

test "nr78: an address pending past RetryNr78 is dropped, and with none left the pending telegram is the response; the count is per source address" {
    // Nr78DictAdd, Obd:3719: an address's first pending answer counts 0; each later one adds 1;
    // past RetryNr78 the address is dropped. With none left the pending telegram is the
    // response (the quirk "response pending four times (RetryNr78 2)" shows). While another
    // address is still pending the transmit goes on: the next test.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const pend12 = "83F1127F1A7897";
    const pend13 = "83F1137F1A7898";
    {
        // RetryNr78 0, and -1 (0xFFFFFFFF): the second pending answer is the response.
        for ([_]u32{ 0, 0xFFFFFFFF }) |retry| {
            var block = fast_block;
            block[5] = retry;
            var s: Script = .init(a);
            try s.setter(&block);
            try s.sendEchoed("8212F11A801F");
            try s.answer(pend12, 1220);
            try s.answer(pend12, 5020);
            var b: Bench = undefined;
            try b.init(try s.json(), true);
            defer b.deinit();
            try testing.expectEqual(SetResult.ok, try b.rig.obd.setCommParameter(&block));
            try expectResponse(pend12, b.rig.obd.transmit(&ident5, true));
            try b.expectAllUsed();
        }
    }
    {
        // Per address, RetryNr78 1: 0x12 and 0x13 pending twice each (counts 1 and 1), 0x12 a
        // third time (dropped, 0x13 still pending), then 0x13's answer. Had the count been one
        // for all addresses, 0x13's second pending answer would have ended it.
        var block = fast_block;
        block[5] = 1;
        var s: Script = .init(a);
        try s.setter(&block);
        try s.sendEchoed("8212F11A801F");
        try s.answer(pend12, 1220);
        try s.answer(pend13, 5020);
        try s.answer(pend12, 5020);
        try s.answer(pend13, 5020);
        try s.answer(pend12, 5020);
        try s.answer("82F1135A8060", 5020);
        // Pending and then silence: IFH-0009 (the header's timeout is TimeoutNr78).
        try s.sendEchoed("8212F11A801F");
        try s.answer(pend12, 1220);
        try s.miss(4, 5020, 30);
        var b: Bench = undefined;
        try b.init(try s.json(), true);
        defer b.deinit();
        try testing.expectEqual(SetResult.ok, try b.rig.obd.setCommParameter(&block));
        try expectResponse("82F1135A8060", b.rig.obd.transmit(&ident5, true));
        try expectRaise(errors.ifh_0009, b.rig.obd.transmit(&ident5, true));
        try b.expectAllUsed();
    }
    {
        // Every address pending once: the store holds at most one count per address byte (256),
        // whatever the cable sends. An answer from 0xF1 leaves the other 255 pending.
        var s: Script = .init(a);
        try s.setter(&fast_block);
        try s.sendEchoed("8212F11A801F");
        for (0..256) |i| {
            const t = [_]u8{ 0x83, 0xF1, @intCast(i), 0x7F, 0x1A, 0x78 };
            const tel = try telegram(a, &t, 0);
            try s.answer(try hexOf(a, tel), if (i == 0) 1220 else 5020);
        }
        try s.answer("82F1F15A803E", 5020);
        var b: Bench = undefined;
        try b.init(try s.json(), true);
        defer b.deinit();
        try testing.expectEqual(SetResult.ok, try b.rig.obd.setCommParameter(&fast_block));
        try expectResponse("82F1F15A803E", b.rig.obd.transmit(&ident5, true));
        try b.expectAllUsed();
        try testing.expectEqual(255, b.rig.obd.nr78.present.count());
    }
}

test "nr78: with a second address pending, one address's pending answers do not end the transmit, at any RetryNr78 (upstream's loop)" {
    // Final review A1, I1: upstream's behaviour, kept below the cap. RetryNr78 2: 0x13 pending
    // once (count 0), then 0x12 pending 1,000 times: 0x12 goes 0, 1, 2, is dropped, and since
    // 0x13 is still pending the loop goes on; 0x12's next pending answer adds it again at 0. So
    // 1,001 pending answers in one attempt, then silence: IFH-0009, every event used.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var s: Script = .init(a);
    try s.setter(&fast_block);
    try s.sendEchoed("8212F11A801F");
    try s.answer("83F1137F1A7898", 1220);
    for (0..1000) |_| try s.answer("83F1127F1A7897", 5020);
    try s.miss(4, 5020, 30);
    var b: Bench = undefined;
    try b.init(try s.json(), true);
    defer b.deinit();
    try testing.expectEqual(SetResult.ok, try b.rig.obd.setCommParameter(&fast_block));
    try expectRaise(errors.ifh_0009, b.rig.obd.transmit(&ident5, false));
    try b.expectAllUsed();
}

test "nr78: one transmit takes at most max_pending response-pending answers, across addresses and attempts; the last is the response" {
    // Ruling P4-R22 (README D48): upstream has no end once two addresses alternate, nor at
    // RetryNr78 0x7FFFFFFF with one. Here the max_pending-th pending answer of one transmit
    // ends it as a pending answer past its limit ends: it is the response. Nothing more is read.
    try testing.expectEqual(4096, Obd.max_pending);
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    {
        // Two addresses, BMW-FAST, RetryNr78 2.
        var s: Script = .init(a);
        try s.setter(&fast_block);
        try s.sendEchoed("8212F11A801F");
        try s.answer("83F1137F1A7898", 1220);
        for (0..Obd.max_pending - 1) |_| try s.answer("83F1127F1A7897", 5020);
        // A second transmit starts its own count: one pending answer, then an answer.
        try s.sendEchoed("8212F11A801F");
        try s.answer("83F1127F1A7897", 1220);
        try s.answer(ident_answer, 5020);
        var b: Bench = undefined;
        try b.init(try s.json(), true);
        defer b.deinit();
        try testing.expectEqual(SetResult.ok, try b.rig.obd.setCommParameter(&fast_block));
        try expectResponse("83F1127F1A7897", b.rig.obd.transmit(&ident5, false));
        try expectResponse(ident_answer, b.rig.obd.transmit(&ident5, false));
        try b.expectAllUsed();
    }
    {
        // One address at RetryNr78 0x7FFFFFFF (its count never passes the limit), BMW-FAST.
        var block = fast_block;
        block[5] = 0x7FFFFFFF;
        var s: Script = .init(a);
        try s.setter(&block);
        try s.sendEchoed("8212F11A801F");
        try s.answer("83F1127F1A7897", 1220);
        for (0..Obd.max_pending - 1) |_| try s.answer("83F1127F1A7897", 5020);
        var b: Bench = undefined;
        try b.init(try s.json(), true);
        defer b.deinit();
        try testing.expectEqual(SetResult.ok, try b.rig.obd.setCommParameter(&block));
        try expectResponse("83F1127F1A7897", b.rig.obd.transmit(&ident5, false));
        try b.expectAllUsed();
    }
    {
        // Across attempts: CommRepeats 1, the first attempt takes 100 pending answers and then
        // silence (IFH-0009, repeated); the second takes the rest of the transmit's 4,096.
        var s: Script = .init(a);
        try s.setter(&fast_block);
        try s.sendEchoed("8212F11A801F");
        try s.answer("83F1137F1A7898", 1220);
        for (0..99) |_| try s.answer("83F1127F1A7897", 5020);
        try s.miss(4, 5020, 30);
        try s.sendEchoed("8212F11A801F");
        try s.answer("83F1137F1A7898", 1220);
        for (0..Obd.max_pending - 101) |_| try s.answer("83F1127F1A7897", 5020);
        var b: Bench = undefined;
        try b.init(try s.json(), true);
        defer b.deinit();
        try testing.expectEqual(SetResult.ok, try b.rig.obd.setCommParameter(&fast_block));
        b.rig.obd.setCommRepeats(1);
        try expectResponse("83F1127F1A7897", b.rig.obd.transmit(&ident5, true));
        try b.expectAllUsed();
    }
    {
        // KWP2000*, two addresses.
        var s: Script = .init(a);
        try s.setterStar(&star_block);
        try s.sendEchoedStar(star_request_sent);
        try s.answer(star_pending13, 1220);
        for (0..Obd.max_pending - 1) |_| try s.answer(star_pending12, 5020);
        var b: Bench = undefined;
        try b.init(try s.json(), true);
        defer b.deinit();
        try testing.expectEqual(SetResult.ok, try b.rig.obd.setCommParameter(&star_block));
        try expectResponse(star_pending12, b.rig.obd.transmit(&star_request, false));
        try b.expectAllUsed();
    }
}

test "transact: a length the buffer cannot hold, or bytes that never come, end in upstream's error and never write past the buffer" {
    // Review Focus 1. The receive buffer is TransBufferSize (Obd:113). Each form at its largest:
    // the 6-bit form (0x3F), the byte-3 form (0xFF) and the 16-bit form up to 0x7F9 fit; from
    // 0x7FA the telegram with its checksum would reach index 0x800, so the binding refuses the
    // tail read before a byte of it is read (KlineTransport.cs:339: Io, kept as the first
    // failure) and the transmit is IFH-0009 (Obd:4191).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    for ([_]struct { head: []const u8, n: usize }{
        .{ .head = &.{ 0xBF, 0xF1, 0x12 }, .n = 0x3F },
        .{ .head = &.{ 0x80, 0xF1, 0x12, 0xFF }, .n = 0xFF },
        .{ .head = &.{ 0x80, 0xF1, 0x12, 0x00, 0x00, 0x00 }, .n = 0 },
        .{ .head = &.{ 0x80, 0xF1, 0x12, 0x00, 0x07, 0xF9 }, .n = 0x7F9 },
    }) |c| {
        const tel = try hexOf(a, try telegram(a, c.head, c.n));
        var s: Script = .init(a);
        try s.setter(&fast_block);
        try s.sendEchoed("8212F11A801F");
        try s.recv(tel[0..8], 1220, 30);
        if (c.head.len == 6) {
            try s.recv(tel[8..12], 1220, 30);
            try s.recv(tel[12..], 30, 30);
        } else try s.recv(tel[8..], 30, 30);
        var b: Bench = undefined;
        try b.init(try s.json(), true);
        defer b.deinit();
        try testing.expectEqual(SetResult.ok, try b.rig.obd.setCommParameter(&fast_block));
        try expectResponse(tel, b.rig.obd.transmit(&ident5, true));
        try b.expectAllUsed();
    }
    try testing.expectEqual(2 * trans_buffer_size, (try hexOf(a, try telegram(a, &.{ 0x80, 0xF1, 0x12, 0x00, 0x07, 0xF9 }, 0x7F9))).len);
    for ([_][]const u8{ "07FA", "FFFF" }) |len| {
        var s: Script = .init(a);
        try s.setter(&fast_block);
        try s.sendEchoed("8212F11A801F");
        try s.recv("80F11200", 1220, 30);
        try s.recv(len, 1220, 30);
        var b: Bench = undefined;
        try b.init(try s.json(), true);
        defer b.deinit();
        try testing.expectEqual(SetResult.ok, try b.rig.obd.setCommParameter(&fast_block));
        try expectRaise(errors.ifh_0009, b.rig.obd.transmit(&ident5, true));
        // No tail read was made: the strict replay is used up, with no mismatch.
        try b.expectAllUsed();
        try testing.expectEqual(Reason.io, b.rig.obd.lastReason());
    }
    // Bytes that never come: the 16-bit length, the rest, the checksum alone. IFH-0009, no
    // drain, and a timeout is not kept.
    {
        var s: Script = .init(a);
        try s.setter(&fast_block);
        try s.sendEchoed("8212F11A801F");
        try s.recv("80F11200", 1220, 30);
        try s.miss(2, 1220, 30);
        try s.sendEchoed("8212F11A801F");
        try s.recv("83F1125A", 1220, 30);
        try s.miss(3, 30, 30);
        var b: Bench = undefined;
        try b.init(try s.json(), true);
        defer b.deinit();
        try testing.expectEqual(SetResult.ok, try b.rig.obd.setCommParameter(&fast_block));
        try expectRaise(errors.ifh_0009, b.rig.obd.transmit(&ident5, true));
        try expectRaise(errors.ifh_0009, b.rig.obd.transmit(&ident5, true));
        try b.expectAllUsed();
        try testing.expectEqual(Reason.ok, b.rig.obd.lastReason());
    }
    // A telegram that ends inside its checksum, on a lenient replay of what the cable gave.
    var l: Bench = undefined;
    try l.init(
        \\[{"op": "send", "hex": "8212F11A801F"}, {"op": "recv", "hex": "8212F11A801F"}, {"op": "recv", "hex": "82F1125A80"}]
    , false);
    defer l.deinit();
    try testing.expectEqual(SetResult.ok, try l.rig.obd.setCommParameter(&fast_block));
    try expectRaise(errors.ifh_0009, l.rig.obd.transmit(&ident5, true));
    try testing.expectEqual(null, l.rig.replay.mismatch());
}

test "transact: a request shorter than its header, or whose length byte disagrees with it, is handled as upstream handles it" {
    // Review Focus 2, as ruling P4-F4 reads it: the request is copied to the front of a send
    // buffer that outlives it (Obd:219, :2015, :3093) and the telegram's length is read from that
    // buffer (Base:881), so a request shorter than its header takes the bytes an earlier request
    // left; nothing is read outside the 0x800 buffer.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var s: Script = .init(a);
    try s.setter(&fast_block);
    const sent = [_][]const u8{
        // The ident: the checksum 1F is written at index 5.
        "8212F11A801F",
        // "83" alone: bytes 1 to 5 are the ident's (checksum included), the checksum at 6.
        "8312F11A801F3F",
        // Longer than its length byte says: the checksum is written over byte 5; byte 6 stays
        // in the buffer, unsent.
        "8212F11A801F",
        // "85" alone: eight bytes and the checksum FC. Bytes 1 to 6 are the third request's
        // (1F its checksum, BB its extra byte); byte 7, 00, was never written (the buffer starts
        // zeroed, as upstream's new byte[]).
        "8512F11A801FBB00FC",
    };
    for (sent) |hex| {
        try s.sendEchoed(hex);
        try s.miss(4, 1220, 30);
    }
    // An empty request is a receive only: no send, no echo.
    try s.miss(4, 1220, 30);
    var b: Bench = undefined;
    try b.init(try s.json(), true);
    defer b.deinit();
    const o = &b.rig.obd;
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&fast_block));
    for ([_][]const u8{ &ident5, &.{0x83}, &.{ 0x82, 0x12, 0xF1, 0x1A, 0x80, 0xAA, 0xBB }, &.{0x85}, &.{} }) |request| {
        try expectRaise(errors.ifh_0009, o.transmit(request, true));
    }
    try b.expectAllUsed();

    // Longer than the send buffer: IFH-0031 (Obd:1867), no call. 0x800 bytes are taken.
    const big = try a.alloc(u8, trans_buffer_size + 1);
    @memset(big, 0);
    big[0..5].* = ident5;
    var n: Bench = undefined;
    try n.init(fast_setter ++
        \\, {"op": "interbyte", "ms": 0}, {"op": "purge"}, {"op": "send", "hex": "8212F11A801F"},
        \\ {"op": "recv", "hex": "", "want": 6, "timeout_ms": 120, "tel_end_ms": 30, "reason": "timeout"},
        \\ {"op": "recv", "hex": "", "want": 6, "timeout_ms": 180, "tel_end_ms": 30, "reason": "timeout"},
        \\ {"op": "recv", "hex": "", "want": 2048, "timeout_ms": 120, "tel_end_ms": 30, "reason": "timeout"}]
    , true);
    defer n.deinit();
    try testing.expectEqual(SetResult.ok, try n.rig.obd.setCommParameter(&fast_block));
    try expectRaise(errors.ifh_0031, n.rig.obd.transmit(big, true));
    try expectRaise(errors.ifh_0003, n.rig.obd.transmit(big[0..trans_buffer_size], true));
    try n.expectAllUsed();
}

test "README D80: on the first exchange of an open, an echo that has not begun in 120 ms is waited for once more, 180 ms" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const answer = "82F1125A805F";
    // The late echo (226 to 237 ms after the send at the car): the exchange goes on as with one in time.
    var late: Script = .init(a);
    try late.setter(&fast_block);
    try late.send("8212F11A801F");
    try late.miss(6, 120, 30);
    try late.recv("8212F11A801F", 180, 30);
    try late.answer(answer, 1220);
    // The second exchange of the same open waits 120 ms alone, then drains.
    try late.send("8212F11A801F");
    try late.miss(6, 120, 30);
    try late.miss(2048, 120, 30);
    var b: Bench = undefined;
    try b.init(try late.json(), true);
    defer b.deinit();
    const o = &b.rig.obd;
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&fast_block));
    try testing.expectEqualStrings(answer, try hexOf(a, o.transmit(&ident5, true).response));
    try expectRaise(errors.ifh_0003, o.transmit(&ident5, true));
    try testing.expectEqual(Reason.ok, o.lastReason());
    try testing.expect(!o.isLatched());
    try b.expectAllUsed();

    // No echo in the second wait either: IFH-0003 after the one drain, as before. A late echo that is not the
    // request is a wrong echo. Neither is repeated, and neither latches.
    for ([_]bool{ false, true }) |wrong| {
        var s: Script = .init(a);
        try s.setter(&fast_block);
        try s.send("8212F11A801F");
        try s.miss(6, 120, 30);
        if (wrong) {
            try s.recv("8212F11A8020", 180, 30);
            try s.miss(2048, 1220, 30);
        } else {
            try s.miss(6, 180, 30);
            try s.miss(2048, 120, 30);
        }
        var n: Bench = undefined;
        try n.init(try s.json(), true);
        defer n.deinit();
        n.rig.obd.setCommRepeats(3);
        try testing.expectEqual(SetResult.ok, try n.rig.obd.setCommParameter(&fast_block));
        try expectRaise(errors.ifh_0003, n.rig.obd.transmit(&ident5, true));
        try testing.expect(!n.rig.obd.isLatched());
        try n.expectAllUsed();
    }
}

test "README D80: a port opened again has a first exchange again" {
    // Each request opens the port anew.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var s: Script = .init(a);
    try s.setter(&fast_block);
    try s.send("8212F11A801F");
    try s.miss(6, 120, 30);
    try s.recv("8212F11A801F", 180, 30);
    try s.answer("82F1125A805F", 1220);
    var b: Bench = undefined;
    try b.init(try s.json(), true);
    defer b.deinit();
    const o = &b.rig.obd;
    // The replay starts from the top at every open.
    for (0..3) |_| {
        try testing.expectEqual(SetResult.ok, try o.setCommParameter(&fast_block));
        try testing.expect(o.transmit(&ident5, true) == .response);
        try b.expectAllUsed();
        try testing.expect(o.disconnect());
        o.clearCommParameter();
        try testing.expect(o.connect());
    }
    try testing.expectEqual(4, o.sessions_opened);
}

test "README D80: a send that did not go out uses up no first exchange" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var s: Script = .init(a);
    try s.setter(&fast_block);
    // Cancelled before the send: the inter-byte time and the purge only.
    try s.add("{{\"op\": \"interbyte\", \"ms\": 0}}", .{});
    try s.add("{{\"op\": \"purge\"}}", .{});
    try s.send("8212F11A801F");
    try s.miss(6, 120, 30);
    try s.recv("8212F11A801F", 180, 30);
    try s.answer("82F1125A805F", 1220);
    var b: Bench = undefined;
    try b.init(try s.json(), true);
    defer b.deinit();
    const o = &b.rig.obd;
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&fast_block));
    o.session.?.cancel(true);
    try testing.expect(o.transmit(&ident5, true) == .canceled);
    o.session.?.cancel(false);
    try testing.expect(o.transmit(&ident5, true) == .response);
    try b.expectAllUsed();
}

test "README D80: a part of an echo, or a read that failed, is not waited for again; a cancel ends the second wait" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    for ([_]struct { hex: []const u8, reason: []const u8 }{ .{ .hex = "8212", .reason = "timeout" }, .{ .hex = "", .reason = "io" } }) |c| {
        var s: Script = .init(a);
        try s.setter(&fast_block);
        try s.send("8212F11A801F");
        try s.add("{{\"op\": \"recv\", \"hex\": \"{s}\", \"want\": 6, \"timeout_ms\": 120, \"tel_end_ms\": 30, \"reason\": \"{s}\"}}", .{ c.hex, c.reason });
        try s.miss(2048, 120, 30);
        var b: Bench = undefined;
        try b.init(try s.json(), true);
        defer b.deinit();
        try testing.expectEqual(SetResult.ok, try b.rig.obd.setCommParameter(&fast_block));
        try expectRaise(errors.ifh_0003, b.rig.obd.transmit(&ident5, true));
        try b.expectAllUsed();
    }
    {
        // Only a part in the second read: IFH-0003 after the drain, with no third read.
        var s: Script = .init(a);
        try s.setter(&fast_block);
        try s.send("8212F11A801F");
        try s.miss(6, 120, 30);
        try s.add("{{\"op\": \"recv\", \"hex\": \"8212\", \"want\": 6, \"timeout_ms\": 180, \"tel_end_ms\": 30, \"reason\": \"timeout\"}}", .{});
        try s.miss(2048, 120, 30);
        var b: Bench = undefined;
        try b.init(try s.json(), true);
        defer b.deinit();
        try testing.expectEqual(SetResult.ok, try b.rig.obd.setCommParameter(&fast_block));
        try expectRaise(errors.ifh_0003, b.rig.obd.transmit(&ident5, true));
        try b.expectAllUsed();
    }
    var s: Script = .init(a);
    try s.setter(&fast_block);
    try s.send("8212F11A801F");
    try s.miss(6, 120, 30);
    try s.add("{{\"op\": \"recv\", \"hex\": \"\", \"want\": 6, \"timeout_ms\": 180, \"tel_end_ms\": 30, \"reason\": \"cancelled\"}}", .{});
    var b: Bench = undefined;
    try b.init(try s.json(), true);
    defer b.deinit();
    try testing.expectEqual(SetResult.ok, try b.rig.obd.setCommParameter(&fast_block));
    try testing.expect(b.rig.obd.transmit(&ident5, true) == .canceled);
    try b.expectAllUsed();
}

test "transact: a header that says 0x800 or more is .NET's index exception, or with a by-user checksum a send the binding refuses" {
    // Ruling P4-F4. TelLengthBmwFast clamps to the buffer (Base:900), so the checksum would be
    // written at index 0x800 (Obd:4122): .NET's IndexOutOfRangeException, before any cable call.
    // (Upstream throws it on its comm thread, where nothing catches it; this engine fails the
    // job with its text, as the ruling says.) Just below, 0x7F9 data bytes: the checksum at
    // 0x7FF, and 0x800 bytes sent, most of them the buffer's earlier contents (zeros here). Its
    // service is 1A, so libkline's gate passes the frame.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var full: [trans_buffer_size]u8 = @splat(0);
    full[0..8].* = .{ 0x80, 0x12, 0xF1, 0x00, 0x07, 0xF9, 0x1A, 0x80 };
    full[0x7FF] = checksumSum(full[0..0x7FF]);
    const full_hex = try hexOf(a, &full);
    var s: Script = .init(a);
    try s.setter(&fast_block);
    try s.sendEchoed(full_hex);
    try s.miss(4, 1220, 30);
    var b: Bench = undefined;
    try b.init(try s.json(), true);
    defer b.deinit();
    const o = &b.rig.obd;
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&fast_block));
    for ([_][]const u8{ &.{ 0x80, 0x12, 0xF1, 0x00, 0x07, 0xFA }, &.{ 0x80, 0x12, 0xF1, 0x00, 0xFF, 0xFF } }) |request| {
        try testing.expectEqualDeep(Transmit{ .failed = "Index was outside the bounds of the array." }, o.transmit(request, true));
    }
    // The checksum is written before the regeneration wait (Obd:4122, :4127): the exception
    // comes first, so nothing was slept, where the first request after the setter waits 20 ms
    // (the clock reads 0).
    try testing.expectEqual(0, b.rig.fixed.slept.items.len);
    try expectRaise(errors.ifh_0009, o.transmit(full[0..8], true));
    try b.expectAllUsed();
    try testing.expectEqual(Reason.ok, o.lastReason());

    // By-user (flags 0): no checksum is written, the length is 0x801, and the binding refuses
    // the send after the inter-byte time and the purge (KlineTransport.cs:329): Io, IFH-0003.
    const by_user = [_]u32{ 0x010F, 115200, 1200, 20, 10, 2, 5000, 0 };
    var u: Script = .init(a);
    try u.setter(&by_user);
    try u.add("{{\"op\": \"interbyte\", \"ms\": 0}}", .{});
    try u.add("{{\"op\": \"purge\"}}", .{});
    var bu: Bench = undefined;
    try bu.init(try u.json(), true);
    defer bu.deinit();
    try testing.expectEqual(SetResult.ok, try bu.rig.obd.setCommParameter(&by_user));
    try expectRaise(errors.ifh_0003, bu.rig.obd.transmit(&.{ 0x80, 0x12, 0xF1, 0x00, 0xFF, 0xFF }, true));
    try bu.expectAllUsed();
    try testing.expectEqual(Reason.io, bu.rig.obd.lastReason());
}

test "transmit before any parameters is IFH-0006" {
    // TransmitData's own check (Obd:1861, ruling P4-F4), and ObdTrans's (Obd:3647) when a block
    // was set but left no transmit function: the reset after a refused block (ruling P4-R9).
    // No cable call in either case.
    var b: Bench = undefined;
    try b.init(fast_setter ++
        \\, {"op": "concept", "params": [271]}, {"op": "concept", "params": []}]
    , true);
    defer b.deinit();
    const o = &b.rig.obd;
    try expectRaise(errors.ifh_0006, o.transmit(&ident5, true));
    try expectRaise(errors.ifh_0006, o.transmit(&.{}, true));
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&fast_block));
    // Too short: IFH-0041, and the reset.
    try testing.expectEqual(SetResult{ .raise = errors.ifh_0041 }, try o.setCommParameter(&.{0x010F}));
    try expectRaise(errors.ifh_0006, o.transmit(&ident5, true));
    o.clearCommParameter();
    try expectRaise(errors.ifh_0006, o.transmit(&ident5, true));
    // IFH-0006 comes before IFH-0031 (Obd:1861, :1867).
    var big: [trans_buffer_size + 1]u8 = @splat(0);
    try expectRaise(errors.ifh_0006, o.transmit(&big, true));
    try b.expectAllUsed();

    // A concept the gate refuses (DS2): the reset holds, so IFH-0006 with no cable call, where
    // upstream tries DS2's transmit on the latched transport (ruling P4-R9).
    var l: Bench = undefined;
    try l.init("[]", true);
    defer l.deinit();
    try testing.expectEqual(SetResult{ .raise = errors.ifh_0041 }, try l.rig.obd.setCommParameter(&.{ 6, 9600, 0, 0, 0, 1200, 20, 10 }));
    try expectRaise(errors.ifh_0006, l.rig.obd.transmit(&ident5, true));
    try testing.expectEqual(null, l.rig.replay.mismatch());
}

test "latched: the transmit's send makes no libkline call, and is IFH-0003" {
    // Ruling P4-F3: the binding's send refuses (KlineTransport.cs:328); the inter-byte time and
    // the purge before it reach libkline, as they do in the .NET engine.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var s: Script = .init(arena.allocator());
    try s.setter(&fast_block);
    try s.add("{{\"op\": \"interbyte\", \"ms\": 0}}", .{});
    try s.add("{{\"op\": \"purge\"}}", .{});
    var b: Bench = undefined;
    try b.init(try s.json(), true);
    defer b.deinit();
    try testing.expectEqual(SetResult.ok, try b.rig.obd.setCommParameter(&fast_block));
    b.rig.obd.latched = true;
    try expectRaise(errors.ifh_0003, b.rig.obd.transmit(&ident5, true));
    try b.expectAllUsed();
}

test "a cancel from the cable ends the transmit as canceled, never as IFH-0003 or IFH-0009" {
    // Ruling P4-F2: libkline's cancel (TransmitCancel) makes the echo read answer cancelled.
    var b: Bench = undefined;
    try b.init(
        \\[{"op": "send", "hex": "8212F11A801F"}, {"op": "recv", "hex": "8212F11A801F"}, {"op": "recv", "hex": "82F1125A805F"},
        \\ {"op": "send", "hex": "8212F11A801F"}, {"op": "recv", "hex": "8212F11A801F"}, {"op": "recv", "hex": "82F1125A805F"}]
    , false);
    defer b.deinit();
    const o = &b.rig.obd;
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&fast_block));
    try testing.expect(o.transmitCancel(true));
    try testing.expectEqual(Transmit.canceled, o.transmit(&ident5, true));
    try testing.expectEqual(Reason.ok, o.lastReason());
    try testing.expect(o.transmitCancel(false));
    // A recorded cancelled answer, in the header read.
    var r: Bench = undefined;
    try r.init(fast_setter ++
        \\, {"op": "interbyte", "ms": 0}, {"op": "purge"}, {"op": "send", "hex": "8212F11A801F"},
        \\ {"op": "recv", "hex": "8212F11A801F", "want": 6, "timeout_ms": 120, "tel_end_ms": 30},
        \\ {"op": "recv", "hex": "", "want": 4, "timeout_ms": 1220, "tel_end_ms": 30, "reason": "cancelled"}]
    , true);
    defer r.deinit();
    try testing.expectEqual(SetResult.ok, try r.rig.obd.setCommParameter(&fast_block));
    try testing.expectEqual(Transmit.canceled, r.rig.obd.transmit(&ident5, true));
    try r.expectAllUsed();
    try testing.expectEqual(Reason.ok, r.rig.obd.lastReason());
}

/// Whether a transmit of the ident ended as cancelled.
fn transmitCanceled(o: *Obd) bool {
    return o.transmit(&ident5, true) == .canceled;
}

test "a job's std.Io cancel request ends the regeneration wait: canceled, nothing sent" {
    // Ruling P4-F2: the wait is looked at between its sleeps. Only the outcome is asserted
    // (ruling P4-R3); a lost request would wait the 60 s RegenTime, then send and fail the test.
    var b: Bench = undefined;
    try b.init("[]", false);
    defer b.deinit();
    const o = &b.rig.obd;
    var block = fast_block;
    block[3] = clock.max_wait_ms;
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&block));
    var system: clock.System = .{ .io = testing.io };
    o.clock = system.clock();
    o.last_response_ms = o.clock.monotonicMs();
    var f = try testing.io.concurrent(transmitCanceled, .{o});
    try testing.expect(f.cancel(testing.io));
    try testing.expectEqual(Reason.ok, o.lastReason());
}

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
    try testing.expect(!obd.for_tests.cancelRequested(o));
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

// L4, the retries (task 6).

/// The pending answer from 12 (`7F 1A 78`).
const pending12 = "83F1127F1A7897";

test "transmit: repeats 1 makes a second attempt after a timeout; the second attempt's calls start at inter-byte" {
    // Obd:3662: IFH-0009 is attempted again, the whole TransKwp2000 from its start: the
    // inter-byte time, the purge, the send and its echo again (the strict case "a retry that
    // succeeds"). The regeneration wait runs again too, from the last response, which the failed
    // attempt did not move: the first attempt waited it out, so the second sleeps nothing.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var s: Script = .init(a);
    try s.setter(&fast_block);
    try s.sendEchoed("8212F11A801F");
    try s.miss(4, 1220, 30);
    try s.sendEchoed("8212F11A801F");
    try s.answer(ident_answer, 1220);
    try s.setter(&fast_block);
    var b: Bench = undefined;
    try b.init(try s.json(), true);
    defer b.deinit();
    const o = &b.rig.obd;
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&fast_block));
    o.setCommRepeats(1);
    try expectResponse(ident_answer, o.transmit(&ident5, true));
    try testing.expectEqualSlices(u64, &.{20}, b.rig.fixed.slept.items);
    try testing.expectEqual(Reason.ok, o.lastReason());
    // CommRepeats outlives the transmit and the setter (only the interface's connect clears it).
    try testing.expectEqual(1, o.comm_repeats);
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&fast_block));
    try testing.expectEqual(1, o.comm_repeats);
    try b.expectAllUsed();
}

test "transmit: no retry after an echo failure" {
    // Obd:3671: IFH-0003 is an interface error and ends the loop: a missing echo, a wrong one,
    // and a send the binding refuses (latched), each one attempt whatever CommRepeats is.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var s: Script = .init(a);
    try s.setter(&fast_block);
    // Missing: drain with EchoTimeout.
    try s.send("8212F11A801F");
    try s.miss(6, 120, 30);
    // The first exchange of the open: read once more (README D80).
    try s.miss(6, 180, 30);
    try s.miss(trans_buffer_size, 120, 30);
    // Wrong: drain with TimeoutStd.
    try s.send("8212F11A801F");
    try s.recv("8212F11A8000", 120, 30);
    try s.miss(trans_buffer_size, 1220, 30);
    // Latched: the inter-byte time and the purge, no send.
    try s.add("{{\"op\": \"interbyte\", \"ms\": 0}}", .{});
    try s.add("{{\"op\": \"purge\"}}", .{});
    var b: Bench = undefined;
    try b.init(try s.json(), true);
    defer b.deinit();
    const o = &b.rig.obd;
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&fast_block));
    o.setCommRepeats(3);
    try expectRaise(errors.ifh_0003, o.transmit(&ident5, true));
    try expectRaise(errors.ifh_0003, o.transmit(&ident5, true));
    o.latched = true;
    try expectRaise(errors.ifh_0003, o.transmit(&ident5, true));
    try b.expectAllUsed();
}

test "transmit: RetryComm 0 makes one attempt whatever CommRepeats is" {
    // Obd:3653-3660: RetryComm "0" sets the repeats to 0 for this transmit; CommRepeats is kept.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var s: Script = .init(a);
    try s.setter(&fast_block);
    try s.sendEchoed("8212F11A801F");
    try s.miss(4, 1220, 30);
    // With RetryComm, the same CommRepeats: three attempts.
    for (0..3) |_| {
        try s.sendEchoed("8212F11A801F");
        try s.miss(4, 1220, 30);
    }
    var b: Bench = undefined;
    try b.init(try s.json(), true);
    defer b.deinit();
    const o = &b.rig.obd;
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&fast_block));
    o.setCommRepeats(2);
    try expectRaise(errors.ifh_0009, o.transmit(&ident5, false));
    // One attempt used: the three others' five calls each are left.
    try testing.expectEqual(15, b.rig.replay.remaining());
    try expectRaise(errors.ifh_0009, o.transmit(&ident5, true));
    try b.expectAllUsed();
}

/// A scripted attempt for `retryLoop`: answers `answers` in turn (the last one again once they
/// run out) and counts its calls. Its state is the attempt's (a function pointer carries none),
/// so every test reaches it through `run` alone, which sets all of it before the loop starts:
/// nothing one test leaves is seen by the next.
const Fake = struct {
    var answers: []const Transmit = &.{.{ .raise = errors.ifh_0009 }};
    var calls: u64 = 0;
    var sleeps: bool = false;

    const Ran = struct { got: Transmit, calls: u64 };

    /// `retryLoop` over the scripted attempt. `answers` must not be empty. With `sleep_first`,
    /// each attempt first sleeps `clock.max_wait_ms` on the Obd's clock (on clock.System a
    /// cancelation point: a cancel request ends it and stays pending).
    fn run(o: *Obd, list: []const Transmit, send_len: usize, retries: u32, sleep_first: bool) Ran {
        answers = if (list.len > 0) list else &.{.{ .raise = errors.ifh_0009 }};
        calls = 0;
        sleeps = sleep_first;
        const got = obd.for_tests.retryLoop(o, .bmw_fast, send_len, retries, attempt);
        return .{ .got = got, .calls = calls };
    }

    fn attempt(o: *Obd, _: params.Concept, _: usize) Transmit {
        if (sleeps) o.clock.sleep(clock.max_wait_ms);
        const t = answers[@min(calls, answers.len - 1)];
        calls += 1;
        return t;
    }
};

test "transmit: IFH-0011 from an attempt is reported as IFH-0010" {
    // Obd:3675 and :3681: IFH-0011 (an unknown interface) ends the loop, and is hidden as
    // IFH-0010. BMW-FAST's transmit never gives it; the loop is shown it by a scripted attempt.
    var b: Bench = undefined;
    try b.init("[]", false);
    defer b.deinit();
    const o = &b.rig.obd;
    const once = Fake.run(o, &.{.{ .raise = errors.ifh_0011 }}, 6, 5, false);
    try expectRaise(errors.ifh_0010, once.got);
    try testing.expectEqual(1, once.calls);
    // Reached after other errors too.
    const twice = Fake.run(o, &.{ .{ .raise = errors.ifh_0009 }, .{ .raise = errors.ifh_0011 } }, 6, 5, false);
    try expectRaise(errors.ifh_0010, twice.got);
    try testing.expectEqual(2, twice.calls);
}

test "transmit: a receive-only call is not retried" {
    // Obd:3679: with nothing to send the first error ends the loop.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var s: Script = .init(a);
    try s.setter(&fast_block);
    try s.miss(4, 1220, 30);
    var b: Bench = undefined;
    try b.init(try s.json(), true);
    defer b.deinit();
    const o = &b.rig.obd;
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&fast_block));
    o.setCommRepeats(3);
    try expectRaise(errors.ifh_0009, o.transmit(&.{}, true));
    try b.expectAllUsed();
    // Whatever the error is.
    const ran = Fake.run(o, &.{.{ .raise = errors.ifh_0006 }}, 0, 3, false);
    try expectRaise(errors.ifh_0006, ran.got);
    try testing.expectEqual(1, ran.calls);
}

test "retries: every error but IFH-0003 and IFH-0011 is attempted again, 1 + CommRepeats times; an answer, an exception or a cancel ends the loop at once" {
    var b: Bench = undefined;
    try b.init("[]", false);
    defer b.deinit();
    const o = &b.rig.obd;
    const Case = struct { answers: []const Transmit, retries: u32, calls: u64, want: Transmit };
    const failed: Transmit = .{ .failed = params.index_out_of_range };
    for ([_]Case{
        // IFH-0009 (and any code but the two) is attempted 1 + retries times; the last error is
        // the answer.
        .{ .answers = &.{.{ .raise = errors.ifh_0009 }}, .retries = 0, .calls = 1, .want = .{ .raise = errors.ifh_0009 } },
        .{ .answers = &.{.{ .raise = errors.ifh_0009 }}, .retries = 4, .calls = 5, .want = .{ .raise = errors.ifh_0009 } },
        .{ .answers = &.{ .{ .raise = errors.ifh_0009 }, .{ .raise = errors.ifh_0006 } }, .retries = 2, .calls = 3, .want = .{ .raise = errors.ifh_0006 } },
        // IFH-0003 ends it, after other errors too.
        .{ .answers = &.{ .{ .raise = errors.ifh_0009 }, .{ .raise = errors.ifh_0003 } }, .retries = 4, .calls = 2, .want = .{ .raise = errors.ifh_0003 } },
        // An answer ends it.
        .{ .answers = &.{ .{ .raise = errors.ifh_0009 }, .{ .response = "" } }, .retries = 4, .calls = 2, .want = .{ .response = "" } },
        // .NET's exception leaves ObdTrans; a cancel is never repeated (ruling P4-F2).
        .{ .answers = &.{failed}, .retries = 4, .calls = 1, .want = failed },
        .{ .answers = &.{ .{ .raise = errors.ifh_0009 }, .canceled }, .retries = 4, .calls = 2, .want = .canceled },
    }) |c| {
        const ran = Fake.run(o, c.answers, 6, c.retries, false);
        try testing.expectEqualDeep(c.want, ran.got);
        try testing.expectEqual(c.calls, ran.calls);
    }
}

test "retries: one transmit makes at most 256 attempts, whatever CommRepeats is; at the cap it ends with the last attempt's answer" {
    // Ruling P4-R12 a: a bound upstream lacks (see retryLoop). Scripted attempts: 255 failures
    // and then IFH-0006 end with IFH-0006 at the 256th; with a 257th answer that would succeed,
    // the cap still ends at the 256th, its error the answer.
    var b: Bench = undefined;
    try b.init("[]", false);
    defer b.deinit();
    const o = &b.rig.obd;
    try testing.expectEqual(256, Obd.max_attempts);
    var script: [257]Transmit = @splat(.{ .raise = errors.ifh_0009 });
    script[255] = .{ .raise = errors.ifh_0006 };
    script[256] = .{ .response = "" };
    for ([_]u32{ 255, 256, 300, 0x7FFFFFFE, 0x7FFFFFFF, 0xFFFFFFFE }) |retries| {
        errdefer std.debug.print("CommRepeats {d}\n", .{retries});
        const ran = Fake.run(o, &script, 6, retries, false);
        try expectRaise(errors.ifh_0006, ran.got);
        try testing.expectEqual(256, ran.calls);
    }
    // Below the cap the count is upstream's: 254 repeats, 255 attempts.
    const below = Fake.run(o, &script, 6, 254, false);
    try expectRaise(errors.ifh_0009, below.got);
    try testing.expectEqual(255, below.calls);
    // IFH-0011 at the cap is reported as IFH-0010, as after any last attempt.
    script[255] = .{ .raise = errors.ifh_0011 };
    try expectRaise(errors.ifh_0010, Fake.run(o, &script, 6, 0x7FFFFFFF, false).got);
    // 0xFFFFFFFF still wraps to no attempt (upstream's quirk, kept).
    const none = Fake.run(o, &script, 6, 0xFFFFFFFF, false);
    try testing.expectEqualDeep(Transmit{ .response = "" }, none.got);
    try testing.expectEqual(0, none.calls);
}

/// The script of a silent module for `attempts` attempts of the ident: each sent, echoed, and its
/// header never comes.
fn silentScript(a: std.mem.Allocator, attempts: usize) ![]const u8 {
    var s: Script = .init(a);
    try s.setter(&fast_block);
    for (0..attempts) |_| {
        try s.sendEchoed("8212F11A801F");
        try s.miss(4, 1220, 30);
    }
    return s.json();
}

test "retries: at a silent module CommRepeats 0x7FFFFFFF or 300 makes exactly 256 attempts and ends with the timeout's error; 255 is not cut short" {
    // On clock.Fixed (no cancel can come) and a strict replay of exactly 256 attempts: a 257th
    // would find no event (IFH-0003, not IFH-0009) and one fewer would leave events unused. The
    // regeneration wait is paid once (20 ms): a failed attempt does not move the last response.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const json = try silentScript(arena.allocator(), Obd.max_attempts);
    for ([_]u32{ 0x7FFFFFFF, 300, 255 }) |repeats| {
        errdefer std.debug.print("CommRepeats {d}\n", .{repeats});
        var b: Bench = undefined;
        try b.init(json, true);
        defer b.deinit();
        const o = &b.rig.obd;
        try testing.expectEqual(SetResult.ok, try o.setCommParameter(&fast_block));
        o.setCommRepeats(repeats);
        try expectRaise(errors.ifh_0009, o.transmit(&ident5, true));
        try b.expectAllUsed();
        try testing.expectEqualSlices(u64, &.{20}, b.rig.fixed.slept.items);
        try testing.expectEqual(Reason.ok, o.lastReason());
    }
}

test "retries: at a silent KWP2000* module CommRepeats 0x7FFFFFFF makes exactly 256 attempts and ends with IFH-0009; 255 is not cut short" {
    // KWP2000*'s missing header is IFH-0009 (Obd:4817), which ObdTrans attempts again as it does
    // BMW-FAST's (Obd:3662): the cap (ruling P4-R12 a) holds for this concept too. A strict
    // replay of exactly 256 attempts: a 257th would find no event (IFH-0003, not IFH-0009), one
    // fewer would leave events unused. Each attempt sets the block's inter-byte time again.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var s: Script = .init(a);
    try s.setterStar(&star_block);
    for (0..Obd.max_attempts) |_| {
        try s.sendEchoedStar(star_request_sent);
        try s.miss(4, 1220, 30);
    }
    const json = try s.json();
    for ([_]u32{ 0x7FFFFFFF, 255 }) |repeats| {
        errdefer std.debug.print("CommRepeats {d}\n", .{repeats});
        var b: Bench = undefined;
        try b.init(json, true);
        defer b.deinit();
        const o = &b.rig.obd;
        try testing.expectEqual(SetResult.ok, try o.setCommParameter(&star_block));
        o.setCommRepeats(repeats);
        try expectRaise(errors.ifh_0009, o.transmit(&star_request, true));
        try b.expectAllUsed();
        try testing.expectEqualSlices(u64, &.{20}, b.rig.fixed.slept.items);
        try testing.expectEqual(Reason.ok, o.lastReason());
    }
}

test "quirk: CommRepeats 0xFFFFFFFF makes no attempt, and the transmit answers an empty response" {
    // Obd:3662: `retries + 1` is C#'s unchecked UInt32 addition, 0 here, so the loop body never
    // runs and ObdTrans answers ERR_NONE with receiveLength 0: TransmitData succeeds with an
    // empty response and nothing reaches the cable. RetryComm 0 makes one attempt as usual.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var s: Script = .init(a);
    try s.setter(&fast_block);
    try s.sendEchoed("8212F11A801F");
    try s.answer(ident_answer, 1220);
    var b: Bench = undefined;
    try b.init(try s.json(), true);
    defer b.deinit();
    const o = &b.rig.obd;
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&fast_block));
    o.setCommRepeats(0xFFFFFFFF);
    try expectResponse("", o.transmit(&ident5, true));
    try expectResponse("", o.transmit(&.{}, true));
    try testing.expectEqual(0, b.rig.fixed.slept.items.len);
    try expectResponse(ident_answer, o.transmit(&ident5, false));
    try b.expectAllUsed();
}

test "retries: the pending addresses are forgotten by each attempt" {
    // TransKwp2000 clears Nr78Dict at the start of every attempt that sends (Obd:4117): after a
    // pending answer and then silence (IFH-0009, its header read with TimeoutNr78), the second
    // attempt reads its header with TimeoutStd.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var s: Script = .init(a);
    try s.setter(&fast_block);
    try s.sendEchoed("8212F11A801F");
    try s.answer(pending12, 1220);
    try s.miss(4, 5020, 30);
    try s.sendEchoed("8212F11A801F");
    try s.answer(ident_answer, 1220);
    var b: Bench = undefined;
    try b.init(try s.json(), true);
    defer b.deinit();
    const o = &b.rig.obd;
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&fast_block));
    o.setCommRepeats(1);
    try expectResponse(ident_answer, o.transmit(&ident5, true));
    try b.expectAllUsed();
}

test "retries: a job's std.Io cancel request is looked at before each repeat" {
    // Ruling P4-F2: an attempt that makes no cable call (here a scripted one) still ends with the
    // job. Each scripted attempt first sleeps on clock.System, which the cancel request ends and
    // leaves pending (Io.recancel), so the first attempt ends once the cancel has come, and the
    // look before the repeat must see it: one attempt, `canceled`. Bounded by attempts, never by
    // time (P4-R3): without that look every later sleep returns at once, the cap ends the loop
    // after 256 attempts with IFH-0009, and this test fails rather than hangs.
    var b: Bench = undefined;
    try b.init("[]", false);
    defer b.deinit();
    const o = &b.rig.obd;
    var system: clock.System = .{ .io = testing.io };
    o.clock = system.clock();
    var f = try testing.io.concurrent(retryCanceled, .{o});
    const ran = f.cancel(testing.io);
    try testing.expectEqual(Transmit.canceled, ran.got);
    try testing.expectEqual(1, ran.calls);
}

/// A loop of failing attempts under the largest count the cap allows, each attempt sleeping first.
fn retryCanceled(o: *Obd) Fake.Ran {
    return Fake.run(o, &.{.{ .raise = errors.ifh_0009 }}, 6, 0x7FFFFFFF, true);
}

test "dsr: a read the session fails is IFH-0019 and false" {
    // GetDsrState, Obd:2905: a failed read sets IFH-0019 and answers false; the state bytes say
    // low (0x30) with the error. A strict replay's mismatch, and no session (libkline's null
    // handle: Io, kept as the first failure).
    var b: Bench = undefined;
    try b.init(fast_setter ++
        \\, {"op": "dsr", "on": true}, {"op": "purge"}]
    , true);
    defer b.deinit();
    const o = &b.rig.obd;
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&fast_block));
    try testing.expectEqual(Dsr{ .state = true }, o.dsr());
    try testing.expectEqual(Dsr{ .raise = errors.ifh_0019 }, o.dsr());
    try testing.expectEqual(Reason.replay_mismatch, o.lastReason());
    _ = o.disconnect();
    o.clearReason();
    try testing.expectEqual(Dsr{ .raise = errors.ifh_0019 }, o.dsr());
    try testing.expectEqual(StateBytes{ .bytes = .{ 0x00, 0x30 }, .raise = errors.ifh_0019 }, o.stateBytes());
    try testing.expectEqual(Reason.io, o.lastReason());
}

test "dsr and the state bytes: high and low; read while latched with the session open, and after a refused concept" {
    // The binding's GetDsr checks no latch (KlineTransport.cs:313) and the line does not depend
    // on the concept (ruling P4-R9: a refused DS2 block leaves no transmit function). After the
    // latched session is closed a connect opens nothing, and the read is Io: IFH-0019. (The
    // refused declaration reaches no replay call: libkline's gate refuses it first.)
    var b: Bench = undefined;
    try b.init(
        \\[{"op": "dsr", "on": true}, {"op": "dsr", "on": false},
        \\ {"op": "dsr", "on": true}, {"op": "dsr", "on": false}]
    , true);
    defer b.deinit();
    const o = &b.rig.obd;
    try testing.expectEqual(StateBytes{ .bytes = .{ 0x00, 0x00 }, .raise = null }, o.stateBytes());
    try testing.expectEqual(StateBytes{ .bytes = .{ 0x00, 0x30 }, .raise = null }, o.stateBytes());
    try testing.expectEqual(SetResult{ .raise = errors.ifh_0041 }, try o.setCommParameter(&.{ 6, 9600, 0, 0, 0, 1200, 20, 10 }));
    try testing.expect(o.isLatched());
    try testing.expectEqual(Dsr{ .state = true }, o.dsr());
    try testing.expectEqual(Dsr{ .state = false }, o.dsr());
    try testing.expectEqual(null, b.rig.replay.mismatch());
    try testing.expectEqual(0, b.rig.replay.remaining());
    _ = o.disconnect();
    try testing.expect(!o.connect());
    try testing.expectEqual(Dsr{ .raise = errors.ifh_0019 }, o.dsr());
    try testing.expectEqual(1, b.rig.replay.opens());
}

// L5, KWP2000* (task 7).

/// The KWP2000* link cases' block: 9600 8E1, TimeoutStd 1200, RegenTime 20, TimeoutTelEnd 10,
/// inter-byte 5, RetryNr78 2, TimeoutNr78 5000.
const star_block = [_]u32{ 0x010D, 9600, 1200, 20, 10, 5, 2, 5000 };
/// The link cases' KWP2000* request without its checksum, and as it is sent (XOR C3).
const star_request = [_]u8{ 0xB8, 0x12, 0xF1, 0x02, 0x1A, 0x80 };
const star_request_sent = "B812F1021A80C3";
/// The answer from 12, and 12's and 13's pending answers (`7F 1A 78`).
const star_answer = "B8F112025A8083";
const star_pending12 = "B8F112037F1A7845";
const star_pending13 = "B8F113037F1A7844";

test "telLengthKwp2000S is byte 3 plus 4, whatever byte 0 holds" {
    // Obd:4861: one header form. Byte 0's low 6 bits (BMW-FAST's length) and bytes 4 and 5 (its
    // 16-bit form) play no part.
    var b: [trans_buffer_size]u8 = @splat(0);
    b[0..6].* = .{ 0xB8, 0x12, 0xF1, 0x02, 0x1A, 0x80 };
    try testing.expectEqual(6, telLengthKwp2000S(&b));
    for ([_]u8{ 0x00, 0x02, 0x3F, 0x80, 0xBF, 0xC0, 0xFF }) |first| {
        b[0] = first;
        try testing.expectEqual(6, telLengthKwp2000S(&b));
    }
    // Byte 3 at its edges: 0 is a header with no data (4), 0xFF the longest (259); neither form
    // of BMW-FAST is read when byte 3 is 0.
    b[3] = 0x00;
    b[4] = 0x07;
    b[5] = 0xFF;
    try testing.expectEqual(4, telLengthKwp2000S(&b));
    b[3] = 0xFF;
    try testing.expectEqual(259, telLengthKwp2000S(&b));
    // The checksum's index (the length) is inside the buffer for every byte 3.
    for (0..256) |v| {
        b[3] = @intCast(v);
        try testing.expect(telLengthKwp2000S(&b) < trans_buffer_size);
    }
}

test "checksumXor over a telegram" {
    // CalcChecksumXor, Obd:4984: the golden cases' request and answer.
    try testing.expectEqual(0xC3, checksumXor(&star_request));
    try testing.expectEqual(0x83, checksumXor(&.{ 0xB8, 0xF1, 0x12, 0x02, 0x5A, 0x80 }));
    try testing.expectEqual(0x45, checksumXor(&.{ 0xB8, 0xF1, 0x12, 0x03, 0x7F, 0x1A, 0x78 }));
    try testing.expectEqual(0, checksumXor(&.{}));
    // Not the sum: BMW-FAST's checksum of the same bytes differs.
    try testing.expect(checksumSum(&star_request) != checksumXor(&star_request));
    // A byte twice cancels out.
    try testing.expectEqual(0, checksumXor(&.{ 0xA5, 0xA5 }));
}

test "KWP2000*: the inter-byte time of the block is set before each send" {
    // The interbyte events of the golden case "KWP2000*: answered": the setter asks the line for
    // 0 (Obd:900); SendData then sets ParInterbyteTime, the block's element 5, before the purge
    // and the send (Obd:4782, through the binding's InterfaceSetInterByteTimeFunc).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const cases = try link_cases.readLinkCases(a, @embedFile("link_cases"));
    const answered = for (cases) |c| {
        if (std.mem.eql(u8, c.name, "KWP2000*: answered")) break c;
    } else return error.TestUnexpectedResult;
    var ops: std.ArrayList([]const u8) = .empty;
    var interbyte: std.ArrayList(i64) = .empty;
    for (answered.strict) |e| {
        const op = e.object.get("op").?.string;
        try ops.append(a, op);
        if (std.mem.eql(u8, op, "interbyte")) try interbyte.append(a, e.object.get("ms").?.integer);
    }
    try testing.expectEqualSlices(i64, &.{ 0, 5 }, interbyte.items);
    try testing.expectEqualStrings("interbyte", ops.items[5]);
    try testing.expectEqualStrings("purge", ops.items[6]);
    try testing.expectEqualStrings("send", ops.items[7]);

    // On this link: before every send, a second request's and a repeat's too (each attempt is
    // the whole TransKwp2000S again); a receive only sends nothing and sets nothing; a negative
    // inter-byte time is 0 at the binding (`Math.Max`, KlineTransport.cs:222), int.MaxValue is
    // passed on.
    var s: Script = .init(a);
    try s.setterStar(&star_block);
    try s.sendEchoedStar(star_request_sent);
    try s.answer(star_answer, 1220);
    try s.sendEchoedStar(star_request_sent);
    try s.miss(4, 1220, 30);
    try s.sendEchoedStar(star_request_sent);
    try s.answer(star_answer, 1220);
    try s.answer(star_answer, 1220);
    var minus = star_block;
    minus[5] = 0xFFFFFFFF;
    try s.setterStar(&minus);
    try s.sendBy(star_request_sent, 0);
    try s.recv(star_request_sent, 120, 30);
    try s.answer(star_answer, 1220);
    var most = star_block;
    most[5] = 0x7FFFFFFF;
    try s.setterStar(&most);
    try s.sendBy(star_request_sent, 0x7FFFFFFF);
    try s.recv(star_request_sent, 120, 30);
    try s.answer(star_answer, 1220);
    var b: Bench = undefined;
    try b.init(try s.json(), true);
    defer b.deinit();
    const o = &b.rig.obd;
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&star_block));
    try expectResponse(star_answer, o.transmit(&star_request, true));
    o.setCommRepeats(1);
    try expectResponse(star_answer, o.transmit(&star_request, true));
    try expectResponse(star_answer, o.transmit(&.{}, true));
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&minus));
    try testing.expectEqual(-1, o.par().interbyte_time);
    try expectResponse(star_answer, o.transmit(&star_request, true));
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&most));
    try expectResponse(star_answer, o.transmit(&star_request, true));
    try b.expectAllUsed();
}

test "KWP2000*: the header is 4 bytes, the rest byte 3 + 1 with TimeoutTelEnd; byte 3 of 0x00 and 0xFF; any first byte; a response that ends mid-header or mid-tail is IFH-0009" {
    // Obd:4814-4826: no first-byte check (BMW-FAST's Obd:4171 has no counterpart), no 16-bit
    // form, and a missing header or tail is IFH-0009 with no drain read.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    // Byte 3 = 0xFF: 255 data bytes and the checksum, 260 in all.
    const long = try a.alloc(u8, 260);
    long[0..4].* = .{ 0xC0, 0xF1, 0x12, 0xFF };
    for (long[4..259], 0..) |*v, i| v.* = @truncate(i);
    long[259] = checksumXor(long[0..259]);
    const long_hex = try hexOf(a, long);
    var s: Script = .init(a);
    try s.setterStar(&star_block);
    // Byte 3 = 0, first byte 00: the tail is the checksum alone.
    try s.recv("00F11200", 1220, 30);
    try s.recv("E3", 30, 30);
    // First byte 42 (not 10xxxxxx), one data byte.
    try s.recv("42F11201", 1220, 30);
    try s.recv("AA0A", 30, 30);
    try s.recv(long_hex[0..8], 1220, 30);
    try s.recv(long_hex[8..], 30, 30);
    // Ends inside its header: 2 of 4 bytes, then the timeout. No drain.
    try s.add("{{\"op\": \"recv\", \"hex\": \"B8F1\", \"want\": 4, \"timeout_ms\": 1220, \"tel_end_ms\": 30, \"reason\": \"timeout\"}}", .{});
    // Ends inside its tail: 1 of 3 bytes. No drain.
    try s.recv("B8F11202", 1220, 30);
    try s.add("{{\"op\": \"recv\", \"hex\": \"5A\", \"want\": 3, \"timeout_ms\": 30, \"tel_end_ms\": 30, \"reason\": \"timeout\"}}", .{});
    // After a request, the same reads.
    try s.sendEchoedStar(star_request_sent);
    try s.recv("00F11200", 1220, 30);
    try s.recv("E3", 30, 30);
    var b: Bench = undefined;
    try b.init(try s.json(), true);
    defer b.deinit();
    const o = &b.rig.obd;
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&star_block));
    try expectResponse("00F11200E3", o.transmit(&.{}, true));
    try expectResponse("42F11201AA0A", o.transmit(&.{}, true));
    try expectResponse(long_hex, o.transmit(&.{}, true));
    try expectRaise(errors.ifh_0009, o.transmit(&.{}, true));
    try expectRaise(errors.ifh_0009, o.transmit(&.{}, true));
    try expectResponse("00F11200E3", o.transmit(&star_request, true));
    try b.expectAllUsed();
    try testing.expectEqual(Reason.ok, o.lastReason());
}

test "KWP2000*: a header that ends after 1 or 3 bytes, or a 0xFF tail that ends early, is IFH-0009 with no drain; an echo longer than the request leaves its extra byte to the header read" {
    // Obd:4814-4825 (task 7's review, Minor 2): every short read is IFH-0009 with no drain read.
    // An echo is read for exactly the request's length (Obd:4790), so a byte the cable echoed
    // beyond it is the first byte of the header read, as upstream reads it: here byte 3 of that
    // header is the answer's 0x12, the tail wants 0x12 + 1 bytes, and the answer runs short.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var s: Script = .init(a);
    try s.setterStar(&star_block);
    try s.add("{{\"op\": \"recv\", \"hex\": \"B8\", \"want\": 4, \"timeout_ms\": 1220, \"tel_end_ms\": 30, \"reason\": \"timeout\"}}", .{});
    try s.add("{{\"op\": \"recv\", \"hex\": \"B8F112\", \"want\": 4, \"timeout_ms\": 1220, \"tel_end_ms\": 30, \"reason\": \"timeout\"}}", .{});
    try s.recv("C0F112FF", 1220, 30);
    try s.add("{{\"op\": \"recv\", \"hex\": \"00010203040506070809\", \"want\": 256, \"timeout_ms\": 30, \"tel_end_ms\": 30, \"reason\": \"timeout\"}}", .{});
    try s.sendEchoedStar(star_request_sent);
    try s.recv("C3B8F112", 1220, 30);
    try s.add("{{\"op\": \"recv\", \"hex\": \"025A8083\", \"want\": 19, \"timeout_ms\": 30, \"tel_end_ms\": 30, \"reason\": \"timeout\"}}", .{});
    var b: Bench = undefined;
    try b.init(try s.json(), true);
    defer b.deinit();
    const o = &b.rig.obd;
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&star_block));
    try expectRaise(errors.ifh_0009, o.transmit(&.{}, true));
    try expectRaise(errors.ifh_0009, o.transmit(&.{}, true));
    try expectRaise(errors.ifh_0009, o.transmit(&.{}, true));
    try expectRaise(errors.ifh_0009, o.transmit(&star_request, true));
    try b.expectAllUsed();
    try testing.expectEqual(Reason.ok, o.lastReason());
}

test "KWP2000*: a TimeoutStd or TimeoutNr78 of -1 or int.MaxValue reaches libkline as the binding clamps it" {
    // Task 7's review, Minor 2: the header's timeouts under KWP2000*, through receiveData (+20,
    // wrapping as C#'s int does, then the binding's Math.Max(0, …), KlineTransport.cs:343).
    // -1 + 20 is 19; int.MaxValue + 20 wraps negative and is 0.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var minus = star_block;
    minus[2] = 0xFFFFFFFF;
    minus[7] = 0xFFFFFFFF;
    var most = star_block;
    most[2] = 0x7FFFFFFF;
    most[7] = 0x7FFFFFFF;
    var s: Script = .init(a);
    for ([_][]const u32{ &minus, &most }, [_]i64{ 19, 0 }) |block, t| {
        try s.setterStar(block);
        // TimeoutStd for the first header; TimeoutNr78 once 12 is pending.
        try s.sendEchoedStar(star_request_sent);
        try s.answer(star_pending12, t);
        try s.answer(star_answer, t);
    }
    var b: Bench = undefined;
    try b.init(try s.json(), true);
    defer b.deinit();
    const o = &b.rig.obd;
    for ([_][]const u32{ &minus, &most }) |block| {
        try testing.expectEqual(SetResult.ok, try o.setCommParameter(block));
        try expectResponse(star_answer, o.transmit(&star_request, true));
    }
    try b.expectAllUsed();
}

test "KWP2000*: a request shorter than its header, or whose length byte disagrees with it, is handled as upstream handles it; no request reaches .NET's exception" {
    // Ruling P4-F4 for TransKwp2000S: the length is byte 3 of the persistent send buffer plus 4
    // (Obd:4769), so a request shorter than 4 bytes takes byte 3 from an earlier one. The length
    // is at most 259, so the checksum's index is always inside the buffer: where BMW-FAST's
    // header can say 0x800 (.NET's exception, ruling P4-R11 a), no KWP2000* request can.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var s: Script = .init(a);
    try s.setterStar(&star_block);
    const sent = [_][]const u8{
        star_request_sent,
        // "B9" alone: bytes 1 to 5 are the first request's; its checksum C3 at 6 is overwritten.
        "B912F1021A80C2",
        // Longer than byte 3 says (1: five bytes): the checksum 40 is written over byte 5 (80);
        // byte 6, AA, stays in the buffer, unsent.
        "B812F1011A40",
        // Three bytes: byte 3 (01) and byte 4 (1A) are the third request's.
        "C013F1011A39",
    };
    for (sent) |hex| {
        try s.sendEchoedStar(hex);
        try s.miss(4, 1220, 30);
    }
    var b: Bench = undefined;
    try b.init(try s.json(), true);
    defer b.deinit();
    const o = &b.rig.obd;
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&star_block));
    for ([_][]const u8{ &star_request, &.{0xB9}, &.{ 0xB8, 0x12, 0xF1, 0x01, 0x1A, 0x80, 0xAA }, &.{ 0xC0, 0x13, 0xF1 } }) |request| {
        try expectRaise(errors.ifh_0009, o.transmit(request, true));
    }
    try b.expectAllUsed();

    // Byte 3 = 0xFF on a fresh link (the buffer starts zeroed): 260 bytes sent, the checksum at
    // index 259. A 0x800-byte request is taken whole and sends the same 260 bytes; with a
    // by-user checksum byte 259 is sent as the buffer holds it. (Byte 0 is 80 and byte 4 1A:
    // libkline's gate reads a frame both ways, and BMW-FAST's reading must be a read too.)
    const head = [_]u8{ 0x80, 0x12, 0xF1, 0xFF, 0x1A };
    var want: [260]u8 = @splat(0);
    want[0..5].* = head;
    want[259] = 0x86;
    const want_hex = try hexOf(a, &want);
    const big = try a.alloc(u8, trans_buffer_size);
    @memset(big, 0);
    big[0..5].* = head;
    big[259] = 0x5A;
    // Flags 0 (element 21): bit 0 clear is by-user.
    const by_user = star_block ++ [_]u32{0} ** 13 ++ [_]u32{0};
    var f: Script = .init(a);
    try f.setterStar(&star_block);
    try f.sendEchoedStar(want_hex);
    try f.miss(4, 1220, 30);
    try f.sendEchoedStar(want_hex);
    try f.miss(4, 1220, 30);
    try f.setterStar(&by_user);
    want[259] = 0x5A;
    try f.sendEchoedStar(try hexOf(a, &want));
    try f.miss(4, 1220, 30);
    var n: Bench = undefined;
    try n.init(try f.json(), true);
    defer n.deinit();
    const no = &n.rig.obd;
    try testing.expectEqual(SetResult.ok, try no.setCommParameter(&star_block));
    try expectRaise(errors.ifh_0009, no.transmit(&head, true));
    // The checksum 86 is written over the copy of `big`'s byte 259 (5A) in the send buffer.
    try expectRaise(errors.ifh_0009, no.transmit(big, true));
    try testing.expectEqual(SetResult.ok, try no.setCommParameter(&by_user));
    try testing.expect(no.par().checksum.by_user);
    try expectRaise(errors.ifh_0009, no.transmit(big, true));
    try n.expectAllUsed();
}

test "KWP2000*: the checksum flags: by-user sends the request as given, no-check takes a wrong checksum" {
    // Element 21 of a block of 22 or more (Obd:780), EvalChecksumPar (Obd:3013): bit 0 clear is
    // by-user, bit 1 set is no-check. A wrong checksum is otherwise IFH-0009 after a drain read
    // with the header's timeout (Obd:4830-4834; the golden "KWP2000*: bad checksum").
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const flags = struct {
        fn block(v: u32) [22]u32 {
            return star_block ++ [_]u32{0} ** 13 ++ [_]u32{v};
        }
    };
    const user_no_check = flags.block(2);
    const checked = flags.block(1);
    var s: Script = .init(a);
    try s.setterStar(&user_no_check);
    // By-user: the request's own last byte (FF) is sent as its checksum.
    try s.sendEchoedStar("B812F1021A80FF");
    try s.answer("B8F112025A8084", 1220);
    try s.setterStar(&checked);
    try s.sendEchoedStar(star_request_sent);
    try s.answer("B8F112025A8084", 1220);
    try s.miss(trans_buffer_size, 1220, 30);
    var b: Bench = undefined;
    try b.init(try s.json(), true);
    defer b.deinit();
    const o = &b.rig.obd;
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&user_no_check));
    try expectResponse("B8F112025A8084", o.transmit(&.{ 0xB8, 0x12, 0xF1, 0x02, 0x1A, 0x80, 0xFF }, true));
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&checked));
    try expectRaise(errors.ifh_0009, o.transmit(&star_request, true));
    try b.expectAllUsed();
}

test "KWP2000*: response pending: TimeoutNr78 for the next header, counted per source address; past RetryNr78 the pending telegram is the response; no NR21 or NR23 handling" {
    // Obd:4838-4852, with Nr78DictAdd (Obd:3719) as BMW-FAST's.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var zero = star_block;
    zero[6] = 0;
    var s: Script = .init(a);
    try s.setterStar(&star_block);
    // 13 pending, then 12's answer: the transmit ends; 13 is still pending, so a receive only
    // waits TimeoutNr78 (5000 + 20) for its header, and 14's answer leaves 13 pending.
    try s.sendEchoedStar(star_request_sent);
    try s.answer(star_pending13, 1220);
    try s.answer(star_answer, 5020);
    try s.answer("B8F114025A8085", 5020);
    // A request forgets the pending addresses (Obd:4768): TimeoutStd again. 7F 1A 21 (busy)
    // is an answer like any other: TransKwp2000S repeats nothing.
    try s.sendEchoedStar(star_request_sent);
    try s.answer("B8F112037F1A211C", 1220);
    // Byte 3 = 3 but not 7F at byte 4: an answer.
    try s.sendEchoedStar(star_request_sent);
    try s.answer("B8F112037E1A7844", 1220);
    // RetryNr78 0: the second pending answer from 12 drops it, and is the response.
    try s.setterStar(&zero);
    try s.sendEchoedStar(star_request_sent);
    try s.answer(star_pending12, 1220);
    try s.answer(star_pending12, 5020);
    var b: Bench = undefined;
    try b.init(try s.json(), true);
    defer b.deinit();
    const o = &b.rig.obd;
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&star_block));
    try expectResponse(star_answer, o.transmit(&star_request, true));
    try testing.expect(obd.for_tests.nr78Any(o));
    try expectResponse("B8F114025A8085", o.transmit(&.{}, true));
    try testing.expect(obd.for_tests.nr78Any(o));
    try expectResponse("B8F112037F1A211C", o.transmit(&star_request, true));
    try expectResponse("B8F112037E1A7844", o.transmit(&star_request, true));
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&zero));
    try expectResponse(star_pending12, o.transmit(&star_request, true));
    try b.expectAllUsed();
}

test "KWP2000*: a missing echo is IFH-0003 after a drain read with EchoTimeout, and is not retried; latched, the send makes no libkline call" {
    // Obd:4790-4795 (the wrong echo is the golden "KWP2000*: wrong echo"). IFH-0003 ends
    // ObdTrans's loop (Obd:3669) whatever CommRepeats is. Latched (ruling P4-F3): the inter-byte
    // time and the purge reach libkline, the send does not, IFH-0003.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var s: Script = .init(a);
    try s.setterStar(&star_block);
    try s.sendBy(star_request_sent, 5);
    try s.miss(7, 120, 30);
    // The first exchange of the open: read once more (README D80).
    try s.miss(7, 180, 30);
    try s.miss(trans_buffer_size, 120, 30);
    try s.add("{{\"op\": \"interbyte\", \"ms\": 5}}", .{});
    try s.add("{{\"op\": \"purge\"}}", .{});
    var b: Bench = undefined;
    try b.init(try s.json(), true);
    defer b.deinit();
    const o = &b.rig.obd;
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&star_block));
    o.setCommRepeats(3);
    try expectRaise(errors.ifh_0003, o.transmit(&star_request, true));
    o.latched = true;
    try expectRaise(errors.ifh_0003, o.transmit(&star_request, true));
    try b.expectAllUsed();
}

test "KWP2000*: a cancel at the regeneration wait, the echo, the header or the tail ends the transmit as canceled, never as an EDIABAS error" {
    // Ruling P4-F2. Recorded cancelled reads (strict), libkline's TransmitCancel, and a job's
    // std.Io cancel during the regeneration wait (outcome only, ruling P4-R3).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var s: Script = .init(a);
    try s.setterStar(&star_block);
    try s.sendBy(star_request_sent, 5);
    try s.add("{{\"op\": \"recv\", \"hex\": \"\", \"want\": 7, \"timeout_ms\": 120, \"tel_end_ms\": 30, \"reason\": \"cancelled\"}}", .{});
    try s.sendEchoedStar(star_request_sent);
    try s.add("{{\"op\": \"recv\", \"hex\": \"\", \"want\": 4, \"timeout_ms\": 1220, \"tel_end_ms\": 30, \"reason\": \"cancelled\"}}", .{});
    try s.sendEchoedStar(star_request_sent);
    try s.recv("B8F11202", 1220, 30);
    try s.add("{{\"op\": \"recv\", \"hex\": \"\", \"want\": 3, \"timeout_ms\": 30, \"tel_end_ms\": 30, \"reason\": \"cancelled\"}}", .{});
    var b: Bench = undefined;
    try b.init(try s.json(), true);
    defer b.deinit();
    const o = &b.rig.obd;
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&star_block));
    o.setCommRepeats(3);
    for (0..3) |_| try testing.expectEqual(Transmit.canceled, o.transmit(&star_request, true));
    try b.expectAllUsed();
    try testing.expectEqual(Reason.ok, o.lastReason());

    var l: Bench = undefined;
    try l.init("[" ++ "{\"op\": \"send\", \"hex\": \"B812F1021A80C3\"}, {\"op\": \"recv\", \"hex\": \"B812F1021A80C3\"}, {\"op\": \"recv\", \"hex\": \"B8F112025A8083\"}" ++ "]", false);
    defer l.deinit();
    try testing.expectEqual(SetResult.ok, try l.rig.obd.setCommParameter(&star_block));
    try testing.expect(l.rig.obd.transmitCancel(true));
    try testing.expectEqual(Transmit.canceled, l.rig.obd.transmit(&star_request, true));
    try testing.expectEqual(Reason.ok, l.rig.obd.lastReason());

    var w: Bench = undefined;
    try w.init("[]", false);
    defer w.deinit();
    var block = star_block;
    block[3] = clock.max_wait_ms;
    try testing.expectEqual(SetResult.ok, try w.rig.obd.setCommParameter(&block));
    var system: clock.System = .{ .io = testing.io };
    w.rig.obd.clock = system.clock();
    w.rig.obd.last_response_ms = w.rig.obd.clock.monotonicMs();
    var f = try testing.io.concurrent(starTransmitCanceled, .{&w.rig.obd});
    try testing.expect(f.cancel(testing.io));
    try testing.expectEqual(Reason.ok, w.rig.obd.lastReason());
}

/// Whether a transmit of the KWP2000* request ended as cancelled.
fn starTransmitCanceled(o: *Obd) bool {
    return o.transmit(&star_request, true) == .canceled;
}

test "KWP2000*: the regeneration wait is counted from the last response, as BMW-FAST's" {
    // Obd:4777, the statement TransKwp2000 has (shared, `sendEchoed`).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var s: Script = .init(arena.allocator());
    try s.setterStar(&star_block);
    for (0..2) |_| {
        try s.sendEchoedStar(star_request_sent);
        try s.answer(star_answer, 1220);
    }
    var b: Bench = undefined;
    try b.init(try s.json(), true);
    defer b.deinit();
    const o = &b.rig.obd;
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&star_block));
    try expectResponse(star_answer, o.transmit(&star_request, true));
    b.rig.fixed.mono_ms += 5;
    try expectResponse(star_answer, o.transmit(&star_request, true));
    try testing.expectEqualSlices(u64, &.{ 20, 15 }, b.rig.fixed.slept.items);
    try b.expectAllUsed();
}

test "quirk: after the 7-value KWP2000* block threw, a transmit runs TransKwp2000S on the state the throw left, and libkline refuses its send" {
    // Obd:790 sets TransKwp2000S before Obd:795 throws, so ParTransmitFunc is KWP2000*'s; the
    // setter made no line call, and TimeoutNr78 and RetryNr78 hold the reset's 0. Upstream's
    // transmit would send the request on whatever line the port had. Here the transmit runs
    // as upstream's does up to the send (its inter-byte time of 5 and the purge), and
    // libkline's gate refuses the send: no line was set for KWP2000* (what send, reason
    // line_settings). The send is IFH-0003, the link latches, the hook is called once with the
    // refusal, and nothing was sent.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var s: Script = .init(arena.allocator());
    try s.add("{{\"op\": \"concept\", \"params\": [269, 9600, 1200, 20, 10, 5, 2]}}", .{});
    try s.add("{{\"op\": \"interbyte\", \"ms\": 5}}", .{});
    try s.add("{{\"op\": \"purge\"}}", .{});
    var b: Bench = undefined;
    try b.init(try s.json(), true);
    defer b.deinit();
    const o = &b.rig.obd;
    var seen: HookSeen = .{};
    o.refused_hook = .{ .ctx = &seen, .f = HookSeen.f };
    try testing.expect(try o.setCommParameter(&.{ 0x010D, 9600, 1200, 20, 10, 5, 2 }) == .failed);
    try testing.expectEqual(@as(?params.Concept, .kwp2000_star), o.par().transmit);
    try testing.expect(!o.isLatched());
    try expectRaise(errors.ifh_0003, o.transmit(&star_request, true));
    try b.expectAllUsed();
    try testing.expect(o.isLatched());
    try testing.expectEqual(Reason.gate_refused, o.lastReason());
    const info = o.refusal().?;
    try testing.expect(info.what == .send and info.reason == .line_settings and info.concept.? == 0x010D);
    var sent: [7]u8 = undefined;
    try testing.expectEqualSlices(u8, try std.fmt.hexToBytes(&sent, star_request_sent), info.frame[0..info.frame_len]);
    try testing.expectEqual(1, seen.calls);
    try testing.expectEqual(@as(?Reason, .gate_refused), seen.reason);
    try testing.expect(!seen.info_null);
    try testing.expect(o.disconnect());
    try testing.expectEqual(0, o.sentFrames().len);
}

// ---- the sent log (S5, README D73) --------------------------------------------------------

test "disconnect keeps each session's sent frames, in order, across a reconnect" {
    var b: Bench = undefined;
    try b.init(fast_setter ++ ", {\"op\": \"interbyte\", \"ms\": 0}, {\"op\": \"purge\"}, {\"op\": \"send\", \"hex\": \"8212F11A801F\"}]", false);
    defer b.deinit();
    const o = &b.rig.obd;
    try testing.expectEqual(1, o.sessions_opened);
    _ = try o.setCommParameter(&fast_block);
    try testing.expectEqual(Done.ok, o.sendData(&ident, 0));
    // Not in until the session is handed back.
    try testing.expectEqual(0, o.sentFrames().len);
    try testing.expect(o.disconnect());
    try testing.expectEqual(1, o.sentFrames().len);
    try testing.expect(o.connect());
    try testing.expectEqual(2, o.sessions_opened);
    try testing.expect(o.disconnect());
    const sent = o.sentFrames();
    try testing.expectEqual(1, sent.len);
    try testing.expectEqualSlices(u8, &ident, sent[0].bytes);
    try testing.expectEqual(@as(?u32, 0x010F), sent[0].concept);
    try testing.expectEqual(SentStatus.sent, sent[0].status);
    try testing.expect(!o.sent_overflow);
}

/// What an onRefused hook was given.
const HookSeen = struct {
    calls: u32 = 0,
    reason: ?Reason = null,
    info_null: bool = false,

    fn f(ctx: *anyopaque, reason: Reason, info: ?RefusalInfo) void {
        const self: *HookSeen = @ptrCast(@alignCast(ctx));
        self.calls += 1;
        self.reason = reason;
        self.info_null = info == null;
    }
};

test "a send libkline cannot log (not_recorded) latches the link: lastReason says so, the hook is called once, and nothing more reaches libkline" {
    var b: Bench = undefined;
    try b.init(fast_setter ++ ", {\"op\": \"interbyte\", \"ms\": 0}, {\"op\": \"purge\"}, {\"op\": \"send\", \"hex\": \"8212F11A801F\"}]", true);
    defer b.deinit();
    const o = &b.rig.obd;
    var seen: HookSeen = .{};
    o.refused_hook = .{ .ctx = &seen, .f = HookSeen.f };
    _ = try o.setCommParameter(&fast_block);
    o.session.?.max_frames = 0;
    try testing.expectEqual(Done.failed, o.sendData(&ident, 0));
    try testing.expect(o.isLatched());
    try testing.expectEqual(Reason.not_recorded, o.lastReason());
    try testing.expectEqual(1, seen.calls);
    try testing.expectEqual(@as(?Reason, .not_recorded), seen.reason);
    try testing.expect(seen.info_null);
    // The send event was not used: libkline wrote nothing.
    try testing.expectEqual(1, b.rig.replay.remaining());
    try testing.expectEqual(null, b.rig.replay.mismatch());
    // Latched for the link's life: a connect after a hang-up opens nothing.
    try testing.expect(o.disconnect());
    try testing.expect(!o.connect());
    try testing.expectEqual(1, o.sessions_opened);
    try testing.expectEqual(1, seen.calls);
    try testing.expectEqual(Reason.not_recorded, o.lastReason());
    try testing.expect(latches(.not_recorded) and latches(.gate_refused) and !latches(.io));
}
