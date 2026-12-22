//! Recordings of a cable session: JSON lines, one event per line,
//! `{"t_us":<monotonic µs since open>,"op":"<op>",...}`. The recorder writes them as a session
//! runs; `load` reads them back for replay.
//!
//! Ops and their fields: open {path, latency?, v?}, line {baud, bits, parity}, dtr {on},
//! rts {on}, break {on}, dsr {on}, concept {params}, interbyte {ms}, send {hex, concept?},
//! sendfail {written, reason}, recv {hex, want, timeout_ms, tel_end_ms, start_us, reason?, and
//! the diagnostics below: reads?, reads_dropped?, outq_start?, inq_end?, outq_end?}, purge,
//! refused {hex, what, reason, concept?}, close. Every receive is a recv: want is the length asked
//! for, start_us when it began (t_us is when it returned). A recv with a reason is a receive that
//! failed, with the bytes that did arrive, perhaps none: a short read, an echo that never came, or
//! a drain ending in a timeout. Recordings before 2026-12-04 have no want, timeout_ms, tel_end_ms
//! or start_us, and no recv for a receive that got nothing. A refused event's
//! what is send, concept, break or line; only a send's has bytes. A dsr is a DSR read on the device,
//! with what it read. The open event's v is the format version; a recording whose open has none
//! is version 1.
//!
//! Version 3 (2026-12-09): a device session's send is written before its bytes are, with the
//! concept in force (`"concept":271`, absent when none was declared), and a send that then fails
//! or is cancelled part-way is followed by a sendfail: written is how many of its bytes the port
//! accepted, reason io, cancelled or timeout. Versions 1 and 2 have neither; their send was
//! written after the bytes went out, and a send that failed was not recorded.
//!
//! Diagnostics (2026-12-11, still version 3): a device session's recv may carry fields that say
//! how the bytes reached the host, for telling apart why an echo came late
//! (docs/history/spikes/2026-12-11-late-first-echo.md). They are observations only: written only by a
//! device session with a recording (a replay, or a session not recording, asks nothing), never
//! a call, never compared, and ignored by `load` and by replay. Times are µs on the t_us clock.
//! - reads [[t_us, n], ...]: each read() of the receive that returned bytes, when it returned and
//!   how many it returned, in order; their n add up to the bytes recorded. A receive of N bytes
//!   has at most N, and only the first 64 are listed: reads_dropped (absent when 0) counts the
//!   rest. Empty for a receive that got nothing.
//! - outq_start: on the first receive after a device send, the bytes the tty still held unsent
//!   (TIOCOUTQ) when that receive began, about as the send's write returned. A baseline: the
//!   write does not wait for the line, so a few bytes here are normal.
//! - inq_end, outq_end: on a receive that ran out of time (reason timeout, with no bytes or
//!   short), the bytes the tty held received but unread (FIONREAD) and held unsent (TIOCOUTQ)
//!   as it ended. inq_end above 0 means poll did not report bytes that were there. outq_end
//!   above 0 after an echo wait means the request had not left the tty 120 ms after its send.
//!   A short receive gets them as well as an empty one: EdiabasLib's drain always ends short in
//!   a timeout, and it is where late bytes land, so its end is as telling as the echo wait's.
//!   A receive that succeeded, failed for another reason, or was cancelled has neither.
//! A query the tty refuses (not every driver has TIOCOUTQ) is written as null, and the receive
//! goes on as it would have. TIOCOUTQ counts the tty's queue only: bytes the driver has passed
//! on to a USB transfer, or the chip still holds, are not in it. The version stays 3: no op is
//! new, no field changes meaning, and a reader that ignores unknown fields, as this one does,
//! reads these recordings as before.

const std = @import("std");
const libc = @import("sys/libc.zig");
const port = @import("port.zig");

/// The version written in the open event's v.
pub const format_version: u32 = 3;

pub const Op = enum { open, line, dtr, rts, @"break", concept, interbyte, send, recv, purge, refused, close, dsr, sendfail };

/// One event, with the fields its op carries; the rest stay at their defaults.
pub const Event = struct {
    t_us: u64,
    op: Op,
    /// send, recv and refused: the bytes. Empty otherwise.
    bytes: []const u8 = &.{},
    /// line
    baud: ?u32 = null,
    bits: ?u8 = null,
    parity: ?port.Parity = null,
    /// dtr, rts, break, dsr
    on: ?bool = null,
    /// concept
    params: []const u32 = &.{},
    /// interbyte
    ms: ?u32 = null,
    /// recv: what it asked for. Null in recordings from before 2026-12-04.
    want: ?usize = null,
    timeout_ms: ?u32 = null,
    tel_end_ms: ?u32 = null,
    /// recv that failed, and sendfail: "timeout", "cancelled", "io".
    reason: ?[]const u8 = null,
    /// send (version 3): the concept in force; null when none was, or in older recordings.
    concept: ?u32 = null,
    /// sendfail: how many of the send's bytes the port accepted.
    written: ?usize = null,
};

