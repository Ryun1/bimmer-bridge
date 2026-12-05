//! L2, the link over a session: EdInterfaceObd's external-transport state (EdInterfaceObd.cs,
//! `Obd:` below; EdiabasLib at the pinned commit) as the .NET binding wires it to libkline
//! (engine/EdiabasLib.Native/KlineInterface.cs and KlineTransport.cs). This layer is the
//! communication-parameter setter that declares the block to libkline and sets the line, and the
//! raw send and receive the transmit functions (tasks 5 to 7) are built on.
//!
//! An `Obd` is the interface's state, not a session's: it lives as long as the interface (one per
//! live interface, ruling P4-F19) and holds a session only between a connect and a disconnect.
//! What KlineTransport keeps for its life is kept here the same way: the first failure, the latch
//! and the first refusal outlive the session that met them (P4-F3), so a refusal is never
//! forgotten by closing the session it happened on, and once latched a connect opens nothing.
//! Because the latch lives here and nowhere else, the live interface (task 8) must keep exactly
//! one `Obd` for the interface's whole life (ruling P4-R10 c): a new `Obd` starts unlatched.
//!
//! The session comes from an `Opener`. The only opener in this engine is testing/replay.zig's,
//! which opens a recording; nothing here opens a device (the structure tests in src/root.zig).
//!
//! Every cable call goes through KlineTransport's rules (`check`): the first failure that is not a
//! timeout is kept, a gate refusal latches, and a call with no session is libkline's null handle,
//! `Io`. One rule is this engine's (ruling P4-F2): a cancel is never a failure. A cancelled
//! receive (libkline's `cancelled`, or the job's std.Io cancel request seen before a cable call)
//! is reported as `canceled`, is not kept as the first failure, and is never an EDIABAS error.

const std = @import("std");
const kline = @import("kline");
const clock = @import("../interp/clock.zig");
const errors = @import("../interp/errors.zig");
const params = @import("params.zig");

const Session = kline.Session;
const Reason = kline.session.Reason;
const RefusalInfo = kline.session.RefusalInfo;
const LineSettings = kline.port.LineSettings;

/// TransBufferSize, Obd:113: the send and receive buffers' size.
pub const trans_buffer_size = 0x800;
/// AddRecTimeout, Obd:158: added to both timeouts of every receive (Obd:3389). Upstream reads it
/// from the config property ObdAddRecTimeout (Obd:358), which the .NET engine never sets.
pub const add_rec_timeout = 20;
/// EchoTimeout, Obd:164: how long the transmit waits for the cable's echo of a request.
pub const echo_timeout = 100;

/// What an opener answers: an open session, or libkline's reason for the open that failed
/// (KlineTransport.Connect, KlineTransport.cs:250-253).
pub const OpenResult = union(enum) { session: *Session, failed: Reason };

/// Where an `Obd` gets its session at connect and gives it back at disconnect. The opener owns
/// the session: `closeFn` closes it (and keeps whatever it wants of it first, as KlineTransport's
/// Disconnect keeps the replay's mismatch and remaining count, KlineTransport.cs:272-273). Plan 5's
/// opener opens the device; this plan has only testing/replay.zig's.
pub const Opener = struct {
    ctx: *anyopaque,
    openFn: *const fn (ctx: *anyopaque) OpenResult,
    closeFn: *const fn (ctx: *anyopaque, session: *Session) void,

    pub fn openSession(self: Opener) OpenResult {
        return self.openFn(self.ctx);
    }

    pub fn close(self: Opener, session: *Session) void {
        self.closeFn(self.ctx, session);
    }
};

/// The setter's answer (KlineInterface's CommParameter setter over Obd:390).
pub const SetResult = union(enum) {
    /// The block passed and the line, DTR, RTS and inter-byte time were set.
    ok,
    /// SetError(code): the caller sets the EDIABAS error (Machine.setError).
    raise: errors.Code,
    /// The setter threw a .NET exception (the 7-value KWP2000* block, Obd:795): the caller fails
    /// the job with `exception` (Machine.fail). `left` is the state the link now holds (`par()`).
    failed: params.Failed,
};

/// A raw send's or receive's answer: upstream's bool, with a cancel told apart (ruling P4-F2).
pub const Done = enum {
    ok,
    /// Upstream's false: the cable call failed (its reason is kept by `lastReason`).
    failed,
    /// The job was cancelled: not a failure; the caller ends the job as cancelled.
    canceled,
};

