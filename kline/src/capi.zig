//! The C ABI over Session (include/kline.h). Every int return is a kline reason (Reason);
//! a null handle gives KLINE_IO and never crashes.

const std = @import("std");
const kline = @import("kline_core");
const Session = kline.Session;
const Reason = kline.session.Reason;

const alloc = std.heap.c_allocator;
const io: c_int = @intFromEnum(Reason.io);

fn r(x: Reason) c_int {
    return @intFromEnum(x);
}

export fn kline_open(path: ?[*:0]const u8, record_dir: ?[*:0]const u8, out: ?*?*Session) c_int {
    return kline_open_ex(path, record_dir, 1, out);
}

/// kline_open with the FTDI latency timer chosen: 1 or 16 ms, otherwise KLINE_UNSUPPORTED
/// before anything is opened.
export fn kline_open_ex(path: ?[*:0]const u8, record_dir: ?[*:0]const u8, latency_ms: c_uint, out: ?*?*Session) c_int {
    const o = out orelse return io;
    o.* = null;
    if (latency_ms != 1 and latency_ms != 16) return r(.unsupported);
    const p = path orelse return io;
    const dir: ?[]const u8 = if (record_dir) |d| std.mem.span(d) else null;
    o.* = kline.session.openDevice(alloc, std.mem.span(p), dir, null, @intCast(latency_ms)) catch |e| return r(kline.session.reasonOf(e));
    return 0;
}

/// The latency label the open recorded ("1ms", "16ms", "unsupported"); "" for a replay or null.
export fn kline_latency(k: ?*const Session) [*:0]const u8 {
    const s = k orelse return "";
    const l = s.latencyLabel();
    if (std.mem.eql(u8, l, "1ms")) return "1ms";
    if (std.mem.eql(u8, l, "16ms")) return "16ms";
    if (std.mem.eql(u8, l, "unsupported")) return "unsupported";
    return "";
}

export fn kline_open_replay(recording_path: ?[*:0]const u8, out: ?*?*Session) c_int {
    return kline_open_replay_ex(recording_path, 0, null, out);
}

/// KLINE_REPLAY_STRICT in kline.h.
const replay_strict: c_uint = 1;

/// A replay, strict when flags has KLINE_REPLAY_STRICT, recorded to record_dir when it is not
/// null. Any other flag is KLINE_UNSUPPORTED before anything opens; a bad recording (a strict
/// open of one with a receive that has no want included) is KLINE_IO.
export fn kline_open_replay_ex(recording_path: ?[*:0]const u8, flags: c_uint, record_dir: ?[*:0]const u8, out: ?*?*Session) c_int {
    const o = out orelse return io;
    o.* = null;
    if (flags & ~replay_strict != 0) return r(.unsupported);
    const p = recording_path orelse return io;
    const dir: ?[]const u8 = if (record_dir) |d| std.mem.span(d) else null;
    o.* = Session.openReplayOpts(alloc, std.mem.span(p), .{ .strict = flags & replay_strict != 0, .record_dir = dir }) catch |e| return r(kline.session.reasonOf(e));
    return 0;
}

/// The replay's first mismatch as text: returns its length (0 when there is none, on a device
/// or a null handle) and writes at most len-1 bytes of it and a NUL to buf.
export fn kline_replay_mismatch(k: ?*Session, buf: ?[*]u8, len: usize) usize {
    const s = k orelse return 0;
    const text = s.replayMismatch() orelse return 0;
    if (len > 0) {
        if (buf) |b| {
            const n = @min(text.len, len - 1);
            @memcpy(b[0..n], text[0..n]);
            b[n] = 0;
        }
    }
    return text.len;
}

/// The replay's events not yet used (Session.replayRemaining); 0 on a device or a null handle.
export fn kline_replay_remaining(k: ?*Session) usize {
    const s = k orelse return 0;
    return s.replayRemaining();
}

export fn kline_close(k: ?*Session) void {
    if (k) |s| s.close();
}

export fn kline_set_line(k: ?*Session, baud: u32, data_bits: u8, parity: u8) c_int {
    const s = k orelse return io;
    const par: kline.port.Parity = switch (parity) {
        0 => .none,
        1 => .even,
        2 => .odd,
        else => return r(.unsupported),
    };
    if (data_bits < 5 or data_bits > 8) return r(.unsupported);
    return r(s.setLine(.{ .baud = baud, .data_bits = @intCast(data_bits), .parity = par }));
}

