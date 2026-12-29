//! L2 and L3, the link over a session: EdInterfaceObd's external-transport state
//! (EdInterfaceObd.cs, `Obd:` below; EdiabasLib at the pinned commit) as the .NET binding wires it
//! to libkline (reference/engine/EdiabasLib.Native/KlineInterface.cs and KlineTransport.cs). L2 is the
//! communication-parameter setter that declares the block to libkline and sets the line, and the
//! raw send and receive. L3 is TransmitData over a send buffer that outlives each request, and one
//! BMW-FAST attempt (`transOnce`). L4 is ObdTrans's retries around the attempt, and what the
//! cable answers with no telegram: the DSR line and the state bytes. L5 is the KWP2000* attempt
//! (`transKwp2000S`), which shares with BMW-FAST's only the statements upstream's two functions
//! have in common, and runs under the same retries.
//!
//! An `Obd` is the interface's state, not a session's: it lives as long as the interface (one per
//! live interface, ruling P4-F19) and holds a session only between a connect and a disconnect.
//! What KlineTransport keeps for its life is kept here the same way: the first failure, the latch
//! and the first refusal outlive the session that met them (P4-F3), so a refusal is never
//! forgotten by closing the session it happened on, and once latched a connect opens nothing.
//! Because the latch lives here and nowhere else, the live interface (task 8) must keep exactly
//! one `Obd` for the interface's whole life (ruling P4-R10 c): a new `Obd` starts unlatched.
//!
//! The session comes from an `Opener`; nothing here opens a device (the structure tests in
//! src/structure_test.zig). In the installed binary the opener is service/device.zig's, which opens the
//! configured cable; the dev builds' and the tests' open a recording.
//!
//! Every cable call goes through KlineTransport's rules (`check`): the first failure that is not a
//! timeout is kept, a gate refusal latches, and a call with no session is libkline's null handle,
//! `Io`. One rule is this engine's (ruling P4-F2): a cancel is never a failure. A cancelled
//! receive (libkline's `cancelled`, or the job's std.Io cancel request seen before a cable call)
//! is reported as `canceled`, is not kept as the first failure, and is never an EDIABAS error.

const std = @import("std");
const builtin = @import("builtin");
const kline = @import("kline");
const clock = @import("../interp/clock.zig");
const errors = @import("../interp/errors.zig");
const params = @import("params.zig");

const Session = kline.Session;
/// libkline's reason and refusal record, named here so that the files built on the link (plan
/// 5's engine runner) take them from link/ and name no part of libkline themselves.
pub const Reason = kline.session.Reason;
pub const RefusalInfo = kline.session.RefusalInfo;
const LineSettings = kline.LineSettings;

/// TransBufferSize, Obd:113: the send and receive buffers' size.
pub const trans_buffer_size = 0x800;
/// AddRecTimeout, Obd:158: added to both timeouts of every receive (Obd:3389). Upstream reads it
/// from the config property ObdAddRecTimeout (Obd:358), which the .NET engine never sets.
pub const add_rec_timeout = 20;
/// EchoTimeout, Obd:164: how long the transmit waits for the cable's echo of a request.
pub const echo_timeout = 100;
/// How much longer the first exchange of an open waits for an echo of which no byte came within
/// EchoTimeout (README D80, not upstream's): with AddRecTimeout 180 ms, 300 ms in all. After a
/// plug-in into the Mac the first echo came 226 to 237 ms after the send.
pub const late_echo_timeout = 160;
/// The longest parameter block the setter takes (ruling P4-R14, README D40): a longer one is
/// IFH-0041 before anything else. Upstream has no bound; its setter reads at most index 33
/// (concept 0x010C) and ignores the rest.
pub const max_comm_parameters = 1024;

/// BatteryVoltageValue, Obd:161: what BatteryVoltage answers (in mV) while the DSR line is high
/// (Obd:1128; 0 while it is low). A fixed answer, not a reading: nothing in this engine measures
/// a voltage, and the cable has no line that could. Upstream reads it from the config property
/// ObdBatteryVoltage (Obd:370), which the .NET engine never sets.
pub const battery_voltage_value = 12000;
/// IgnitionVoltageValue, Obd:162: what IgnitionVoltage answers (in mV) while the DSR line is high
/// (Obd:1152; the binding leaves HasIgnitionStatus unset, so it is always taken from the DSR
/// line). A fixed answer, not a reading, as `battery_voltage_value`; from ObdIgnitionVoltage
/// (Obd:376), which the .NET engine never sets.
pub const ignition_voltage_value = 12000;

/// KlineTransport.OnRefused's callback: `reason` is what latched the link (`gate_refused`, or
/// `not_recorded`: a send libkline could not log or record, README D73); `info` is what the gate
/// refused first, null when the session could not say (and always for `not_recorded`). It must
/// copy what it keeps: `info` lives in the link.
pub const RefusedHook = struct { ctx: *anyopaque, f: *const fn (ctx: *anyopaque, reason: Reason, info: ?RefusalInfo) void };

/// The most frames one Obd keeps of what its sessions sent (S5): past it `sent_overflow` is set
/// and the record is incomplete.
pub const max_sent_frames: usize = 4096;

/// A frame libkline logged as handed to the cable (its sent log, kline/src/session.zig), copied
/// out of the session before it is closed: the concept in force, the whole frame, and whether
/// it was written whole.
pub const SentFrame = struct { concept: ?u32, bytes: []const u8, status: SentStatus };
pub const SentStatus = kline.session.SentFrame.Status;

/// Whether a reason latches the link: a gate refusal, or a send that could not be logged or
/// recorded (`not_recorded`), after which nothing more may be sent in the link's life either.
pub fn latches(r: Reason) bool {
    return r == .gate_refused or r == .not_recorded;
}

/// What an opener answers: an open session, or libkline's reason for the open that failed
/// (KlineTransport.Connect, KlineTransport.cs:250-253).
pub const OpenResult = union(enum) { session: *Session, failed: Reason };

/// Where an `Obd` gets its session at connect and gives it back at disconnect. The opener owns
/// the session: `closeFn` closes it (and keeps whatever it wants of it first, as KlineTransport's
/// Disconnect keeps the replay's mismatch and remaining count, KlineTransport.cs:272-273). The
/// device's is service/device.zig's; a recording's are testing/replay.zig's and
/// dev/replay_cable.zig's.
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

/// A transmit's answer (TransmitData's bool and ErrorCodeLast, with a cancel and an exception
/// told apart).
pub const Transmit = union(enum) {
    /// The response telegram, its checksum included: valid until the next transmit.
    response: []const u8,
    /// SetError(code): the caller sets the EDIABAS error.
    raise: errors.Code,
    /// Upstream throws a .NET exception (the request's checksum written at index 0x800,
    /// Obd:4122): the caller fails the job with this text (Machine.fail), as ruling P4-F4 says.
    failed: []const u8,
    /// The job was cancelled (ruling P4-F2): not an EDIABAS error.
    canceled,
};

