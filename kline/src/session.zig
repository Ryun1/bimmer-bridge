//! A session on the cable: a real Port or a replayed recording, with the declared concept, the
//! frame gate and its latch, inter-byte pacing, transmit cancel, the last error, and the
//! recorder. This is what the C ABI (capi.zig) exposes, one handle per session.

const std = @import("std");
const testing = std.testing;
const libc = @import("sys/libc.zig");
const pty_mod = @import("testing/pty.zig");
const Pty = pty_mod.Pty;
const TmpDir = pty_mod.TmpDir;
const port_mod = @import("port.zig");
const Port = port_mod.Port;
const LineSettings = port_mod.LineSettings;
const gate = @import("gate.zig");
const recording = @import("recording.zig");

/// Why a call failed. The numbers are the C ABI's (kline.h).
pub const Reason = enum(c_int) {
    ok = 0,
    no_device = 1,
    locked = 2,
    not_ftdi = 3,
    permission = 4,
    gate_refused = 5,
    io = 6,
    timeout = 7,
    cancelled = 8,
    replay_mismatch = 9,
    unsupported = 10,
    /// The frame could not be logged (the sent log is full, or out of memory) or recorded (a
    /// record_dir was given and its recording could not be created or has failed): nothing was
    /// written.
    not_recorded = 11,
};

/// One frame in the session's sent log (Session.sentFrames): every send the gate accepted,
/// logged before any of its bytes was written.
pub const SentFrame = struct {
    /// The concept in force when it was sent; null when none was declared.
    concept: ?u32,
    /// The whole frame, owned by the session.
    bytes: []u8,
    status: Status,

    /// The numbers are the C ABI's (kline_sent_frame).
    pub const Status = enum(c_int) {
        /// Written whole (or, on a replay, matched).
        sent = 0,
        /// The write failed, perhaps part-way (or, on a replay, mismatched).
        failed = 1,
        /// Cancelled part-way: some of its bytes may have been written.
        cancelled = 2,
    };
};

/// The sent log's caps, per session. A send past either is refused with not_recorded.
pub const max_sent_frames: usize = 4096;
pub const max_sent_bytes: usize = 1 << 20;

pub const OpenError = port_mod.OpenError || error{OutOfMemory};

pub fn reasonOf(err: anyerror) Reason {
    return switch (err) {
        error.NoDevice => .no_device,
        error.Locked => .locked,
        error.NotFtdi => .not_ftdi,
        error.Permission => .permission,
        error.Unsupported => .unsupported,
        error.Timeout => .timeout,
        error.Cancelled => .cancelled,
        else => .io,
    };
}

/// How a recording is replayed (openReplayOpts).
pub const ReplayOptions = struct {
    /// Every call must be the recording's next event, with the same values.
    strict: bool = false,
    /// Record the replay session, as a device session is recorded.
    record_dir: ?[]const u8 = null,
};

/// A recording opened in place of a device.
///
/// Lenient (the default): each recorded send must be matched in order by the session's sends;
/// the bytes recorded as received after it are what receive returns. A DSR read returns the
/// next recorded one, false when none is left. Anything else (line settings, modem lines,
/// break, concept, inter-byte time, purge) is accepted and does nothing.
///
/// Strict: a cursor walks the events (open, close, refused and sendfail skipped) and every call must be
/// the next event, with the same values; a receive returns what that event recorded.
///
/// Either way, the first mismatch breaks the replay and its text is kept.
const Replay = struct {
    alloc: std.mem.Allocator,
    rec: recording.Recording,
    strict: bool = false,
    /// Index into rec.events of the next event to consider: lenient, for a send; strict, the
    /// cursor.
    next: usize = 0,
    /// Lenient: index into rec.events of the next event to consider for a DSR read.
    next_dsr: usize = 0,
    /// Lenient: received bytes queued by the last matched send.
    queue: std.ArrayList(u8) = .empty,
    pos: usize = 0,
    broken: bool = false,
    /// The first mismatch's text, owned; null until one, or when it could not be allocated.
    mismatch: ?[]u8 = null,

    fn deinit(self: *Replay) void {
        self.queue.deinit(self.alloc);
        if (self.mismatch) |m| self.alloc.free(m);
        self.rec.deinit();
    }

    /// Breaks the replay, keeping the first mismatch's text.
    fn fail(self: *Replay, comptime fmt: []const u8, args: anytype) Reason {
        if (!self.broken) {
            self.broken = true;
            self.mismatch = std.fmt.allocPrint(self.alloc, fmt, args) catch null;
        }
        return .replay_mismatch;
    }

    /// A mismatch between the recorded event at index i and the call asked.
    fn failAt(self: *Replay, i: usize, asked: recording.Event) Reason {
        const ev = &self.rec.events[i];
        const with_op = ev.op != asked.op;
        return self.fail("event {d} ({s}): recorded {f}, asked {f}", .{ i + 1, @tagName(ev.op), Value{ .ev = ev, .with_op = with_op }, Value{ .ev = &asked, .with_op = with_op } });
    }

    fn failEnded(self: *Replay, asked: recording.Event) Reason {
        return self.fail("recording ended: asked {f}", .{Value{ .ev = &asked, .with_op = true }});
    }

    fn skipped(op: recording.Op) bool {
        return op == .open or op == .close or op == .refused or op == .sendfail;
    }

    /// Strict: the call asked must be the next event. Returns it, or null on a mismatch.
    fn expect(self: *Replay, asked: recording.Event) ?*const recording.Event {
        if (self.broken) return null;
        const evs = self.rec.events;
        while (self.next < evs.len and skipped(evs[self.next].op)) self.next += 1;
        if (self.next >= evs.len) {
            _ = self.failEnded(asked);
            return null;
        }
        if (evs[self.next].op != asked.op or !sameValues(evs[self.next], asked)) {
            _ = self.failAt(self.next, asked);
            return null;
        }
        self.next += 1;
        return &evs[self.next - 1];
    }

    /// A call that returns nothing: lenient accepts it, strict matches it to the next event.
    fn call(self: *Replay, asked: recording.Event) Reason {
        if (!self.strict) return .ok;
        return if (self.expect(asked) != null) .ok else .replay_mismatch;
    }

    fn send(self: *Replay, bytes: []const u8) Reason {
        const asked: recording.Event = .{ .t_us = 0, .op = .send, .bytes = bytes };
        if (self.strict) return self.call(asked);
        if (self.broken) return .replay_mismatch;
        const evs = self.rec.events;
        while (self.next < evs.len and evs[self.next].op != .send) self.next += 1;
        if (self.next >= evs.len) return self.failEnded(asked);
        if (!std.mem.eql(u8, evs[self.next].bytes, bytes)) return self.failAt(self.next, asked);
        self.next += 1;
        self.queue.clearRetainingCapacity();
        self.pos = 0;
        while (self.next < evs.len and evs[self.next].op != .send) : (self.next += 1) {
            if (evs[self.next].op == .recv) self.queue.appendSlice(self.alloc, evs[self.next].bytes) catch return .io;
        }
        return .ok;
    }

    /// got is how many bytes of buf were filled: all of them on ok; on a strict replay of a
    /// failed receive, the bytes it recorded.
    fn receive(self: *Replay, buf: []u8, timeout_ms: u32, tel_end_ms: u32, got: *usize) Reason {
        got.* = 0;
        if (!self.strict) {
            const left = self.queue.items.len - self.pos;
            if (left < buf.len) return .timeout;
            @memcpy(buf, self.queue.items[self.pos..][0..buf.len]);
            self.pos += buf.len;
            got.* = buf.len;
            return .ok;
        }
        const ev = self.expect(.{ .t_us = 0, .op = .recv, .want = buf.len, .timeout_ms = timeout_ms, .tel_end_ms = tel_end_ms }) orelse return .replay_mismatch;
        if (ev.reason) |name| {
            const n = @min(ev.bytes.len, buf.len);
            @memcpy(buf[0..n], ev.bytes[0..n]);
            got.* = n;
            if (std.mem.eql(u8, name, "timeout")) return .timeout;
            if (std.mem.eql(u8, name, "cancelled")) return .cancelled;
            return .io;
        }
        // A receive that succeeded filled its buffer; any other count is a bad recording.
        if (ev.bytes.len != buf.len) return self.fail("event {d} (recv): recorded {d} bytes with no reason, want {d}", .{ self.next, ev.bytes.len, buf.len });
        @memcpy(buf, ev.bytes);
        got.* = buf.len;
        return .ok;
    }

    fn dsr(self: *Replay, out: *bool) Reason {
        out.* = false;
        if (self.strict) {
            const ev = self.expect(.{ .t_us = 0, .op = .dsr }) orelse return .replay_mismatch;
            out.* = ev.on orelse false;
            return .ok;
        }
        const evs = self.rec.events;
        while (self.next_dsr < evs.len and evs[self.next_dsr].op != .dsr) self.next_dsr += 1;
        if (self.next_dsr < evs.len) {
            out.* = evs[self.next_dsr].on orelse false;
            self.next_dsr += 1;
        }
        return .ok;
    }

    /// Strict: the events after the cursor other than open, close, refused and sendfail.
    /// Lenient: the sends not yet used.
    fn remaining(self: *const Replay) usize {
        const evs = self.rec.events;
        var n: usize = 0;
        for (evs[@min(self.next, evs.len)..]) |e| {
            if (if (self.strict) !skipped(e.op) else e.op == .send) n += 1;
        }
        return n;
    }
};

/// Whether a recorded event has the values a call of the same op asked for (rule 3 of the
/// README's replay section).
fn sameValues(rec: recording.Event, asked: recording.Event) bool {
    return switch (asked.op) {
        .line => rec.baud == asked.baud and rec.bits == asked.bits and rec.parity == asked.parity,
        .dtr, .rts, .@"break" => rec.on == asked.on,
        .concept => std.mem.eql(u32, rec.params, asked.params),
        .interbyte => rec.ms == asked.ms,
        .send => std.mem.eql(u8, rec.bytes, asked.bytes),
        .recv => rec.want == asked.want and rec.timeout_ms == asked.timeout_ms and rec.tel_end_ms == asked.tel_end_ms,
        .purge, .dsr, .open, .close, .refused, .sendfail => true,
    };
}

/// An event's values as a mismatch prints them, with its op in front when with_op.
const Value = struct {
    ev: *const recording.Event,
    with_op: bool,

    pub fn format(self: Value, w: *std.Io.Writer) std.Io.Writer.Error!void {
        const e = self.ev;
        if (self.with_op) try w.writeAll(@tagName(e.op));
        const sep: []const u8 = if (self.with_op) " " else "";
        switch (e.op) {
            .line => {
                try w.print("{s}{?d} {?d} ", .{ sep, e.baud, e.bits });
                try w.writeAll(if (e.parity) |p| @tagName(p) else "null");
            },
            .dtr, .rts, .@"break", .dsr => if (e.on) |on| try w.print("{s}{s}", .{ sep, if (on) "on" else "off" }),
            .concept => {
                try w.writeAll(sep);
                for (e.params, 0..) |p, i| try w.print("{s}{d}", .{ if (i == 0) "" else ",", p });
            },
            .interbyte => try w.print("{s}{?d}", .{ sep, e.ms }),
            .send => {
                try w.writeAll(sep);
                try w.printHex(e.bytes, .upper);
            },
            .recv => try w.print("{s}want {?d} timeout {?d} tel_end {?d}", .{ sep, e.want, e.timeout_ms, e.tel_end_ms }),
            .purge, .open, .close, .refused, .sendfail => {},
        }
    }
};

/// What the latch refused first: a send (with its frame), a concept, a break or a line.
pub const RefusalInfo = struct {
    what: enum { send, concept, @"break", line },
    reason: gate.Refusal,
    /// The concept declared (or, for a refused concept, the one asked for).
    concept: ?u32,
    /// The refused frame's whole length; 0 for a concept, a break or a line.
    frame_len: usize,
    /// Its first min(frame_len, 64) bytes.
    frame: [64]u8,
};

/// The open's latency label: "1ms" or "16ms" when that was asked, the driver took it, and
/// the driver reports that value back or reports nothing (macOS never does); "unsupported"
/// when the set failed, the value asked is neither 1 nor 16, or the driver reports another
/// value than was asked (a udev rule or another tool set it, or the driver ignored the flag).
fn labelFor(asked_ms: u8, set_ok: bool, reported_ms: ?u8) []const u8 {
    if (!set_ok) return "unsupported";
    if (reported_ms) |r| if (r != asked_ms) return "unsupported";
    return switch (asked_ms) {
        1 => "1ms",
        16 => "16ms",
        else => "unsupported",
    };
}

/// What a recorded device receive notes for diagnosis (recording.zig, "Diagnostics").
const Diag = struct {
    /// A query that was made: its count, or null when the tty refused it.
    const Asked = struct { value: ?u32 };
    /// The longest text render gives: every read at its longest, and the queue fields.
    const max_text = port_mod.ReadTrace.max_reads * 44 + 160;

    /// Whether the reads were noted (a recorded device session): only then is "reads" written.
    traced: bool = false,
    trace: port_mod.ReadTrace = .{},
    outq_start: ?Asked = null,
    inq_end: ?Asked = null,
    outq_end: ?Asked = null,

    /// The fields, each starting with a comma, into out; times in µs from start_ns (the
    /// recording's t_us 0). Nothing at all when out is too small, never half a field.
    fn render(self: *const Diag, out: []u8, start_ns: u64) []const u8 {
        var n: usize = 0;
        if (self.traced) {
            n += put(out[n..], ",\"reads\":[", .{}) orelse return "";
            for (self.trace.reads(), 0..) |r, i| {
                const t_us = (r.ns -| start_ns) / std.time.ns_per_us;
                n += put(out[n..], "{s}[{d},{d}]", .{ if (i == 0) "" else ",", t_us, r.n }) orelse return "";
            }
            n += put(out[n..], "]", .{}) orelse return "";
            if (self.trace.dropped > 0) n += put(out[n..], ",\"reads_dropped\":{d}", .{self.trace.dropped}) orelse return "";
        }
        inline for (.{ "outq_start", "inq_end", "outq_end" }) |name| {
            if (@field(self, name)) |q| {
                n += (if (q.value) |v|
                    put(out[n..], ",\"" ++ name ++ "\":{d}", .{v})
                else
                    put(out[n..], ",\"" ++ name ++ "\":null", .{})) orelse return "";
            }
        }
        return out[0..n];
    }

    fn put(out: []u8, comptime fmt: []const u8, args: anytype) ?usize {
        const t = std.fmt.bufPrint(out, fmt, args) catch return null;
        return t.len;
    }
};