export fn kline_set_dtr(k: ?*Session, on: c_int) c_int {
    const s = k orelse return io;
    return r(s.setDtr(on != 0));
}

export fn kline_set_rts(k: ?*Session, on: c_int) c_int {
    const s = k orelse return io;
    return r(s.setRts(on != 0));
}

export fn kline_get_dsr(k: ?*Session, dsr: ?*c_int) c_int {
    const s = k orelse return io;
    const d = dsr orelse return io;
    var v = false;
    const res = s.getDsr(&v);
    d.* = @intFromBool(v);
    return r(res);
}

export fn kline_set_break(k: ?*Session, on: c_int) c_int {
    const s = k orelse return io;
    return r(s.setBreak(on != 0));
}

export fn kline_set_concept(k: ?*Session, params: ?[*]const u32, count: usize) c_int {
    const s = k orelse return io;
    if (count > 0 and params == null) return io;
    return r(s.setConcept(if (count == 0) &.{} else params.?[0..count]));
}

export fn kline_set_interbyte(k: ?*Session, ms: u32) c_int {
    const s = k orelse return io;
    return r(s.setInterByte(ms));
}

export fn kline_send(k: ?*Session, data: ?[*]const u8, len: usize) c_int {
    const s = k orelse return io;
    if (len > 0 and data == null) return io;
    return r(s.send(if (len == 0) &.{} else data.?[0..len]));
}

export fn kline_receive(k: ?*Session, buf: ?[*]u8, len: usize, timeout_ms: u32, tel_end_ms: u32) c_int {
    const s = k orelse return io;
    if (len > 0 and buf == null) return io;
    return r(s.receive(if (len == 0) &.{} else buf.?[0..len], timeout_ms, tel_end_ms));
}

export fn kline_purge(k: ?*Session) c_int {
    const s = k orelse return io;
    return r(s.purge());
}

export fn kline_cancel(k: ?*Session, on: c_int) void {
    if (k) |s| s.cancel(on != 0);
}

export fn kline_last_error(k: ?*Session) c_int {
    const s = k orelse return io;
    return r(s.lastError());
}

/// The number of frames in the handle's sent log (Session.sentFrames); 0 for a null handle.
export fn kline_sent_count(k: ?*const Session) usize {
    const s = k orelse return 0;
    return s.sentFrames().len;
}

/// Frame i of the sent log: its whole length to len, its first min(len, cap) bytes to buf, its
/// concept (has_concept 0 when none was declared) and its status (0 sent, 1 failed, 2
/// cancelled). KLINE_IO for a null handle or out pointer, an index out of range, or a null buf
/// with cap above 0.
export fn kline_sent_frame(k: ?*const Session, i: usize, buf: ?[*]u8, cap: usize, len: ?*usize, concept: ?*u32, has_concept: ?*c_int, status: ?*c_int) c_int {
    const s = k orelse return io;
    const l = len orelse return io;
    const c = concept orelse return io;
    const h = has_concept orelse return io;
    const st = status orelse return io;
    if (cap > 0 and buf == null) return io;
    const frames = s.sentFrames();
    if (i >= frames.len) return io;
    const f = frames[i];
    const n = @min(f.bytes.len, cap);
    if (n > 0) @memcpy(buf.?[0..n], f.bytes[0..n]);
    l.* = f.bytes.len;
    c.* = f.concept orelse 0;
    h.* = @intFromBool(f.concept != null);
    st.* = @intFromEnum(f.status);
    return 0;
}

/// kline_refusal_t in kline.h, field for field.
pub const CRefusal = extern struct {
    concept: u32,
    has_concept: c_int,
    what: [8]u8,
    reason: [24]u8,
    frame_len: usize,
    frame: [64]u8,
};

comptime {
    // Every name fits with its NUL, so none is ever cut short.
    for (std.meta.fieldNames(@FieldType(kline.session.RefusalInfo, "what"))) |n| std.debug.assert(n.len < 8);
    for (std.meta.fieldNames(kline.gate.Refusal)) |n| std.debug.assert(n.len < 24);
}