pub const Recording = struct {
    arena: std.heap.ArenaAllocator,
    events: []const Event,
    /// The open event's v; 1 when it has none (or there is no open event).
    version: u32,

    pub fn deinit(self: *Recording) void {
        self.arena.deinit();
    }
};

/// The largest recording `load` reads (B30): the most the dev runner keeps of one
/// (ediabasd/src/dev/run_jobs.zig, `max_recording`), so every recording it keeps can be
/// replayed. A recording made at the car is far smaller; the replay build bounds its own at
/// 64 MiB (ediabasd/src/dev/replay_cable.zig). `load` keeps every line parsed, several times
/// the file's size, so the bound is on memory as much as on the file.
pub const max_load_bytes: u64 = 256 << 20;

/// NotRegular: the path is not a regular file (a FIFO, a device, a folder). TooLarge: the file
/// is over max_load_bytes.
pub const LoadError = error{ NoDevice, Io, BadRecording, OutOfMemory, NotRegular, TooLarge };

/// Reads a recording. A missing file is NoDevice; a line that is not a recording event is
/// BadRecording, as is a field of the wrong JSON type. Absent fields stay null; unknown fields
/// are ignored, so later versions can add them.
/// `noinline`: a needle of the installed executable's symbol check (ediabasd/src/main.zig),
/// found by name in the dev build by ediabasd/src/dev/replay_main.zig's test, ReleaseSafe included.
pub noinline fn load(gpa: std.mem.Allocator, path: []const u8) LoadError!Recording {
    var arena = std.heap.ArenaAllocator.init(gpa);
    errdefer arena.deinit();
    const a = arena.allocator();
    const text = try readFile(a, path);
    var events: std.ArrayList(Event) = .empty;
    var version: ?u32 = null;
    var lines = std.mem.splitScalar(u8, text, '\n');
    while (lines.next()) |raw| {
        const line = std.mem.trim(u8, raw, " \r\t");
        if (line.len == 0) continue;
        const v = std.json.parseFromSliceLeaky(std.json.Value, a, line, .{}) catch return error.BadRecording;
        if (v != .object) return error.BadRecording;
        const obj = &v.object;
        const op_v = obj.get("op") orelse return error.BadRecording;
        if (op_v != .string) return error.BadRecording;
        const op = std.meta.stringToEnum(Op, op_v.string) orelse return error.BadRecording;
        var e: Event = .{ .t_us = try optInt(u64, obj, "t_us") orelse 0, .op = op };
        switch (op) {
            .open => if (version == null) {
                version = try optInt(u32, obj, "v") orelse 1;
            },
            .line => {
                e.baud = try optInt(u32, obj, "baud");
                e.bits = try optInt(u8, obj, "bits");
                if (try optString(obj, "parity")) |s| e.parity = std.meta.stringToEnum(port.Parity, s) orelse return error.BadRecording;
            },
            .dtr, .rts, .@"break", .dsr => e.on = try optBool(obj, "on"),
            .concept => if (obj.get("params")) |pv| {
                if (pv != .array) return error.BadRecording;
                const params = try a.alloc(u32, pv.array.items.len);
                for (pv.array.items, params) |item, *out| out.* = try intOf(u32, item);
                e.params = params;
            },
            .interbyte => e.ms = try optInt(u32, obj, "ms"),
            .recv => {
                e.want = try optInt(usize, obj, "want");
                e.timeout_ms = try optInt(u32, obj, "timeout_ms");
                e.tel_end_ms = try optInt(u32, obj, "tel_end_ms");
                e.reason = try optString(obj, "reason");
            },
            .send => e.concept = try optInt(u32, obj, "concept"),
            .sendfail => {
                e.written = try optInt(usize, obj, "written");
                e.reason = try optString(obj, "reason");
            },
            .refused, .purge, .close => {},
        }
        if (op == .send or op == .recv or op == .refused) {
            const h = obj.get("hex") orelse return error.BadRecording;
            if (h != .string or h.string.len % 2 != 0) return error.BadRecording;
            const out = try a.alloc(u8, h.string.len / 2);
            e.bytes = std.fmt.hexToBytes(out, h.string) catch return error.BadRecording;
        }
        try events.append(a, e);
    }
    return .{ .arena = arena, .events = try events.toOwnedSlice(a), .version = version orelse 1 };
}