pub const Session = struct {
    alloc: std.mem.Allocator,
    /// The port itself, past the gate. Zig has no private fields, so the name is used nowhere else:
    /// ediabasd's structure tests refuse the word in every file of the engine.
    ungated_device: union(enum) { port: Port, replay: Replay },
    /// Only ever a concept the gate accepts; a refused one latches instead of being stored.
    concept: ?u32 = null,
    latched: bool = false,
    /// The first refusal, set once when the session latches.
    refusal: ?RefusalInfo = null,
    last: Reason = .ok,
    interbyte_ms: u32 = 0,
    line: LineSettings = .{ .baud = 9600, .data_bits = 8, .parity = .none },
    /// The concept the line in force was set for (setLine, which allows only that concept's own
    /// line): set when a line setting succeeds, null before any and after one that fails. A send
    /// under any other concept is refused as line_settings, so an allowed frame never goes out
    /// at the tty's opening line or at the line of a concept declared before.
    line_concept: ?u32 = null,
    cancelled: std.atomic.Value(bool) = .init(false),
    rec: ?recording.Writer = null,
    /// A record_dir was given to a device open and its recording could not be created: every
    /// send is refused with not_recorded.
    rec_failed: bool = false,
    latency_label: []const u8 = "",
    /// Every send the gate accepted, in order (sentFrames).
    sent: std.ArrayList(SentFrame) = .empty,
    sent_bytes: usize = 0,
    /// The sent log's caps; only tests lower them.
    max_frames: usize = max_sent_frames,
    max_bytes: usize = max_sent_bytes,
    /// A device send has written its bytes since the last receive: the next receive, when
    /// recorded, notes the tty's output queue at its start (outq_start).
    sent_since_receive: bool = false,
    /// What `receivedNothing` answers: set by every receive.
    received_nothing: bool = false,

    /// The latency the open applied ("1ms", "16ms" or "unsupported"); "" for a replay.
    /// On Linux "applied" is what the driver reports back, when it reports (labelFor).
    pub fn latencyLabel(self: *const Session) []const u8 {
        return self.latency_label;
    }

    /// Opens a recording in place of the cable, replayed leniently. A missing file is NoDevice.
    /// `noinline`: a needle of the installed executable's symbol check (ediabasd/src/main.zig),
    /// found by name in the dev build (ediabasd/src/dev/replay_main.zig) and the root test
    /// binary (ediabasd/src/testing/symbols.zig), ReleaseSafe included.
    pub noinline fn openReplay(alloc: std.mem.Allocator, recording_path: []const u8) recording.LoadError!*Session {
        return openReplayOpts(alloc, recording_path, .{});
    }

    /// openReplay, strict or lenient, and recorded when opts.record_dir is set: the recording
    /// opens with `"path":"replay"` and the format version, then one event per call, as a
    /// device session's does. A strict open of a recording with a recv that has no want (one
    /// from before 2026-12-04) is BadRecording. Unlike a device open, a replay asked to record
    /// fails (Io) when its recording cannot be created: on a replay the recording is the point.
    /// `noinline`: a needle of the installed executable's symbol check (ediabasd/src/main.zig),
    /// found by name in the dev build (ediabasd/src/dev/replay_main.zig) and the root test
    /// binary (ediabasd/src/testing/symbols.zig), ReleaseSafe included.
    pub noinline fn openReplayOpts(alloc: std.mem.Allocator, recording_path: []const u8, opts: ReplayOptions) recording.LoadError!*Session {
        var r = try recording.load(alloc, recording_path);
        errdefer r.deinit();
        if (opts.strict) {
            for (r.events) |e| if (e.op == .recv and e.want == null) return error.BadRecording;
        }
        var writer: ?recording.Writer = if (opts.record_dir) |d| try recording.Writer.create(d) else null;
        errdefer if (writer) |*w| w.close();
        const s = try alloc.create(Session);
        s.* = .{ .alloc = alloc, .ungated_device = .{ .replay = .{ .alloc = alloc, .rec = r, .strict = opts.strict } }, .rec = writer };
        if (s.rec) |*w| w.event(.open, ",\"path\":\"replay\",\"v\":{d}", .{recording.format_version});
        return s;
    }

    /// A replay's first mismatch, as text; null when there is none or on a device.
    pub fn replayMismatch(self: *const Session) ?[]const u8 {
        return switch (self.ungated_device) {
            .port => null,
            .replay => |*r| if (r.mismatch) |m| m else if (r.broken) "replay mismatch (no memory for its text)" else null,
        };
    }

    /// The replay's events not yet used: strict, those after the cursor other than open, close,
    /// refused and sendfail; lenient, the sends not yet matched. 0 on a device.
    pub fn replayRemaining(self: *const Session) usize {
        return switch (self.ungated_device) {
            .port => 0,
            .replay => |*r| r.remaining(),
        };
    }

    /// Every send the gate accepted since the open, in order, with its concept and how it ended.
    /// A send refused by the gate, refused while cancelled, or refused as not_recorded is not in
    /// it. Valid until the next send or close.
    pub fn sentFrames(self: *const Session) []const SentFrame {
        return self.sent.items;
    }

    pub fn close(self: *Session) void {
        for (self.sent.items) |f| self.alloc.free(f.bytes);
        self.sent.deinit(self.alloc);
        switch (self.ungated_device) {
            .port => |*p| p.close(),
            .replay => |*r| r.deinit(),
        }
        if (self.rec) |*w| {
            w.event(.close, "", .{});
            w.close();
        }
        self.alloc.destroy(self);
    }

    /// The last failure's reason; gate_refused from the first refusal on, whatever followed.
    pub fn lastError(self: *const Session) Reason {
        return if (self.latched) .gate_refused else self.last;
    }

    fn done(self: *Session, r: Reason) Reason {
        if (r != .ok) self.last = r;
        return r;
    }

    /// Latches the gate until close: keeps the first refusal and records it. Returns
    /// gate_refused, for the caller to return.
    fn latch(self: *Session, what: @FieldType(RefusalInfo, "what"), reason: gate.Refusal, concept: ?u32, frame: []const u8) Reason {
        if (self.refusal == null) {
            var info: RefusalInfo = .{ .what = what, .reason = reason, .concept = concept, .frame_len = frame.len, .frame = @splat(0) };
            const n = @min(frame.len, info.frame.len);
            @memcpy(info.frame[0..n], frame[0..n]);
            self.refusal = info;
        }
        self.latched = true;
        if (self.rec) |*w| {
            var buf: [96]u8 = undefined;
            const extra = (if (concept) |c|
                std.fmt.bufPrint(&buf, ",\"what\":\"{s}\",\"reason\":\"{s}\",\"concept\":{d}", .{ @tagName(what), @tagName(reason), c })
            else
                std.fmt.bufPrint(&buf, ",\"what\":\"{s}\",\"reason\":\"{s}\"", .{ @tagName(what), @tagName(reason) })) catch "";
            w.bytesEvent(.refused, frame, extra);
        }
        return self.done(.gate_refused);
    }

    /// Line settings, DTR and RTS reach the port until the gate latches; after that, nothing
    /// but releasing a break does. A line setting is judged first (gate.lineRefusal): with no
    /// concept declared, or not the declared concept's own line, it latches and reaches neither
    /// the port nor the replay. One that passes and succeeds makes the line the declared
    /// concept's (`line_concept`), on a device and a replay alike; one that fails leaves no
    /// concept's line in force, since what the port holds is then unknown.
    pub fn setLine(self: *Session, s: LineSettings) Reason {
        if (self.latched) return self.done(.gate_refused);
        if (gate.lineRefusal(self.concept, s)) |refusal| return self.latch(.line, refusal, self.concept, &.{});
        switch (self.ungated_device) {
            .port => |*p| p.setLine(s) catch |e| {
                self.line_concept = null;
                return self.done(reasonOf(e));
            },
            .replay => |*r| {
                const res = r.call(.{ .t_us = 0, .op = .line, .baud = s.baud, .bits = s.data_bits, .parity = s.parity });
                if (res != .ok) {
                    self.line_concept = null;
                    return self.done(res);
                }
            },
        }
        self.line = s;
        self.line_concept = self.concept;
        if (self.rec) |*w| w.event(.line, ",\"baud\":{d},\"bits\":{d},\"parity\":\"{s}\"", .{ s.baud, s.data_bits, @tagName(s.parity) });
        return .ok;
    }

    pub fn setDtr(self: *Session, on: bool) Reason {
        if (self.latched) return self.done(.gate_refused);
        switch (self.ungated_device) {
            .port => |*p| p.setDtr(on) catch |e| return self.done(reasonOf(e)),
            .replay => |*r| {
                const res = r.call(.{ .t_us = 0, .op = .dtr, .on = on });
                if (res != .ok) return self.done(res);
            },
        }
        if (self.rec) |*w| w.event(.dtr, ",\"on\":{}", .{on});
        return .ok;
    }

    pub fn setRts(self: *Session, on: bool) Reason {
        if (self.latched) return self.done(.gate_refused);
        switch (self.ungated_device) {
            .port => |*p| p.setRts(on) catch |e| return self.done(reasonOf(e)),
            .replay => |*r| {
                const res = r.call(.{ .t_us = 0, .op = .rts, .on = on });
                if (res != .ok) return self.done(res);
            },
        }
        if (self.rec) |*w| w.event(.rts, ",\"on\":{}", .{on});
        return .ok;
    }

    /// A DSR read is recorded with what it read.
    pub fn getDsr(self: *Session, out: *bool) Reason {
        switch (self.ungated_device) {
            .port => |*p| out.* = p.getDsr() catch |e| return self.done(reasonOf(e)),
            .replay => |*r| {
                const res = r.dsr(out);
                if (res != .ok) return self.done(res);
            },
        }
        if (self.rec) |*w| w.event(.dsr, ",\"on\":{}", .{out.*});
        return .ok;
    }

    /// A break (the start of a wake-up) needs an accepted concept and no latch; without a
    /// concept it is refused and latches. Releasing a break is always allowed.
    pub fn setBreak(self: *Session, on: bool) Reason {
        if (on) {
            if (self.latched) return self.done(.gate_refused);
            if (gate.conceptRefusal(self.concept)) |refusal| return self.latch(.@"break", refusal, self.concept, &.{});
        }
        switch (self.ungated_device) {
            .port => |*p| p.setBreak(on) catch |e| return self.done(reasonOf(e)),
            .replay => |*r| {
                const res = r.call(.{ .t_us = 0, .op = .@"break", .on = on });
                if (res != .ok) return self.done(res);
            },
        }
        if (self.rec) |*w| w.event(.@"break", ",\"on\":{}", .{on});
        return .ok;
    }

    /// The SGBD's communication parameters; params[0] is the concept, judged here: a concept
    /// the gate refuses latches. An empty array clears the concept (never the latch).
    pub fn setConcept(self: *Session, params: []const u32) Reason {
        if (params.len > 0) {
            if (self.latched) return self.done(.gate_refused);
            if (gate.conceptRefusal(params[0])) |refusal| return self.latch(.concept, refusal, params[0], &.{});
        }
        switch (self.ungated_device) {
            .port => {},
            .replay => |*r| {
                const res = r.call(.{ .t_us = 0, .op = .concept, .params = params });
                if (res != .ok) return self.done(res);
            },
        }
        self.concept = if (params.len > 0) params[0] else null;
        if (self.rec) |*w| w.paramsEvent(.concept, params);
        return .ok;
    }

    pub fn setInterByte(self: *Session, ms: u32) Reason {
        switch (self.ungated_device) {
            .port => {},
            .replay => |*r| {
                const res = r.call(.{ .t_us = 0, .op = .interbyte, .ms = ms });
                if (res != .ok) return self.done(res);
            },
        }
        self.interbyte_ms = ms;
        if (self.rec) |*w| w.event(.interbyte, ",\"ms\":{d}", .{ms});
        return .ok;
    }

    /// Gate first (a refusal latches until close, cancelled or not), then the cancel, then the
    /// sent log and the recording, then the line: paced byte by byte when an inter-byte time is
    /// set, otherwise written whole. The cable's echo is the caller's.
    ///
    /// The gate is the telegram rule, then the line: a frame the rule allows is still refused
    /// (line_settings) unless the line in force was set for the concept now declared
    /// (`line_concept`). The rule is asked first so a frame it refuses keeps the rule's reason
    /// (no_concept, service, ...), which says more than the line would; either way the send
    /// latches and nothing is written.
    ///
    /// The frame is logged (sentFrames), with the concept in force, before any byte is written,
    /// and recorded (`send`, with `"concept"`) before it too. A send that cannot be logged, or
    /// whose recording was asked for and cannot be made, writes nothing: not_recorded. A write
    /// that fails or is cancelled part-way marks its entry failed or cancelled and records a
    /// sendfail with the bytes the port accepted.
    pub fn send(self: *Session, bytes: []const u8) Reason {
        if (self.latched) return self.done(.gate_refused);
        if (gate.check(self.concept, bytes)) |refusal| return self.latch(.send, refusal, self.concept, bytes);
        if (self.line_concept == null or self.line_concept != self.concept) return self.latch(.send, .line_settings, self.concept, bytes);
        if (self.cancelled.load(.acquire)) return self.done(.cancelled);
        if (!self.logSend(bytes)) return self.done(.not_recorded);
        const entry = &self.sent.items[self.sent.items.len - 1];
        switch (self.ungated_device) {
            .replay => |*r| {
                // A replay writes nothing; a mismatched call is not recorded (kline.h).
                const res = r.send(bytes);
                if (res != .ok) {
                    entry.status = .failed;
                    return self.done(res);
                }
                self.recordSend(bytes);
            },
            .port => |*p| {
                self.recordSend(bytes);
                if (self.rec) |*w| {
                    if (w.failed) {
                        self.unlogLast();
                        return self.done(.not_recorded);
                    }
                }
                var written: usize = 0;
                const res = self.writePaced(p, bytes, &written);
                self.sent_since_receive = res == .ok;
                if (res != .ok) {
                    entry.status = if (res == .cancelled) .cancelled else .failed;
                    if (self.rec) |*w| {
                        const why: []const u8 = switch (res) {
                            .cancelled => "cancelled",
                            .timeout => "timeout",
                            else => "io",
                        };
                        w.event(.sendfail, ",\"written\":{d},\"reason\":\"{s}\"", .{ written, why });
                    }
                    return self.done(res);
                }
            },
        }
        return .ok;
    }

    /// Appends bytes to the sent log with the concept in force. False, and nothing logged, when
    /// the send must not go out: a recording asked for has failed, a cap is reached, or there
    /// is no memory.
    fn logSend(self: *Session, bytes: []const u8) bool {
        if (self.rec_failed) return false;
        if (self.rec) |w| if (w.failed) return false;
        if (self.sent.items.len >= self.max_frames) return false;
        if (bytes.len > self.max_bytes -| self.sent_bytes) return false;
        self.sent.ensureUnusedCapacity(self.alloc, 1) catch return false;
        const copy = self.alloc.dupe(u8, bytes) catch return false;
        self.sent.appendAssumeCapacity(.{ .concept = self.concept, .bytes = copy, .status = .sent });
        self.sent_bytes += bytes.len;
        return true;
    }

    /// Takes back the entry logSend just added, for a send that then wrote nothing.
    fn unlogLast(self: *Session) void {
        const f = self.sent.pop() orelse return;
        self.sent_bytes -= f.bytes.len;
        self.alloc.free(f.bytes);
    }

    /// The send event, with the concept in force (format 3).
    fn recordSend(self: *Session, bytes: []const u8) void {
        if (self.rec) |*w| {
            var buf: [32]u8 = undefined;
            const extra = if (self.concept) |c| std.fmt.bufPrint(&buf, ",\"concept\":{d}", .{c}) catch "" else "";
            w.bytesEvent(.send, bytes, extra);
        }
    }

    /// Writes bytes to the port, the only place a session does. written: how many the port
    /// accepted, also when it fails or is cancelled part-way.
    fn writePaced(self: *Session, p: *Port, bytes: []const u8, written: *usize) Reason {
        written.* = 0;
        if (self.interbyte_ms == 0) {
            p.write(bytes, written) catch |e| return reasonOf(e);
            return .ok;
        }
        // As EdiabasLib paces it (EdInterfaceObd.cs:3256-3297): each byte starts one byte time
        // plus the inter-byte time after the previous one.
        const bits: u64 = if (self.line.parity == .none) @as(u64, self.line.data_bits) + 2 else @as(u64, self.line.data_bits) + 3;
        const byte_ns = bits * std.time.ns_per_s / @max(self.line.baud, 1);
        const step_ns = byte_ns + @as(u64, self.interbyte_ms) * std.time.ns_per_ms;
        const start = libc.monotonicNs();
        for (bytes, 0..) |b, i| {
            const due = start + step_ns * i;
            // Waits in slices of at most 10 ms, so a cancel ends a long inter-byte time promptly.
            while (true) {
                if (self.cancelled.load(.acquire)) return .cancelled;
                const now = libc.monotonicNs();
                if (now >= due) break;
                libc.sleepNs(@min(due - now, 10 * std.time.ns_per_ms));
            }
            var one: usize = 0;
            defer written.* += one;
            p.write(&.{b}, &one) catch |e| return reasonOf(e);
        }
        return .ok;
    }

    /// Fills buf exactly: the first byte within timeout_ms, no gap longer than tel_end_ms.
    /// Every receive is recorded, with what it asked for (want, timeout_ms, tel_end_ms) and when
    /// it started (start_us; t_us is when it returned). One that fails records the bytes that
    /// did arrive, none included, with the reason: a short read, a receive that got nothing
    /// (an echo that never came), or EdiabasLib's drain that always ends in a timeout.
    ///
    /// A device session that is recording also notes, for the recording only (recording.zig,
    /// "Diagnostics"): each read() that returned bytes (reads), the tty's output queue at the
    /// start of the first receive after a send (outq_start), and its input and output queues
    /// when a receive runs out of time (inq_end, outq_end). Not recording, or on a replay, none
    /// of this is asked: the receive makes exactly the system calls it made before. A query
    /// that fails is recorded as null and changes nothing else.
    pub fn receive(self: *Session, buf: []u8, timeout_ms: u32, tel_end_ms: u32) Reason {
        self.received_nothing = false;
        if (self.cancelled.load(.acquire)) return self.done(.cancelled);
        const start_ns = libc.monotonicNs();
        var got: usize = buf.len;
        var res: Reason = .ok;
        const after_send = self.sent_since_receive;
        self.sent_since_receive = false;
        var diag: Diag = .{};
        switch (self.ungated_device) {
            .replay => |*r| {
                res = r.receive(buf, timeout_ms, tel_end_ms, &got);
                if (res == .replay_mismatch) return self.done(res);
            },
            .port => |*p| {
                const observe = if (self.rec) |w| !w.failed else false;
                if (observe and after_send) diag.outq_start = .{ .value = p.outputQueued() };
                p.receiveTraced(buf, timeout_ms, tel_end_ms, &self.cancelled, &got, if (observe) &diag.trace else null) catch |e| {
                    res = reasonOf(e);
                };
                if (observe) {
                    diag.traced = true;
                    if (res == .timeout) {
                        diag.inq_end = .{ .value = p.inputQueued() };
                        diag.outq_end = .{ .value = p.outputQueued() };
                    }
                }
            },
        }
        self.received_nothing = res == .timeout and got == 0;
        if (self.rec) |*w| {
            const start_us = (start_ns -| w.start_ns) / std.time.ns_per_us;
            var extra: [Diag.max_text + 256]u8 = undefined;
            const asked = std.fmt.bufPrint(&extra, ",\"want\":{d},\"timeout_ms\":{d},\"tel_end_ms\":{d},\"start_us\":{d}", .{ buf.len, timeout_ms, tel_end_ms, start_us }) catch "";
            var n = asked.len;
            if (res != .ok) {
                const with_reason = std.fmt.bufPrint(extra[n..], ",\"reason\":\"{s}\"", .{@tagName(res)}) catch "";
                n += with_reason.len;
            }
            n += diag.render(extra[n..], w.start_ns).len;
            w.bytesEvent(.recv, if (res == .ok) buf else buf[0..got], extra[0..n]);
        }
        return self.done(res);
    }

    /// Whether the last receive ran out of time with no byte at all. False before any receive.
    pub fn receivedNothing(self: *const Session) bool {
        return self.received_nothing;
    }

    pub fn purge(self: *Session) Reason {
        switch (self.ungated_device) {
            .port => |*p| p.purge() catch |e| return self.done(reasonOf(e)),
            .replay => |*r| {
                const res = r.call(.{ .t_us = 0, .op = .purge });
                if (res != .ok) return self.done(res);
            },
        }
        if (self.rec) |*w| w.event(.purge, "", .{});
        return .ok;
    }

    /// Thread-safe. While set, send and receive return cancelled promptly.
    pub fn cancel(self: *Session, on: bool) void {
        self.cancelled.store(on, .release);
    }
};