/// 1 and out filled when the handle has latched, else 0 (also for a null handle or out).
export fn kline_refusal(k: ?*Session, out: ?*CRefusal) c_int {
    const s = k orelse return 0;
    const o = out orelse return 0;
    const info = s.refusal orelse return 0;
    o.* = .{ .concept = info.concept orelse 0, .has_concept = @intFromBool(info.concept != null), .what = @splat(0), .reason = @splat(0), .frame_len = info.frame_len, .frame = info.frame };
    const what = @tagName(info.what);
    const reason = @tagName(info.reason);
    const nw = @min(what.len, o.what.len - 1);
    const nr = @min(reason.len, o.reason.len - 1);
    @memcpy(o.what[0..nw], what[0..nw]);
    @memcpy(o.reason[0..nr], reason[0..nr]);
    return 1;
}

/// The number of FTDI 0403:6001 serial devices; when exactly one, its path is written to
/// path (NUL-terminated, if it fits). Opens nothing.
export fn kline_find_cable(path: ?[*]u8, path_len: usize) c_int {
    var buf: [std.fs.max_path_bytes]u8 = undefined;
    const found = kline.identity.findCable(&buf);
    if (found.count == 1) {
        if (path) |p| {
            if (found.path) |f| {
                if (f.len < path_len) {
                    @memcpy(p[0..f.len], f);
                    p[f.len] = 0;
                }
            }
        }
    }
    return std.math.cast(c_int, found.count) orelse std.math.maxInt(c_int);
}

/// The cable's state at path (kline_cable_state in kline.h) without opening it: 0 absent,
/// 1 free, 2 locked by another session, 3 not an FTDI FT232R, 4 I/O error.
export fn kline_cable_state(path: ?[*:0]const u8) c_int {
    const p = path orelse return @intFromEnum(kline.cable_state.CableState.io);
    return @intFromEnum(kline.cable_state.cableState(std.mem.span(p), null));
}

/// The pids, other than the caller's, that have the device at path open (kline_cable_holders in
/// kline.h): the first cap go to pids, the result is the whole count, or -1 on an error. A
/// missing path is 0. Opens nothing.
export fn kline_cable_holders(path: ?[*:0]const u8, pids: ?[*]i32, cap: usize) c_int {
    const p = path orelse return -1;
    var none: [0]i32 = .{};
    const out: []i32 = if (cap == 0) &none else (pids orelse return -1)[0..cap];
    const n = kline.holders.list(std.mem.span(p), out) catch return -1;
    return std.math.cast(c_int, n) orelse -1;
}

export fn kline_version() [*:0]const u8 {
    return kline.version;
}

/// The telegram rule version the frame gate enforces.
export fn kline_rule_version() u32 {
    return kline.gate.rule_version;
}

const list_hash_z: [kline.gate.list_sha256_12.len:0]u8 = blk: {
    var z: [kline.gate.list_sha256_12.len:0]u8 = undefined;
    @memcpy(z[0..], kline.gate.list_sha256_12);
    break :blk z;
};

/// The first 12 hex digits of the SHA-256 of the policy/telegrams.json built in.
export fn kline_list_sha256_12() [*:0]const u8 {
    return &list_hash_z;
}

test "replay round trip through the C ABI" {
    var tmp = try kline.testing.TmpDir.create();
    defer tmp.cleanup();
    var buf: [256]u8 = undefined;
    const path = try std.fmt.bufPrintZ(&buf, "{s}/r.jsonl", .{tmp.path});
    const content =
        \\{"t_us":0,"op":"send","hex":"8212F11A809F"}
        \\{"t_us":1,"op":"recv","hex":"8212F11A809F82F1125A805F"}
        \\
    ;
    const fd = std.c.open(path, .{ .ACCMODE = .WRONLY, .CREAT = true }, @as(std.c.mode_t, 0o600));
    _ = std.c.write(fd, content.ptr, content.len);
    _ = std.c.close(fd);

    var k: ?*Session = null;
    try std.testing.expectEqual(@as(c_int, 0), kline_open_replay(path.ptr, &k));
    defer kline_close(k);
    const params = [_]u32{ 0x010F, 115200, 800, 20, 10, 2, 5000 };
    try std.testing.expectEqual(@as(c_int, 0), kline_set_concept(k, &params, params.len));
    try std.testing.expectEqual(@as(c_int, 0), kline_set_line(k, 115200, 8, 0));
    const ident = [_]u8{ 0x82, 0x12, 0xF1, 0x1A, 0x80, 0x9F };
    try std.testing.expectEqual(@as(c_int, 0), kline_send(k, &ident, ident.len));
    var got: [12]u8 = undefined;
    try std.testing.expectEqual(@as(c_int, 0), kline_receive(k, &got, got.len, 100, 50));
    try std.testing.expectEqualSlices(u8, &.{ 0x82, 0x12, 0xF1, 0x1A, 0x80, 0x9F, 0x82, 0xF1, 0x12, 0x5A, 0x80, 0x5F }, &got);
    const clear = [_]u8{ 0x83, 0x12, 0xF1, 0x14, 0xFF, 0xFF };
    try std.testing.expectEqual(@as(c_int, 5), kline_send(k, &clear, clear.len));
    try std.testing.expectEqual(@as(c_int, 5), kline_last_error(k));
    var out: CRefusal = undefined;
    try std.testing.expectEqual(@as(c_int, 1), kline_refusal(k, &out));
    try std.testing.expectEqualStrings("send", std.mem.sliceTo(&out.what, 0));
    try std.testing.expectEqualStrings("service", std.mem.sliceTo(&out.reason, 0));
    try std.testing.expectEqual(@as(usize, 6), out.frame_len);
    try std.testing.expectEqualSlices(u8, &clear, out.frame[0..6]);
    try std.testing.expect(out.has_concept != 0 and out.concept == 0x010F);
    try std.testing.expectEqual(@as(c_int, 0), kline_refusal(null, &out));
}