/// A JSON integer that fits T; anything else (a string, a float, out of range) is BadRecording.
fn intOf(comptime T: type, v: std.json.Value) error{BadRecording}!T {
    if (v != .integer) return error.BadRecording;
    return std.math.cast(T, v.integer) orelse error.BadRecording;
}

fn optInt(comptime T: type, obj: *const std.json.ObjectMap, key: []const u8) error{BadRecording}!?T {
    return if (obj.get(key)) |v| try intOf(T, v) else null;
}

fn optBool(obj: *const std.json.ObjectMap, key: []const u8) error{BadRecording}!?bool {
    const v = obj.get(key) orelse return null;
    if (v != .bool) return error.BadRecording;
    return v.bool;
}

fn optString(obj: *const std.json.ObjectMap, key: []const u8) error{BadRecording}!?[]const u8 {
    const v = obj.get(key) orelse return null;
    if (v != .string) return error.BadRecording;
    return v.string;
}

/// The file at `path`, whole. Opened without blocking (O_NONBLOCK: a FIFO opens at once instead
/// of waiting for a writer) and without taking a terminal; anything but a regular file is
/// NotRegular and a file over max_load_bytes TooLarge, both before a byte is read (B30).
fn readFile(a: std.mem.Allocator, path: []const u8) LoadError![]u8 {
    const path_z = try a.dupeZ(u8, path);
    const fd = std.c.open(path_z, .{ .ACCMODE = .RDONLY, .NONBLOCK = true, .NOCTTY = true, .CLOEXEC = true });
    if (fd < 0) return switch (libc.errno()) {
        .NOENT, .NOTDIR => error.NoDevice,
        else => error.Io,
    };
    defer _ = std.c.close(fd);
    const info = libc.fileInfo(fd) orelse return error.Io;
    if (!info.regular) return error.NotRegular;
    if (info.size > max_load_bytes) return error.TooLarge;
    var buf: std.ArrayList(u8) = .empty;
    var chunk: [4096]u8 = undefined;
    while (true) {
        const n = std.c.read(fd, &chunk, chunk.len);
        if (n < 0) {
            if (libc.errno() == .INTR) continue;
            return error.Io;
        }
        if (n == 0) break;
        // A file that grows while it is read is held to the bound too.
        if (buf.items.len + @as(usize, @intCast(n)) > max_load_bytes) return error.TooLarge;
        try buf.appendSlice(a, chunk[0..@intCast(n)]);
    }
    return buf.items;
}