// The device open, outside Session: `kline` exports the session type to the whole engine, and
// only `kline_device` (device.zig) exports openDevice.

/// Opens the cable (FTDI 0403:6001 only) with its lock, exclusive access and the latency
/// asked for (1 or 16 ms; the caller checks the value).
/// `noinline`: ediabasd's symbol checks find it by name in a binary, ReleaseSafe included
/// (ediabasd/src/testing/symbols.zig).
pub noinline fn openDevice(alloc: std.mem.Allocator, path: []const u8, record_dir: ?[]const u8, lock_dir: ?[]const u8, latency_ms: u8) OpenError!*Session {
    return openDeviceOpts(alloc, path, record_dir, lock_dir, true, latency_ms);
}

/// openDevice, with the FTDI check optional (tests open ptys).
/// `noinline`: ediabasd's symbol checks find it by name in a binary, ReleaseSafe included
/// (ediabasd/src/testing/symbols.zig).
pub noinline fn openDeviceOpts(alloc: std.mem.Allocator, path: []const u8, record_dir: ?[]const u8, lock_dir: ?[]const u8, require_ftdi: bool, latency_ms: u8) OpenError!*Session {
    var p = try Port.open(path, .{ .require_ftdi = require_ftdi, .lock_dir = lock_dir });
    errdefer p.close();
    const latency_ok = if (p.setLatency(latency_ms)) |_| true else |_| false;
    const s = try alloc.create(Session);
    s.* = .{ .alloc = alloc, .ungated_device = .{ .port = p } };
    s.latency_label = labelFor(latency_ms, latency_ok, port_mod.reportedLatencyMs(path));
    if (record_dir) |d| {
        // The open succeeds without its recording, but sends nothing (decision 6).
        if (recording.Writer.create(d)) |w| s.rec = w else |_| {
            s.rec_failed = true;
        }
    }
    if (s.rec) |*w| {
        var buf: [std.fs.max_path_bytes * 2]u8 = undefined;
        w.event(.open, ",\"path\":{s},\"latency\":\"{s}\",\"v\":{d}", .{ recording.jsonString(&buf, path), s.latency_label, recording.format_version });
    }
    return s;
}

// ---------------------------------------------------------------- tests

const bmw_fast_params = [_]u32{ 0x010F, 115200, 800, 20, 10, 2, 5000 };
const ident = [_]u8{ 0x82, 0x12, 0xF1, 0x1A, 0x80, 0x9F };
const clear_faults = [_]u8{ 0x83, 0x12, 0xF1, 0x14, 0xFF, 0xFF };

fn openPty(pty: *Pty, lock: *TmpDir, record_dir: ?[]const u8) !*Session {
    return openDeviceOpts(testing.allocator, pty.slave_path, record_dir, lock.path, false, 1);
}

/// Reads up to n bytes from the pty master within timeout_ms.
fn readMaster(fd: c_int, buf: []u8, timeout_ms: u32) usize {
    var got: usize = 0;
    const deadline = libc.monotonicNs() + @as(u64, timeout_ms) * std.time.ns_per_ms;
    while (got < buf.len) {
        const now = libc.monotonicNs();
        if (now >= deadline) break;
        var fds = [_]std.c.pollfd{.{ .fd = fd, .events = std.c.POLL.IN, .revents = 0 }};
        if (std.c.poll(&fds, 1, 10) <= 0) continue;
        const n = std.c.read(fd, buf[got..].ptr, buf.len - got);
        if (n > 0) got += @intCast(n);
    }
    return got;
}

fn writeFile(dir: []const u8, name: []const u8, content: []const u8) ![:0]u8 {
    const path = try std.fmt.allocPrintSentinel(testing.allocator, "{s}/{s}", .{ dir, name }, 0);
    errdefer testing.allocator.free(path);
    const fd = std.c.open(path, .{ .ACCMODE = .WRONLY, .CREAT = true, .TRUNC = true }, @as(std.c.mode_t, 0o600));
    if (fd < 0) return error.CreateFailed;
    defer _ = std.c.close(fd);
    if (std.c.write(fd, content.ptr, content.len) != @as(isize, @intCast(content.len))) return error.WriteFailed;
    return path;
}

test "send refused before any concept, and the refusal latches" {
    var pty = try Pty.open();
    defer pty.close();
    var lock = try TmpDir.create();
    defer lock.cleanup();
    const s = try openPty(&pty, &lock, null);
    defer s.close();
    try testing.expectEqual(Reason.gate_refused, s.send(&ident));
    // Once latched, a concept is not taken either.
    try testing.expectEqual(Reason.gate_refused, s.setConcept(&bmw_fast_params));
    try testing.expectEqual(Reason.gate_refused, s.send(&ident));
    try testing.expectEqual(Reason.gate_refused, s.lastError());
    var buf: [16]u8 = undefined;
    try testing.expectEqual(@as(usize, 0), readMaster(pty.master, &buf, 50));
}

test "a DS2 concept latches when it is set, before any line signal" {
    var pty = try Pty.open();
    defer pty.close();
    var lock = try TmpDir.create();
    defer lock.cleanup();
    var rec = try TmpDir.create();
    defer rec.cleanup();
    {
        const s = try openPty(&pty, &lock, rec.path);
        defer s.close();
        try testing.expectEqual(Reason.gate_refused, s.setConcept(&.{ 0x0006, 9600, 0, 0, 0, 0, 0, 0 }));
        try testing.expectEqual(Reason.gate_refused, s.setLine(.{ .baud = 9600, .data_bits = 8, .parity = .even }));
        try testing.expectEqual(Reason.gate_refused, s.setDtr(true));
        try testing.expectEqual(Reason.gate_refused, s.setRts(true));
        try testing.expectEqual(Reason.gate_refused, s.setBreak(true));
        try testing.expectEqual(Reason.gate_refused, s.send(&ident));
        try testing.expectEqual(Reason.gate_refused, s.lastError());
        const r = s.refusal.?;
        try testing.expect(r.what == .concept and r.reason == .ds2 and r.concept.? == 0x0006 and r.frame_len == 0);
    }
    // The recording holds one refused event (no bytes, what and reason) and still loads.
    const path = (try onlyFile(rec.path)).?;
    defer testing.allocator.free(path);
    var r = try recording.load(testing.allocator, path);
    defer r.deinit();
    var ops: std.ArrayList(u8) = .empty;
    defer ops.deinit(testing.allocator);
    for (r.events) |e| {
        if (ops.items.len > 0) try ops.append(testing.allocator, ',');
        try ops.appendSlice(testing.allocator, @tagName(e.op));
    }
    try testing.expectEqualStrings("open,refused,close", ops.items);
    try testing.expectEqual(@as(usize, 0), r.events[1].bytes.len);
    var buf: [4096]u8 = undefined;
    const fd = std.c.open(path, .{ .ACCMODE = .RDONLY });
    defer _ = std.c.close(fd);
    const n = std.c.read(fd, &buf, buf.len);
    try testing.expect(std.mem.indexOf(u8, buf[0..@intCast(n)], "\"hex\":\"\",\"what\":\"concept\",\"reason\":\"ds2\"") != null);
}

test "KWP2000 BMW (0x010C) latches when it is set" {
    var pty = try Pty.open();
    defer pty.close();
    var lock = try TmpDir.create();
    defer lock.cleanup();
    const s = try openPty(&pty, &lock, null);
    defer s.close();
    try testing.expectEqual(Reason.gate_refused, s.setConcept(&.{0x010C}));
    try testing.expect(s.refusal.?.reason == .unknown_concept);
}

test "a break with no concept is refused and latches" {
    var pty = try Pty.open();
    defer pty.close();
    var lock = try TmpDir.create();
    defer lock.cleanup();
    const s = try openPty(&pty, &lock, null);
    defer s.close();
    try testing.expectEqual(Reason.gate_refused, s.setBreak(true));
    try testing.expect(s.refusal.?.what == .@"break" and s.refusal.?.reason == .no_concept);
}

test "with an accepted concept a break reaches the port, and releasing one always does" {
    var pty = try Pty.open();
    defer pty.close();
    var lock = try TmpDir.create();
    defer lock.cleanup();
    const s = try openPty(&pty, &lock, null);
    defer s.close();
    // A pty has no break: io, never gate_refused.
    try testing.expect(s.setBreak(false) != .gate_refused);
    try testing.expectEqual(Reason.ok, s.setConcept(&bmw_fast_params));
    try testing.expect(s.setBreak(true) != .gate_refused);
    try testing.expect(s.refusal == null);
    try testing.expectEqual(Reason.gate_refused, s.send(&clear_faults));
    try testing.expectEqual(Reason.gate_refused, s.setBreak(true));
    try testing.expect(s.setBreak(false) != .gate_refused);
}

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

test "a refused send records the frame, and line settings are refused after it" {
    var pty = try Pty.open();
    defer pty.close();
    var lock = try TmpDir.create();
    defer lock.cleanup();
    const s = try openPty(&pty, &lock, null);
    defer s.close();
    _ = s.setConcept(&bmw_fast_params);
    try testing.expectEqual(Reason.gate_refused, s.send(&clear_faults));
    const r = s.refusal.?;
    try testing.expect(r.what == .send and r.reason == .service and r.frame_len == clear_faults.len);
    try testing.expectEqualSlices(u8, &clear_faults, r.frame[0..r.frame_len]);
    try testing.expectEqual(Reason.gate_refused, s.setLine(.{ .baud = 115200, .data_bits = 8, .parity = .none }));
    // An allowed frame, under the accepted concept still declared, is refused by the latch alone.
    try testing.expectEqual(Reason.gate_refused, s.send(&ident));
    var buf: [16]u8 = undefined;
    try testing.expectEqual(@as(usize, 0), readMaster(pty.master, &buf, 50));
}

test "clearing the concept after a latch does not clear the latch" {
    var pty = try Pty.open();
    defer pty.close();
    var lock = try TmpDir.create();
    defer lock.cleanup();
    const s = try openPty(&pty, &lock, null);
    defer s.close();
    _ = s.setConcept(&.{0x0006});
    try testing.expectEqual(Reason.ok, s.setConcept(&.{}));
    try testing.expectEqual(Reason.gate_refused, s.lastError());
}

test "allowed send reaches the line whole" {
    var pty = try Pty.open();
    defer pty.close();
    var lock = try TmpDir.create();
    defer lock.cleanup();
    const s = try openPty(&pty, &lock, null);
    defer s.close();
    try testing.expectEqual(Reason.ok, s.setConcept(&bmw_fast_params));
    try testing.expectEqual(Reason.ok, s.setLine(fast_line));
    try testing.expectEqual(Reason.ok, s.send(&ident));
    var buf: [16]u8 = undefined;
    const n = readMaster(pty.master, &buf, 500);
    try testing.expectEqualSlices(u8, &ident, buf[0..n]);
    try testing.expectEqual(Reason.ok, s.lastError());
}

const fast_line: LineSettings = .{ .baud = 115200, .data_bits = 8, .parity = .none };
const star_line: LineSettings = .{ .baud = 9600, .data_bits = 8, .parity = .even };
const star_params = [_]u32{ 0x010D, 9600, 1200, 20, 10, 5, 2, 5000 };
/// A KWP2000* read (ReadECUIdentification 0x80, with its checksum) the telegram rule allows.
const star_ident = [_]u8{ 0xB8, 0x12, 0xF1, 0x02, 0x1A, 0x80, 0xC3 };

test "a send under a concept with no line set for it is refused as line_settings, latches, and is recorded with its frame" {
    var pty = try Pty.open();
    defer pty.close();
    var lock = try TmpDir.create();
    defer lock.cleanup();
    var rec = try TmpDir.create();
    defer rec.cleanup();
    {
        const s = try openPty(&pty, &lock, rec.path);
        defer s.close();
        try testing.expectEqual(Reason.ok, s.setConcept(&star_params));
        // The frame alone is one the rule allows under KWP2000*.
        try testing.expectEqual(@as(?gate.Refusal, null), gate.check(0x010D, &star_ident));
        try testing.expectEqual(Reason.gate_refused, s.send(&star_ident));
        const r = s.refusal.?;
        try testing.expect(r.what == .send and r.reason == .line_settings and r.concept.? == 0x010D);
        try testing.expectEqualSlices(u8, &star_ident, r.frame[0..r.frame_len]);
        try testing.expectEqual(Reason.gate_refused, s.lastError());
        try testing.expectEqual(@as(usize, 0), s.sentFrames().len);
        // Latched as every refusal latches: the concept's own line, the concept, DTR, RTS, a
        // break and the send are refused, and nothing reached the port.
        try testing.expectEqual(Reason.gate_refused, s.setLine(star_line));
        try testing.expectEqual(Reason.gate_refused, s.setConcept(&star_params));
        try testing.expectEqual(Reason.gate_refused, s.setDtr(true));
        try testing.expectEqual(Reason.gate_refused, s.setRts(true));
        try testing.expectEqual(Reason.gate_refused, s.setBreak(true));
        try testing.expectEqual(Reason.gate_refused, s.send(&star_ident));
        try testing.expect(s.refusal.?.what == .send and s.refusal.?.reason == .line_settings);
        var buf: [16]u8 = undefined;
        try testing.expectEqual(@as(usize, 0), readMaster(pty.master, &buf, 50));
    }
    const path = (try onlyFile(rec.path)).?;
    defer testing.allocator.free(path);
    var r = try recording.load(testing.allocator, path);
    defer r.deinit();
    var ops: std.ArrayList(u8) = .empty;
    defer ops.deinit(testing.allocator);
    try testing.expectEqualStrings("open,concept,refused,close", try opsOf(&r, &ops));
    try testing.expectEqualSlices(u8, &star_ident, r.events[2].bytes);
    var text: [4096]u8 = undefined;
    try testing.expect(std.mem.indexOf(u8, try lineWith(path, &text, "\"op\":\"refused\""), "\"what\":\"send\",\"reason\":\"line_settings\",\"concept\":269") != null);
}