test "kline_open_replay_ex strict: a mismatch is reported through the C ABI" {
    var tmp = try kline.testing.TmpDir.create();
    defer tmp.cleanup();
    var buf: [256]u8 = undefined;
    const path = try std.fmt.bufPrintZ(&buf, "{s}/r.jsonl", .{tmp.path});
    const content =
        \\{"t_us":0,"op":"open","path":"/dev/x","v":2}
        \\{"t_us":1,"op":"concept","params":[271,115200,800,20,10,2,5000]}
        \\{"t_us":2,"op":"line","baud":9600,"bits":8,"parity":"none"}
        \\{"t_us":3,"op":"purge"}
        \\{"t_us":4,"op":"close"}
        \\
    ;
    const fd = std.c.open(path, .{ .ACCMODE = .WRONLY, .CREAT = true }, @as(std.c.mode_t, 0o600));
    _ = std.c.write(fd, content.ptr, content.len);
    _ = std.c.close(fd);

    var k: ?*Session = null;
    try std.testing.expectEqual(@as(c_int, 0), kline_open_replay_ex(path.ptr, replay_strict, null, &k));
    defer kline_close(k);
    var text: [16]u8 = @splat(0xAA);
    try std.testing.expectEqual(@as(usize, 0), kline_replay_mismatch(k, &text, text.len));
    try std.testing.expectEqual(@as(usize, 3), kline_replay_remaining(k));
    const params = [_]u32{ 0x010F, 115200, 800, 20, 10, 2, 5000 };
    try std.testing.expectEqual(@as(c_int, 0), kline_set_concept(k, &params, params.len));
    try std.testing.expectEqual(@as(c_int, 9), kline_set_line(k, 115200, 8, 0));
    const want = "event 3 (line): recorded 9600 8 none, asked 115200 8 none";
    try std.testing.expectEqual(want.len, kline_replay_mismatch(k, &text, text.len));
    try std.testing.expectEqualStrings(want[0..15], text[0..15]);
    try std.testing.expectEqual(@as(u8, 0), text[15]);
    var whole: [128]u8 = undefined;
    const n = kline_replay_mismatch(k, &whole, whole.len);
    try std.testing.expectEqualStrings(want, whole[0..n]);
    try std.testing.expectEqual(@as(u8, 0), whole[n]);
    try std.testing.expectEqual(want.len, kline_replay_mismatch(k, null, 0));
    try std.testing.expectEqual(@as(usize, 0), kline_replay_mismatch(null, &text, text.len));
    try std.testing.expectEqual(@as(usize, 0), kline_replay_remaining(null));
}