/// Appends events to `<dir>/kline-<yyyyMMddTHHmmssZ>-<pid>.jsonl`, never through a symbolic link
/// at that name. A write failure is
/// remembered (`failed`) but never fails the session: the cable matters more than the record.
pub const Writer = struct {
    fd: c_int,
    start_ns: u64,
    failed: bool = false,

    pub fn create(dir: []const u8) error{Io}!Writer {
        var ts: std.c.timespec = undefined;
        if (std.c.clock_gettime(std.c.CLOCK.REALTIME, &ts) != 0) return error.Io;
        var buf: [std.fs.max_path_bytes]u8 = undefined;
        const path = fileName(&buf, dir, std.math.cast(u64, ts.sec) orelse return error.Io, std.c.getpid()) orelse return error.Io;
        // O_NOFOLLOW: the name is guessable (the second and the pid), so a symbolic link put
        // there is not followed; the create fails and the session records nothing, which
        // refuses every send (not_recorded). O_APPEND stays: two creates in one second share
        // the file, by design (B31, sweep M3).
        const fd = std.c.open(path, .{ .ACCMODE = .WRONLY, .CREAT = true, .APPEND = true, .NOFOLLOW = true, .CLOEXEC = true }, @as(std.c.mode_t, 0o600));
        if (fd < 0) return error.Io;
        return .{ .fd = fd, .start_ns = libc.monotonicNs() };
    }

    /// `<dir>/kline-<yyyyMMddTHHmmssZ>-<pid>.jsonl` for the UTC second `unix_seconds`, in `buf`;
    /// null when it does not fit.
    pub fn fileName(buf: []u8, dir: []const u8, unix_seconds: u64, pid: std.c.pid_t) ?[:0]u8 {
        const es = std.time.epoch.EpochSeconds{ .secs = unix_seconds };
        const day = es.getEpochDay().calculateYearDay();
        const md = day.calculateMonthDay();
        const secs = es.getDaySeconds();
        const trimmed = std.mem.trimEnd(u8, dir, "/");
        return std.fmt.bufPrintZ(buf, "{s}/kline-{d:0>4}{d:0>2}{d:0>2}T{d:0>2}{d:0>2}{d:0>2}Z-{d}.jsonl", .{
            trimmed,                day.year,                  md.month.numeric(),          @as(u32, md.day_index) + 1,
            secs.getHoursIntoDay(), secs.getMinutesIntoHour(), secs.getSecondsIntoMinute(), pid,
        }) catch null;
    }

    pub fn close(self: *Writer) void {
        if (self.fd >= 0) _ = std.c.close(self.fd);
        self.fd = -1;
    }

    /// One event. `fields` is either empty or starts with a comma: `,"on":true`.
    pub fn event(self: *Writer, op: Op, comptime fields_fmt: []const u8, args: anytype) void {
        var buf: [8192]u8 = undefined;
        const t_us = (libc.monotonicNs() - self.start_ns) / std.time.ns_per_us;
        const line = std.fmt.bufPrint(&buf, "{{\"t_us\":{d},\"op\":\"{s}\"" ++ fields_fmt ++ "}}\n", .{ t_us, @tagName(op) } ++ args) catch {
            self.failed = true;
            return;
        };
        self.writeAll(line);
    }

    /// An event carrying bytes as upper-case hex (send, recv, refused), plus optional extra fields.
    pub fn bytesEvent(self: *Writer, op: Op, bytes: []const u8, extra: []const u8) void {
        const t_us = (libc.monotonicNs() - self.start_ns) / std.time.ns_per_us;
        var head: [64]u8 = undefined;
        const h = std.fmt.bufPrint(&head, "{{\"t_us\":{d},\"op\":\"{s}\",\"hex\":\"", .{ t_us, @tagName(op) }) catch unreachable;
        self.writeAll(h);
        var chunk: [512]u8 = undefined;
        var rest = bytes;
        while (rest.len > 0) {
            const n: usize = @min(rest.len, chunk.len / 2);
            const hex = "0123456789ABCDEF";
            for (rest[0..n], 0..) |b, i| {
                chunk[2 * i] = hex[b >> 4];
                chunk[2 * i + 1] = hex[b & 0xF];
            }
            self.writeAll(chunk[0 .. 2 * n]);
            rest = rest[n..];
        }
        self.writeAll("\"");
        self.writeAll(extra);
        self.writeAll("}\n");
    }

    /// An event carrying a list of numbers (concept), whole whatever its length: a list cut short
    /// would replay as another block. Written in pieces when it is longer than the buffer.
    pub fn paramsEvent(self: *Writer, op: Op, params: []const u32) void {
        const t_us = (libc.monotonicNs() - self.start_ns) / std.time.ns_per_us;
        var buf: [1024]u8 = undefined;
        var w: std.Io.Writer = .fixed(&buf);
        // The buffer holds the head, and is emptied before a number that might not fit with the end.
        w.print("{{\"t_us\":{d},\"op\":\"{s}\",\"params\":[", .{ t_us, @tagName(op) }) catch {
            self.failed = true;
            return;
        };
        for (params, 0..) |v, i| {
            if (buf.len - w.end < ",4294967295]}\n".len) {
                self.writeAll(w.buffered());
                w.end = 0;
            }
            w.print("{s}{d}", .{ if (i == 0) "" else ",", v }) catch {
                self.failed = true;
                return;
            };
        }
        w.writeAll("]}\n") catch {
            self.failed = true;
            return;
        };
        self.writeAll(w.buffered());
    }

    fn writeAll(self: *Writer, bytes: []const u8) void {
        if (self.fd < 0) return;
        var rest = bytes;
        while (rest.len > 0) {
            const n = std.c.write(self.fd, rest.ptr, rest.len);
            if (n > 0) {
                rest = rest[@intCast(n)..];
            } else if (n < 0 and libc.errno() == .INTR) {
                continue;
            } else {
                self.failed = true;
                return;
            }
        }
    }
};

/// Writes a JSON string value (with quotes) for a path, escaping what JSON requires.
pub fn jsonString(buf: []u8, s: []const u8) []const u8 {
    var w: usize = 0;
    const put = struct {
        fn f(b: []u8, i: *usize, c: u8) void {
            if (i.* < b.len) b[i.*] = c;
            i.* += 1;
        }
    }.f;
    put(buf, &w, '"');
    for (s) |c| {
        switch (c) {
            '"', '\\' => {
                put(buf, &w, '\\');
                put(buf, &w, c);
            },
            0...0x1F => {
                const hex = "0123456789abcdef";
                for ("\\u00") |x| put(buf, &w, x);
                put(buf, &w, hex[c >> 4]);
                put(buf, &w, hex[c & 0xF]);
            },
            else => put(buf, &w, c),
        }
    }
    put(buf, &w, '"');
    return buf[0..@min(w, buf.len)];
}