test "a send after the concept changed with no line set for the new one is refused as line_settings" {
    var pty = try Pty.open();
    defer pty.close();
    var lock = try TmpDir.create();
    defer lock.cleanup();
    const s = try openPty(&pty, &lock, null);
    defer s.close();
    try testing.expectEqual(Reason.ok, s.setConcept(&bmw_fast_params));
    try testing.expectEqual(Reason.ok, s.setLine(fast_line));
    try testing.expectEqual(Reason.ok, s.send(&ident));
    var buf: [16]u8 = undefined;
    try testing.expectEqual(ident.len, readMaster(pty.master, &buf, 500));
    // KWP2000* declared, the line still BMW-FAST's 115200 8N1: its read is not sent.
    try testing.expectEqual(Reason.ok, s.setConcept(&star_params));
    try testing.expectEqual(Reason.gate_refused, s.send(&star_ident));
    const r = s.refusal.?;
    try testing.expect(r.what == .send and r.reason == .line_settings and r.concept.? == 0x010D);
    try testing.expectEqualSlices(u8, &star_ident, r.frame[0..r.frame_len]);
    try testing.expectEqual(@as(usize, 0), readMaster(pty.master, &buf, 50));
    try testing.expectEqual(@as(usize, 1), s.sentFrames().len);
}

test "the line stays the concept's own while that concept is declared again: A, A's line, B, then A again sends" {
    var pty = try Pty.open();
    defer pty.close();
    var lock = try TmpDir.create();
    defer lock.cleanup();
    const s = try openPty(&pty, &lock, null);
    defer s.close();
    try testing.expectEqual(Reason.ok, s.setConcept(&bmw_fast_params));
    try testing.expectEqual(Reason.ok, s.setLine(fast_line));
    // Declaring another concept, or clearing it, moves no line.
    try testing.expectEqual(Reason.ok, s.setConcept(&star_params));
    try testing.expectEqual(Reason.ok, s.setConcept(&.{}));
    try testing.expectEqual(Reason.ok, s.setConcept(&bmw_fast_params));
    try testing.expectEqual(Reason.ok, s.send(&ident));
    // The same concept with other parameters: still the one line BMW-FAST uses.
    try testing.expectEqual(Reason.ok, s.setConcept(&.{ 0x010F, 9600 }));
    try testing.expectEqual(Reason.ok, s.send(&ident));
    var buf: [16]u8 = undefined;
    try testing.expectEqual(2 * ident.len, readMaster(pty.master, &buf, 500));
    try testing.expect(s.refusal == null);
}

test "a replay judges a send with no line set for its concept the same way, using no event" {
    var dir = try TmpDir.create();
    defer dir.cleanup();
    // A strict recording as the engine's 7-value KWP2000* path would have made it: the concept,
    // then the send, and no line event.
    const s = try openStrict(&dir,
        \\{"t_us":1,"op":"concept","params":[269,9600,1200,20,10,5,2,5000]}
        \\{"t_us":2,"op":"interbyte","ms":5}
        \\{"t_us":3,"op":"purge"}
        \\{"t_us":4,"op":"send","hex":"B812F1021A80C3","concept":269}
        \\
    );
    defer s.close();
    try testing.expectEqual(Reason.ok, s.setConcept(&star_params));
    try testing.expectEqual(Reason.ok, s.setInterByte(5));
    try testing.expectEqual(Reason.ok, s.purge());
    try testing.expectEqual(Reason.gate_refused, s.send(&star_ident));
    try testing.expect(s.refusal.?.what == .send and s.refusal.?.reason == .line_settings);
    // The send event is still there: the gate refused before the replay.
    try testing.expectEqual(@as(usize, 1), s.replayRemaining());
    try testing.expect(s.replayMismatch() == null);
    try testing.expectEqual(@as(usize, 0), s.sentFrames().len);
}

const Arrivals = struct {
    fd: c_int,
    times: [8]u64 = undefined,
    count: usize = 0,

    fn run(self: *Arrivals, want: usize) void {
        const deadline = libc.monotonicNs() + 2 * std.time.ns_per_s;
        while (self.count < want and libc.monotonicNs() < deadline) {
            var fds = [_]std.c.pollfd{.{ .fd = self.fd, .events = std.c.POLL.IN, .revents = 0 }};
            if (std.c.poll(&fds, 1, 5) <= 0) continue;
            var b: [8]u8 = undefined;
            const n = std.c.read(self.fd, &b, b.len);
            if (n <= 0) continue;
            const now = libc.monotonicNs();
            var i: usize = 0;
            while (i < @as(usize, @intCast(n)) and self.count < self.times.len) : (i += 1) {
                self.times[self.count] = now;
                self.count += 1;
            }
        }
    }
};

test "inter-byte pacing" {
    var pty = try Pty.open();
    defer pty.close();
    var lock = try TmpDir.create();
    defer lock.cleanup();
    const s = try openPty(&pty, &lock, null);
    defer s.close();
    // A 4-byte frame the telegram rule allows (TesterPresent under BMW-FAST); the gate no
    // longer lets DS2 through, and this test is about pacing, not the protocol.
    try testing.expectEqual(Reason.ok, s.setConcept(&.{ 0x010F, 9600 }));
    try testing.expectEqual(Reason.ok, s.setLine(fast_line));
    try testing.expectEqual(Reason.ok, s.setInterByte(5));
    var arrivals = Arrivals{ .fd = pty.master };
    const t = try std.Thread.spawn(.{}, Arrivals.run, .{ &arrivals, 4 });
    const start = libc.monotonicNs();
    try testing.expectEqual(Reason.ok, s.send(&.{ 0x81, 0x12, 0xF1, 0x3E }));
    t.join();
    try testing.expectEqual(@as(usize, 4), arrivals.count);
    // Byte i is due i steps (the 5 ms inter-byte time plus a byte time) after the send starts,
    // so it cannot be seen sooner. Timed from the send's start, not from the first arrival: a
    // reader thread that starts or wakes late reads several bytes at once and gives them one
    // time, which squeezed the old first-to-last spread under its bound on a busy machine.
    // Measured this way, lateness only adds.
    for (1..4) |i| try testing.expect(arrivals.times[i] - start >= i * 5 * std.time.ns_per_ms);
}

/// Cancels s after ms and keeps the times just before and just after it did, so a test can
/// check that what was cancelled returned after the cancel, and how soon after.
const Canceller = struct {
    s: *Session,
    before_ns: u64 = 0,
    after_ns: u64 = 0,

    fn run(self: *Canceller, ms: u64) void {
        libc.sleepNs(ms * std.time.ns_per_ms);
        self.before_ns = libc.monotonicNs();
        self.s.cancel(true);
        self.after_ns = libc.monotonicNs();
    }

    /// What a cancel test shows besides the cancelled reason; end is when the call returned.
    fn check(self: *const Canceller, end: u64) !void {
        // It returned because of the cancel: not before the cancel was being set...
        try testing.expect(end >= self.before_ns);
        // ... and soon after it was set, as kline/README.md promises (about 10 ms: one poll or
        // sleep slice). Timed from the cancel, so the thread start and its late wake-up from
        // the 50 ms sleep (which took a CI runner over 200 ms) are outside the window; what
        // is left is one slice and this thread's own wake-up, which the slack is for. A call
        // that ran on to its own end (seconds here) fails this too, so the time from the call's
        // start, which a late thread start stretches, is not checked.
        try testing.expect(end -| self.after_ns < cancel_slack_ns);
    }
};

/// Slack over the 10 ms cancel promise for a busy machine's wake-up (see Canceller.check).
/// Under background priority beside another suite a cancel took at most 18 ms in a receive and
/// 214 ms in a paced send, whose 10 ms sleeps macOS stretches for a background process (48
/// runs); a 1000 ms poll or sleep slice (about 950 ms here) still fails.
const cancel_slack_ns: u64 = 500 * std.time.ns_per_ms;

test "cancel interrupts a blocked receive" {
    var pty = try Pty.open();
    defer pty.close();
    var lock = try TmpDir.create();
    defer lock.cleanup();
    const s = try openPty(&pty, &lock, null);
    defer s.close();
    var c = Canceller{ .s = s };
    const t = try std.Thread.spawn(.{}, Canceller.run, .{ &c, 50 });
    var buf: [4]u8 = undefined;
    const r = s.receive(&buf, 5000, 100);
    const end = libc.monotonicNs();
    t.join();
    try testing.expectEqual(Reason.cancelled, r);
    // Nothing came, but the wait was cut short: not a timeout.
    try testing.expect(!s.receivedNothing());
    // Nothing is ever written, so the only other way out is the receive's 5000 ms timeout.
    try c.check(end);
    // Cleared by the caller; then the port works again.
    s.cancel(false);
    try testing.expectEqual(Reason.timeout, s.receive(&buf, 20, 20));
}

test "cancel interrupts a paced send during a long inter-byte time" {
    var pty = try Pty.open();
    defer pty.close();
    var lock = try TmpDir.create();
    defer lock.cleanup();
    const s = try openPty(&pty, &lock, null);
    defer s.close();
    try testing.expectEqual(Reason.ok, s.setConcept(&bmw_fast_params));
    try testing.expectEqual(Reason.ok, s.setLine(fast_line));
    try testing.expectEqual(Reason.ok, s.setInterByte(5000));
    var c = Canceller{ .s = s };
    const t = try std.Thread.spawn(.{}, Canceller.run, .{ &c, 50 });
    const r = s.send(&ident);
    const end = libc.monotonicNs();
    t.join();
    try testing.expectEqual(Reason.cancelled, r);
    // Uncancelled, the second byte is not due until 5000 ms after the first (25 s for the frame).
    try c.check(end);
    // The first byte goes at once; the cancel lands while waiting for the second.
    var buf: [16]u8 = undefined;
    try testing.expect(readMaster(pty.master, &buf, 50) <= 1);
    s.cancel(false);
}

test "recorder writes every event" {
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
        try testing.expectEqual(Reason.ok, s.send(&ident));
        var echo: [6]u8 = undefined;
        _ = readMaster(pty.master, &echo, 500);
        const reply = [_]u8{ 0x82, 0xF1, 0x12, 0x5A, 0x80, 0x5F };
        _ = std.c.write(pty.master, &reply, reply.len);
        var got: [6]u8 = undefined;
        try testing.expectEqual(Reason.ok, s.receive(&got, 500, 50));
    }
    const path = (try onlyFile(rec.path)).?;
    defer testing.allocator.free(path);
    var r = try recording.load(testing.allocator, path);
    defer r.deinit();
    var ops: std.ArrayList(u8) = .empty;
    defer ops.deinit(testing.allocator);
    for (r.events) |e| {
        if (ops.items.len > 0) try ops.append(testing.allocator, ',');
        try ops.appendSlice(testing.allocator, @tagName(e.op));
    }
    try testing.expectEqualStrings("open,concept,line,send,recv,close", ops.items);
    try testing.expectEqualSlices(u8, &ident, r.events[3].bytes);
    try testing.expectEqualSlices(u8, &.{ 0x82, 0xF1, 0x12, 0x5A, 0x80, 0x5F }, r.events[4].bytes);
}

test "a send while cancelled writes nothing, paced or not; a refused frame still latches first" {
    var pty = try Pty.open();
    defer pty.close();
    var lock = try TmpDir.create();
    defer lock.cleanup();
    const s = try openPty(&pty, &lock, null);
    defer s.close();
    try testing.expectEqual(Reason.ok, s.setConcept(&bmw_fast_params));
    try testing.expectEqual(Reason.ok, s.setLine(fast_line));
    s.cancel(true);
    try testing.expectEqual(Reason.cancelled, s.send(&ident));
    try testing.expectEqual(Reason.ok, s.setInterByte(5));
    try testing.expectEqual(Reason.cancelled, s.send(&ident));
    var buf: [16]u8 = undefined;
    try testing.expectEqual(@as(usize, 0), readMaster(pty.master, &buf, 50));
    try testing.expectEqual(Reason.gate_refused, s.send(&clear_faults));
    try testing.expect(s.refusal.?.what == .send);
}

test "a DSR read on a device is recorded, and the open event carries the format version" {
    var pty = try Pty.open();
    defer pty.close();
    var lock = try TmpDir.create();
    defer lock.cleanup();
    var rec = try TmpDir.create();
    defer rec.cleanup();
    var dsr = false;
    var res: Reason = undefined;
    {
        const s = try openPty(&pty, &lock, rec.path);
        defer s.close();
        res = s.getDsr(&dsr);
    }
    const path = (try onlyFile(rec.path)).?;
    defer testing.allocator.free(path);
    var r = try recording.load(testing.allocator, path);
    defer r.deinit();
    try testing.expectEqual(@as(u32, 3), r.version);
    var n: usize = 0;
    for (r.events) |e| {
        if (e.op != .dsr) continue;
        n += 1;
        try testing.expectEqual(@as(?bool, dsr), e.on);
    }
    // A macOS pty has no modem lines (TIOCMGET is ENOTTY), so the read there is io and nothing
    // is recorded; where the read succeeds, it is recorded once with what it read.
    try testing.expectEqual(@as(usize, if (res == .ok) 1 else 0), n);
}

test "open records the latency asked for, or unsupported" {
    var pty = try Pty.open();
    defer pty.close();
    var lock = try TmpDir.create();
    defer lock.cleanup();
    var rec = try TmpDir.create();
    defer rec.cleanup();
    {
        const s = try openDeviceOpts(testing.allocator, pty.slave_path, rec.path, lock.path, false, 16);
        defer s.close();
        try testing.expectEqualStrings("unsupported", s.latencyLabel());
    }
    const path = (try onlyFile(rec.path)).?;
    defer testing.allocator.free(path);
    var buf: [4096]u8 = undefined;
    const fd = std.c.open(path, .{ .ACCMODE = .RDONLY }, @as(std.c.mode_t, 0));
    defer _ = std.c.close(fd);
    const n = std.c.read(fd, &buf, buf.len);
    try testing.expect(n > 0);
    try testing.expect(std.mem.indexOf(u8, buf[0..@intCast(n)], "\"latency\":\"unsupported\"") != null);
}

test "labelFor: the label is what the driver reports when it reports, else what was set" {
    try testing.expectEqualStrings("1ms", labelFor(1, true, null));
    try testing.expectEqualStrings("1ms", labelFor(1, true, 1));
    try testing.expectEqualStrings("16ms", labelFor(16, true, 16));
    try testing.expectEqualStrings("16ms", labelFor(16, true, null));
    try testing.expectEqualStrings("unsupported", labelFor(1, true, 16));
    try testing.expectEqualStrings("unsupported", labelFor(16, true, 1));
    try testing.expectEqualStrings("unsupported", labelFor(1, false, 1));
    try testing.expectEqualStrings("unsupported", labelFor(1, false, null));
    try testing.expectEqualStrings("unsupported", labelFor(5, true, 5));
    try testing.expectEqualStrings("unsupported", labelFor(0, true, null));
}

test "a replay has no latency label" {
    var tmp = try TmpDir.create();
    defer tmp.cleanup();
    const path = try writeFile(tmp.path, "r.jsonl", exchange);
    defer testing.allocator.free(path);
    const s = try Session.openReplay(testing.allocator, path);
    defer s.close();
    try testing.expectEqualStrings("", s.latencyLabel());
}

test "recorder keeps the bytes of a receive that times out" {
    var pty = try Pty.open();
    defer pty.close();
    var lock = try TmpDir.create();
    defer lock.cleanup();
    var rec = try TmpDir.create();
    defer rec.cleanup();
    {
        const s = try openPty(&pty, &lock, rec.path);
        defer s.close();
        const partial = [_]u8{ 0x82, 0xF1 };
        _ = std.c.write(pty.master, &partial, partial.len);
        var buf: [4]u8 = undefined;
        try testing.expectEqual(Reason.timeout, s.receive(&buf, 200, 30));
    }
    const path = (try onlyFile(rec.path)).?;
    defer testing.allocator.free(path);
    var r = try recording.load(testing.allocator, path);
    defer r.deinit();
    var found = false;
    for (r.events) |e| {
        if (e.op == .recv) {
            try testing.expectEqualSlices(u8, &.{ 0x82, 0xF1 }, e.bytes);
            found = true;
        }
    }
    try testing.expect(found);
    // The reason is in the line, for M2's count of short reads.
    var buf: [4096]u8 = undefined;
    const fd = std.c.open(path, .{ .ACCMODE = .RDONLY });
    defer _ = std.c.close(fd);
    const n = std.c.read(fd, &buf, buf.len);
    try testing.expect(std.mem.indexOf(u8, buf[0..@intCast(n)], "\"reason\":\"timeout\"") != null);
}