test "kline_open_replay_ex: a strict open of a recording without want is io; unknown flags are unsupported" {
    var tmp = try kline.testing.TmpDir.create();
    defer tmp.cleanup();
    var buf: [256]u8 = undefined;
    const path = try std.fmt.bufPrintZ(&buf, "{s}/r.jsonl", .{tmp.path});
    const content =
        \\{"t_us":0,"op":"send","hex":"8212F11A809F"}
        \\{"t_us":1,"op":"recv","hex":"8212F11A809F82F1125A805F"}
        \\
    ;
    const fd = std.c.open(path, .{ .ACCMODE = .WRONLY, .CREAT = true }, @as(std.c.mode_t, 0o600));
    _ = std.c.write(fd, content.ptr, content.len);
    _ = std.c.close(fd);
    var k: ?*Session = @ptrFromInt(0x10);
    try std.testing.expectEqual(@as(c_int, 6), kline_open_replay_ex(path.ptr, replay_strict, null, &k));
    try std.testing.expect(k == null);
    k = @ptrFromInt(0x10);
    try std.testing.expectEqual(@as(c_int, 10), kline_open_replay_ex(path.ptr, 2, null, &k));
    try std.testing.expect(k == null);
    try std.testing.expectEqual(@as(c_int, 0), kline_open_replay_ex(path.ptr, 0, null, &k));
    kline_close(k);
}

test "kline_refusal on a fresh replay handle is 0" {
    var tmp = try kline.testing.TmpDir.create();
    defer tmp.cleanup();
    var buf: [256]u8 = undefined;
    const path = try std.fmt.bufPrintZ(&buf, "{s}/r.jsonl", .{tmp.path});
    const fd = std.c.open(path, .{ .ACCMODE = .WRONLY, .CREAT = true }, @as(std.c.mode_t, 0o600));
    _ = std.c.close(fd);
    var k: ?*Session = null;
    try std.testing.expectEqual(@as(c_int, 0), kline_open_replay(path.ptr, &k));
    defer kline_close(k);
    var out: CRefusal = undefined;
    try std.testing.expectEqual(@as(c_int, 0), kline_refusal(k, &out));
}

test "open of a missing device is no_device and leaves the handle null" {
    var k: ?*Session = null;
    try std.testing.expectEqual(@as(c_int, 1), kline_open("/dev/does-not-exist", null, &k));
    try std.testing.expect(k == null);
}

test "kline_open_ex refuses a latency other than 1 or 16" {
    for ([_]c_uint{ 0, 2, 255 }) |ms| {
        var k: ?*Session = @ptrFromInt(0x10);
        try std.testing.expectEqual(@as(c_int, 10), kline_open_ex("/dev/does-not-exist", null, ms, &k));
        try std.testing.expect(k == null);
    }
}

test "kline_open_ex with latency 16 still opens nothing on a missing device" {
    var k: ?*Session = null;
    try std.testing.expectEqual(@as(c_int, 1), kline_open_ex("/dev/does-not-exist", null, 16, &k));
    try std.testing.expect(k == null);
}

test "kline_latency of a null handle is empty" {
    try std.testing.expectEqualStrings("", std.mem.span(kline_latency(null)));
}

test "null handle is io, never a crash" {
    var b: [1]u8 = undefined;
    var dsr: c_int = 0;
    try std.testing.expectEqual(@as(c_int, 6), kline_send(null, &b, 1));
    try std.testing.expectEqual(@as(c_int, 6), kline_receive(null, &b, 1, 1, 1));
    try std.testing.expectEqual(@as(c_int, 6), kline_set_line(null, 9600, 8, 1));
    try std.testing.expectEqual(@as(c_int, 6), kline_get_dsr(null, &dsr));
    try std.testing.expectEqual(@as(c_int, 6), kline_last_error(null));
    kline_cancel(null, 1);
    kline_close(null);
}

test "bad parity value is unsupported" {
    var pty = try kline.testing.Pty.open();
    defer pty.close();
    // Through Session directly: kline_open requires an FTDI cable, a pty is not one.
    var lock = try kline.testing.TmpDir.create();
    defer lock.cleanup();
    const s = try kline.session.openDeviceOpts(std.heap.c_allocator, pty.slave_path, null, lock.path, false, 1);
    defer kline_close(s);
    const star = [_]u32{ 0x010D, 9600, 1200, 20, 10, 5, 2, 5000 };
    try std.testing.expectEqual(@as(c_int, 0), kline_set_concept(s, &star, star.len));
    try std.testing.expectEqual(@as(c_int, 10), kline_set_line(s, 9600, 8, 7));
    try std.testing.expectEqual(@as(c_int, 0), kline_set_line(s, 9600, 8, 1));
}