test "load reads ops and bytes, and ignores unknown fields" {
    var tmp = try @import("testing/pty.zig").TmpDir.create();
    defer tmp.cleanup();
    var w = try Writer.create(tmp.path);
    w.event(.open, ",\"path\":{s},\"future\":1", .{"\"/dev/x\""});
    w.bytesEvent(.send, &.{ 0x82, 0x12, 0xF1 }, "");
    w.event(.close, "", .{});
    w.close();
    try std.testing.expect(!w.failed);
    var dir_buf: [256]u8 = undefined;
    const d = std.c.opendir(tmp.path).?;
    defer _ = std.c.closedir(d);
    var path: ?[]const u8 = null;
    while (std.c.readdir(d)) |ent| {
        const name = std.mem.sliceTo(@as([*:0]const u8, @ptrCast(&ent.name)), 0);
        if (std.mem.startsWith(u8, name, "kline-")) path = try std.fmt.bufPrint(&dir_buf, "{s}/{s}", .{ tmp.path, name });
    }
    var r = try load(std.testing.allocator, path.?);
    defer r.deinit();
    try std.testing.expectEqual(@as(usize, 3), r.events.len);
    try std.testing.expectEqual(Op.open, r.events[0].op);
    try std.testing.expectEqualSlices(u8, &.{ 0x82, 0x12, 0xF1 }, r.events[1].bytes);
    try std.testing.expectEqual(Op.close, r.events[2].op);
}

test "a send or receive of 256 bytes or more is recorded whole" {
    var tmp = try @import("testing/pty.zig").TmpDir.create();
    defer tmp.cleanup();
    var long: [300]u8 = undefined;
    for (&long, 0..) |*b, i| b.* = @truncate(i * 7 + 3);
    var w = try Writer.create(tmp.path);
    w.bytesEvent(.send, &long, "");
    w.bytesEvent(.recv, long[0..256], ",\"want\":256,\"timeout_ms\":30,\"tel_end_ms\":30");
    w.close();
    try std.testing.expect(!w.failed);
    var dir_buf: [256]u8 = undefined;
    const d = std.c.opendir(tmp.path).?;
    defer _ = std.c.closedir(d);
    var path: ?[]const u8 = null;
    while (std.c.readdir(d)) |ent| {
        const name = std.mem.sliceTo(@as([*:0]const u8, @ptrCast(&ent.name)), 0);
        if (std.mem.startsWith(u8, name, "kline-")) path = try std.fmt.bufPrint(&dir_buf, "{s}/{s}", .{ tmp.path, name });
    }
    var r = try load(std.testing.allocator, path.?);
    defer r.deinit();
    try std.testing.expectEqual(@as(usize, 2), r.events.len);
    try std.testing.expectEqualSlices(u8, &long, r.events[0].bytes);
    try std.testing.expectEqualSlices(u8, long[0..256], r.events[1].bytes);
    try std.testing.expectEqual(@as(?usize, 256), r.events[1].want);
}

test "load of a bad line is BadRecording" {
    var tmp = try @import("testing/pty.zig").TmpDir.create();
    defer tmp.cleanup();
    var buf: [256]u8 = undefined;
    const p = try std.fmt.bufPrintZ(&buf, "{s}/bad.jsonl", .{tmp.path});
    const fd = std.c.open(p, .{ .ACCMODE = .WRONLY, .CREAT = true }, @as(std.c.mode_t, 0o600));
    _ = std.c.write(fd, "{\"op\":\"nope\"}\n", 14);
    _ = std.c.close(fd);
    try std.testing.expectError(error.BadRecording, load(std.testing.allocator, p));
}