/// What GetDsrState (Obd:2905) answers: the DSR line, or the error it sets when the line cannot
/// be read (IFH-0019), in which case upstream answers false.
pub const Dsr = union(enum) { state: bool, raise: errors.Code };

/// What the State property (Obd:1082) answers once connected: byte 0 is 0x00; byte 1 is 0x00
/// while the DSR line is high and 0x30 while it is low or cannot be read. `raise` is the error
/// GetDsrState set (IFH-0019), the bytes answered all the same.
pub const StateBytes = struct { bytes: [2]u8, raise: ?errors.Code };

/// TelLengthBmwFast, Base:881: a BMW-FAST telegram's length without its checksum, read from the
/// header at the start of `buffer`: the low 6 bits of byte 0 plus the 3 header bytes; if they
/// are 0, byte 3 plus 4; if that is 0 too, bytes 4 and 5 (big-endian) plus 6. Clamped to the
/// buffer's length (Base:900), as upstream clamps it: the result is at most 0x800. Upstream reads
/// any byte array; both of its callers here pass a 0x800 buffer, which is all this takes, so
/// every byte it reads lies inside it.
pub fn telLengthBmwFast(buffer: *const [trans_buffer_size]u8) usize {
    var len: usize = buffer[0] & 0x3F;
    if (len == 0) {
        len = if (buffer[3] == 0) (@as(usize, buffer[4]) << 8) + buffer[5] + 6 else @as(usize, buffer[3]) + 4;
    } else {
        len += 3;
    }
    return @min(len, buffer.len);
}

/// CalcChecksumBmwFast, Base:933: the bytes' sum, wrapping at 8 bits.
pub fn checksumSum(bytes: []const u8) u8 {
    var sum: u8 = 0;
    for (bytes) |b| sum +%= b;
    return sum;
}

/// TelLengthKwp2000S, Obd:4861: a KWP2000* telegram's length without its checksum, byte 3 of
/// the header at the start of `buffer` plus 4, whatever byte 0 holds (no form is read from it).
/// Upstream reads any byte array and does not clamp; both of its callers pass a 0x800 buffer (the
/// send buffer, whose byte 3 is an earlier request's when the request is shorter than 4 bytes,
/// ruling P4-F4; the receive buffer after a 4-byte header read), which is all this takes. The
/// result is at most 0xFF + 4 = 259, so it and the checksum's index after it always lie inside
/// the buffer: upstream needs no clamp, and none is made.
pub fn telLengthKwp2000S(buffer: *const [trans_buffer_size]u8) usize {
    comptime std.debug.assert(0xFF + 4 + 1 < trans_buffer_size);
    return @as(usize, buffer[3]) + 4;
}

/// CalcChecksumXor, Obd:4984: the bytes' XOR.
pub fn checksumXor(bytes: []const u8) u8 {
    var sum: u8 = 0;
    for (bytes) |b| sum ^= b;
    return sum;
}

/// Nr78Dict, Obd:233: the source addresses that answered "response pending" (`7F xx 78`) during
/// the current request, each with its count. Keyed by a byte, so at most 256 entries: here one
/// count and one bit per address, whatever the cable sends.
const Nr78 = struct {
    present: std.StaticBitSet(256) = .initEmpty(),
    count: [256]i32 = @splat(0),

    /// Nr78Dict.Clear().
    fn clear(n: *Nr78) void {
        n.present = .initEmpty();
    }

    /// Nr78Dict.Count > 0.
    fn any(n: *const Nr78) bool {
        return n.present.count() > 0;
    }

    /// Nr78DictAdd, Obd:3719: a new address counts 0; a known one counts one more (C#'s
    /// unchecked `retries++`: wrapping), and past `retry_nr78` it is dropped.
    fn add(n: *Nr78, addr: u8, retry_nr78: i32) void {
        if (n.present.isSet(addr)) {
            n.present.unset(addr);
            const retries = n.count[addr] +% 1;
            if (retries <= retry_nr78) {
                n.present.set(addr);
                n.count[addr] = retries;
            }
        } else {
            n.present.set(addr);
            n.count[addr] = 0;
        }
    }

    /// Nr78DictRemove, Obd:3743.
    fn remove(n: *Nr78, addr: u8) void {
        n.present.unset(addr);
    }
};

/// The NR21 and NR23 request times and retries (ParRequestTimeNr21 and the rest, Obd:257-260):
/// the reset sets them to 0 (Obd:427-430) and neither concept here sets them, so params.Par does
/// not hold them; the transmit reads them from here.
const nr2x = struct {
    const request_time_nr21: i32 = 0;
    const retry_nr21: i32 = 0;
    const request_time_nr23: i32 = 0;
    const retry_nr23: i32 = 0;
};

/// How C#'s KlineReason spells a reason (reference/engine/EdiabasLib.Native/KlineNative.cs:11): the only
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
        .not_recorded => "NotRecorded",
    };
}