test "kline_cable_state of a missing path is absent, of null is io" {
    try std.testing.expectEqual(@as(c_int, 0), kline_cable_state("/dev/does-not-exist"));
    try std.testing.expectEqual(@as(c_int, 4), kline_cable_state(null));
}

test "kline_cable_holders of a missing path is 0; a null path, or a null buffer with room, is -1" {
    var pids: [4]i32 = undefined;
    try std.testing.expectEqual(@as(c_int, 0), kline_cable_holders("/dev/does-not-exist", &pids, pids.len));
    try std.testing.expectEqual(@as(c_int, 0), kline_cable_holders("/dev/does-not-exist", null, 0));
    try std.testing.expectEqual(@as(c_int, -1), kline_cable_holders(null, &pids, pids.len));
    try std.testing.expectEqual(@as(c_int, -1), kline_cable_holders("/dev/does-not-exist", null, 1));
}

test "the C ABI reports the built-in rule version and the allow-list's hash" {
    try std.testing.expectEqual(@as(u32, 2), kline_rule_version());
    var digest: [32]u8 = undefined;
    std.crypto.hash.sha2.Sha256.hash(@embedFile("telegrams_json"), &digest, .{});
    const want = std.fmt.bytesToHex(digest, .lower);
    try std.testing.expectEqualStrings(want[0..12], std.mem.span(kline_list_sha256_12()));
}

test "version" {
    try std.testing.expectEqualStrings("0.1.0", std.mem.span(kline_version()));
}

test "find cable with none present writes nothing" {
    var buf: [64]u8 = .{0} ** 64;
    const n = kline_find_cable(&buf, buf.len);
    try std.testing.expect(n >= 0);
    if (n != 1) try std.testing.expectEqual(@as(u8, 0), buf[0]);
}