test "load refuses a FIFO without waiting for a writer, a folder, and a file over max_load_bytes" {
    var tmp = try @import("testing/pty.zig").TmpDir.create();
    defer tmp.cleanup();
    var buf: [256]u8 = undefined;

    // A FIFO: an open that waits for a writer would hang the test; after a second the watchdog
    // opens the FIFO for writing (which succeeds only while a reader waits) and closes it, which
    // ends the wait, and `waited` fails the test.
    const fifo = try std.fmt.bufPrintZ(&buf, "{s}/fifo.jsonl", .{tmp.path});
    try std.testing.expectEqual(@as(c_int, 0), libc.mkfifo(fifo, 0o600));
    var w: FifoWatchdog = .{ .path = fifo };
    const thread = try std.Thread.spawn(.{}, FifoWatchdog.run, .{&w});
    const got = load(std.testing.allocator, fifo);
    w.done.store(true, .release);
    thread.join();
    if (got) |r| {
        var rec = r;
        rec.deinit();
    } else |_| {}
    try std.testing.expect(!w.waited.load(.acquire));
    try std.testing.expectError(error.NotRegular, got);

    // A folder.
    var dir_buf: [256]u8 = undefined;
    const dir = try std.fmt.bufPrintZ(&dir_buf, "{s}/folder.jsonl", .{tmp.path});
    try std.testing.expectEqual(@as(c_int, 0), std.c.mkdir(dir, 0o700));
    defer _ = std.c.rmdir(dir);
    try std.testing.expectError(error.NotRegular, load(std.testing.allocator, dir));

    // A sparse file one byte over the bound: refused before anything is read.
    var big_buf: [256]u8 = undefined;
    const big = try std.fmt.bufPrintZ(&big_buf, "{s}/big.jsonl", .{tmp.path});
    const fd = std.c.open(big, .{ .ACCMODE = .WRONLY, .CREAT = true }, @as(std.c.mode_t, 0o600));
    try std.testing.expect(fd >= 0);
    try std.testing.expectEqual(@as(c_int, 0), std.c.ftruncate(fd, @intCast(max_load_bytes + 1)));
    _ = std.c.close(fd);
    try std.testing.expectError(error.TooLarge, load(std.testing.allocator, big));
}

/// Ends a reader's wait in a FIFO's open: after about a second, and every 20 ms after that until
/// `done`, it opens the FIFO for writing without blocking (which succeeds only while a reader
/// holds it open) and closes it at once, setting `waited`.
const FifoWatchdog = struct {
    path: [:0]const u8,
    done: std.atomic.Value(bool) = .init(false),
    waited: std.atomic.Value(bool) = .init(false),

    fn run(w: *FifoWatchdog) void {
        var ticks: usize = 0;
        while (!w.done.load(.acquire)) : (ticks += 1) {
            libc.sleepNs(20 * std.time.ns_per_ms);
            if (ticks < 50 or w.done.load(.acquire)) continue;
            const fd = std.c.open(w.path, .{ .ACCMODE = .WRONLY, .NONBLOCK = true, .CLOEXEC = true });
            if (fd < 0) continue;
            w.waited.store(true, .release);
            _ = std.c.close(fd);
        }
    }
};

test "jsonString escapes quotes, backslashes and control bytes" {
    var buf: [64]u8 = undefined;
    try std.testing.expectEqualStrings("\"a\\\"b\\\\c\\u000a\"", jsonString(&buf, "a\"b\\c\n"));
}

/// Writes text to `<dir>/name` and returns the path (NUL-terminated) in buf.
fn writeTestFile(buf: []u8, dir: []const u8, name: []const u8, text: []const u8) ![:0]const u8 {
    const p = try std.fmt.bufPrintZ(buf, "{s}/{s}", .{ dir, name });
    const fd = std.c.open(p, .{ .ACCMODE = .WRONLY, .CREAT = true, .TRUNC = true }, @as(std.c.mode_t, 0o600));
    if (fd < 0) return error.Io;
    defer _ = std.c.close(fd);
    if (std.c.write(fd, text.ptr, text.len) != @as(isize, @intCast(text.len))) return error.Io;
    return p;
}