test "recorder writes a receive that got no bytes, with its reason and what it asked for" {
    var pty = try Pty.open();
    defer pty.close();
    var lock = try TmpDir.create();
    defer lock.cleanup();
    var rec = try TmpDir.create();
    defer rec.cleanup();
    {
        const s = try openPty(&pty, &lock, rec.path);
        defer s.close();
        var buf: [4]u8 = undefined;
        try testing.expectEqual(Reason.timeout, s.receive(&buf, 20, 20));
    }
    const path = (try onlyFile(rec.path)).?;
    defer testing.allocator.free(path);
    var r = try recording.load(testing.allocator, path);
    defer r.deinit();
    var found = false;
    for (r.events) |e| {
        if (e.op == .recv) {
            try testing.expectEqual(@as(usize, 0), e.bytes.len);
            found = true;
        }
    }
    try testing.expect(found);
    var text: [4096]u8 = undefined;
    const line = try recvLine(path, &text);
    try testing.expect(std.mem.indexOf(u8, line, "\"hex\":\"\"") != null);
    try testing.expect(std.mem.indexOf(u8, line, "\"reason\":\"timeout\"") != null);
    try testing.expect(std.mem.indexOf(u8, line, "\"want\":4,\"timeout_ms\":20,\"tel_end_ms\":20,\"start_us\":") != null);
}

test "recorder writes what a successful receive asked for and when it started" {
    var pty = try Pty.open();
    defer pty.close();
    var lock = try TmpDir.create();
    defer lock.cleanup();
    var rec = try TmpDir.create();
    defer rec.cleanup();
    {
        const s = try openPty(&pty, &lock, rec.path);
        defer s.close();
        const bytes = [_]u8{ 0x82, 0xF1, 0x12, 0x5A };
        _ = std.c.write(pty.master, &bytes, bytes.len);
        var buf: [4]u8 = undefined;
        try testing.expectEqual(Reason.ok, s.receive(&buf, 200, 30));
    }
    const path = (try onlyFile(rec.path)).?;
    defer testing.allocator.free(path);
    var text: [4096]u8 = undefined;
    const line = try recvLine(path, &text);
    try testing.expect(std.mem.indexOf(u8, line, "\"hex\":\"82F1125A\",\"want\":4,\"timeout_ms\":200,\"tel_end_ms\":30,\"start_us\":") != null);
    try testing.expect(std.mem.indexOf(u8, line, "reason") == null);
    // start_us is not after the event's own time.
    const t = try numberAfter(line, "\"t_us\":");
    const st = try numberAfter(line, "\"start_us\":");
    try testing.expect(st <= t);
}

test "receivedNothing: only after a receive that ran out of time with no byte" {
    var pty = try Pty.open();
    defer pty.close();
    var lock = try TmpDir.create();
    defer lock.cleanup();
    const s = try openPty(&pty, &lock, null);
    defer s.close();
    try testing.expect(!s.receivedNothing());
    var buf: [4]u8 = undefined;
    try testing.expectEqual(Reason.timeout, s.receive(&buf, 20, 20));
    try testing.expect(s.receivedNothing());
    // A part of what was asked for.
    _ = std.c.write(pty.master, &buf, 2);
    try testing.expectEqual(Reason.timeout, s.receive(&buf, 200, 20));
    try testing.expect(!s.receivedNothing());
    // All of it.
    _ = std.c.write(pty.master, &buf, 4);
    try testing.expectEqual(Reason.ok, s.receive(&buf, 200, 20));
    try testing.expect(!s.receivedNothing());
    // Cancelled: nothing came, but not for want of time.
    try testing.expectEqual(Reason.timeout, s.receive(&buf, 20, 20));
    s.cancel(true);
    try testing.expectEqual(Reason.cancelled, s.receive(&buf, 20, 20));
    try testing.expect(!s.receivedNothing());
}

/// The first recv line of the recording at path, read into buf.
fn recvLine(path: [:0]const u8, buf: []u8) ![]const u8 {
    const fd = std.c.open(path, .{ .ACCMODE = .RDONLY });
    if (fd < 0) return error.Io;
    defer _ = std.c.close(fd);
    const n = std.c.read(fd, buf.ptr, buf.len);
    if (n <= 0) return error.Io;
    var it = std.mem.splitScalar(u8, buf[0..@intCast(n)], '\n');
    while (it.next()) |l| if (std.mem.indexOf(u8, l, "\"op\":\"recv\"") != null) return l;
    return error.NotFound;
}

fn numberAfter(line: []const u8, key: []const u8) !u64 {
    const i = (std.mem.indexOf(u8, line, key) orelse return error.NotFound) + key.len;
    var j = i;
    while (j < line.len and std.ascii.isDigit(line[j])) j += 1;
    return std.fmt.parseInt(u64, line[i..j], 10);
}

fn onlyFile(dir: [:0]const u8) !?[:0]u8 {
    const d = std.c.opendir(dir) orelse return null;
    defer _ = std.c.closedir(d);
    while (std.c.readdir(d)) |ent| {
        const name = std.mem.sliceTo(@as([*:0]const u8, @ptrCast(&ent.name)), 0);
        if (std.mem.startsWith(u8, name, "kline-") and std.mem.endsWith(u8, name, ".jsonl")) {
            return try std.fmt.allocPrintSentinel(testing.allocator, "{s}/{s}", .{ dir, name }, 0);
        }
    }
    return null;
}

const exchange =
    \\{"t_us":0,"op":"open","path":"/dev/cu.usbserial-X"}
    \\{"t_us":10,"op":"concept","params":[271,115200,800,20,10,2,5000]}
    \\{"t_us":20,"op":"send","hex":"8212F11A809F"}
    \\{"t_us":30,"op":"recv","hex":"8212F11A809F"}
    \\{"t_us":40,"op":"recv","hex":"82F1125A805F"}
    \\{"t_us":50,"op":"close"}
    \\
;

test "replay answers from the recording" {
    var dir = try TmpDir.create();
    defer dir.cleanup();
    const path = try writeFile(dir.path, "r.jsonl", exchange);
    defer testing.allocator.free(path);
    const s = try Session.openReplay(testing.allocator, path);
    defer s.close();
    try testing.expectEqual(Reason.ok, s.setConcept(&bmw_fast_params));
    try testing.expectEqual(Reason.ok, s.setLine(fast_line));
    try testing.expectEqual(Reason.ok, s.send(&ident));
    var a: [3]u8 = undefined;
    try testing.expectEqual(Reason.ok, s.receive(&a, 100, 50));
    try testing.expectEqualSlices(u8, &.{ 0x82, 0x12, 0xF1 }, &a);
    var b: [9]u8 = undefined;
    try testing.expectEqual(Reason.ok, s.receive(&b, 100, 50));
    try testing.expectEqualSlices(u8, &.{ 0x1A, 0x80, 0x9F, 0x82, 0xF1, 0x12, 0x5A, 0x80, 0x5F }, &b);
}

test "replay refuses a different send" {
    var dir = try TmpDir.create();
    defer dir.cleanup();
    const path = try writeFile(dir.path, "r.jsonl", exchange);
    defer testing.allocator.free(path);
    const s = try Session.openReplay(testing.allocator, path);
    defer s.close();
    try testing.expectEqual(Reason.ok, s.setConcept(&bmw_fast_params));
    try testing.expectEqual(Reason.ok, s.setLine(fast_line));
    try testing.expectEqual(Reason.replay_mismatch, s.send(&.{ 0x82, 0x12, 0xF1, 0x1A, 0x81, 0xA0 }));
    try testing.expectEqual(Reason.replay_mismatch, s.send(&ident));
    try testing.expectEqual(Reason.replay_mismatch, s.lastError());
}

test "replay runs out" {
    var dir = try TmpDir.create();
    defer dir.cleanup();
    const path = try writeFile(dir.path, "r.jsonl", exchange);
    defer testing.allocator.free(path);
    const s = try Session.openReplay(testing.allocator, path);
    defer s.close();
    try testing.expectEqual(Reason.ok, s.setConcept(&bmw_fast_params));
    try testing.expectEqual(Reason.ok, s.setLine(fast_line));
    try testing.expectEqual(Reason.ok, s.send(&ident));
    var all: [12]u8 = undefined;
    try testing.expectEqual(Reason.ok, s.receive(&all, 100, 50));
    var more: [1]u8 = undefined;
    const start = libc.monotonicNs();
    try testing.expectEqual(Reason.timeout, s.receive(&more, 5000, 50));
    // The same reason would come from waiting out the 5000 ms timeout, so time tells them apart:
    // a replay answers from memory at once, and under half the timeout leaves a busy machine
    // all the room it needs (the old 50 ms bound could be lost to one preemption).
    try testing.expect(libc.monotonicNs() - start < 2500 * std.time.ns_per_ms);
    try testing.expectEqual(Reason.replay_mismatch, s.send(&ident));
}

test "replay of an empty file" {
    var dir = try TmpDir.create();
    defer dir.cleanup();
    const path = try writeFile(dir.path, "empty.jsonl", "");
    defer testing.allocator.free(path);
    const s = try Session.openReplay(testing.allocator, path);
    defer s.close();
    try testing.expectEqual(Reason.ok, s.setConcept(&bmw_fast_params));
    try testing.expectEqual(Reason.ok, s.setLine(fast_line));
    try testing.expectEqual(Reason.replay_mismatch, s.send(&ident));
}

test "replay of a missing file is no_device" {
    try testing.expectError(error.NoDevice, Session.openReplay(testing.allocator, "/nonexistent/kline-replay.jsonl"));
}

test "a replay asked to record where no recording can be made fails to open" {
    var dir = try TmpDir.create();
    defer dir.cleanup();
    const path = try writeFile(dir.path, "empty.jsonl", "");
    defer testing.allocator.free(path);
    // record_dir names a regular file, then a folder that does not exist: Writer.create fails.
    try testing.expectError(error.Io, Session.openReplayOpts(testing.allocator, path, .{ .record_dir = path }));
    const missing = try std.fmt.allocPrint(testing.allocator, "{s}/no-such-dir", .{dir.path});
    defer testing.allocator.free(missing);
    try testing.expectError(error.Io, Session.openReplayOpts(testing.allocator, path, .{ .strict = true, .record_dir = missing }));
}

test "gate applies in replay too" {
    var dir = try TmpDir.create();
    defer dir.cleanup();
    const path = try writeFile(dir.path, "r.jsonl",
        \\{"t_us":0,"op":"send","hex":"8312F114FFFF"}
        \\
    );
    defer testing.allocator.free(path);
    const s = try Session.openReplay(testing.allocator, path);
    defer s.close();
    try testing.expectEqual(Reason.ok, s.setConcept(&bmw_fast_params));
    try testing.expectEqual(Reason.gate_refused, s.send(&clear_faults));
    try testing.expectEqual(Reason.gate_refused, s.lastError());
}

// ---------------------------------------------------------------- strict replay

const ident_a0 = [_]u8{ 0x82, 0x12, 0xF1, 0x1A, 0x80, 0xA0 };
const answer = [_]u8{ 0x82, 0xF1, 0x12, 0x5A };

/// A recording made by this version, every call of a short exchange in order (no open event,
/// so the concept is event 1).
const strict_exchange =
    \\{"t_us":1,"op":"concept","params":[271,115200,800,20,10,2,5000]}
    \\{"t_us":2,"op":"line","baud":115200,"bits":8,"parity":"none"}
    \\{"t_us":3,"op":"dtr","on":true}
    \\{"t_us":4,"op":"rts","on":false}
    \\{"t_us":5,"op":"interbyte","ms":0}
    \\{"t_us":6,"op":"purge"}
    \\{"t_us":7,"op":"send","hex":"8212F11A80A0"}
    \\{"t_us":8,"op":"recv","hex":"8212F11A80A0","want":6,"timeout_ms":120,"tel_end_ms":30}
    \\{"t_us":9,"op":"recv","hex":"82F1125A","want":4,"timeout_ms":1220,"tel_end_ms":30}
    \\{"t_us":10,"op":"close"}
    \\
;

fn openStrict(dir: *TmpDir, content: []const u8) !*Session {
    const path = try writeFile(dir.path, "r.jsonl", content);
    defer testing.allocator.free(path);
    return Session.openReplayOpts(testing.allocator, path, .{ .strict = true });
}

/// Every call of strict_exchange up to and including the send.
fn callsToSend(s: *Session) !void {
    try testing.expectEqual(Reason.ok, s.setConcept(&bmw_fast_params));
    try testing.expectEqual(Reason.ok, s.setLine(.{ .baud = 115200, .data_bits = 8, .parity = .none }));
    try testing.expectEqual(Reason.ok, s.setDtr(true));
    try testing.expectEqual(Reason.ok, s.setRts(false));
    try testing.expectEqual(Reason.ok, s.setInterByte(0));
    try testing.expectEqual(Reason.ok, s.purge());
    try testing.expectEqual(Reason.ok, s.send(&ident_a0));
}

test "strict replay follows a recording call for call, and nothing remains" {
    var dir = try TmpDir.create();
    defer dir.cleanup();
    const s = try openStrict(&dir, "{\"t_us\":0,\"op\":\"open\",\"path\":\"/dev/x\",\"v\":2}\n" ++ strict_exchange);
    defer s.close();
    try callsToSend(s);
    var echo: [6]u8 = undefined;
    try testing.expectEqual(Reason.ok, s.receive(&echo, 120, 30));
    try testing.expectEqualSlices(u8, &ident_a0, &echo);
    var ans: [4]u8 = undefined;
    try testing.expectEqual(Reason.ok, s.receive(&ans, 1220, 30));
    try testing.expectEqualSlices(u8, &answer, &ans);
    try testing.expectEqual(@as(usize, 0), s.replayRemaining());
    try testing.expect(s.replayMismatch() == null);
    try testing.expectEqual(Reason.ok, s.lastError());
}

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
    // The concept was taken before the mismatch, but no line was set for it: the gate refuses
    // this frame (line_settings) before the broken replay is asked.
    try testing.expectEqual(Reason.gate_refused, s.send(&ident_a0));
    try testing.expect(s.refusal.?.what == .send and s.refusal.?.reason == .line_settings);
}

test "strict replay: a call other than the next event is a mismatch that names both" {
    var dir = try TmpDir.create();
    defer dir.cleanup();
    const s = try openStrict(&dir, strict_exchange);
    defer s.close();
    try testing.expectEqual(Reason.ok, s.setConcept(&bmw_fast_params));
    try testing.expectEqual(Reason.ok, s.setLine(.{ .baud = 115200, .data_bits = 8, .parity = .none }));
    try testing.expectEqual(Reason.replay_mismatch, s.purge());
    try testing.expectEqualStrings("event 3 (dtr): recorded dtr on, asked purge", s.replayMismatch().?);
}

test "strict replay: a receive that asks for another length or timeout is a mismatch" {
    var dir = try TmpDir.create();
    defer dir.cleanup();
    {
        const s = try openStrict(&dir, strict_exchange);
        defer s.close();
        try callsToSend(s);
        var echo: [5]u8 = undefined;
        try testing.expectEqual(Reason.replay_mismatch, s.receive(&echo, 120, 30));
        try testing.expectEqualStrings("event 8 (recv): recorded want 6 timeout 120 tel_end 30, asked want 5 timeout 120 tel_end 30", s.replayMismatch().?);
        // Broken: a later send the gate allows, and the receive as recorded, are mismatches too.
        try testing.expectEqual(Reason.replay_mismatch, s.send(&ident_a0));
        var six: [6]u8 = undefined;
        try testing.expectEqual(Reason.replay_mismatch, s.receive(&six, 120, 30));
        try testing.expectEqualStrings("event 8 (recv): recorded want 6 timeout 120 tel_end 30, asked want 5 timeout 120 tel_end 30", s.replayMismatch().?);
    }
    {
        const s = try openStrict(&dir, strict_exchange);
        defer s.close();
        try callsToSend(s);
        var echo: [6]u8 = undefined;
        try testing.expectEqual(Reason.replay_mismatch, s.receive(&echo, 500, 30));
        try testing.expectEqualStrings("event 8 (recv): recorded want 6 timeout 120 tel_end 30, asked want 6 timeout 500 tel_end 30", s.replayMismatch().?);
    }
}