test "kline_set_line: a line the concept does not use is gate_refused, and kline_refusal says line" {
    var pty = try kline.testing.Pty.open();
    defer pty.close();
    var lock = try kline.testing.TmpDir.create();
    defer lock.cleanup();
    const s = try kline.session.openDeviceOpts(std.heap.c_allocator, pty.slave_path, null, lock.path, false, 1);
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

test "kline_sent_count and kline_sent_frame over a pty: count, bytes, concept, status" {
    var pty = try kline.testing.Pty.open();
    defer pty.close();
    var lock = try kline.testing.TmpDir.create();
    defer lock.cleanup();
    const s = try kline.session.openDeviceOpts(std.heap.c_allocator, pty.slave_path, null, lock.path, false, 1);
    defer kline_close(s);
    try std.testing.expectEqual(@as(usize, 0), kline_sent_count(s));
    const params = [_]u32{ 0x010F, 115200, 800, 20, 10, 2, 5000 };
    try std.testing.expectEqual(@as(c_int, 0), kline_set_concept(s, &params, params.len));
    try std.testing.expectEqual(@as(c_int, 0), kline_set_line(s, 115200, 8, 0));
    const ident = [_]u8{ 0x82, 0x12, 0xF1, 0x1A, 0x80, 0x9F };
    try std.testing.expectEqual(@as(c_int, 0), kline_send(s, &ident, ident.len));
    // A refused frame is not in the log.
    const clear = [_]u8{ 0x83, 0x12, 0xF1, 0x14, 0xFF, 0xFF };
    try std.testing.expectEqual(@as(c_int, 5), kline_send(s, &clear, clear.len));
    try std.testing.expectEqual(@as(usize, 1), kline_sent_count(s));

    var buf: [16]u8 = @splat(0xAA);
    var len: usize = 0;
    var concept: u32 = 0;
    var has_concept: c_int = 0;
    var status: c_int = -1;
    try std.testing.expectEqual(@as(c_int, 0), kline_sent_frame(s, 0, &buf, buf.len, &len, &concept, &has_concept, &status));
    try std.testing.expectEqual(ident.len, len);
    try std.testing.expectEqualSlices(u8, &ident, buf[0..len]);
    try std.testing.expectEqual(@as(u8, 0xAA), buf[len]);
    try std.testing.expect(has_concept == 1 and concept == 0x010F);
    try std.testing.expectEqual(@as(c_int, 0), status);

    // A short cap copies cap bytes and reports the whole length.
    var short: [4]u8 = @splat(0);
    var short_len: usize = 0;
    try std.testing.expectEqual(@as(c_int, 0), kline_sent_frame(s, 0, &short, 2, &short_len, &concept, &has_concept, &status));
    try std.testing.expectEqual(ident.len, short_len);
    try std.testing.expectEqualSlices(u8, ident[0..2], short[0..2]);
    try std.testing.expectEqual(@as(u8, 0), short[2]);
    try std.testing.expectEqual(@as(c_int, 0), kline_sent_frame(s, 0, null, 0, &short_len, &concept, &has_concept, &status));
    try std.testing.expectEqual(ident.len, short_len);

    // An index out of range, or a null out pointer, is KLINE_IO.
    try std.testing.expectEqual(@as(c_int, 6), kline_sent_frame(s, 1, &buf, buf.len, &len, &concept, &has_concept, &status));
    try std.testing.expectEqual(@as(c_int, 6), kline_sent_frame(s, 0, &buf, buf.len, null, &concept, &has_concept, &status));
    try std.testing.expectEqual(@as(c_int, 6), kline_sent_frame(s, 0, &buf, buf.len, &len, null, &has_concept, &status));
    try std.testing.expectEqual(@as(c_int, 6), kline_sent_frame(s, 0, &buf, buf.len, &len, &concept, null, &status));
    try std.testing.expectEqual(@as(c_int, 6), kline_sent_frame(s, 0, &buf, buf.len, &len, &concept, &has_concept, null));
    try std.testing.expectEqual(@as(c_int, 6), kline_sent_frame(s, 0, null, 4, &len, &concept, &has_concept, &status));
    // A null handle: 0 frames, KLINE_IO.
    try std.testing.expectEqual(@as(usize, 0), kline_sent_count(null));
    try std.testing.expectEqual(@as(c_int, 6), kline_sent_frame(null, 0, &buf, buf.len, &len, &concept, &has_concept, &status));
}

test "kline_sent_frame: a failed send's status, and a frame sent with no concept has none" {
    var pty = try kline.testing.Pty.open();
    defer pty.close();
    var lock = try kline.testing.TmpDir.create();
    defer lock.cleanup();
    const s = try kline.session.openDeviceOpts(std.heap.c_allocator, pty.slave_path, null, lock.path, false, 1);
    defer kline_close(s);
    const params = [_]u32{ 0x010F, 115200, 800, 20, 10, 2, 5000 };
    try std.testing.expectEqual(@as(c_int, 0), kline_set_concept(s, &params, params.len));
    try std.testing.expectEqual(@as(c_int, 0), kline_set_line(s, 115200, 8, 0));
    _ = std.c.close(pty.master);
    pty.master = -1;
    const ident = [_]u8{ 0x82, 0x12, 0xF1, 0x1A, 0x80, 0x9F };
    try std.testing.expectEqual(@as(c_int, 6), kline_send(s, &ident, ident.len));
    var buf: [8]u8 = undefined;
    var len: usize = 0;
    var concept: u32 = 0;
    var has_concept: c_int = 0;
    var status: c_int = -1;
    try std.testing.expectEqual(@as(c_int, 0), kline_sent_frame(s, 0, &buf, buf.len, &len, &concept, &has_concept, &status));
    try std.testing.expectEqual(@as(c_int, 1), status);
}

test "a send on a handle whose record_dir cannot be written is KLINE_NOT_RECORDED" {
    var pty = try kline.testing.Pty.open();
    defer pty.close();
    var lock = try kline.testing.TmpDir.create();
    defer lock.cleanup();
    var buf: [256]u8 = undefined;
    const under = try std.fmt.bufPrint(&buf, "{s}/no-such-dir/rec", .{lock.path});
    const s = try kline.session.openDeviceOpts(std.heap.c_allocator, pty.slave_path, under, lock.path, false, 1);
    defer kline_close(s);
    const params = [_]u32{ 0x010F, 115200, 800, 20, 10, 2, 5000 };
    try std.testing.expectEqual(@as(c_int, 0), kline_set_concept(s, &params, params.len));
    try std.testing.expectEqual(@as(c_int, 0), kline_set_line(s, 115200, 8, 0));
    const ident = [_]u8{ 0x82, 0x12, 0xF1, 0x1A, 0x80, 0x9F };
    try std.testing.expectEqual(@as(c_int, 11), kline_send(s, &ident, ident.len));
    try std.testing.expectEqual(@as(c_int, 11), kline_last_error(s));
    try std.testing.expectEqual(@as(usize, 0), kline_sent_count(s));
}