test "load keeps each op's fields" {
    var tmp = try @import("testing/pty.zig").TmpDir.create();
    defer tmp.cleanup();
    var buf: [256]u8 = undefined;
    const p = try writeTestFile(&buf, tmp.path, "all.jsonl",
        \\{"t_us":0,"op":"open","path":"/dev/x","latency":"1ms","v":2}
        \\{"t_us":1,"op":"line","baud":115200,"bits":8,"parity":"none"}
        \\{"t_us":2,"op":"dtr","on":true}
        \\{"t_us":3,"op":"rts","on":true}
        \\{"t_us":4,"op":"break","on":true}
        \\{"t_us":5,"op":"dsr","on":true}
        \\{"t_us":6,"op":"concept","params":[271,115200,1200,20,10,2,5000]}
        \\{"t_us":7,"op":"interbyte","ms":5}
        \\{"t_us":8,"op":"send","hex":"8212F11A809F"}
        \\{"t_us":9,"op":"recv","hex":"82F1125A80","want":5,"timeout_ms":120,"tel_end_ms":30,"start_us":8}
        \\{"t_us":10,"op":"recv","hex":"","want":4,"timeout_ms":20,"tel_end_ms":20,"start_us":9,"reason":"timeout"}
        \\{"t_us":11,"op":"purge"}
        \\{"t_us":12,"op":"close"}
        \\
    );
    var r = try load(std.testing.allocator, p);
    defer r.deinit();
    const e = r.events;
    try std.testing.expectEqual(@as(usize, 13), e.len);
    try std.testing.expectEqual(@as(u64, 12), e[12].t_us);
    try std.testing.expectEqual(Op.line, e[1].op);
    try std.testing.expectEqual(@as(?u32, 115200), e[1].baud);
    try std.testing.expectEqual(@as(?u8, 8), e[1].bits);
    try std.testing.expectEqual(@as(?port.Parity, .none), e[1].parity);
    for (e[2..6], [_]Op{ .dtr, .rts, .@"break", .dsr }) |ev, op| {
        try std.testing.expectEqual(op, ev.op);
        try std.testing.expectEqual(@as(?bool, true), ev.on);
    }
    try std.testing.expectEqualSlices(u32, &.{ 271, 115200, 1200, 20, 10, 2, 5000 }, e[6].params);
    try std.testing.expectEqual(@as(?u32, 5), e[7].ms);
    try std.testing.expectEqualSlices(u8, &.{ 0x82, 0x12, 0xF1, 0x1A, 0x80, 0x9F }, e[8].bytes);
    try std.testing.expectEqualSlices(u8, &.{ 0x82, 0xF1, 0x12, 0x5A, 0x80 }, e[9].bytes);
    try std.testing.expectEqual(@as(?usize, 5), e[9].want);
    try std.testing.expectEqual(@as(?u32, 120), e[9].timeout_ms);
    try std.testing.expectEqual(@as(?u32, 30), e[9].tel_end_ms);
    try std.testing.expect(e[9].reason == null);
    try std.testing.expectEqualStrings("timeout", e[10].reason.?);
    try std.testing.expectEqual(@as(usize, 0), e[10].bytes.len);
    // Fields an op does not have stay at their defaults.
    try std.testing.expect(e[0].baud == null and e[0].on == null and e[0].want == null);
    try std.testing.expectEqual(@as(usize, 0), e[11].params.len);
}

test "a recv from before 2026-12-04 loads with want null" {
    var tmp = try @import("testing/pty.zig").TmpDir.create();
    defer tmp.cleanup();
    var buf: [256]u8 = undefined;
    const p = try writeTestFile(&buf, tmp.path, "old.jsonl",
        \\{"t_us":0,"op":"recv","hex":"82F1"}
        \\
    );
    var r = try load(std.testing.allocator, p);
    defer r.deinit();
    try std.testing.expect(r.events[0].want == null and r.events[0].timeout_ms == null);
}

test "a recording with no v is version 1, with v 2 is version 2" {
    var tmp = try @import("testing/pty.zig").TmpDir.create();
    defer tmp.cleanup();
    var buf: [256]u8 = undefined;
    {
        const p = try writeTestFile(&buf, tmp.path, "v1.jsonl",
            \\{"t_us":0,"op":"open","path":"/dev/x"}
            \\{"t_us":1,"op":"close"}
            \\
        );
        var r = try load(std.testing.allocator, p);
        defer r.deinit();
        try std.testing.expectEqual(@as(u32, 1), r.version);
    }
    {
        const p = try writeTestFile(&buf, tmp.path, "v2.jsonl",
            \\{"t_us":0,"op":"open","path":"/dev/x","v":2}
            \\{"t_us":1,"op":"close"}
            \\
        );
        var r = try load(std.testing.allocator, p);
        defer r.deinit();
        try std.testing.expectEqual(@as(u32, 2), r.version);
    }
}

test "a version-3 recording loads, with the send's concept and a sendfail" {
    var tmp = try @import("testing/pty.zig").TmpDir.create();
    defer tmp.cleanup();
    var buf: [256]u8 = undefined;
    const p = try writeTestFile(&buf, tmp.path, "v3.jsonl",
        \\{"t_us":0,"op":"open","path":"/dev/x","latency":"1ms","v":3}
        \\{"t_us":1,"op":"concept","params":[271,115200,800,20,10,2,5000]}
        \\{"t_us":2,"op":"send","hex":"8212F11A809F","concept":271}
        \\{"t_us":3,"op":"sendfail","written":1,"reason":"cancelled"}
        \\{"t_us":4,"op":"send","hex":"8212F11A809F"}
        \\{"t_us":5,"op":"close"}
        \\
    );
    var r = try load(std.testing.allocator, p);
    defer r.deinit();
    try std.testing.expectEqual(@as(u32, 3), r.version);
    const e = r.events;
    try std.testing.expectEqual(@as(usize, 6), e.len);
    try std.testing.expectEqual(@as(?u32, 271), e[2].concept);
    try std.testing.expectEqualSlices(u8, &.{ 0x82, 0x12, 0xF1, 0x1A, 0x80, 0x9F }, e[2].bytes);
    try std.testing.expectEqual(Op.sendfail, e[3].op);
    try std.testing.expectEqual(@as(?usize, 1), e[3].written);
    try std.testing.expectEqualStrings("cancelled", e[3].reason.?);
    try std.testing.expectEqual(@as(usize, 0), e[3].bytes.len);
    // A send with no concept field (none declared, or an older recording) has none.
    try std.testing.expect(e[4].concept == null);
}

