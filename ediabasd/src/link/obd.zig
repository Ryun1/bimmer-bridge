//! L2 and L3, the link over a session: EdInterfaceObd's external-transport state
//! (EdInterfaceObd.cs, `Obd:` below; EdiabasLib at the pinned commit) as the .NET binding wires it
//! to libkline (engine/EdiabasLib.Native/KlineInterface.cs and KlineTransport.cs). L2 is the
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
//! The session comes from an `Opener`. The openers in this engine are the test helpers', each
//! over testing/replay.zig, which opens a recording; nothing here opens a device (the structure
//! tests in src/root.zig), and the installed front is given no cable.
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
/// libkline's reason and refusal record, named here so that the files built on the link (plan
/// 5's engine runner) take them from link/ and name no part of libkline themselves.
pub const Reason = kline.session.Reason;
pub const RefusalInfo = kline.session.RefusalInfo;
const LineSettings = kline.port.LineSettings;

/// TransBufferSize, Obd:113: the send and receive buffers' size.
pub const trans_buffer_size = 0x800;
/// AddRecTimeout, Obd:158: added to both timeouts of every receive (Obd:3389). Upstream reads it
/// from the config property ObdAddRecTimeout (Obd:358), which the .NET engine never sets.
pub const add_rec_timeout = 20;
/// EchoTimeout, Obd:164: how long the transmit waits for the cable's echo of a request.
pub const echo_timeout = 100;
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
    /// `clearFirstSent`, as dev/gate-screen/Program.cs's Capture keeps it (ruling P4-F9):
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
            .upstream_only => self.lineRefused(block),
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
    /// from another thread is seen. It is a difference from upstream, which task 12 writes into
    /// ediabasd/README.md for the owner. A cancel ends the loop sooner: the job service's break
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
    /// EchoTimeout, a wrong one IFH-0003 after a drain read with TimeoutStd. Null when the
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
        switch (self.receiveAt(0, send_length, echo_timeout, p.timeout_tel_end)) {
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
    // engine/EdiabasLib.Native/KlineNative.cs:11-25.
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
    // libkline answers `cancelled` to a send made while cancelled, replay or port
    // (kline/src/session.zig, `send`), so the mapping is held at the call every send's answer
    // goes through.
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
    try testing.expect(o.nr78.any());
    try testing.expectEqual(SetResult.ok, try o.setCommParameter(&fast_block));
    try testing.expect(!o.nr78.any());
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
        \\ {"op": "recv", "hex": "", "want": 2048, "timeout_ms": 120, "tel_end_ms": 30, "reason": "timeout"}]
    , true);
    defer n.deinit();
    try testing.expectEqual(SetResult.ok, try n.rig.obd.setCommParameter(&fast_block));
    try expectRaise(errors.ifh_0031, n.rig.obd.transmit(big, true));
    try expectRaise(errors.ifh_0003, n.rig.obd.transmit(big[0..trans_buffer_size], true));
    try n.expectAllUsed();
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
        const got = o.retryLoop(.bmw_fast, send_len, retries, attempt);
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
    try testing.expect(o.nr78.any());
    try expectResponse("B8F114025A8085", o.transmit(&.{}, true));
    try testing.expect(o.nr78.any());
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

test "quirk: after the 7-value KWP2000* block threw, a transmit runs TransKwp2000S on the state the throw left" {
    // Obd:790 sets TransKwp2000S before Obd:795 throws, so ParTransmitFunc is KWP2000*'s; the
    // setter made no line call, and TimeoutNr78 and RetryNr78 hold the reset's 0. So the first
    // pending answer is waited for with 0 + 20 ms, and the second drops its address and is
    // the response.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var s: Script = .init(arena.allocator());
    try s.add("{{\"op\": \"concept\", \"params\": [269, 9600, 1200, 20, 10, 5, 2]}}", .{});
    try s.sendEchoedStar(star_request_sent);
    try s.answer(star_pending12, 1220);
    try s.answer(star_pending12, 20);
    var b: Bench = undefined;
    try b.init(try s.json(), true);
    defer b.deinit();
    const o = &b.rig.obd;
    try testing.expect(try o.setCommParameter(&.{ 0x010D, 9600, 1200, 20, 10, 5, 2 }) == .failed);
    try expectResponse(star_pending12, o.transmit(&star_request, true));
    try b.expectAllUsed();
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