test "strict replay: a recorded timeout replays as a timeout, with the bytes that did arrive" {
    var dir = try TmpDir.create();
    defer dir.cleanup();
    const s = try openStrict(&dir,
        \\{"t_us":1,"op":"concept","params":[271,115200,800,20,10,2,5000]}
        \\{"t_us":1,"op":"line","baud":115200,"bits":8,"parity":"none"}
        \\{"t_us":2,"op":"send","hex":"8212F11A80A0"}
        \\{"t_us":3,"op":"recv","hex":"8212","want":6,"timeout_ms":120,"tel_end_ms":30,"reason":"timeout"}
        \\{"t_us":4,"op":"recv","hex":"","want":4,"timeout_ms":100,"tel_end_ms":30,"reason":"cancelled"}
        \\{"t_us":5,"op":"recv","hex":"","want":4,"timeout_ms":100,"tel_end_ms":30,"reason":"something"}
        \\
    );
    defer s.close();
    try testing.expectEqual(Reason.ok, s.setConcept(&bmw_fast_params));
    try testing.expectEqual(Reason.ok, s.setLine(fast_line));
    try testing.expectEqual(Reason.ok, s.send(&ident_a0));
    var buf: [6]u8 = @splat(0);
    try testing.expectEqual(Reason.timeout, s.receive(&buf, 120, 30));
    try testing.expectEqualSlices(u8, &.{ 0x82, 0x12 }, buf[0..2]);
    var four: [4]u8 = undefined;
    try testing.expectEqual(Reason.cancelled, s.receive(&four, 100, 30));
    try testing.expectEqual(Reason.io, s.receive(&four, 100, 30));
    try testing.expect(s.replayMismatch() == null);
}

test "strict replay: a receive recorded with fewer bytes than it wanted and no reason is a mismatch" {
    var dir = try TmpDir.create();
    defer dir.cleanup();
    const s = try openStrict(&dir,
        \\{"t_us":1,"op":"recv","hex":"8212","want":6,"timeout_ms":120,"tel_end_ms":30}
        \\
    );
    defer s.close();
    var buf: [6]u8 = undefined;
    try testing.expectEqual(Reason.replay_mismatch, s.receive(&buf, 120, 30));
    try testing.expectEqualStrings("event 1 (recv): recorded 2 bytes with no reason, want 6", s.replayMismatch().?);
}

test "strict replay: a call past the end is a mismatch that says the recording ended" {
    var dir = try TmpDir.create();
    defer dir.cleanup();
    const s = try openStrict(&dir, strict_exchange);
    defer s.close();
    try callsToSend(s);
    var echo: [6]u8 = undefined;
    try testing.expectEqual(Reason.ok, s.receive(&echo, 120, 30));
    var ans: [4]u8 = undefined;
    try testing.expectEqual(Reason.ok, s.receive(&ans, 1220, 30));
    try testing.expectEqual(Reason.replay_mismatch, s.send(&ident_a0));
    try testing.expectEqualStrings("recording ended: asked send 8212F11A80A0", s.replayMismatch().?);
}

test "strict replay: events left over are counted" {
    var dir = try TmpDir.create();
    defer dir.cleanup();
    const s = try openStrict(&dir, strict_exchange);
    defer s.close();
    try testing.expectEqual(@as(usize, 9), s.replayRemaining());
    try callsToSend(s);
    try testing.expectEqual(@as(usize, 2), s.replayRemaining());
}

const dsr_reads =
    \\{"t_us":0,"op":"open","path":"/dev/x","v":2}
    \\{"t_us":1,"op":"dsr","on":false}
    \\{"t_us":2,"op":"dsr","on":true}
    \\{"t_us":3,"op":"close"}
    \\
;

test "strict replay returns recorded DSR reads; lenient returns them in order, then false" {
    var dir = try TmpDir.create();
    defer dir.cleanup();
    var dsr = true;
    {
        const s = try openStrict(&dir, dsr_reads);
        defer s.close();
        try testing.expectEqual(Reason.ok, s.getDsr(&dsr));
        try testing.expect(!dsr);
        try testing.expectEqual(Reason.ok, s.getDsr(&dsr));
        try testing.expect(dsr);
        try testing.expectEqual(Reason.replay_mismatch, s.getDsr(&dsr));
        try testing.expectEqualStrings("recording ended: asked dsr", s.replayMismatch().?);
    }
    {
        const path = try writeFile(dir.path, "r.jsonl", dsr_reads);
        defer testing.allocator.free(path);
        const s = try Session.openReplay(testing.allocator, path);
        defer s.close();
        dsr = true;
        try testing.expectEqual(Reason.ok, s.getDsr(&dsr));
        try testing.expect(!dsr);
        try testing.expectEqual(Reason.ok, s.getDsr(&dsr));
        try testing.expect(dsr);
        try testing.expectEqual(Reason.ok, s.getDsr(&dsr));
        try testing.expect(!dsr);
    }
}

test "a strict open of a recording whose receives have no want is BadRecording" {
    var dir = try TmpDir.create();
    defer dir.cleanup();
    try testing.expectError(error.BadRecording, openStrict(&dir, exchange));
    // A lenient open of the same recording works, as before.
    const path = try writeFile(dir.path, "r.jsonl", exchange);
    defer testing.allocator.free(path);
    const s = try Session.openReplay(testing.allocator, path);
    s.close();
}

test "a refused send consumes no event in strict replay" {
    var dir = try TmpDir.create();
    defer dir.cleanup();
    // As a device session records it: the refusal, then the calls the latch still lets through.
    const s = try openStrict(&dir,
        \\{"t_us":1,"op":"concept","params":[271,115200,800,20,10,2,5000]}
        \\{"t_us":2,"op":"refused","hex":"8312F114FFFF","what":"send","reason":"service","concept":271}
        \\{"t_us":3,"op":"purge"}
        \\{"t_us":4,"op":"break","on":false}
        \\
    );
    defer s.close();
    try testing.expectEqual(Reason.ok, s.setConcept(&bmw_fast_params));
    try testing.expectEqual(@as(usize, 2), s.replayRemaining());
    try testing.expectEqual(Reason.gate_refused, s.send(&clear_faults));
    try testing.expectEqual(@as(usize, 2), s.replayRemaining());
    // The latch refuses every later send before the replay; the next allowed calls still match.
    try testing.expectEqual(Reason.ok, s.purge());
    try testing.expectEqual(Reason.ok, s.setBreak(false));
    try testing.expectEqual(@as(usize, 0), s.replayRemaining());
    try testing.expect(s.replayMismatch() == null);
}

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

test "lenient replay counts the sends not yet used; a device session has nothing to replay" {
    var dir = try TmpDir.create();
    defer dir.cleanup();
    const path = try writeFile(dir.path, "r.jsonl", exchange);
    defer testing.allocator.free(path);
    const s = try Session.openReplay(testing.allocator, path);
    defer s.close();
    try testing.expectEqual(@as(usize, 1), s.replayRemaining());
    try testing.expectEqual(Reason.ok, s.setConcept(&bmw_fast_params));
    try testing.expectEqual(Reason.ok, s.setLine(fast_line));
    try testing.expectEqual(Reason.ok, s.send(&ident));
    try testing.expectEqual(@as(usize, 0), s.replayRemaining());
    try testing.expectEqual(Reason.replay_mismatch, s.send(&ident));
    try testing.expectEqualStrings("recording ended: asked send 8212F11A809F", s.replayMismatch().?);

    var pty = try Pty.open();
    defer pty.close();
    var lock = try TmpDir.create();
    defer lock.cleanup();
    const d = try openPty(&pty, &lock, null);
    defer d.close();
    try testing.expectEqual(@as(usize, 0), d.replayRemaining());
    try testing.expect(d.replayMismatch() == null);
}

/// The calls of the replay-recording test. The last receive times out both ways: leniently
/// because nothing is left, strictly because the recording says so.
fn recordedCalls(s: *Session) !void {
    try testing.expectEqual(Reason.ok, s.setConcept(&bmw_fast_params));
    try testing.expectEqual(Reason.ok, s.setLine(.{ .baud = 115200, .data_bits = 8, .parity = .none }));
    try testing.expectEqual(Reason.ok, s.purge());
    var dsr = false;
    try testing.expectEqual(Reason.ok, s.getDsr(&dsr));
    try testing.expect(dsr);
    try testing.expectEqual(Reason.ok, s.send(&ident_a0));
    var echo: [6]u8 = undefined;
    try testing.expectEqual(Reason.ok, s.receive(&echo, 120, 30));
    try testing.expectEqualSlices(u8, &ident_a0, &echo);
    var ans: [4]u8 = undefined;
    try testing.expectEqual(Reason.ok, s.receive(&ans, 1220, 30));
    try testing.expectEqualSlices(u8, &answer, &ans);
    try testing.expectEqual(Reason.timeout, s.receive(&ans, 100, 30));
}

test "a replay can be recorded, and that recording replays strictly" {
    var dir = try TmpDir.create();
    defer dir.cleanup();
    var rec = try TmpDir.create();
    defer rec.cleanup();
    // A recording from before 2026-12-04: no v, no want, no event for an empty receive.
    const src = try writeFile(dir.path, "old.jsonl",
        \\{"t_us":0,"op":"open","path":"/dev/x"}
        \\{"t_us":1,"op":"dsr","on":true}
        \\{"t_us":2,"op":"send","hex":"8212F11A80A0"}
        \\{"t_us":3,"op":"recv","hex":"8212F11A80A0"}
        \\{"t_us":4,"op":"recv","hex":"82F1125A"}
        \\{"t_us":5,"op":"close"}
        \\
    );
    defer testing.allocator.free(src);
    try testing.expectError(error.BadRecording, Session.openReplayOpts(testing.allocator, src, .{ .strict = true }));
    {
        const s = try Session.openReplayOpts(testing.allocator, src, .{ .record_dir = rec.path });
        defer s.close();
        try recordedCalls(s);
    }
    const path = (try onlyFile(rec.path)).?;
    defer testing.allocator.free(path);
    {
        var r = try recording.load(testing.allocator, path);
        defer r.deinit();
        try testing.expectEqual(@as(u32, 3), r.version);
        var ops: std.ArrayList(u8) = .empty;
        defer ops.deinit(testing.allocator);
        for (r.events) |e| {
            if (ops.items.len > 0) try ops.append(testing.allocator, ',');
            try ops.appendSlice(testing.allocator, @tagName(e.op));
        }
        try testing.expectEqualStrings("open,concept,line,purge,dsr,send,recv,recv,recv,close", ops.items);
        const ev = r.events;
        try testing.expectEqualSlices(u32, &bmw_fast_params, ev[1].params);
        try testing.expect(ev[2].baud.? == 115200 and ev[2].bits.? == 8 and ev[2].parity.? == .none);
        try testing.expectEqual(@as(?bool, true), ev[4].on);
        try testing.expectEqualSlices(u8, &ident_a0, ev[5].bytes);
        for (ev[6..9]) |e| try testing.expect(e.want != null and e.timeout_ms != null and e.tel_end_ms != null);
        try testing.expect(ev[6].reason == null and ev[7].reason == null);
        try testing.expectEqualStrings("timeout", ev[8].reason.?);
        try testing.expectEqual(@as(usize, 0), ev[8].bytes.len);
        try testing.expect(ev[8].want.? == 4 and ev[8].timeout_ms.? == 100 and ev[8].tel_end_ms.? == 30);
    }
    var text: [4096]u8 = undefined;
    const fd = std.c.open(path, .{ .ACCMODE = .RDONLY });
    defer _ = std.c.close(fd);
    const n = std.c.read(fd, &text, text.len);
    try testing.expect(std.mem.indexOf(u8, text[0..@intCast(n)], "\"op\":\"open\",\"path\":\"replay\",\"v\":3}") != null);
    {
        const s = try Session.openReplayOpts(testing.allocator, path, .{ .strict = true });
        defer s.close();
        try recordedCalls(s);
        try testing.expectEqual(@as(usize, 0), s.replayRemaining());
        try testing.expect(s.replayMismatch() == null);
    }
}

test "a concept block of any accepted length is recorded whole, and that recording replays strictly" {
    // 1,024 is the longest block the engine passes on; 200 already passed what one buffer held.
    var block: [1024]u32 = @splat(4_000_000_000);
    block[0] = 0x010F;
    for (block[1..], 0..) |*v, i| v.* += @intCast(i);
    for ([_]usize{ 200, block.len }) |len| {
        var dir = try TmpDir.create();
        defer dir.cleanup();
        var rec = try TmpDir.create();
        defer rec.cleanup();
        const src = try writeFile(dir.path, "empty.jsonl", "{\"t_us\":0,\"op\":\"open\",\"path\":\"/dev/x\"}\n");
        defer testing.allocator.free(src);
        {
            const s = try Session.openReplayOpts(testing.allocator, src, .{ .record_dir = rec.path });
            defer s.close();
            try testing.expectEqual(Reason.ok, s.setConcept(block[0..len]));
            try testing.expect(!s.rec.?.failed);
        }
        const path = (try onlyFile(rec.path)).?;
        defer testing.allocator.free(path);
        var r = try recording.load(testing.allocator, path);
        defer r.deinit();
        try testing.expectEqualSlices(u32, block[0..len], r.events[1].params);
        const s = try Session.openReplayOpts(testing.allocator, path, .{ .strict = true });
        defer s.close();
        try testing.expectEqual(Reason.ok, s.setConcept(block[0..len]));
        try testing.expect(s.replayMismatch() == null);
    }
}

test "a mismatched call is not written to a recording of the replay" {
    var dir = try TmpDir.create();
    defer dir.cleanup();
    var rec = try TmpDir.create();
    defer rec.cleanup();
    const src = try writeFile(dir.path, "r.jsonl", strict_exchange);
    defer testing.allocator.free(src);
    {
        const s = try Session.openReplayOpts(testing.allocator, src, .{ .strict = true, .record_dir = rec.path });
        defer s.close();
        try testing.expectEqual(Reason.ok, s.setConcept(&bmw_fast_params));
        try testing.expectEqual(Reason.ok, s.setLine(.{ .baud = 115200, .data_bits = 8, .parity = .none }));
        try testing.expectEqual(Reason.replay_mismatch, s.setDtr(false));
    }
    const path = (try onlyFile(rec.path)).?;
    defer testing.allocator.free(path);
    var r = try recording.load(testing.allocator, path);
    defer r.deinit();
    try testing.expectEqual(@as(usize, 4), r.events.len);
    try testing.expect(r.events[0].op == .open and r.events[1].op == .concept and r.events[2].op == .line and r.events[3].op == .close);
}

// ---------------------------------------------------------------- the sent log (S4)

/// Reads the pty master until its first byte arrives, then notes what the session's sent log
/// held at that moment: the frame must be in it before its first byte reached the port.
const FirstByte = struct {
    fd: c_int,
    s: *Session,
    got: bool = false,
    logged: usize = 0,
    status: ?SentFrame.Status = null,
    cancel_after: bool = false,

    fn run(self: *FirstByte) void {
        const deadline = libc.monotonicNs() + 2 * std.time.ns_per_s;
        while (libc.monotonicNs() < deadline) {
            var fds = [_]std.c.pollfd{.{ .fd = self.fd, .events = std.c.POLL.IN, .revents = 0 }};
            if (std.c.poll(&fds, 1, 5) <= 0) continue;
            var b: [1]u8 = undefined;
            if (std.c.read(self.fd, &b, 1) != 1) continue;
            self.got = true;
            // The send appended before writing, and appends nothing while it writes.
            self.logged = self.s.sent.items.len;
            if (self.logged > 0) self.status = self.s.sent.items[0].status;
            if (self.cancel_after) self.s.cancel(true);
            return;
        }
    }
};

/// The recording's ops, comma-separated.
fn opsOf(r: *const recording.Recording, out: *std.ArrayList(u8)) ![]const u8 {
    for (r.events) |e| {
        if (out.items.len > 0) try out.append(testing.allocator, ',');
        try out.appendSlice(testing.allocator, @tagName(e.op));
    }
    return out.items;
}

/// The recording's first line holding needle, read into buf.
fn lineWith(path: [:0]const u8, buf: []u8, needle: []const u8) ![]const u8 {
    const fd = std.c.open(path, .{ .ACCMODE = .RDONLY });
    if (fd < 0) return error.Io;
    defer _ = std.c.close(fd);
    const n = std.c.read(fd, buf.ptr, buf.len);
    if (n <= 0) return error.Io;
    var it = std.mem.splitScalar(u8, buf[0..@intCast(n)], '\n');
    while (it.next()) |l| if (std.mem.indexOf(u8, l, needle) != null) return l;
    return error.NotFound;
}