test "a field of the wrong type is BadRecording" {
    var tmp = try @import("testing/pty.zig").TmpDir.create();
    defer tmp.cleanup();
    const bad = [_][]const u8{
        "{\"t_us\":0,\"op\":\"line\",\"baud\":\"fast\",\"bits\":8,\"parity\":\"none\"}\n",
        "{\"t_us\":0,\"op\":\"dtr\",\"on\":1}\n",
        "{\"t_us\":0,\"op\":\"concept\",\"params\":[271,\"x\"]}\n",
        "{\"t_us\":0,\"op\":\"line\",\"baud\":9600,\"bits\":8,\"parity\":\"mark\"}\n",
        "{\"t_us\":0,\"op\":\"recv\",\"hex\":\"\",\"want\":-1}\n",
        "{\"t_us\":0,\"op\":\"recv\",\"hex\":\"\",\"reason\":7}\n",
        "{\"t_us\":0,\"op\":\"open\",\"v\":\"2\"}\n",
        "{\"t_us\":\"0\",\"op\":\"close\"}\n",
        "{\"t_us\":0,\"op\":\"sendfail\",\"written\":\"1\",\"reason\":\"io\"}\n",
        "{\"t_us\":0,\"op\":\"sendfail\",\"written\":1,\"reason\":5}\n",
        "{\"t_us\":0,\"op\":\"send\",\"hex\":\"82\",\"concept\":\"271\"}\n",
    };
    var buf: [256]u8 = undefined;
    for (bad) |line| {
        const p = try writeTestFile(&buf, tmp.path, "bad.jsonl", line);
        std.testing.expectError(error.BadRecording, load(std.testing.allocator, p)) catch |err| {
            std.debug.print("loaded: {s}", .{line});
            return err;
        };
    }
}

test "an op this version does not know is BadRecording" {
    var tmp = try @import("testing/pty.zig").TmpDir.create();
    defer tmp.cleanup();
    var buf: [256]u8 = undefined;
    const p = try writeTestFile(&buf, tmp.path, "future.jsonl", "{\"t_us\":0,\"op\":\"future\"}\n");
    try std.testing.expectError(error.BadRecording, load(std.testing.allocator, p));
}

test "a line cut off mid-object is BadRecording" {
    var tmp = try @import("testing/pty.zig").TmpDir.create();
    defer tmp.cleanup();
    var buf: [256]u8 = undefined;
    const p = try writeTestFile(&buf, tmp.path, "cut.jsonl", "{\"t_us\":0,\"op\":\"send\",\"hex\":\"82");
    try std.testing.expectError(error.BadRecording, load(std.testing.allocator, p));
}

test "a recv's diagnostic fields are ignored: it loads as the same recv without them" {
    var tmp = try @import("testing/pty.zig").TmpDir.create();
    defer tmp.cleanup();
    var buf: [256]u8 = undefined;
    const p = try writeTestFile(&buf, tmp.path, "diag.jsonl",
        \\{"t_us":0,"op":"open","path":"/dev/x","latency":"1ms","v":3}
        \\{"t_us":9,"op":"recv","hex":"","want":6,"timeout_ms":120,"tel_end_ms":30,"start_us":2,"reason":"timeout","reads":[],"outq_start":6,"inq_end":0,"outq_end":null}
        \\{"t_us":19,"op":"recv","hex":"82F1","want":4,"timeout_ms":120,"tel_end_ms":30,"start_us":10,"reason":"timeout","reads":[[12,1],[13,1]],"reads_dropped":0,"inq_end":null,"outq_end":0}
        \\
    );
    var r = try load(std.testing.allocator, p);
    defer r.deinit();
    try std.testing.expectEqual(@as(u32, 3), r.version);
    try std.testing.expectEqual(@as(usize, 3), r.events.len);
    const e = r.events[1];
    try std.testing.expectEqual(Op.recv, e.op);
    try std.testing.expectEqual(@as(usize, 0), e.bytes.len);
    try std.testing.expect(e.want.? == 6 and e.timeout_ms.? == 120 and e.tel_end_ms.? == 30);
    try std.testing.expectEqualStrings("timeout", e.reason.?);
    try std.testing.expectEqualSlices(u8, &.{ 0x82, 0xF1 }, r.events[2].bytes);
}