/// How C#'s KlineReason spells a reason (engine/EdiabasLib.Native/KlineNative.cs:11): the only
/// mapping between libkline's reason names and the .NET engine's.
pub fn reasonName(r: Reason) []const u8 {
    return switch (r) {
        .ok => "Ok",
        .no_device => "NoDevice",
        .locked => "Locked",
        .not_ftdi => "NotFtdi",
        .permission => "Permission",
        .gate_refused => "GateRefused",
        .io => "Io",
        .timeout => "Timeout",
        .cancelled => "Cancelled",
        .replay_mismatch => "ReplayMismatch",
        .unsupported => "Unsupported",
    };
}

/// EdInterfaceObd's external-transport state over the session an opener gives it.
pub const Obd = struct {
    arena: std.mem.Allocator,
    opener: Opener,
    clock: clock.Clock,
    /// KlineTransport._handle: set by `connect`, cleared by `disconnect`.
    session: ?*Session = null,
    /// CommParameterProtected and KlineTransport._concept, one copy (both are the value the
    /// setter was given, KlineInterface.cs:27-28): null until a setter, and after a clear.
    comm_parameter: ?[]const u32 = null,
    /// Where `comm_parameter` is copied to: reused, so a job that sets parameters again and again
    /// holds no more than its longest block.
    comm_parameter_buf: std.ArrayList(u32) = .empty,
    /// The Par* fields the transmit reads (Obd:417-457 and the concept's branch).
    par_state: params.Par = params.cleared,
    /// KlineTransport._first: the first failure since `init` or `clearReason`, timeouts aside.
    first: Reason = .ok,
    /// KlineTransport._latched: set by the first gate refusal, for this Obd's life.
    latched: bool = false,
    /// KlineTransport._refusal: what the gate refused first, read from the session that latched.
    refusal_info: ?RefusalInfo = null,

    /// `arena` holds the copy of the parameter block; it must outlive the Obd. Nothing is
    /// connected: `connect` asks `opener` for a session.
    pub fn init(arena: std.mem.Allocator, opener: Opener, clk: clock.Clock) Obd {
        return .{ .arena = arena, .opener = opener, .clock = clk };
    }

    /// KlineTransport.Connect, KlineTransport.cs:240: once latched, opens nothing and fails; a
    /// session already open is kept; otherwise the opener's session is taken, and a parameter
    /// block set before it is declared to it again; a refusal there disconnects and fails.
    /// (EdInterfaceObd's own connect, Obd:1383, and IFH-0018 are the live interface's, task 8.)
    pub fn connect(self: *Obd) bool {
        if (self.latched) return self.check(.gate_refused) == .ok;
        if (self.session != null) return true;
        switch (self.opener.openSession()) {
            .failed => |r| {
                _ = self.check(r);
                return false;
            },
            .session => |s| self.session = s,
        }
        if (self.comm_parameter != null and self.declare() != .ok) {
            _ = self.disconnect();
            return false;
        }
        return true;
    }

    /// KlineTransport.Disconnect, KlineTransport.cs:266: the session goes back to the opener,
    /// which closes it. The first failure, the latch and the refusal stay.
    pub fn disconnect(self: *Obd) bool {
        if (self.session) |s| {
            self.session = null;
            self.opener.close(s);
        }
        return true;
    }

    /// KlineTransport.IsOpen, KlineTransport.cs:119.
    pub fn isOpen(self: *const Obd) bool {
        return self.session != null;
    }

    /// KlineTransport.TransmitCancel, KlineTransport.cs:281: while on, a receive returns
    /// cancelled at once. On the open session only.
    pub fn transmitCancel(self: *Obd, on: bool) bool {
        if (self.session) |s| s.cancel(on);
        return true;
    }

    /// The CommParameter setter as KlineInterface.cs:19 overrides it: the block is declared to
    /// libkline first, whatever it is (KlineTransport.SetConcept, :152; a refused concept latches
    /// here), then EdInterfaceObd's setter runs (Obd:390): the reset and the concept's branch
    /// (params.parse, params.parAfter), then for a block that passes, the line, DTR, RTS off and
    /// an inter-byte time of 0 (Obd:869-905), each failure IFH-0041. The block is copied.
    /// StopCommThread and StartCommThread (Obd:398, :867) have nothing to do here: there is no
    /// comm thread (CommThreadFunc, Obd:3074, adds nothing for these concepts).
    pub fn setCommParameter(self: *Obd, block: []const u32) error{OutOfMemory}!SetResult {
        // The block may be the one stored here (`commParameter()`, or a part of it): a block
        // inside the buffer is no longer than its capacity, so the resize moves nothing, and the
        // copy runs forwards to the buffer's start.
        self.comm_parameter = null;
        try self.comm_parameter_buf.resize(self.arena, block.len);
        std.mem.copyForwards(u32, self.comm_parameter_buf.items, block);
        self.comm_parameter = self.comm_parameter_buf.items;
        // KlineTransport.SetConcept: declared only when a session is open (else at connect);
        // its answer is not the setter's (a refusal shows at the line below).
        if (self.session != null) _ = self.declare();
        // From here on only the stored copy is read: `block` may have been the stored block (or a
        // part of it), which the copy above has just moved.
        const stored = self.comm_parameter_buf.items;
        const parsed = params.parse(stored);
        // Upstream's Par* fields are set before the line call: they stay whatever the line says.
        self.par_state = params.parAfter(stored, parsed, self.par_state);
        return switch (parsed) {
            .raise => |code| .{ .raise = code },
            .failed => |f| .{ .failed = f },
            .upstream_only => self.lineRefused(),
            .params => |p| self.setLine(p),
        };
    }

    /// The CommParameter setter given null (KlineInterface.cs:27 with null): the empty block is
    /// declared to an open session (KlineTransport.Declare, :160; libkline clears the concept,
    /// never the latch), then upstream's reset clears every parameter (Obd:417-461). Called by
    /// the live interface's reset and boot (Obd:1658, :1670), whose IFH-0056 and frequent-mode
    /// checks are its own (ruling P4-F14).
    pub fn clearCommParameter(self: *Obd) void {
        self.comm_parameter = null;
        if (self.session != null) _ = self.declare();
        self.par_state = params.cleared;
    }

    /// The Par* state the transmit reads.
    pub fn par(self: *const Obd) params.Par {
        return self.par_state;
    }

    /// CommParameterProtected: the block last set, null after a clear or before any. Valid until
    /// the next setter.
    pub fn commParameter(self: *const Obd) ?[]const u32 {
        return self.comm_parameter;
    }

    /// KlineTransport.LastReason, KlineTransport.cs:124: GateRefused from the first refusal on,
    /// otherwise the first failure (timeouts aside) since `init` or `clearReason`.
    pub fn lastReason(self: *const Obd) Reason {
        return if (self.latched) .gate_refused else self.first;
    }

    /// KlineTransport.ClearReason, KlineTransport.cs:129: forgets the first failure, never the
    /// latch or the refusal.
    pub fn clearReason(self: *Obd) void {
        self.first = .ok;
    }

    /// KlineTransport.Refusal, KlineTransport.cs:133: what the gate refused first; null until
    /// latched. Kept after the session closes.
    pub fn refusal(self: *const Obd) ?RefusalInfo {
        return self.refusal_info;
    }

    /// Whether the gate has refused something on this interface: from then on nothing that moves
    /// a line reaches libkline and a connect opens nothing.
    pub fn isLatched(self: *const Obd) bool {
        return self.latched;
    }

    /// SendData, Obd:3241 (with `interbyte_time`, the transmit's ParInterbyteTime) and Obd:3320:
    /// nothing for an empty request; otherwise the inter-byte time is set (the binding sets
    /// InterfaceSetInterByteTimeFunc, so upstream's own pacing, Obd:3256, is not taken), the
    /// input is purged, and the bytes are sent. No DTR pulse: ParSendSetDtr is false on this
    /// cable for both concepts (ruling P4-F13), so the binding's `setDtr` refusal
    /// (KlineTransport.cs:323) is never reached.
    pub fn sendData(self: *Obd, bytes: []const u8, interbyte_time: i32) Done {
        if (bytes.len == 0) return .ok;
        if (self.cancelRequested()) return .canceled;
        switch (self.setInterByte(interbyte_time)) {
            .ok => {},
            else => |d| return d,
        }
        switch (self.purge()) {
            .ok => {},
            else => |d| return d,
        }
        return self.send(bytes);
    }

    /// ReceiveData, Obd:3381, through the binding's (KlineTransport.cs:336): nothing for an
    /// empty buffer; otherwise both timeouts get AddRecTimeout (C#'s unchecked int addition: an
    /// int.MaxValue timeout wraps negative), and the binding clamps a negative one to 0
    /// (`Math.Max(0, …)`, :343). Fills `buf` whole or fails.
    pub fn receiveData(self: *Obd, buf: []u8, timeout: i32, timeout_tel_end: i32) Done {
        if (buf.len == 0) return .ok;
        const t = timeout +% add_rec_timeout;
        const te = timeout_tel_end +% add_rec_timeout;
        if (self.cancelRequested()) return .canceled;
        const s = self.session orelse return self.check(.io);
        return self.checkOn(s, s.receive(buf, nonNegative(t), nonNegative(te)));
    }

    // The binding's members (KlineTransport.Bind, KlineTransport.cs:210), one per cable call.

    /// KlineTransport.Declare, KlineTransport.cs:158: the stored block (or none) to libkline.
    fn declare(self: *Obd) Done {
        const s = self.session orelse return self.check(.io);
        return self.checkOn(s, s.setConcept(self.comm_parameter orelse &.{}));
    }

    /// The setter's line calls for a block that passed, Obd:869-905.
    /// None of these calls can answer `canceled` (which would wrongly become IFH-0041): libkline
    /// returns `cancelled` only from a receive (kline/src/session.zig:570, a replay's recorded
    /// cancel at :170) and a paced send to a port (:554); its setLine, setDtr, setRts,
    /// setInterByte and setConcept (:409, :423, :436, :507, :482) map only port.zig's LineError
    /// and IoError (port.zig:33-34), which hold no Cancelled, and a replay's `call` answers ok or
    /// a mismatch.
    fn setLine(self: *Obd, p: params.Params) SetResult {
        // InterfaceSetConfigFunc: anything but NoError is IFH-0041 here (Obd:880; the
        // binding never answers DeviceTypeError, so IFH-0063 is not reached).
        const parity: kline.port.Parity = switch (p.parity) {
            .none => .none,
            .even => .even,
        };
        if (!self.setConfig(p.baud, 8, parity)) return .{ .raise = errors.ifh_0041 };
        if (self.setDtr(p.dtr) != .ok) return .{ .raise = errors.ifh_0041 };
        // stateRts is never set (Obd:479).
        if (self.setRts(false) != .ok) return .{ .raise = errors.ifh_0041 };
        if (self.setInterByte(0) != .ok) return .{ .raise = errors.ifh_0041 };
        return .ok;
    }

    /// The setter's line call for a concept this engine has no transport for (params.parse's
    /// `upstream_only`): upstream computes that concept's line and calls the binding's SetConfig,
    /// whose first check (KlineTransport.cs:292) refuses it on a latched transport with no libkline
    /// call. Every such concept is one the gate refuses, so the declaration has latched an open
    /// session; with none open, KlineTransport declares nothing and libkline's answer to the null
    /// handle is Io (KlineTransport.cs:307, capi.zig). Either way IFH-0041 (Obd:883), and the line
    /// this engine does not compute is never asked for.
    fn lineRefused(self: *Obd) SetResult {
        _ = self.check(if (self.latched) .gate_refused else .io);
        return .{ .raise = errors.ifh_0041 };
    }

    /// KlineTransport.SetConfig, KlineTransport.cs:290: latched, the refusal again and no call; a
    /// baud of 0 or below, or data bits outside 5 to 8, a config error with no call and no reason
    /// kept (ruling P4-R8 c); otherwise libkline's line.
    fn setConfig(self: *Obd, baud: i32, data_bits: i32, parity: kline.port.Parity) bool {
        if (self.latched) {
            _ = self.check(.gate_refused);
            return false;
        }
        if (baud <= 0 or data_bits < 5 or data_bits > 8) return false;
        // Both checked just above: the casts cannot fail.
        const line: LineSettings = .{
            .baud = std.math.cast(u32, baud) orelse return false,
            .data_bits = std.math.cast(u4, data_bits) orelse return false,
            .parity = parity,
        };
        const s = self.session orelse return self.check(.io) == .ok;
        return self.checkOn(s, s.setLine(line)) == .ok;
    }

    /// InterfaceSetDtrFunc, KlineTransport.cs:218: latched, the refusal again and no call.
    fn setDtr(self: *Obd, on: bool) Done {
        if (self.latched) return self.check(.gate_refused);
        const s = self.session orelse return self.check(.io);
        return self.checkOn(s, s.setDtr(on));
    }

    /// InterfaceSetRtsFunc, KlineTransport.cs:219: latched, the refusal again and no call.
    fn setRts(self: *Obd, on: bool) Done {
        if (self.latched) return self.check(.gate_refused);
        const s = self.session orelse return self.check(.io);
        return self.checkOn(s, s.setRts(on));
    }

    /// InterfaceSetInterByteTimeFunc, KlineTransport.cs:222: a negative time is 0 (`Math.Max`).
    /// Not refused when latched: libkline's inter-byte time moves no line.
    fn setInterByte(self: *Obd, ms: i32) Done {
        const s = self.session orelse return self.check(.io);
        return self.checkOn(s, s.setInterByte(nonNegative(ms)));
    }

    /// InterfacePurgeInBufferFunc, KlineTransport.cs:223.
    fn purge(self: *Obd) Done {
        const s = self.session orelse return self.check(.io);
        return self.checkOn(s, s.purge());
    }

    /// InterfaceSendDataFunc, KlineTransport.cs:319: latched, the refusal again and no call.
    fn send(self: *Obd, bytes: []const u8) Done {
        if (self.latched) return self.check(.gate_refused);
        const s = self.session orelse return self.check(.io);
        return self.checkOn(s, s.send(bytes));
    }

    /// `check`, reading the refusal from the session that latched while it is open
    /// (KlineTransport.ReadRefusal, :192).
    fn checkOn(self: *Obd, s: *Session, r: Reason) Done {
        if (r == .gate_refused and self.refusal_info == null) self.refusal_info = s.refusal;
        return self.check(r);
    }

    /// KlineTransport.Check, KlineTransport.cs:167: a refusal latches; the first failure that is
    /// not a timeout is kept. A cancel is neither (ruling P4-F2).
    fn check(self: *Obd, r: Reason) Done {
        switch (r) {
            .ok => return .ok,
            .cancelled => return .canceled,
            .gate_refused => self.latched = true,
            else => {},
        }
        if (r != .timeout and self.first == .ok) self.first = r;
        return .failed;
    }

    /// Whether the job's std.Io cancel request is pending (the clock's Io; none on clock.Fixed).
    /// A libkline receive is not a cancelation point, so it is looked at before each cable call;
    /// a request seen is re-armed (Io.recancel), so the run loop sees it too (R-clockhost).
    fn cancelRequested(self: *Obd) bool {
        const io = self.clock.io orelse return false;
        io.checkCancel() catch {
            io.recancel();
            return true;
        };
        return false;
    }
};