test "every accepted send is in sentFrames before its bytes reach the port, with the concept in force" {
    var pty = try Pty.open();
    defer pty.close();
    var lock = try TmpDir.create();
    defer lock.cleanup();
    const s = try openPty(&pty, &lock, null);
    defer s.close();
    try testing.expectEqual(@as(usize, 0), s.sentFrames().len);
    try testing.expectEqual(Reason.ok, s.setConcept(&bmw_fast_params));
    try testing.expectEqual(Reason.ok, s.setLine(fast_line));
    // Paced, so the reader sees the first byte while the send is still writing.
    try testing.expectEqual(Reason.ok, s.setInterByte(20));
    var first = FirstByte{ .fd = pty.master, .s = s };
    const t = try std.Thread.spawn(.{}, FirstByte.run, .{&first});
    try testing.expectEqual(Reason.ok, s.send(&ident));
    t.join();
    try testing.expect(first.got);
    try testing.expectEqual(@as(usize, 1), first.logged);
    try testing.expectEqual(@as(?SentFrame.Status, .sent), first.status);
    var rest: [16]u8 = undefined;
    _ = readMaster(pty.master, &rest, 200);
    const log = s.sentFrames();
    try testing.expectEqual(@as(usize, 1), log.len);
    try testing.expectEqual(@as(?u32, 0x010F), log[0].concept);
    try testing.expectEqualSlices(u8, &ident, log[0].bytes);
    try testing.expectEqual(SentFrame.Status.sent, log[0].status);
    // A frame the gate refuses is never in the log, and nothing after the latch is either.
    try testing.expectEqual(Reason.gate_refused, s.send(&clear_faults));
    try testing.expectEqual(Reason.gate_refused, s.send(&ident));
    try testing.expectEqual(@as(usize, 1), s.sentFrames().len);
}

test "a send refused for no concept, or while cancelled, is not in the sent log" {
    var pty = try Pty.open();
    defer pty.close();
    var lock = try TmpDir.create();
    defer lock.cleanup();
    {
        const s = try openPty(&pty, &lock, null);
        defer s.close();
        s.cancel(true);
        try testing.expectEqual(Reason.ok, s.setConcept(&bmw_fast_params));
        try testing.expectEqual(Reason.ok, s.setLine(fast_line));
        try testing.expectEqual(Reason.cancelled, s.send(&ident));
        try testing.expectEqual(@as(usize, 0), s.sentFrames().len);
    }
    const s = try openPty(&pty, &lock, null);
    defer s.close();
    try testing.expectEqual(Reason.gate_refused, s.send(&ident));
    try testing.expectEqual(@as(usize, 0), s.sentFrames().len);
}

test "a send cancelled part-way is logged as cancelled, and recorded with sendfail" {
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
        try testing.expectEqual(Reason.ok, s.setLine(fast_line));
        // 100 ms between bytes: a 500 ms write, so the cancel lands part-way even under load.
        try testing.expectEqual(Reason.ok, s.setInterByte(100));
        var first = FirstByte{ .fd = pty.master, .s = s, .cancel_after = true };
        const t = try std.Thread.spawn(.{}, FirstByte.run, .{&first});
        const res = s.send(&ident);
        t.join();
        try testing.expect(first.got);
        try testing.expectEqual(Reason.cancelled, res);
        const log = s.sentFrames();
        try testing.expectEqual(@as(usize, 1), log.len);
        try testing.expectEqual(SentFrame.Status.cancelled, log[0].status);
        try testing.expectEqualSlices(u8, &ident, log[0].bytes);
        s.cancel(false);
        // A receive after it comes after the send in the recording.
        var buf: [1]u8 = undefined;
        _ = s.receive(&buf, 20, 20);
    }
    const path = (try onlyFile(rec.path)).?;
    defer testing.allocator.free(path);
    var r = try recording.load(testing.allocator, path);
    defer r.deinit();
    try testing.expectEqual(@as(u32, 3), r.version);
    var ops: std.ArrayList(u8) = .empty;
    defer ops.deinit(testing.allocator);
    try testing.expectEqualStrings("open,concept,line,interbyte,send,sendfail,recv,close", try opsOf(&r, &ops));
    try testing.expectEqualSlices(u8, &ident, r.events[4].bytes);
    try testing.expectEqual(@as(?u32, 0x010F), r.events[4].concept);
    const fail = r.events[5];
    try testing.expect(fail.written.? >= 1 and fail.written.? < ident.len);
    try testing.expectEqualStrings("cancelled", fail.reason.?);
    var text: [4096]u8 = undefined;
    try testing.expect(std.mem.indexOf(u8, try lineWith(path, &text, "\"op\":\"send\""), "\"concept\":271") != null);
}

test "a write that fails is logged as failed" {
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
        try testing.expectEqual(Reason.ok, s.setLine(fast_line));
        // With the master gone, a write to the slave fails.
        _ = std.c.close(pty.master);
        pty.master = -1;
        try testing.expectEqual(Reason.io, s.send(&ident));
        const log = s.sentFrames();
        try testing.expectEqual(@as(usize, 1), log.len);
        try testing.expectEqual(SentFrame.Status.failed, log[0].status);
        try testing.expectEqual(@as(?u32, 0x010F), log[0].concept);
    }
    const path = (try onlyFile(rec.path)).?;
    defer testing.allocator.free(path);
    var r = try recording.load(testing.allocator, path);
    defer r.deinit();
    var ops: std.ArrayList(u8) = .empty;
    defer ops.deinit(testing.allocator);
    try testing.expectEqualStrings("open,concept,line,send,sendfail,close", try opsOf(&r, &ops));
    try testing.expectEqualStrings("io", r.events[4].reason.?);
    try testing.expectEqual(@as(?usize, 0), r.events[4].written);
}

test "a record_dir that cannot be recorded to refuses every send, and writes nothing" {
    var pty = try Pty.open();
    defer pty.close();
    var lock = try TmpDir.create();
    defer lock.cleanup();
    var dir = try TmpDir.create();
    defer dir.cleanup();
    const file = try writeFile(dir.path, "a-file", "");
    defer testing.allocator.free(file);
    const under = try std.fmt.allocPrint(testing.allocator, "{s}/rec", .{file});
    defer testing.allocator.free(under);
    const s = try openPty(&pty, &lock, under);
    defer s.close();
    try testing.expect(s.rec == null);
    try testing.expectEqual(Reason.ok, s.setConcept(&bmw_fast_params));
    try testing.expectEqual(Reason.ok, s.setLine(fast_line));
    try testing.expectEqual(Reason.not_recorded, s.send(&ident));
    try testing.expectEqual(Reason.not_recorded, s.lastError());
    try testing.expectEqual(Reason.not_recorded, s.send(&ident));
    try testing.expectEqual(@as(usize, 0), s.sentFrames().len);
    var buf: [16]u8 = undefined;
    try testing.expectEqual(@as(usize, 0), readMaster(pty.master, &buf, 50));
    // The gate still judges first: a refused frame latches, as on any session.
    try testing.expectEqual(Reason.gate_refused, s.send(&clear_faults));
}

test "a link at the recording's name is not followed: the session records nothing and refuses every send (B31, sweep M3)" {
    var pty = try Pty.open();
    defer pty.close();
    var lock = try TmpDir.create();
    defer lock.cleanup();
    var rec = try TmpDir.create();
    defer rec.cleanup();
    var outside = try TmpDir.create();
    defer outside.cleanup();
    const target = try writeFile(outside.path, "target", "");
    defer testing.allocator.free(target);
    // The name is guessable (the UTC second and the pid): a link at it for this second and the
    // next two, so the open meets one whenever it runs within them.
    var ts: std.c.timespec = undefined;
    try testing.expectEqual(@as(c_int, 0), std.c.clock_gettime(std.c.CLOCK.REALTIME, &ts));
    const now: u64 = @intCast(ts.sec);
    for (0..3) |i| {
        var buf: [std.fs.max_path_bytes]u8 = undefined;
        const name = recording.Writer.fileName(&buf, rec.path, now + i, std.c.getpid()).?;
        try testing.expectEqual(@as(c_int, 0), std.c.symlink(target, name));
    }
    const s = try openPty(&pty, &lock, rec.path);
    defer s.close();
    try testing.expect(s.rec == null);
    try testing.expectEqual(Reason.ok, s.setConcept(&bmw_fast_params));
    try testing.expectEqual(Reason.ok, s.setLine(fast_line));
    try testing.expectEqual(Reason.not_recorded, s.send(&ident));
    var buf: [16]u8 = undefined;
    try testing.expectEqual(@as(usize, 0), readMaster(pty.master, &buf, 50));
    // Nothing was written through the link.
    const fd = std.c.open(target, .{ .ACCMODE = .RDONLY });
    try testing.expect(fd >= 0);
    defer _ = std.c.close(fd);
    try testing.expectEqual(@as(isize, 0), std.c.read(fd, &buf, buf.len));
}

test "a recording that fails part-way refuses the sends after it, and writes nothing" {
    var pty = try Pty.open();
    defer pty.close();
    var lock = try TmpDir.create();
    defer lock.cleanup();
    var rec = try TmpDir.create();
    defer rec.cleanup();
    const s = try openPty(&pty, &lock, rec.path);
    defer s.close();
    try testing.expectEqual(Reason.ok, s.setConcept(&bmw_fast_params));
    try testing.expectEqual(Reason.ok, s.setLine(fast_line));
    try testing.expectEqual(Reason.ok, s.send(&ident));
    var buf: [16]u8 = undefined;
    try testing.expectEqual(ident.len, readMaster(pty.master, &buf, 500));
    // As a full disk would leave it.
    s.rec.?.failed = true;
    try testing.expectEqual(Reason.not_recorded, s.send(&ident));
    try testing.expectEqual(@as(usize, 1), s.sentFrames().len);
    try testing.expectEqual(@as(usize, 0), readMaster(pty.master, &buf, 50));
}

test "the sent log's caps refuse the next send with not_recorded" {
    var pty = try Pty.open();
    defer pty.close();
    var lock = try TmpDir.create();
    defer lock.cleanup();
    var buf: [16]u8 = undefined;
    {
        const s = try openPty(&pty, &lock, null);
        defer s.close();
        try testing.expectEqual(@as(usize, max_sent_frames), s.max_frames);
        s.max_frames = 2;
        try testing.expectEqual(Reason.ok, s.setConcept(&bmw_fast_params));
        try testing.expectEqual(Reason.ok, s.setLine(fast_line));
        try testing.expectEqual(Reason.ok, s.send(&ident));
        try testing.expectEqual(Reason.ok, s.send(&ident));
        try testing.expectEqual(2 * ident.len, readMaster(pty.master, &buf, 500));
        try testing.expectEqual(Reason.not_recorded, s.send(&ident));
        try testing.expectEqual(@as(usize, 0), readMaster(pty.master, &buf, 50));
        try testing.expectEqual(@as(usize, 2), s.sentFrames().len);
    }
    const s = try openPty(&pty, &lock, null);
    defer s.close();
    try testing.expectEqual(@as(usize, max_sent_bytes), s.max_bytes);
    s.max_bytes = ident.len + 3;
    try testing.expectEqual(Reason.ok, s.setConcept(&bmw_fast_params));
    try testing.expectEqual(Reason.ok, s.setLine(fast_line));
    try testing.expectEqual(Reason.ok, s.send(&ident));
    try testing.expectEqual(ident.len, readMaster(pty.master, &buf, 500));
    try testing.expectEqual(Reason.not_recorded, s.send(&ident));
    try testing.expectEqual(@as(usize, 0), readMaster(pty.master, &buf, 50));
    try testing.expectEqual(@as(usize, 1), s.sentFrames().len);
}

test "a replay's sends are in the sent log; a mismatched one as failed" {
    var dir = try TmpDir.create();
    defer dir.cleanup();
    const path = try writeFile(dir.path, "r.jsonl", exchange);
    defer testing.allocator.free(path);
    const s = try Session.openReplay(testing.allocator, path);
    defer s.close();
    try testing.expectEqual(Reason.ok, s.setConcept(&bmw_fast_params));
    try testing.expectEqual(Reason.ok, s.setLine(fast_line));
    try testing.expectEqual(Reason.ok, s.send(&ident));
    try testing.expectEqual(Reason.replay_mismatch, s.send(&ident));
    const log = s.sentFrames();
    try testing.expectEqual(@as(usize, 2), log.len);
    try testing.expect(log[0].status == .sent and log[0].concept.? == 0x010F);
    try testing.expectEqual(SentFrame.Status.failed, log[1].status);
}

test "strict replay skips a sendfail, as it skips refused" {
    var dir = try TmpDir.create();
    defer dir.cleanup();
    const s = try openStrict(&dir,
        \\{"t_us":0,"op":"open","path":"/dev/x","v":3}
        \\{"t_us":1,"op":"concept","params":[271,115200,800,20,10,2,5000]}
        \\{"t_us":1,"op":"line","baud":115200,"bits":8,"parity":"none"}
        \\{"t_us":2,"op":"send","hex":"8212F11A80A0","concept":271}
        \\{"t_us":3,"op":"sendfail","written":2,"reason":"cancelled"}
        \\{"t_us":4,"op":"purge"}
        \\{"t_us":5,"op":"close"}
        \\
    );
    defer s.close();
    try testing.expectEqual(@as(usize, 4), s.replayRemaining());
    try testing.expectEqual(Reason.ok, s.setConcept(&bmw_fast_params));
    try testing.expectEqual(Reason.ok, s.setLine(fast_line));
    try testing.expectEqual(Reason.ok, s.send(&ident_a0));
    try testing.expectEqual(Reason.ok, s.purge());
    try testing.expectEqual(@as(usize, 0), s.replayRemaining());
    try testing.expect(s.replayMismatch() == null);
}

/// The `.write(` calls in text whose receiver is not `std.c` (the libc write the tests use),
/// with the name of the function each is in.
fn portWrites(text: []const u8, out: *std.ArrayList([]const u8)) !void {
    const needle = ".wri" ++ "te(";
    var fn_name: []const u8 = "";
    var lines = std.mem.splitScalar(u8, text, '\n');
    while (lines.next()) |raw| {
        const line = std.mem.trim(u8, raw, " \t");
        if (std.mem.startsWith(u8, line, "//")) continue;
        if (std.mem.startsWith(u8, line, "test \"")) fn_name = "a test";
        if (std.mem.indexOf(u8, line, "fn ")) |i| {
            const rest = line[i + 3 ..];
            const end = std.mem.indexOfScalar(u8, rest, '(') orelse rest.len;
            fn_name = rest[0..end];
        }
        var from: usize = 0;
        while (std.mem.indexOfPos(u8, line, from, needle)) |at| : (from = at + needle.len) {
            // The receiver is the identifier token just before the dot.
            var start = at;
            while (start > 0 and (std.ascii.isAlphanumeric(line[start - 1]) or line[start - 1] == '_')) start -= 1;
            if (std.mem.eql(u8, line[start..at], "c") and std.mem.endsWith(u8, line[0..start], "std.")) continue;
            try out.append(testing.allocator, fn_name);
        }
    }
}

test "a Port's write is called only from writePaced, and from the CLI's loopback latency command" {
    var found: std.ArrayList([]const u8) = .empty;
    defer found.deinit(testing.allocator);
    try portWrites(@embedFile("session.zig"), &found);
    try testing.expect(found.items.len > 0);
    for (found.items) |f| try testing.expectEqualStrings("writePaced", f);
    found.clearRetainingCapacity();
    for ([_][]const u8{ @embedFile("capi.zig"), @embedFile("core.zig"), @embedFile("root.zig"), @embedFile("device.zig") }) |text| try portWrites(text, &found);
    try testing.expectEqual(@as(usize, 0), found.items.len);
    try portWrites(@embedFile("cli.zig"), &found);
    try testing.expectEqual(@as(usize, 1), found.items.len);
    try testing.expectEqualStrings("loopback", found.items[0]);
}

// ---------------------------------------------------------------- recorder diagnostics

/// The recording's recv events, parsed as JSON objects, in order.
fn recvObjects(a: std.mem.Allocator, path: [:0]const u8) ![]std.json.ObjectMap {
    const fd = std.c.open(path, .{ .ACCMODE = .RDONLY });
    if (fd < 0) return error.Io;
    defer _ = std.c.close(fd);
    var text: std.ArrayList(u8) = .empty;
    var chunk: [4096]u8 = undefined;
    while (true) {
        const n = std.c.read(fd, &chunk, chunk.len);
        if (n < 0) return error.Io;
        if (n == 0) break;
        try text.appendSlice(a, chunk[0..@intCast(n)]);
    }
    var out: std.ArrayList(std.json.ObjectMap) = .empty;
    var it = std.mem.splitScalar(u8, text.items, '\n');
    while (it.next()) |l| {
        if (std.mem.indexOf(u8, l, "\"op\":\"recv\"") == null) continue;
        const v = try std.json.parseFromSliceLeaky(std.json.Value, a, l, .{});
        if (v != .object) return error.NotAnObject;
        try out.append(a, v.object);
    }
    return out.items;
}