/// EdInterfaceObd's external-transport state over the session an opener gives it.
pub const Obd = struct {
    arena: std.mem.Allocator,
    opener: Opener,
    clock: clock.Clock,
    /// KlineTransport._handle: set by `connect`, cleared by `disconnect`.
    session: ?*Session = null,
    /// CommParameterProtected: the block the setter was given (KlineInterface.cs:28), null until a
    /// setter, after a clear, and after the interface's connect (Base:161, `forgetCommParameter`).
    comm_parameter: ?[]const u32 = null,
    /// KlineTransport._concept: the same copy (KlineInterface.cs:27, :154), declared again at a
    /// connect that opens a session. The interface's connect does not touch it (Base:161 sets
    /// the field, not the setter), so it outlives `comm_parameter` there; a setter and a clear set
    /// both.
    concept: ?[]const u32 = null,
    /// Where `comm_parameter` is copied to: reused, so a job that sets parameters again and again
    /// holds no more than its longest block.
    comm_parameter_buf: std.ArrayList(u32) = .empty,
    /// The Par* fields the transmit reads (Obd:417-457 and the concept's branch).
    par_state: params.Par = params.cleared,
    /// KlineTransport._first: the first failure since `init` or `clearReason`, timeouts aside.
    first: Reason = .ok,
    /// KlineTransport._latched: set by the first gate refusal, for this Obd's life.
    latched: bool = false,
    /// What latched it (`lastReason` from then on): `gate_refused`, or `not_recorded` (a send
    /// libkline could not log or record is refused and latches as a gate refusal does).
    latched_by: Reason = .gate_refused,
    /// KlineTransport._refusal: what the gate refused first, read from the session that latched.
    refusal_info: ?RefusalInfo = null,
    /// SendBufferThread (Obd:221), the buffer the transmit reads its request from: each request
    /// is copied over its front (Obd:2015, :3093) and the request's checksum written after the
    /// telegram, so whatever is past a request is an earlier one's (ruling P4-F4). Kept for the
    /// Obd's life, as upstream keeps it for the interface's.
    send_buffer: [trans_buffer_size]u8 = @splat(0),
    /// RecBufferThread (Obd:228), where the transmit receives; a response is a slice of it.
    rec_buffer: [trans_buffer_size]u8 = @splat(0),
    /// Nr78Dict (Obd:233): cleared by every request and by the setter's reset (Obd:447), not by a
    /// receive-only call.
    nr78: Nr78 = .{},
    /// LastResponseTick (Obd:238), on `clock`'s monotonic count: set when a transmit ends with a
    /// response; 0 (DateTime.MinValue's ticks) after the setter's reset (Obd:451).
    last_response_ms: u64 = 0,
    /// CommRepeatsProtected (Base:67): how many times a failed transmit is repeated. Upstream's
    /// UInt32, set by the SGBD's xreps whole (EdOperations.cs:3016); 0 until set. Neither the
    /// setter nor a transmit changes it; the interface's connect sets it to 0 (Base:161, the live
    /// interface's, task 8).
    comm_repeats: u32 = 0,
    /// The first telegram handed to the binding's send (InterfaceSendDataFunc) since `init` or
    /// `clearFirstSent`, as reference/harness/gate-screen/Program.cs's Capture keeps it (ruling P4-F9):
    /// `first_sent_len` bytes of `first_sent`, or none while null.
    first_sent: [trans_buffer_size]u8 = @splat(0),
    first_sent_len: ?usize = null,
    /// KlineTransport._handleLock (KlineTransport.cs:24; ruling P5-R26): held by every step that
    /// sets, clears or closes `session` (`connect`'s taking of the opener's session, `disconnect`)
    /// and by the steps another thread may take on it (`transmitCancel`, `cancelFromAnyThread`),
    /// never across a send or a receive, so a cancel always gets in. The job's own thread reads
    /// `session` without it: only that thread changes it.
    handle_lock: std.Io.Mutex = .init,
    /// A cancel from another thread arrived (`cancelFromAnyThread`): a session taken after it is
    /// cancelled as it is taken, until the next `transmitCancel(false)` (the next job's start).
    /// Atomic: the job's thread reads it without the lock (`cancelRequested`).
    cancel_pending: std.atomic.Value(bool) = .init(false),
    /// KlineTransport.OnRefused (:138): called once, with the first refusal (null when the session
    /// could not say), on the thread that met it, inside the call that met it.
    refused_hook: ?RefusedHook = null,
    /// KlineTransport._notified: the hook has been called.
    notified: bool = false,
    /// The latency label of the last session taken that has one ("1ms", "16ms", "unsupported");
    /// null before any. A recording's session has none.
    last_latency: ?[]const u8 = null,
    /// For tests only (ruling P5-R26): called by `cancelFromAnyThread` with the lock held, after
    /// the cancel is pending and before the open session is touched.
    cancel_probe: ?CancelProbe = null,
    /// The response-pending answers the current transmit has taken, across its attempts: set to
    /// 0 by each transmit (`obdTrans`), bounded by `max_pending` (ruling P4-R22). The job's
    /// thread's alone: no lock (the handle lock guards the session pointer only).
    pending_taken: u32 = 0,
    /// Every frame every session of this Obd sent, in order, copied from libkline's sent log as
    /// each session is handed back (`disconnect`), in `arena`. At most `max_sent_frames`.
    sent: std.ArrayList(SentFrame) = .empty,
    /// A frame was not kept: past `max_sent_frames`, or no memory for its copy.
    sent_overflow: bool = false,
    /// How many sessions this Obd has taken from its opener.
    sessions_opened: u32 = 0,
    /// The open session has sent a request (README D80); false again when a session is taken.
    exchanged: bool = false,

    pub const CancelProbe = struct { ctx: *anyopaque, f: *const fn (ctx: *anyopaque, o: *Obd) void };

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
            .session => |s| self.take(s),
        }
        if (self.concept != null and self.declare() != .ok) {
            _ = self.disconnect();
            return false;
        }
        return true;
    }

    /// KlineTransport.Disconnect, KlineTransport.cs:266: the session goes back to the opener,
    /// which closes it. The first failure, the latch and the refusal stay.
    pub fn disconnect(self: *Obd) bool {
        self.lockHandle();
        defer self.unlockHandle();
        if (self.session) |s| {
            self.session = null;
            self.keepSent(s);
            self.opener.close(s);
        }
        return true;
    }

    /// Copies the session's sent log onto `sent` before the session is closed (S5).
    fn keepSent(self: *Obd, s: *Session) void {
        for (s.sentFrames()) |f| {
            if (self.sent.items.len >= max_sent_frames) {
                self.sent_overflow = true;
                return;
            }
            const bytes = self.arena.dupe(u8, f.bytes) catch {
                self.sent_overflow = true;
                return;
            };
            self.sent.append(self.arena, .{ .concept = f.concept, .bytes = bytes, .status = f.status }) catch {
                self.sent_overflow = true;
                return;
            };
        }
    }

    /// The frames of every session handed back so far, in order (an open session's are added
    /// when it is handed back). Valid while the Obd's arena is.
    pub fn sentFrames(self: *const Obd) []const SentFrame {
        return self.sent.items;
    }

    /// Connect's `lock (_handleLock) _handle = h` (KlineTransport.cs:255), and the cancel a
    /// cancel from another thread left pending, applied as the session is taken (ruling P5-R26).
    fn take(self: *Obd, s: *Session) void {
        self.lockHandle();
        defer self.unlockHandle();
        self.session = s;
        self.exchanged = false;
        self.sessions_opened += 1;
        if (self.cancel_pending.load(.acquire)) s.cancel(true);
        const label = s.latencyLabel();
        if (label.len > 0) self.last_latency = label;
    }

    /// KlineTransport.Cancel (:142), safe from any thread: the open session's sends and receives
    /// return cancelled at once; with none open, the next session taken is cancelled as it is
    /// taken. The next `transmitCancel(false)` (the next job's start) ends it.
    pub fn cancelFromAnyThread(self: *Obd) void {
        self.lockHandle();
        defer self.unlockHandle();
        self.cancel_pending.store(true, .release);
        if (self.cancel_probe) |p| p.f(p.ctx, self);
        if (self.session) |s| s.cancel(true);
    }

    /// The handle lock (ruling P5-R26). It is a futex, taken without a cancelation point: the
    /// process-wide single-threaded Io's futex calls are the OS's, the same whatever thread
    /// waits, and a job's own Io (none on a fixed clock) is not needed.
    fn lockHandle(self: *Obd) void {
        self.handle_lock.lockUncancelable(std.Io.Threaded.global_single_threaded.io());
    }

    fn unlockHandle(self: *Obd) void {
        self.handle_lock.unlock(std.Io.Threaded.global_single_threaded.io());
    }

    /// KlineTransport.IsOpen, KlineTransport.cs:119.
    pub fn isOpen(self: *const Obd) bool {
        return self.session != null;
    }

    /// KlineTransport.TransmitCancel, KlineTransport.cs:281: while on, a receive returns
    /// cancelled at once. On the open session only. It holds `handle_lock`, as the reference holds
    /// `_handleLock` here and in Connect and Disconnect (KlineTransport.cs:142-148, :255,
    /// :266-288; rulings P4-R23, P5-R26): `disconnect` sets `self.session` to null and the opener
    /// frees the session under the same lock, so a call beside a disconnect on another thread is
    /// safe. The job's thread calls it (each job's start, `on` false, also ends a cancel left
    /// pending); a cancel from another thread is `cancelFromAnyThread`.
    pub fn transmitCancel(self: *Obd, on: bool) bool {
        self.lockHandle();
        defer self.unlockHandle();
        if (!on) self.cancel_pending.store(false, .release);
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
    ///
    /// One check is this engine's (ruling P4-R14, README D40): a block longer than
    /// `max_comm_parameters` is IFH-0041 before anything else, with nothing reset, declared or
    /// copied. Upstream takes a block of any length and reads at most index 33 of it.
    pub fn setCommParameter(self: *Obd, block: []const u32) error{OutOfMemory}!SetResult {
        if (block.len > max_comm_parameters) return .{ .raise = errors.ifh_0041 };
        // The block may be the one stored here (`commParameter()`, or a part of it): a block
        // inside the buffer is no longer than its capacity, so the resize moves nothing, and the
        // copy runs forwards to the buffer's start.
        self.comm_parameter = null;
        self.concept = null;
        self.resetTransmit();
        try self.comm_parameter_buf.resize(self.arena, block.len);
        std.mem.copyForwards(u32, self.comm_parameter_buf.items, block);
        self.comm_parameter = self.comm_parameter_buf.items;
        self.concept = self.comm_parameter;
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
            .upstream_only => self.lineRefused(stored),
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
        self.concept = null;
        self.resetTransmit();
        if (self.session != null) _ = self.declare();
        self.par_state = params.cleared;
    }

    /// EdInterfaceBase.InterfaceConnect's `CommParameterProtected = null` (Base:161): the field
    /// alone, not the setter, so nothing is declared, the Par* state stays (the transmit function
    /// and its times among it), and KlineTransport's concept is kept and declared again by the
    /// connect that follows if it opens a session. A transmit then answers IFH-0006 (Obd:1861)
    /// until the next setter.
    pub fn forgetCommParameter(self: *Obd) void {
        self.comm_parameter = null;
    }

    /// The part of the setter's reset (Obd:417-457) that is the transmit's own state, which runs
    /// on every setter, null included: the pending addresses are forgotten (Obd:447) and the last
    /// response is DateTime.MinValue (Obd:451).
    fn resetTransmit(self: *Obd) void {
        self.nr78.clear();
        self.last_response_ms = 0;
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
        return if (self.latched) self.latched_by else self.first;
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

    /// The first telegram handed to the binding's send since `init` or `clearFirstSent` (ruling
    /// P4-F9), a refused or failed send included; null if none. Valid until `clearFirstSent`.
    pub fn firstSent(self: *const Obd) ?[]const u8 {
        const n = self.first_sent_len orelse return null;
        return self.first_sent[0..n];
    }

    /// Forgets the first telegram sent, so that the next send is kept.
    pub fn clearFirstSent(self: *Obd) void {
        self.first_sent_len = null;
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
        return self.sendPrefix(bytes, bytes.len, interbyte_time);
    }

    /// SendData of the first `length` bytes of `buf` (the transmit sends from its buffer a
    /// length it read from the telegram): as `sendData`, then the binding's InterfaceSendDataFunc
    /// (KlineTransport.cs:319) with its guards in its order (:328-329): latched, the refusal again
    /// and no libkline call; a `length` more than `buf` holds, Io, so nothing is read outside
    /// `buf`. Both come after the inter-byte time and the purge, as in the .NET engine.
    fn sendPrefix(self: *Obd, buf: []const u8, length: usize, interbyte_time: i32) Done {
        if (length == 0) return .ok;
        if (self.cancelRequested()) return .canceled;
        switch (self.setInterByte(interbyte_time)) {
            .ok => {},
            else => |d| return d,
        }
        switch (self.purge()) {
            .ok => {},
            else => |d| return d,
        }
        // What the binding's send is handed, before its own guards (the gate screen's Capture
        // wraps InterfaceSendDataFunc and keeps `data.Take(length)`).
        if (self.first_sent_len == null) {
            const n = @min(length, buf.len, self.first_sent.len);
            @memcpy(self.first_sent[0..n], buf[0..n]);
            self.first_sent_len = n;
        }
        if (self.latched) return self.check(.gate_refused);
        if (length > buf.len) return self.check(.io);
        const s = self.session orelse return self.check(.io);
        return self.checkOn(s, s.send(buf[0..length]));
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

    // L3, the transact (task 5): TransmitData's own checks over the persistent send buffer, and
    // one attempt of the BMW-FAST transmit, TransBmwFast over TransKwp2000.

    /// CommRepeats' setter (Base:672): kept whole, as upstream's UInt32 keeps it.
    pub fn setCommRepeats(self: *Obd, repeats: u32) void {
        self.comm_repeats = repeats;
    }

    /// TransmitData, Obd:1674, on this cable (no EDIC, no simulation, no transmit cache): no
    /// parameter block is IFH-0006 (Obd:1861); a request longer than the send buffer is IFH-0031
    /// (Obd:1867); otherwise the request is copied to the front of the send buffer, over whatever
    /// an earlier request left there (Obd:2015, then the comm thread's copy into its own buffer,
    /// Obd:3093), once for the call, and the transmit runs with its retries (ObdTrans).
    /// `retry_comm` is the config property RetryComm as ObdTrans reads it (Obd:3653,
    /// props.Props.retryComm): false makes one attempt whatever CommRepeats is. An empty request
    /// is a receive only. The response lies in this Obd's receive buffer: valid until the next
    /// transmit.
    ///
    /// Frequent mode is never active here (SendBufferFrequentLength, Obd:1854: neither concept
    /// offers it), the transmit cache is off (EnableTransmitCache is never set), and the comm
    /// thread adds nothing for BMW-FAST (CommThreadFunc, Obd:3074): there is no thread here.
    pub fn transmit(self: *Obd, request: []const u8, retry_comm: bool) Transmit {
        if (self.comm_parameter == null) return .{ .raise = errors.ifh_0006 };
        if (request.len > self.send_buffer.len) return .{ .raise = errors.ifh_0031 };
        @memcpy(self.send_buffer[0..request.len], request);
        return self.obdTrans(request.len, retry_comm);
    }

    /// ObdTrans, Obd:3632: the external interface is in use (UseExtInterfaceFunc), so IFH-0019
    /// is not reached; no transmit function (the reset after a refused block, ruling P4-R9) is
    /// IFH-0006, with no attempt; otherwise `retryLoop` over `transOnce` with CommRepeats, or 0
    /// repeats when RetryComm says no (Obd:3652-3660).
    fn obdTrans(self: *Obd, send_len: usize, retry_comm: bool) Transmit {
        const concept = self.par_state.transmit orelse return .{ .raise = errors.ifh_0006 };
        const retries: u32 = if (retry_comm) self.comm_repeats else 0;
        self.pending_taken = 0;
        return self.retryLoop(concept, send_len, retries, transOnce);
    }

    /// The most attempts one transmit makes (ruling P4-R12 a): 1 + CommRepeats, but never more
    /// than this. A bound upstream lacks (see `retryLoop`).
    pub const max_attempts = 256;

    /// The most response-pending (`7F xx 78`) answers one transmit takes, across its source
    /// addresses and its attempts (ruling P4-R22, README D48): the one that reaches it ends the
    /// transmit as a pending answer past its limit does, as the response. A bound upstream lacks:
    /// its loop has no end once two addresses alternate, nor at RetryNr78 0x7FFFFFFF.
    pub const max_pending = 4096;

    /// One attempt of a transmit, as `retryLoop` calls it (`transOnce`; tests give their own).
    const Attempt = *const fn (self: *Obd, concept: params.Concept, send_len: usize) Transmit;

    /// ObdTrans's loop, Obd:3662: `attempt` up to `1 + retries` times. An answer ends it; so does
    /// IFH-0003 (an interface error: a failed send, a missing or wrong echo), IFH-0011, and any
    /// error of a receive-only call (`send_len` 0). Every other error is attempted again: from
    /// BMW-FAST's transmit that is IFH-0009 (no answer, a short one, a bad header or checksum);
    /// from KWP2000*'s the same IFH-0009 (no answer, a short one, a bad checksum).
    /// The last attempt's error is the answer, IFH-0011 reported as IFH-0010 (Obd:3683).
    ///
    /// Each attempt is the whole transmit again (TransKwp2000 from its start, on the send buffer
    /// as TransmitData left it): the pending addresses are forgotten, the checksum is written
    /// again at the same place, the regeneration wait runs again (from the last response, which
    /// a failed attempt does not move, so on a monotonic clock it never waits a second time),
    /// then the inter-byte time, the purge and the send.
    ///
    /// The count is upstream's, with one bound upstream lacks. `retries + 1` is C#'s unchecked
    /// UInt32 addition (EdicSimulation is false here, so ParEdicAddRetries adds 0), so
    /// CommRepeats 0xFFFFFFFF makes no attempt at all and the transmit answers ERR_NONE with an
    /// empty response, nothing sent (upstream's quirk, kept; its test is below). Upstream's
    /// counter is an `int` compared as a `long`: up to 0x7FFFFFFE repeats the loop is finite but
    /// runs for days at a silent module, and from 0x7FFFFFFF it wraps and has no end. Here one
    /// transmit makes at most `max_attempts` attempts (ruling P4-R12 a), whatever CommRepeats an
    /// SGBD set; at the cap it ends as upstream's loop ends after its last attempt, with that
    /// attempt's answer (IFH-0011 as IFH-0010). The cap is what bounds the loop at this layer:
    /// nothing here has a job timeout, and on a clock without std.Io (clock.Fixed) only a cancel
    /// from another thread is seen. It is a difference from upstream (ediabasd/DIFFERENCES.md).
    /// A cancel ends the loop sooner: the job service's break
    /// (`cancelFromAnyThread`) or a job's std.Io cancel is looked at before every repeat and
    /// before every cable call of an attempt (ruling P4-F2, sweep 2026-12-09 F1: `canceled`,
    /// never an EDIABAS error). An attempt that ends `failed` (.NET's exception) or `canceled`
    /// ends the loop at once: an exception leaves ObdTrans, and a cancel is not a failure to
    /// repeat.
    fn retryLoop(self: *Obd, concept: params.Concept, send_len: usize, retries: u32, attempt: Attempt) Transmit {
        const count: u32 = @min(retries +% 1, max_attempts);
        var last: ?errors.Code = null;
        var i: u32 = 0;
        while (i < count) : (i += 1) {
            if (last != null and self.cancelRequested()) return .canceled;
            const code = switch (attempt(self, concept, send_len)) {
                .raise => |code| code,
                else => |t| return t,
            };
            last = code;
            if (code == errors.ifh_0003 or code == errors.ifh_0011 or send_len == 0) break;
        }
        // No attempt: ObdTrans's ERR_NONE with receiveLength 0 (Obd:3634), which TransmitData
        // answers with an empty response.
        const code = last orelse return .{ .response = self.rec_buffer[0..0] };
        return .{ .raise = if (code == errors.ifh_0011) errors.ifh_0010 else code };
    }

    /// Counts one response-pending answer taken by the current transmit; true when it is the
    /// `max_pending`-th, which ends the transmit as the response (ruling P4-R22). Not upstream's.
    fn pendingCapped(self: *Obd) bool {
        self.pending_taken +|= 1;
        return self.pending_taken >= max_pending;
    }

    /// One attempt, without retries: ParTransmitFunc (Obd:3664), `concept`'s transmit, on the
    /// first `send_len` bytes of the send buffer (`transmit` put the request there and
    /// refused one longer than the buffer; 0 is a receive only). BMW-FAST is TransBmwFast
    /// (Obd:3768) over TransKwp2000 (Obd:4110); KWP2000* is TransKwp2000S (Obd:4762, set by the
    /// setter at Obd:790). The response is valid until the next call.
    fn transOnce(self: *Obd, concept: params.Concept, send_len: usize) Transmit {
        return switch (concept) {
            .bmw_fast => self.transKwp2000(send_len),
            .kwp2000_star => self.transKwp2000S(send_len),
        };
    }

    /// The statements TransKwp2000 (Obd:4127-4155) and TransKwp2000S (Obd:4777-4806) share, the
    /// same in both statement for statement (their log calls aside, which are not ported): the
    /// regeneration time is waited out from the last response; LastCommTick is taken (read only
    /// by other concepts' idle functions, so not held); the first `send_length` bytes of the send
    /// buffer are sent with the block's inter-byte time (SendData: the inter-byte time is set
    /// before each send, then the purge); a failed send is IFH-0003. HasAdapterEcho (the binding
    /// answers true, KlineTransport.cs:224): the echo is read with EchoTimeout and TimeoutTelEnd
    /// and compared byte by byte; a missing echo is IFH-0003 after a drain read with
    /// EchoTimeout, a wrong one IFH-0003 after a drain read with TimeoutStd. One step is not
    /// upstream's (README D80): on the session's first exchange, an echo of which nothing came is
    /// read once more, with `late_echo_timeout`, before it counts as missing. Null when the
    /// request was sent and echoed; otherwise the attempt's answer. A cancel at the wait, the
    /// send or a read is `canceled` (ruling P4-F2). `send_length` past the send buffer is the
    /// binding's refusal (Io, IFH-0003) with nothing read outside it (`sendPrefix`).
    fn sendEchoed(self: *Obd, send_length: usize) ?Transmit {
        const p = self.par_state;
        if (!self.regenWait()) return .canceled;
        switch (self.sendPrefix(&self.send_buffer, send_length, p.interbyte_time)) {
            .ok => {},
            .failed => return .{ .raise = errors.ifh_0003 },
            .canceled => return .canceled,
        }
        const first = !self.exchanged;
        self.exchanged = true;
        var echo = self.receiveAt(0, send_length, echo_timeout, p.timeout_tel_end);
        if (first and echo == .failed and self.receivedNothing()) {
            echo = self.receiveAt(0, send_length, late_echo_timeout, p.timeout_tel_end);
        }
        switch (echo) {
            .ok => {},
            .failed => return self.drainThen(echo_timeout, p.timeout_tel_end, errors.ifh_0003),
            .canceled => return .canceled,
        }
        // The echo was received whole, so send_length is within both buffers.
        if (!std.mem.eql(u8, self.rec_buffer[0..send_length], self.send_buffer[0..send_length])) {
            return self.drainThen(p.timeout_std, p.timeout_tel_end, errors.ifh_0003);
        }
        return null;
    }

    /// TransKwp2000(sendData, sendDataLength, ref receiveData, out receiveLength, true),
    /// Obd:4110, statement by statement, over the send buffer and the receive buffer:
    ///
    /// - A request (`send_len` > 0): the pending addresses are forgotten; the telegram's length
    ///   is read from the send buffer's header (`telLengthBmwFast`: bytes past the request are
    ///   an earlier request's, as upstream's persistent buffer holds them); unless the block says
    ///   by-user, the checksum is written after the telegram (at index 0x800 this is .NET's
    ///   IndexOutOfRangeException, `failed`); the regeneration time is waited out from the last
    ///   response; the telegram and its checksum are sent; the echo is read with EchoTimeout and
    ///   compared. A failed send is IFH-0003; a missing or wrong echo is IFH-0003 after a drain
    ///   read of the whole receive buffer.
    /// - Then telegrams are read until one is not "response pending" (`7F xx 78`): the header
    ///   (4 bytes; 6 when its length is in bytes 4 and 5) with TimeoutStd, or TimeoutNr78 while a
    ///   pending address is known; the rest and the checksum with TimeoutTelEnd. A missing header
    ///   or tail is IFH-0009; a first byte whose top two bits are not 10, or a wrong checksum
    ///   (unless the block says no-check), is IFH-0009 after a drain read.
    /// - A pending answer counts per source address (byte 2): the first is 0; past RetryNr78 the
    ///   address is dropped, and with no address left the pending telegram itself is the
    ///   response (upstream's quirk: "pending four times (RetryNr78 2)" answers ok). The
    ///   `max_pending`-th pending answer of one transmit is the response too, whatever address
    ///   is left (ruling P4-R22: a bound upstream lacks).
    ///
    /// Every read goes through the binding's bounds check (`receiveAt`): a telegram whose length
    /// reaches the receive buffer's end is refused before any byte is read into it, as upstream's
    /// binding refuses it (Io, IFH-0009). A cancel from any cable call ends the attempt as
    /// `canceled` (ruling P4-F2).
    fn transKwp2000(self: *Obd, send_len: usize) Transmit {
        const p = self.par_state;
        var nr_send_count: i32 = 0;
        restart: while (true) {
            if (send_len > 0) {
                self.nr78.clear();
                const tel_len = telLengthBmwFast(&self.send_buffer);
                if (!p.checksum.by_user) {
                    // sendData[sendLength] = …: the length is clamped to the buffer (Base:900),
                    // so a header that says 0x800 or more writes one past its end, which .NET
                    // refuses with an exception (ruling P4-F4).
                    if (tel_len >= self.send_buffer.len) return .{ .failed = params.index_out_of_range };
                    self.send_buffer[tel_len] = checksumSum(self.send_buffer[0..tel_len]);
                }
                const send_length = tel_len + 1;
                if (self.sendEchoed(send_length)) |t| return t;
            }

            while (true) {
                const timeout = if (self.nr78.any()) p.timeout_nr78 else p.timeout_std;
                var head_length: usize = 4;
                switch (self.receiveAt(0, head_length, timeout, p.timeout_tel_end)) {
                    .ok => {},
                    .failed => return .{ .raise = errors.ifh_0009 },
                    .canceled => return .canceled,
                }
                const b = &self.rec_buffer;
                if ((b[0] & 0xC0) != 0x80) return self.drainThen(timeout, p.timeout_tel_end, errors.ifh_0009);
                if ((b[0] & 0x3F) == 0x00 and b[3] == 0) {
                    // The length in bytes 4 and 5.
                    switch (self.receiveAt(head_length, 2, timeout, p.timeout_tel_end)) {
                        .ok => {},
                        .failed => return .{ .raise = errors.ifh_0009 },
                        .canceled => return .canceled,
                    }
                    head_length += 2;
                }
                const rec_len = telLengthBmwFast(b);
                // Every form's length is at least its header (4, 5 or 6 bytes), so this is 1 or
                // more; the check only keeps the subtraction from resting on that.
                const tail = std.math.sub(usize, rec_len + 1, head_length) catch return .{ .raise = errors.ifh_0009 };
                switch (self.receiveAt(head_length, tail, p.timeout_tel_end, p.timeout_tel_end)) {
                    .ok => {},
                    .failed => return .{ .raise = errors.ifh_0009 },
                    .canceled => return .canceled,
                }
                // The tail was received whole, so rec_len + 1 bytes fit the buffer: the checksum's
                // index is inside it. Checked again so that no index below rests on that.
                if (rec_len >= b.len) return .{ .raise = errors.ifh_0009 };
                if (!p.checksum.no_check and checksumSum(b[0..rec_len]) != b[rec_len]) {
                    return self.drainThen(timeout, p.timeout_tel_end, errors.ifh_0009);
                }

                var data_len: u8 = b[0] & 0x3F;
                var data_start: usize = 3;
                if (data_len == 0) {
                    // With a length byte. (In the 16-bit form byte 3 is 0: never 3.)
                    data_len = b[3];
                    data_start += 1;
                }
                // data_len 3 means rec_len is 6 or 7: data_start + 2 lies inside the telegram.
                if (data_len == 3 and b[data_start] == 0x7F) {
                    // NR21 and NR23 (busy, repeat the request): their times and retries are 0 for
                    // both concepts here (the reset, Obd:427-430; neither branch sets them), so no
                    // case reaches the repeat. Ported as upstream has it.
                    var nr_request_time: i32 = 0;
                    var nr_retries: i32 = 0;
                    if (b[data_start + 2] == 0x21) {
                        nr_request_time = nr2x.request_time_nr21;
                        nr_retries = nr2x.retry_nr21;
                    }
                    if (b[data_start + 2] == 0x23) {
                        nr_request_time = nr2x.request_time_nr23;
                        nr_retries = nr2x.retry_nr23;
                    }
                    if (nr_request_time > 0 and nr_retries > 0) {
                        // Past the retries the busy answer is the response (upstream's `break`).
                        if (nr_send_count >= nr_retries) break :restart;
                        if (!self.sleepFor(@abs(nr_request_time))) return .canceled;
                        nr_send_count += 1;
                        continue :restart;
                    }
                }
                if (data_len == 3 and b[data_start] == 0x7F and b[data_start + 2] == 0x78) {
                    self.nr78.add(b[2], p.retry_nr78);
                } else {
                    self.nr78.remove(b[2]);
                    break :restart;
                }
                if (!self.nr78.any() or self.pendingCapped()) break :restart;
            }
        }
        self.last_response_ms = self.clock.monotonicMs();
        // receiveLength = TelLengthBmwFast(receiveData) + 1: the last telegram read, whose
        // checksum index was checked to lie inside the buffer.
        const response_len = telLengthBmwFast(&self.rec_buffer) + 1;
        return .{ .response = self.rec_buffer[0..response_len] };
    }

    /// TransKwp2000S, Obd:4762, statement by statement, over the send buffer and the receive
    /// buffer. Where it is TransKwp2000's statement for statement it shares `sendEchoed`; the
    /// rest is its own:
    ///
    /// - A request (`send_len` > 0): the pending addresses are forgotten (Obd:4768); the
    ///   telegram's length is `telLengthKwp2000S` of the send buffer, byte 3 plus 4 (Obd:4769:
    ///   one header form, nothing read from byte 0; a request shorter than 4 bytes takes byte 3
    ///   from an earlier request, ruling P4-F4); unless the block says by-user, the XOR checksum
    ///   is written after the telegram (Obd:4772). The length is at most 259, so that index is
    ///   always inside the buffer: unlike BMW-FAST no request can make .NET's exception here.
    ///   Then `sendEchoed` (Obd:4777-4806).
    /// - Then telegrams are read until one is not "response pending": the header, always 4 bytes
    ///   (Obd:4814), with TimeoutStd, or TimeoutNr78 while a pending address is known; a missing
    ///   header (none, or one that ends inside its 4 bytes) is IFH-0009, no drain. There is no
    ///   first-byte check (BMW-FAST's `10xxxxxx`, Obd:4171, has no counterpart) and no 16-bit
    ///   length form. The rest, byte 3 + 1 bytes from index 4 (`recLength - 3`, Obd:4821), with
    ///   TimeoutTelEnd for both timeouts: missing is IFH-0009, no drain. A wrong XOR checksum,
    ///   unless the block says no-check, is IFH-0009 after a drain read with the header's timeout
    ///   (Obd:4830-4834).
    /// - No NR21 or NR23 handling and no restart (TransKwp2000's `goto restart`, Obd:4242, has
    ///   no counterpart). Response pending is byte 3 = 3 with `7F xx 78` from index 4
    ///   (Obd:4838-4840); it counts per source address (byte 2) as in TransKwp2000 (Nr78DictAdd,
    ///   Obd:3719): past RetryNr78 the address is dropped, and with none left the pending
    ///   telegram is the response; so is the `max_pending`-th pending answer of one transmit
    ///   (ruling P4-R22, not upstream's).
    /// - A response sets the last response's time (Obd:4855) and is byte 3 + 5 bytes of the
    ///   last telegram read (Obd:4856).
    ///
    /// Every index is inside the 0x800 buffers by its type: a length is at most 259 + 1 and every
    /// read goes through `receiveAt` too. A cancel at the regeneration wait, the send or any read
    /// ends the attempt as `canceled` (ruling P4-F2); a latched Obd sends nothing (`sendPrefix`).
    fn transKwp2000S(self: *Obd, send_len: usize) Transmit {
        const p = self.par_state;
        if (send_len > 0) {
            self.nr78.clear();
            const tel_len = telLengthKwp2000S(&self.send_buffer);
            if (!p.checksum.by_user) {
                self.send_buffer[tel_len] = checksumXor(self.send_buffer[0..tel_len]);
            }
            const send_length = tel_len + 1;
            if (self.sendEchoed(send_length)) |t| return t;
        }

        const b = &self.rec_buffer;
        while (true) {
            const timeout = if (self.nr78.any()) p.timeout_nr78 else p.timeout_std;
            switch (self.receiveAt(0, 4, timeout, p.timeout_tel_end)) {
                .ok => {},
                .failed => return .{ .raise = errors.ifh_0009 },
                .canceled => return .canceled,
            }
            const rec_len = telLengthKwp2000S(b);
            switch (self.receiveAt(4, rec_len - 3, p.timeout_tel_end, p.timeout_tel_end)) {
                .ok => {},
                .failed => return .{ .raise = errors.ifh_0009 },
                .canceled => return .canceled,
            }
            if (!p.checksum.no_check and checksumXor(b[0..rec_len]) != b[rec_len]) {
                return self.drainThen(timeout, p.timeout_tel_end, errors.ifh_0009);
            }
            const data_len = b[3];
            const data_start = 4;
            // data_len 3 means rec_len is 7: data_start + 2 lies inside the telegram.
            if (data_len == 3 and b[data_start] == 0x7F and b[data_start + 2] == 0x78) {
                self.nr78.add(b[2], p.retry_nr78);
            } else {
                self.nr78.remove(b[2]);
                break;
            }
            if (!self.nr78.any() or self.pendingCapped()) break;
        }
        self.last_response_ms = self.clock.monotonicMs();
        return .{ .response = b[0 .. telLengthKwp2000S(b) + 1] };
    }

    /// GetDsrState, Obd:2905, over ReadDsrRaw (Obd:2876) and the binding's GetDsr
    /// (KlineTransport.cs:313): libkline's DSR line. The binding checks no latch and libkline's
    /// read refuses none, so a latched interface with its session open still reads the line, as
    /// does one whose last block left no transmit function (ruling P4-R9: the line does not
    /// depend on the concept). With no session the read is libkline's null handle, Io (kept as
    /// the first failure); Io and a replay's mismatch are a failed read: IFH-0019, and upstream
    /// answers false. libkline's getDsr cannot answer `cancelled` (kline/src/session.zig:450: a
    /// port's IoError holds no Cancelled, a replay answers ok or a mismatch); if it did, this
    /// would be a failed read. "Not connected" (IFH-0056, Obd:1088, :1121, :1145) is the live
    /// interface's check, before this one (task 8).
    pub fn dsr(self: *Obd) Dsr {
        const s = self.session orelse {
            _ = self.check(.io);
            return .{ .raise = errors.ifh_0019 };
        };
        var on = false;
        return switch (self.checkOn(s, s.getDsr(&on))) {
            .ok => .{ .state = on },
            .failed, .canceled => .{ .raise = errors.ifh_0019 },
        };
    }

    /// The State property's bytes, Obd:1082, once connected: { 0x00, DSR high ? 0x00 : 0x30 },
    /// with GetDsrState's error when the line cannot be read (then 0x30, as for a low line).
    pub fn stateBytes(self: *Obd) StateBytes {
        return switch (self.dsr()) {
            .state => |on| .{ .bytes = .{ 0x00, if (on) 0x00 else 0x30 }, .raise = null },
            .raise => |code| .{ .bytes = .{ 0x00, 0x30 }, .raise = code },
        };
    }

    /// The wait before a request (Obd:4127): until RegenTime has passed since the last response
    /// (a timestamp of 0, DateTime.MinValue's ticks, after the setter's reset: upstream compares
    /// Stopwatch's count against it, so the first request after a setter waits only until the
    /// clock reads RegenTime). A RegenTime of 0 or below waits nothing; a large one (up to
    /// int.MaxValue ms, about 24.8 days) is waited out as upstream does, in sleeps of at most
    /// `clock.max_wait_ms`, the job's cancel looked at before each (ruling P4-F2). False when
    /// cancelled.
    fn regenWait(self: *Obd) bool {
        const regen = self.par_state.regen_time;
        if (regen <= 0) return true;
        const want: u64 = @abs(regen);
        while (true) {
            const elapsed = self.clock.monotonicMs() -| self.last_response_ms;
            if (elapsed >= want) return true;
            if (self.cancelRequested()) return false;
            self.clock.sleep(@min(want - elapsed, clock.max_wait_ms));
        }
    }

    /// Thread.Sleep(ms), in sleeps of at most `clock.max_wait_ms`, the job's cancel looked at
    /// before each. False when cancelled.
    fn sleepFor(self: *Obd, ms: u64) bool {
        var left = ms;
        while (left > 0) {
            if (self.cancelRequested()) return false;
            const step = @min(left, clock.max_wait_ms);
            self.clock.sleep(step);
            left -= step;
        }
        return true;
    }

    /// A drain read of the whole receive buffer (upstream's `ReceiveData(receiveData, 0,
    /// receiveData.Length, …)` after a failure), whose answer is ignored, then `code`. A cancel
    /// is still a cancel.
    fn drainThen(self: *Obd, timeout: i32, timeout_tel_end: i32, code: errors.Code) Transmit {
        return switch (self.receiveAt(0, self.rec_buffer.len, timeout, timeout_tel_end)) {
            .canceled => .canceled,
            .ok, .failed => .{ .raise = code },
        };
    }

    /// ReceiveData(RecBuffer, offset, length, …) (Obd:3381) through the binding's
    /// (KlineTransport.cs:336): a length of 0 receives nothing; a range that does not fit the
    /// receive buffer is Io (kept as the first failure) with no libkline call, so nothing is ever
    /// written past the buffer.
    fn receiveAt(self: *Obd, offset: usize, length: usize, timeout: i32, timeout_tel_end: i32) Done {
        if (length == 0) return .ok;
        if (offset > self.rec_buffer.len or length > self.rec_buffer.len - offset) return self.check(.io);
        return self.receiveData(self.rec_buffer[offset..][0..length], timeout, timeout_tel_end);
    }

    /// Whether the last receive ran out of time with no byte at all (README D80).
    fn receivedNothing(self: *const Obd) bool {
        return if (self.session) |s| s.receivedNothing() else false;
    }

    // The binding's members (KlineTransport.Bind, KlineTransport.cs:210), one per cable call.

    /// KlineTransport.Declare, KlineTransport.cs:158: the kept concept (or none) to libkline.
    fn declare(self: *Obd) Done {
        const s = self.session orelse return self.check(.io);
        return self.checkOn(s, s.setConcept(self.concept orelse &.{}));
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
        const parity: kline.Parity = switch (p.parity) {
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
    /// handle is Io (KlineTransport.cs:307, capi.zig), unless the block's baud (index 1, as each
    /// of these concepts reads it) is 0 or below: SetConfig's own guard refuses that first, a
    /// config error that keeps no reason (KlineTransport.cs:297; final review A1, Minor 1). Every
    /// way IFH-0041 (Obd:883), and the line this engine does not compute is never asked for.
    fn lineRefused(self: *Obd, block: []const u32) SetResult {
        const baud: i32 = if (block.len > 1) @bitCast(block[1]) else 0;
        if (self.latched) {
            _ = self.check(.gate_refused);
        } else if (baud > 0) {
            _ = self.check(.io);
        }
        return .{ .raise = errors.ifh_0041 };
    }

    /// KlineTransport.SetConfig, KlineTransport.cs:290: latched, the refusal again and no call; a
    /// baud of 0 or below, or data bits outside 5 to 8, a config error with no call and no reason
    /// kept (ruling P4-R8 c); otherwise libkline's line.
    fn setConfig(self: *Obd, baud: i32, data_bits: i32, parity: kline.Parity) bool {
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

    /// `check`, reading the refusal from the session that latched while it is open
    /// (KlineTransport.ReadRefusal, :192).
    fn checkOn(self: *Obd, s: *Session, r: Reason) Done {
        if (r == .gate_refused and self.refusal_info == null) self.refusal_info = s.refusal;
        return self.check(r);
    }

    /// KlineTransport.Check, KlineTransport.cs:167: a refusal latches; the first failure that is
    /// not a timeout is kept. A cancel is neither (ruling P4-F2). This engine's own (README D73):
    /// `not_recorded` (a send libkline could not log or record, so wrote nothing) latches as a
    /// refusal does, so nothing more is sent on this link.
    fn check(self: *Obd, r: Reason) Done {
        switch (r) {
            .ok => return .ok,
            .cancelled => return .canceled,
            .gate_refused, .not_recorded => {
                if (!self.latched) self.latched_by = r;
                self.latched = true;
                if (!self.notified) {
                    self.notified = true;
                    if (self.refused_hook) |h| h.f(h.ctx, self.latched_by, self.refusal_info);
                }
            },
            else => {},
        }
        if (r != .timeout and self.first == .ok) self.first = r;
        return .failed;
    }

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
};

/// The binding's `(uint)Math.Max(0, ms)` (KlineTransport.cs:222, :343).
fn nonNegative(ms: i32) u32 {
    return std.math.lossyCast(u32, ms);
}

/// Obd's private methods that its tests call, for link/obd_test.zig (a separate file sees only
/// public declarations). Empty outside a test build, so the link's API is unchanged there.
pub const for_tests = if (builtin.is_test) struct {
    pub const setConfig = Obd.setConfig;
    pub const setDtr = Obd.setDtr;
    pub const setRts = Obd.setRts;
    pub const checkOn = Obd.checkOn;
    pub const retryLoop = Obd.retryLoop;
    pub const cancelRequested = Obd.cancelRequested;
    /// Whether a source address is pending (Nr78.any).
    pub fn nr78Any(o: *const Obd) bool {
        return o.nr78.any();
    }
} else struct {};