/// The binding's `(uint)Math.Max(0, ms)` (KlineTransport.cs:222, :343).
fn nonNegative(ms: i32) u32 {
    return std.math.lossyCast(u32, ms);
}

// Tests

const testing = std.testing;
const link_cases = @import("../testing/link_cases.zig");
const replay = @import("../testing/replay.zig");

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
    // engine/EdiabasLib.Native/KlineNative.cs:11-24.
    const names = [_][]const u8{ "Ok", "NoDevice", "Locked", "NotFtdi", "Permission", "GateRefused", "Io", "Timeout", "Cancelled", "ReplayMismatch", "Unsupported" };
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
    for ([_]i32{ 4, 9, -1, std.math.minInt(i32) }) |bits| try testing.expect(!b.rig.obd.setConfig(115200, bits, .none));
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
    const f = (try o.setCommParameter(&seven)).failed;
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
    // The tail is a BMW-FAST block; what the buffer holds after the copy, read through the
    // caller's (moved) slice, would be [115200, 1200, …]: concept 115200, IFH-0014.
    var b: Bench = undefined;
    try b.init(
        \\[{"op": "concept", "params": [271, 271, 115200, 1200, 20, 10, 2, 5000]},
        \\ {"op": "line", "baud": 271, "bits": 8, "parity": "none"},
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
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&([_]u32{0x010F} ++ fast_block)));
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(o.commParameter().?[1..]));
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
        try testing.expect(!o.setConfig(115200, 8, .none));
        try testing.expectEqual(null, b.rig.replay.mismatch());
        try testing.expectEqual(3, b.rig.replay.remaining());
        try testing.expectEqual(Done.failed, o.setDtr(true));
        try testing.expectEqual(null, b.rig.replay.mismatch());
        try testing.expectEqual(3, b.rig.replay.remaining());
        try testing.expectEqual(Done.failed, o.setRts(false));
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
    // libkline answers `cancelled` to a send only when pacing bytes to a port
    // (kline/src/session.zig:554); a replay's send answers ok or a mismatch, so the mapping is
    // held at the call every send's answer goes through.
    var b: Bench = undefined;
    try b.init("[]", false);
    defer b.deinit();
    const o = &b.rig.obd;
    try testing.expectEqual(Done.canceled, o.checkOn(o.session.?, .cancelled));
    try testing.expectEqual(Reason.ok, o.lastReason());
    try testing.expect(!o.isLatched());
    try testing.expectEqual(Done.failed, o.checkOn(o.session.?, .io));
    try testing.expectEqual(Done.canceled, o.checkOn(o.session.?, .cancelled));
    try testing.expectEqual(Reason.io, o.lastReason());
}