fn intField(o: std.json.ObjectMap, key: []const u8) !i64 {
    const v = o.get(key) orelse return error.MissingField;
    if (v != .integer) return error.NotAnInteger;
    return v.integer;
}

/// The recv's reads, checked: each [t_us, n] with n > 0, in time order, within the receive
/// (start_us to t_us). Returns the bytes they add up to and how many there are.
fn checkReads(o: std.json.ObjectMap) !struct { bytes: i64, count: usize } {
    const v = o.get("reads") orelse return error.MissingField;
    if (v != .array) return error.NotAnArray;
    var last = try intField(o, "start_us");
    const end = try intField(o, "t_us");
    var sum: i64 = 0;
    for (v.array.items) |r| {
        if (r != .array or r.array.items.len != 2) return error.NotAPair;
        const t = r.array.items[0];
        const n = r.array.items[1];
        if (t != .integer or n != .integer) return error.NotAnInteger;
        try testing.expect(n.integer > 0);
        try testing.expect(t.integer >= last and t.integer <= end);
        last = t.integer;
        sum += n.integer;
    }
    return .{ .bytes = sum, .count = v.array.items.len };
}

fn isNullField(o: std.json.ObjectMap, key: []const u8) bool {
    const v = o.get(key) orelse return false;
    return v == .null;
}

const LateBytes = struct {
    fn run(fd: c_int, delay_ms: u64, bytes: []const u8) void {
        libc.sleepNs(delay_ms * std.time.ns_per_ms);
        _ = std.c.write(fd, bytes.ptr, bytes.len);
    }
};

test "a device recording's recv lists each read() with when it returned and how many bytes" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var pty = try Pty.open();
    defer pty.close();
    var lock = try TmpDir.create();
    defer lock.cleanup();
    var rec = try TmpDir.create();
    defer rec.cleanup();
    {
        const s = try openPty(&pty, &lock, rec.path);
        defer s.close();
        _ = std.c.write(pty.master, "\x82\xF1", 2);
        const th = try std.Thread.spawn(.{}, LateBytes.run, .{ pty.master, 30, "\x12\x5A" });
        defer th.join();
        var buf: [4]u8 = undefined;
        try testing.expectEqual(Reason.ok, s.receive(&buf, 5000, 2000));
        try testing.expectEqualSlices(u8, "\x82\xF1\x12\x5A", &buf);
    }
    const path = (try onlyFile(rec.path)).?;
    defer testing.allocator.free(path);
    const recvs = try recvObjects(arena.allocator(), path);
    try testing.expectEqual(@as(usize, 1), recvs.len);
    const reads = try checkReads(recvs[0]);
    try testing.expectEqual(@as(i64, 4), reads.bytes);
    // Two bytes were there at the start, two came 30 ms later: two reads, one only if this
    // thread was held up that long before its first read.
    try testing.expect(reads.count >= 1 and reads.count <= 4);
    // A receive that succeeded records no queue counts; one with no send before it, no outq_start.
    for ([_][]const u8{ "inq_end", "outq_end", "outq_start", "reads_dropped" }) |k| try testing.expect(recvs[0].get(k) == null);
}

test "a receive that runs out of time records what the tty could still read and had not sent" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var pty = try Pty.open();
    defer pty.close();
    var lock = try TmpDir.create();
    defer lock.cleanup();
    var rec = try TmpDir.create();
    defer rec.cleanup();
    {
        const s = try openPty(&pty, &lock, rec.path);
        defer s.close();
        var buf: [4]u8 = undefined;
        // Nothing comes (an echo that never came)...
        try testing.expectEqual(Reason.timeout, s.receive(&buf, 20, 20));
        // ... and a short one (a drain that always ends in a timeout).
        _ = std.c.write(pty.master, "\x82\xF1", 2);
        try testing.expectEqual(Reason.timeout, s.receive(&buf, 2000, 20));
    }
    const path = (try onlyFile(rec.path)).?;
    defer testing.allocator.free(path);
    const recvs = try recvObjects(arena.allocator(), path);
    try testing.expectEqual(@as(usize, 2), recvs.len);
    try testing.expectEqual(@as(usize, 0), (try checkReads(recvs[0])).count);
    try testing.expectEqual(@as(i64, 2), (try checkReads(recvs[1])).bytes);
    for (recvs) |o| {
        // On a pty nothing is left unread when poll reports nothing, and nothing waits to go.
        try testing.expectEqual(@as(i64, 0), try intField(o, "inq_end"));
        try testing.expectEqual(@as(i64, 0), try intField(o, "outq_end"));
        try testing.expect(o.get("outq_start") == null);
    }
}

test "the first receive after a send records the tty's unsent bytes at its start; later ones do not" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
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
        try testing.expectEqual(Reason.ok, s.send(&ident));
        var buf: [4]u8 = undefined;
        try testing.expectEqual(Reason.timeout, s.receive(&buf, 20, 20));
        try testing.expectEqual(Reason.timeout, s.receive(&buf, 20, 20));
    }
    const path = (try onlyFile(rec.path)).?;
    defer testing.allocator.free(path);
    const recvs = try recvObjects(arena.allocator(), path);
    try testing.expectEqual(@as(usize, 2), recvs.len);
    const q = try intField(recvs[0], "outq_start");
    try testing.expect(q >= 0 and q <= ident.len);
    try testing.expect(recvs[1].get("outq_start") == null);
}

test "a queue query that fails leaves the receive as it was and records null" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var pty = try Pty.open();
    defer pty.close();
    var lock = try TmpDir.create();
    defer lock.cleanup();
    var rec = try TmpDir.create();
    defer rec.cleanup();
    port_mod.test_hooks.fail_queries = true;
    defer port_mod.test_hooks.fail_queries = false;
    {
        const s = try openPty(&pty, &lock, rec.path);
        defer s.close();
        try testing.expectEqual(Reason.ok, s.setConcept(&bmw_fast_params));
        try testing.expectEqual(Reason.ok, s.setLine(.{ .baud = 115200, .data_bits = 8, .parity = .none }));
        try testing.expectEqual(Reason.ok, s.send(&ident));
        var buf: [4]u8 = undefined;
        try testing.expectEqual(Reason.timeout, s.receive(&buf, 20, 20));
        _ = std.c.write(pty.master, "\x82\xF1\x12\x5A", 4);
        try testing.expectEqual(Reason.ok, s.receive(&buf, 2000, 30));
        try testing.expectEqualSlices(u8, "\x82\xF1\x12\x5A", &buf);
    }
    const path = (try onlyFile(rec.path)).?;
    defer testing.allocator.free(path);
    const recvs = try recvObjects(arena.allocator(), path);
    try testing.expectEqual(@as(usize, 2), recvs.len);
    for ([_][]const u8{ "outq_start", "inq_end", "outq_end" }) |k| try testing.expect(isNullField(recvs[0], k));
    try testing.expectEqualStrings("timeout", recvs[0].get("reason").?.string);
    try testing.expectEqual(@as(usize, 0), (try checkReads(recvs[0])).count);
    try testing.expectEqual(@as(i64, 4), (try checkReads(recvs[1])).bytes);
    try testing.expect(recvs[1].get("inq_end") == null and recvs[1].get("reason") == null);
}

/// A send, a receive that gets nothing, and one that gets its bytes, on a pty session.
fn diagCalls(s: *Session, pty: *Pty) !void {
    try testing.expectEqual(Reason.ok, s.setConcept(&bmw_fast_params));
    try testing.expectEqual(Reason.ok, s.setLine(.{ .baud = 115200, .data_bits = 8, .parity = .none }));
    try testing.expectEqual(Reason.ok, s.send(&ident));
    var sent: [6]u8 = undefined;
    _ = readMaster(pty.master, &sent, 500);
    var buf: [4]u8 = undefined;
    try testing.expectEqual(Reason.timeout, s.receive(&buf, 20, 20));
    _ = std.c.write(pty.master, "\x82\xF1\x12\x5A", 4);
    try testing.expectEqual(Reason.ok, s.receive(&buf, 2000, 30));
}

test "a session that is not recording asks the tty nothing more" {
    var pty = try Pty.open();
    defer pty.close();
    var lock = try TmpDir.create();
    defer lock.cleanup();
    var rec = try TmpDir.create();
    defer rec.cleanup();
    const before = port_mod.test_hooks.queries.load(.monotonic);
    {
        const s = try openPty(&pty, &lock, null);
        defer s.close();
        try diagCalls(s, &pty);
    }
    try testing.expectEqual(before, port_mod.test_hooks.queries.load(.monotonic));
    // The same calls, recorded, do: outq_start, then inq_end and outq_end at the timeout.
    {
        const s = try openPty(&pty, &lock, rec.path);
        defer s.close();
        try diagCalls(s, &pty);
    }
    try testing.expectEqual(before + 3, port_mod.test_hooks.queries.load(.monotonic));
}

/// A recording's text with each line's t_us and start_us taken out.
fn withoutTimes(a: std.mem.Allocator, text: []const u8) ![]const u8 {
    var out: std.ArrayList(u8) = .empty;
    var i: usize = 0;
    while (i < text.len) {
        var skipped = false;
        inline for (.{ "\"t_us\":", ",\"start_us\":" }) |key| {
            if (!skipped and std.mem.startsWith(u8, text[i..], key)) {
                i += key.len;
                while (i < text.len and std.ascii.isDigit(text[i])) i += 1;
                if (key[0] == '"' and i < text.len and text[i] == ',') i += 1;
                skipped = true;
            }
        }
        if (!skipped) {
            try out.append(a, text[i]);
            i += 1;
        }
    }
    return out.items;
}

fn readWhole(a: std.mem.Allocator, path: [:0]const u8) ![]const u8 {
    const fd = std.c.open(path, .{ .ACCMODE = .RDONLY });
    if (fd < 0) return error.Io;
    defer _ = std.c.close(fd);
    var text: std.ArrayList(u8) = .empty;
    var chunk: [4096]u8 = undefined;
    while (true) {
        const n = std.c.read(fd, &chunk, chunk.len);
        if (n < 0) return error.Io;
        if (n == 0) break;
        try text.appendSlice(a, chunk[0..@intCast(n)]);
    }
    return text.items;
}

const plain_exchange =
    \\{"t_us":0,"op":"open","path":"/dev/x","latency":"1ms","v":3}
    \\{"t_us":1,"op":"concept","params":[271,115200,800,20,10,2,5000]}
    \\{"t_us":2,"op":"line","baud":115200,"bits":8,"parity":"none"}
    \\{"t_us":3,"op":"purge"}
    \\{"t_us":4,"op":"send","hex":"8212F11A80A0","concept":271}
    \\{"t_us":121000,"op":"recv","hex":"","want":6,"timeout_ms":120,"tel_end_ms":30,"start_us":5,"reason":"timeout"}
    \\{"t_us":264000,"op":"recv","hex":"8212F11A80A082F1125A","want":2048,"timeout_ms":120,"tel_end_ms":30,"start_us":121001,"reason":"timeout"}
    \\{"t_us":264100,"op":"close"}
    \\
;

/// plain_exchange as this recorder writes it now: the same events with the diagnostic fields.
const diag_exchange =
    \\{"t_us":0,"op":"open","path":"/dev/x","latency":"1ms","v":3}
    \\{"t_us":1,"op":"concept","params":[271,115200,800,20,10,2,5000]}
    \\{"t_us":2,"op":"line","baud":115200,"bits":8,"parity":"none"}
    \\{"t_us":3,"op":"purge"}
    \\{"t_us":4,"op":"send","hex":"8212F11A80A0","concept":271}
    \\{"t_us":121000,"op":"recv","hex":"","want":6,"timeout_ms":120,"tel_end_ms":30,"start_us":5,"reason":"timeout","reads":[],"outq_start":6,"inq_end":0,"outq_end":null}
    \\{"t_us":264000,"op":"recv","hex":"8212F11A80A082F1125A","want":2048,"timeout_ms":120,"tel_end_ms":30,"start_us":121001,"reason":"timeout","reads":[[233900,6],[233950,4]],"reads_dropped":0,"inq_end":0,"outq_end":0}
    \\{"t_us":264100,"op":"close"}
    \\
;

/// The engine's calls for plain_exchange: an echo that never came, then the drain.
fn lateEchoCalls(s: *Session, out: *[2]Reason, drained: *[2048]u8) !void {
    try testing.expectEqual(Reason.ok, s.setConcept(&bmw_fast_params));
    try testing.expectEqual(Reason.ok, s.setLine(.{ .baud = 115200, .data_bits = 8, .parity = .none }));
    try testing.expectEqual(Reason.ok, s.purge());
    try testing.expectEqual(Reason.ok, s.send(&ident_a0));
    var echo: [6]u8 = undefined;
    out[0] = s.receive(&echo, 120, 30);
    out[1] = s.receive(drained, 120, 30);
}

test "a recording with the diagnostic fields replays as the same recording without them, and a recorded replay writes none" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var dir = try TmpDir.create();
    defer dir.cleanup();
    const plain = try writeFile(dir.path, "plain.jsonl", plain_exchange);
    defer testing.allocator.free(plain);
    const diag = try writeFile(dir.path, "diag.jsonl", diag_exchange);
    defer testing.allocator.free(diag);
    // The reader gives the same events for both.
    {
        var rp = try recording.load(testing.allocator, plain);
        defer rp.deinit();
        var rd = try recording.load(testing.allocator, diag);
        defer rd.deinit();
        try testing.expectEqual(rp.version, rd.version);
        try testing.expectEqual(rp.events.len, rd.events.len);
        for (rp.events, rd.events) |x, y| {
            try testing.expectEqual(x.op, y.op);
            try testing.expectEqualSlices(u8, x.bytes, y.bytes);
            try testing.expect(x.want == y.want and x.timeout_ms == y.timeout_ms and x.tel_end_ms == y.tel_end_ms);
            try testing.expect((x.reason == null) == (y.reason == null));
        }
    }
    for ([_]bool{ true, false }) |strict| {
        var recordings: [2][]const u8 = undefined;
        var results: [2][2]Reason = undefined;
        var drained: [2][2048]u8 = undefined;
        for ([_][:0]const u8{ plain, diag }, 0..) |src, i| {
            var rec = try TmpDir.create();
            defer rec.cleanup();
            {
                const s = try Session.openReplayOpts(testing.allocator, src, .{ .strict = strict, .record_dir = rec.path });
                defer s.close();
                try lateEchoCalls(s, &results[i], &drained[i]);
                try testing.expect(s.replayMismatch() == null);
                try testing.expectEqual(@as(usize, 0), s.replayRemaining());
            }
            const path = (try onlyFile(rec.path)).?;
            defer testing.allocator.free(path);
            recordings[i] = try withoutTimes(a, try readWhole(a, path));
        }
        try testing.expectEqual(results[0], results[1]);
        if (strict) {
            try testing.expectEqual([2]Reason{ .timeout, .timeout }, results[0]);
            try testing.expectEqualSlices(u8, drained[0][0..10], drained[1][0..10]);
        }
        try testing.expectEqualStrings(recordings[0], recordings[1]);
        // A replay has no tty to ask: its recording carries none of the device's diagnostics.
        for ([_][]const u8{ "reads", "inq_end", "outq_" }) |k| try testing.expect(std.mem.indexOf(u8, recordings[1], k) == null);
    }
}

test "the diagnostic fields of a full trace fit their buffer, list max_reads reads and count the rest" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var d: Diag = .{ .traced = true, .outq_start = .{ .value = 6 }, .inq_end = .{ .value = null }, .outq_end = .{ .value = std.math.maxInt(u32) } };
    const max_ns = std.math.maxInt(u64);
    for (0..port_mod.ReadTrace.max_reads + 5) |_| d.trace.add(max_ns, std.math.maxInt(usize));
    var buf: [Diag.max_text]u8 = undefined;
    const text = d.render(&buf, 0);
    try testing.expect(text.len > 0);
    const json = try std.fmt.allocPrint(arena.allocator(), "{{\"op\":\"recv\"{s}}}", .{text});
    const v = try std.json.parseFromSliceLeaky(std.json.Value, arena.allocator(), json, .{});
    try testing.expectEqual(@as(usize, port_mod.ReadTrace.max_reads), v.object.get("reads").?.array.items.len);
    try testing.expectEqual(@as(i64, 5), v.object.get("reads_dropped").?.integer);
    try testing.expectEqual(@as(i64, 6), v.object.get("outq_start").?.integer);
    try testing.expect(v.object.get("inq_end").? == .null);
    // Too small a buffer gives no field at all, never a cut one.
    try testing.expectEqualStrings("", d.render(buf[0..40], 0));
}
