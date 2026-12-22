//! The refusal latch the .NET engine keeps in `<state>/latch.json`, read and written as
//! reference/engine/ediabasd-net/RefusalLatch.cs reads and writes it. While the file exists every job is
//! refused. A refusal reaches it as `Refusal`, a plain struct in the shape of the binding's
//! KlineRefusal (what LatchInfo.From takes), which the link fills from a session's refusal: this
//! file names no session type and nothing of `link/`, because the installed front reaches it
//! (main, health) and may reach neither (ruling P5-R19).

const std = @import("std");
const Allocator = std.mem.Allocator;
const describe = @import("describe.zig");
const state_files = @import("state_files.zig");
const writeJsonString = state_files.writeJsonString;

pub const Info = struct { at: []const u8, ecu: ?[]const u8 = null, job: ?[]const u8 = null, what: []const u8, reason: []const u8, concept: ?[]const u8 = null, frame: []const u8, frameLength: i64 = 0 };

/// What a latch file that cannot be read or parsed stands for: a latch all the same
/// (LatchInfo.Unreadable).
pub const unreadable: Info = .{ .at = "", .what = "latch", .reason = "latch_file_unreadable", .frame = "" };

/// Null only when there is no file at path. Anything else that is not a latch is `unreadable`:
/// a damaged file, or one that cannot be reached, must not read as permission to use the cable.
/// Allocated in `arena`.
pub fn read(io: std.Io, arena: Allocator, path: []const u8) Allocator.Error!?Info {
    if (std.mem.indexOfScalar(u8, path, 0) != null) return unreadable;
    const bytes = std.Io.Dir.cwd().readFileAlloc(io, path, arena, .unlimited) catch |e| switch (e) {
        error.OutOfMemory => return error.OutOfMemory,
        // A missing file, or a missing state directory.
        error.FileNotFound => return null,
        else => return unreadable,
    };
    // File.ReadAllText reads past a UTF-8 byte order mark.
    const text = if (std.mem.startsWith(u8, bytes, "\xEF\xBB\xBF")) bytes[3..] else bytes;
    return parse(arena, text) catch |e| switch (e) {
        error.OutOfMemory => error.OutOfMemory,
        else => unreadable,
    };
}

/// Removes the file at `path`, whatever it holds; false when there was none (or no state
/// directory). Unremovable for anything else there, or a file that could not be removed.
pub fn clear(io: std.Io, path: []const u8) error{Unremovable}!bool {
    if (std.mem.indexOfScalar(u8, path, 0) != null) return error.Unremovable;
    std.Io.Dir.cwd().deleteFile(io, path) catch |e| switch (e) {
        error.FileNotFound => return false,
        else => return error.Unremovable,
    };
    return true;
}

// ---- writing: RefusalLatch.Set, MemoryLatch, LatchInfo.Failure -----------------------------

/// What the frame gate refused, in the reference's own shape: the binding's plain KlineRefusal
/// (reference/engine/EdiabasLib.Native/KlineTransport.cs:12, filled at :194-200), which LatchInfo.From
/// takes. The link fills it from a session's refusal (task 9); this file names nothing of
/// libkline's session module or of `link/`, so the installed front reaches no session type
/// through it and the structure tests (D1 here, R-nointerp on the fast-link branch) hold.
/// `what` and `reason` are enums whose tag names are the reference's words (libkline's C ABI
/// writes `@tagName` of the session's kind and of the telegram rule's refusal into the strings
/// KlineTransport reads), so no other word can be written.
pub const Refusal = struct {
    what: What,
    reason: Reason,
    /// The concept declared (or, for a refused concept, the one asked for).
    concept: ?u32,
    /// The refused frame's bytes as the link has them (libkline keeps the first 64).
    frame: []const u8,
    /// The frame's whole length; 0 for a concept, a break or a line.
    frame_length: usize,

    /// The session's RefusalInfo.what in libkline.
    pub const What = enum { send, concept, @"break", line };
    /// The telegram rule's refusal (gate/src/rule.zig Refusal), and libkline's own line_settings
    /// (kline/src/gate.zig).
    pub const Reason = enum { no_concept, unknown_concept, ds2, malformed, adapter, service, ambiguous, line_settings };
};

/// LatchInfo.From: `at` is UTC to the second; a missing refusal is a send for the reason "unknown".
/// `concept` as "X4" (four upper-case hex digits, more for a value above 0xFFFF); `frame` as
/// KlineTransport.ReadRefusal writes it: the first min(length, 64) bytes as upper-case hex pairs
/// joined by single spaces (never more than the slice holds); `frameLength` the whole length,
/// held to an Int32 as both engines read it (LatchInfo.FrameLength is an int; a longer frame
/// writes 2147483647 where C#'s unchecked (int) cast would wrap).
pub fn fromRefusal(arena: Allocator, r: ?Refusal, ecu: ?[]const u8, job: ?[]const u8, unix_seconds: i64) Allocator.Error!Info {
    const at = try utcText(arena, unix_seconds);
    const refusal = r orelse return .{ .at = at, .ecu = ecu, .job = job, .what = "send", .reason = "unknown", .frame = "" };
    const kept = @min(refusal.frame_length, refusal.frame.len, 64);
    return .{
        .at = at,
        .ecu = ecu,
        .job = job,
        .what = @tagName(refusal.what),
        .reason = @tagName(refusal.reason),
        .concept = if (refusal.concept) |c| try std.fmt.allocPrint(arena, "{X:0>4}", .{c}) else null,
        .frame = try spacedHex(arena, refusal.frame[0..kept]),
        .frameLength = std.math.cast(i32, refusal.frame_length) orelse std.math.maxInt(i32),
    };
}

/// Upper-case hex pairs joined by single spaces (string.Join(" ", b.ToString("X2"))).
fn spacedHex(arena: Allocator, bytes: []const u8) Allocator.Error![]const u8 {
    if (bytes.len == 0) return "";
    const out = try arena.alloc(u8, bytes.len * 3 - 1);
    for (bytes, 0..) |b, i| {
        const pair = std.fmt.bytesToHex([1]u8{b}, .upper);
        out[i * 3] = pair[0];
        out[i * 3 + 1] = pair[1];
        if (i + 1 < bytes.len) out[i * 3 + 2] = ' ';
    }
    return out;
}

/// DateTime's first and last second as Unix seconds (0001-01-01T00:00:00Z, 9999-12-31T23:59:59Z).
const first_second: i64 = -62135596800;
const last_second: i64 = 253402300799;

/// DateTime.ToString("yyyy-MM-dd'T'HH:mm:ss'Z'") of a UTC time given in Unix seconds, on the
/// proleptic Gregorian calendar (H. Hinnant's civil_from_days, valid before 1970 and after
/// 2100). A time outside DateTime's range writes the nearer end of it; after that clamp every
/// value below stays within a few times 10^12, so no arithmetic can overflow an i64.
fn utcText(arena: Allocator, unix_seconds: i64) Allocator.Error![]const u8 {
    const t = std.math.clamp(unix_seconds, first_second, last_second);
    const days = @divFloor(t, 86400);
    const secs = @mod(t, 86400);
    const z = days + 719468; // days since 0000-03-01
    const era = @divFloor(z, 146097);
    const doe = z - era * 146097; // [0, 146096]
    const yoe = @divFloor(doe - @divFloor(doe, 1460) + @divFloor(doe, 36524) - @divFloor(doe, 146096), 365); // [0, 399]
    const doy = doe - (365 * yoe + @divFloor(yoe, 4) - @divFloor(yoe, 100)); // [0, 365], from March 1
    const mp = @divFloor(5 * doy + 2, 153); // [0, 11], March = 0
    const day = doy - @divFloor(153 * mp + 2, 5) + 1;
    const month = if (mp < 10) mp + 3 else mp - 9;
    const year = yoe + era * 400 + @as(i64, if (month <= 2) 1 else 0);
    return std.fmt.allocPrint(arena, "{d:0>4}-{d:0>2}-{d:0>2}T{d:0>2}:{d:0>2}:{d:0>2}Z", .{
        @as(u64, @intCast(year)),                  @as(u64, @intCast(month)),                         @as(u64, @intCast(day)),
        @as(u64, @intCast(@divFloor(secs, 3600))), @as(u64, @intCast(@mod(@divFloor(secs, 60), 60))), @as(u64, @intCast(@mod(secs, 60))),
    });
}

/// RefusalLatch (a path) and MemoryLatch (no path): what the frame gate refused first. Set keeps
/// the first refusal: it never clears, shortens or replaces a latch, and never fails. Rule for
/// every doubtful case: a state that might be latched is latched. A latch file that exists and
/// cannot be read or parsed is a latch: it is left as it is and the refusal is kept in memory,
/// as it is when the write fails, so this process stays latched until it exits. Safe from the
/// job's worker thread and the request thread at once (one mutex, as RefusalLatch's lock).
/// Not to be copied once in use.
pub const Latch = struct {
    io: std.Io,
    gpa: Allocator,
    /// Borrowed: must outlive the Latch.
    path: ?[]const u8,
    log: ?*std.Io.Writer,
    mutex: std.Io.Mutex = .init,
    /// The steps that put the written temp file in place; tests replace them.
    steps: *const state_files.Steps = &state_files.system_steps,
    /// RefusalLatch._unwritten (MemoryLatch._info with no path): the refusal this process could
    /// not write, or met while the file could not be read. Once set it never changes. Its text
    /// is in `kept_heap` when that is set, else in `kept_buf`; `kept` holds offsets, not slices,
    /// so a Latch may be returned from init by value.
    kept: ?Kept = null,
    kept_heap: ?[]u8 = null,
    kept_buf: [kept_buf_len]u8 = undefined,

    /// Room for a refusal's text with no allocation: what libkline's refusal gives (`at`,
    /// `what`, `reason`, `concept` and a 64-byte frame as spaced hex) is under 300 bytes, so
    /// names of up to some 1,800 bytes each fit too.
    const kept_buf_len = 4096;
    /// folderWritable's trial size: twice the 4 KiB stack buffer set renders a latch into, so
    /// more than any latch whose names fit that buffer (a real refusal's text is under 300
    /// bytes). The MCP server's noPersistentLatchRefusal writes the same size (LATCH_PROBE_BYTES).
    pub const probe_len = 2 * kept_buf_len;
    const probe_text: [probe_len]u8 = @splat(' ');
    const field_count = 7; // at, ecu, job, what, reason, concept, frame

    const Kept = struct {
        ends: [field_count]usize,
        /// ecu, job, concept: given or null.
        given: [3]bool,
        frame_length: i64,
    };

    /// path null: a latch kept in memory (MemoryLatch), for a config with no state directory.
    pub fn init(io: std.Io, gpa: Allocator, path: ?[]const u8, log: ?*std.Io.Writer) Latch {
        return .{ .io = io, .gpa = gpa, .path = path, .log = log };
    }

    pub fn deinit(self: *Latch) void {
        if (self.kept_heap) |h| self.gpa.free(h);
        self.* = undefined;
    }

    /// RefusalLatch.Current: the file, read now; else the refusal this process could not write.
    /// The file's latch is allocated in `arena`; the kept refusal is the Latch's own, valid until
    /// deinit. OutOfMemory only when the file could not be read for want of memory and no
    /// refusal is kept: the caller must then answer as latched.
    pub fn current(self: *Latch, arena: Allocator) Allocator.Error!?Info {
        self.mutex.lockUncancelable(self.io);
        defer self.mutex.unlock(self.io);
        if (self.path) |p| {
            const file = read(self.io, arena, p) catch |e| return self.keptInfo() orelse return e;
            if (file) |f| return f;
        }
        return self.keptInfo();
    }

    /// RefusalLatch.Set: keeps the first refusal; never fails; safe from the worker and the request thread.
    /// The file is written as RefusalLatch.Write writes it (state_files.Temp: 0700 directories,
    /// a 0600 temp file beside it, then moved into place), with one difference, safer: the temp is
    /// first linked to the path, which never replaces what is there, where the reference renames
    /// over it (File.Move(temp, path, overwrite: true)). When the link fails, for any reason,
    /// the path is read again: a whole latch there now is the first refusal and stands; a file
    /// that cannot be read is left and the refusal kept in memory; nothing there (a file system
    /// without hard links, a dangling symbolic link at the path, a latch cleared meanwhile) and
    /// the temp is renamed over the path, as the reference does. A rename that fails keeps the
    /// refusal in memory too. No step can panic: state_files makes the system calls itself.
    ///
    /// Then the file is synced, and its folder, so a power cut after that does not lose the latch.
    /// In that order: a sync takes as long as the disk does, and a kill meanwhile must find the
    /// latch in place. A power cut meanwhile may leave the name with no text or part of it, which
    /// reads as a latch (`unreadable`). A sync that fails is said on `log` and the latch stands.
    pub fn set(self: *Latch, info: Info) void {
        if (self.place(info)) self.syncPlaced();
    }

    /// `set` with no sync: for a process about to exit, which must not wait for a disk that hangs.
    pub fn setAtExit(self: *Latch, info: Info) void {
        _ = self.place(info);
    }

    /// The latch's file, just put in place, and its folder synced. With the mutex free: a stuck
    /// exit takes it, and a disk may hang here.
    fn syncPlaced(self: *Latch) void {
        const path = self.path orelse return;
        const file = state_files.syncAt(self.steps.sync, path, .file);
        const folder = state_files.syncAt(self.steps.sync, path, .folder);
        // The mutex also guards the log's buffer.
        self.mutex.lockUncancelable(self.io);
        defer self.mutex.unlock(self.io);
        for ([_]state_files.E{ file, folder }) |e| if (e != .SUCCESS) {
            const failed: state_files.Failure = .{ .step = .fsync, .errno = e };
            self.warn("ediabasd: warning: {s} could not be synced to the disk ({f}): a power cut may lose it\n", .{ path, failed });
        };
    }

    /// set's write; whether this call put the file in place.
    fn place(self: *Latch, info: Info) bool {
        self.mutex.lockUncancelable(self.io);
        defer self.mutex.unlock(self.io);
        if (self.kept != null) return false;
        const path = self.path orelse {
            self.keep(info);
            return false;
        };

        var scratch = std.heap.ArenaAllocator.init(self.gpa);
        defer scratch.deinit();
        switch (self.probe(scratch.allocator(), path)) {
            .latch => return false,
            .unreadable => {
                self.keepUnread(info, path);
                return false;
            },
            .absent => {},
        }

        // The text: in a buffer on the stack, or for very long names in scratch memory.
        var small: [4096]u8 = undefined;
        var fixed: std.Io.Writer = .fixed(&small);
        var big: std.Io.Writer.Allocating = .init(scratch.allocator());
        const text: []const u8 = if (writeLatch(&fixed, info)) |_| fixed.buffered() else |_| blk: {
            writeLatch(&big.writer, info) catch {
                self.keepUnwritten(info, path, null, .{ .step = .write, .errno = .NOMEM });
                return false;
            };
            break :blk big.written();
        };

        var temp: state_files.Temp = .{ .log = self.log };
        if (self.tempBeside(&temp, path, text)) |f| {
            self.keepUnwritten(info, path, null, f);
            return false;
        }
        defer temp.remove();
        const linked = self.steps.hard_link(temp.tempZ(), temp.pathZ());
        if (linked == .SUCCESS) return true;

        _ = scratch.reset(.retain_capacity);
        switch (self.probe(scratch.allocator(), path)) {
            .latch => return false,
            .unreadable => {
                self.keepUnread(info, path);
                return false;
            },
            .absent => {},
        }
        const renamed = self.steps.rename(temp.tempZ(), temp.pathZ());
        if (renamed == .SUCCESS) return true;
        self.keepUnwritten(info, path, if (linked == .EXIST) null else .{ .step = .hard_link, .errno = linked }, .{ .step = .rename, .errno = renamed });
        return false;
    }

    /// Whether a refusal could be written now: false with no path (a latch kept in memory only),
    /// else whether the temp file a write starts with can be made beside the path (the state
    /// folder made 0700 if missing, as a write makes it) and hold `probe_len` bytes, more than
    /// any latch file, so a full disk or quota that still lets an empty file be made is caught;
    /// the file is removed at once. Any failure is false. Reads and writes no latch.
    pub fn folderWritable(self: *Latch) bool {
        const path = self.path orelse return false;
        var temp: state_files.Temp = .{ .log = self.log };
        if (self.tempBeside(&temp, path, &probe_text)) |_| return false;
        temp.remove();
        return true;
    }

    /// The first step of a write (set's, and folderWritable's trial): the state folder's missing
    /// directories (0700), then a new 0600 temp file beside `path` holding `text`. Null when it
    /// is made; the caller removes it (`temp.remove`).
    fn tempBeside(self: *Latch, temp: *state_files.Temp, path: []const u8, text: []const u8) ?state_files.Failure {
        return temp.create(self.io, path, "latch", text);
    }

    const Probe = enum { absent, latch, unreadable };

    /// What is at the path now. Out of memory reading it counts as unreadable: it might be a
    /// latch, so it is not written over.
    fn probe(self: *Latch, arena: Allocator, path: []const u8) Probe {
        const file = read(self.io, arena, path) catch return .unreadable;
        const f = file orelse return .absent;
        return if (isUnreadable(f)) .unreadable else .latch;
    }

    /// The file cannot be read: it is neither overwritten nor taken as the first refusal.
    fn keepUnread(self: *Latch, info: Info, path: []const u8) void {
        self.keep(info);
        self.warn("ediabasd: warning: cannot read the refusal latch {s}; the refusal is kept in memory and this process stays latched until it exits\n", .{path});
    }

    /// Never thrown on: set runs on the job's worker thread and before the cable is closed.
    fn keepUnwritten(self: *Latch, info: Info, path: []const u8, link: ?state_files.Failure, failed: state_files.Failure) void {
        self.keep(info);
        if (link) |l| {
            self.warn("ediabasd: warning: cannot write the refusal latch {s} ({f}; {f}); this process stays latched until it exits\n", .{ path, l, failed });
        } else {
            self.warn("ediabasd: warning: cannot write the refusal latch {s} ({f}); this process stays latched until it exits\n", .{ path, failed });
        }
    }

    /// Keeps `info`'s text: in kept_buf when it fits, else on the heap, else (out of memory)
    /// each field cut to an equal share of kept_buf at a UTF-8 boundary, so the process is
    /// latched whatever the allocator does.
    fn keep(self: *Latch, info: Info) void {
        const fields = [field_count][]const u8{ info.at, info.ecu orelse "", info.job orelse "", info.what, info.reason, info.concept orelse "", info.frame };
        var total: usize = 0;
        for (fields) |f| total +|= f.len;
        var cut: [field_count][]const u8 = fields;
        const dest: []u8 = if (total <= kept_buf_len) &self.kept_buf else if (self.gpa.alloc(u8, total)) |h| blk: {
            self.kept_heap = h;
            break :blk h;
        } else |_| blk: {
            for (&cut) |*f| f.* = utf8Prefix(f.*, kept_buf_len / field_count);
            break :blk &self.kept_buf;
        };
        var k: Kept = .{ .ends = undefined, .given = .{ info.ecu != null, info.job != null, info.concept != null }, .frame_length = info.frameLength };
        var at: usize = 0;
        for (cut, 0..) |f, i| {
            @memcpy(dest[at..][0..f.len], f);
            at += f.len;
            k.ends[i] = at;
        }
        self.kept = k;
    }

    fn keptInfo(self: *const Latch) ?Info {
        const k = self.kept orelse return null;
        const bytes: []const u8 = self.kept_heap orelse &self.kept_buf;
        var f: [field_count][]const u8 = undefined;
        var start: usize = 0;
        for (k.ends, 0..) |end, i| {
            f[i] = bytes[start..end];
            start = end;
        }
        return .{
            .at = f[0],
            .ecu = if (k.given[0]) f[1] else null,
            .job = if (k.given[1]) f[2] else null,
            .what = f[3],
            .reason = f[4],
            .concept = if (k.given[2]) f[5] else null,
            .frame = f[6],
            .frameLength = k.frame_length,
        };
    }

    /// One line on the log (stderr in the engine); a log that fails is ignored.
    fn warn(self: *Latch, comptime fmt: []const u8, args: anytype) void {
        const w = self.log orelse return;
        w.print(fmt, args) catch return;
        w.flush() catch {};
    }
};

/// LatchInfo.Unreadable, compared by value: a file holding exactly its fields is taken for an
/// unreadable one, which keeps this process latched too.
pub fn isUnreadable(info: Info) bool {
    const u = unreadable;
    return std.mem.eql(u8, info.at, u.at) and info.ecu == null and info.job == null and
        std.mem.eql(u8, info.what, u.what) and std.mem.eql(u8, info.reason, u.reason) and
        info.concept == null and std.mem.eql(u8, info.frame, u.frame) and info.frameLength == u.frameLength;
}

/// The longest start of `s` of at most `max` bytes that does not end inside a UTF-8 sequence.
fn utf8Prefix(s: []const u8, max: usize) []const u8 {
    if (s.len <= max) return s;
    var n = max;
    while (n > 0 and (s[n] & 0xC0) == 0x80) n -= 1;
    return s[0..n];
}

/// The latch as JsonSerializer writes a LatchInfo with ApiJson.Options and WriteIndented:
/// camelCase in the record's order, two spaces, `"key": value`, null written, "\n" between
/// lines (Environment.NewLine off Windows), no newline at the end; strings as its default
/// encoder escapes them (`writeJsonString`).
fn writeLatch(w: *std.Io.Writer, info: Info) std.Io.Writer.Error!void {
    try w.writeAll("{\n  \"at\": ");
    try writeJsonString(w, info.at);
    try w.writeAll(",\n  \"ecu\": ");
    try writeOptional(w, info.ecu);
    try w.writeAll(",\n  \"job\": ");
    try writeOptional(w, info.job);
    try w.writeAll(",\n  \"what\": ");
    try writeJsonString(w, info.what);
    try w.writeAll(",\n  \"reason\": ");
    try writeJsonString(w, info.reason);
    try w.writeAll(",\n  \"concept\": ");
    try writeOptional(w, info.concept);
    try w.writeAll(",\n  \"frame\": ");
    try writeJsonString(w, info.frame);
    try w.print(",\n  \"frameLength\": {d}\n}}", .{info.frameLength});
}

fn writeOptional(w: *std.Io.Writer, s: ?[]const u8) std.Io.Writer.Error!void {
    if (s) |v| try writeJsonString(w, v) else try w.writeAll("null");
}

/// LatchInfo.Failure: the frame_refused answer every job gets while latched. A latch the Mac
/// server wrote (`what` "mac" or "mac_check", README D72) is worded as the Mac's, and a send
/// libkline could not record (`not_recorded`, README D73) as the cable layer's.
pub fn failure(arena: Allocator, info: Info) Allocator.Error!describe.Failure {
    const at = if (info.at.len > 0) try std.fmt.allocPrint(arena, " at {s}", .{info.at}) else "";
    var during: std.ArrayList(u8) = .empty;
    for ([_]?[]const u8{ info.ecu, info.job }) |name| {
        const n = name orelse continue;
        if (n.len == 0) continue;
        try during.appendSlice(arena, if (during.items.len == 0) " during " else " ");
        try during.appendSlice(arena, n);
    }
    const cause = if (std.mem.eql(u8, info.what, "mac"))
        try std.fmt.allocPrint(arena, "the Mac server latched it ({s})", .{info.reason})
    else if (std.mem.eql(u8, info.what, "mac_check"))
        try std.fmt.allocPrint(arena, "the Mac's own telegram check refused a frame the engine sent ({s})", .{info.reason})
    else if (std.mem.eql(u8, info.what, "send") and std.mem.eql(u8, info.reason, "not_recorded"))
        // README D73: libkline could not log or record the send, so it refused it; the gate
        // refused nothing.
        "the cable layer could not record a send, so it refused it (not_recorded)"
    else
        try std.fmt.allocPrint(arena, "the frame gate refused a {s} ({s})", .{ info.what, info.reason });
    const message = try std.fmt.allocPrint(arena, "The bridge stopped using the cable{s}: {s}{s}. Every job is refused until the owner runs \"ediabasd unlatch\" in a terminal.", .{ at, cause, during.items });
    // FrameRefusalDetails(What, Reason, Concept, Frame, Latched: true).
    var details: std.json.ObjectMap = .empty;
    try details.ensureTotalCapacity(arena, 5);
    details.putAssumeCapacity("what", .{ .string = info.what });
    details.putAssumeCapacity("reason", .{ .string = info.reason });
    details.putAssumeCapacity("concept", if (info.concept) |c| .{ .string = c } else .null);
    details.putAssumeCapacity("frame", .{ .string = info.frame });
    details.putAssumeCapacity("latched", .{ .bool = true });
    return .{ .code = "frame_refused", .message = message, .details = .{ .object = details } };
}

const Scanner = std.json.Scanner;
const ParseError = Scanner.NextError || Scanner.AllocError || Scanner.SkipError || Scanner.PeekError || error{NotALatch};

/// The latch in `text`, as JsonSerializer reads a LatchInfo with ApiJson.Options: camelCase keys
/// (exact case), unknown keys skipped; `at`, `what`, `reason` and `frame` strings; `ecu`, `job`
/// and `concept` strings or null; `frameLength` an Int32. A key given twice fails (closed).
fn parse(arena: Allocator, text: []const u8) ParseError!Info {
    var scanner = Scanner.initCompleteInput(arena, text);
    defer scanner.deinit();
    const max = text.len; // no value is longer than the text it is read from

    var at: ?[]const u8 = null;
    var ecu: ?[]const u8 = null;
    var job: ?[]const u8 = null;
    var what: ?[]const u8 = null;
    var reason: ?[]const u8 = null;
    var concept: ?[]const u8 = null;
    var frame: ?[]const u8 = null;
    var frame_length: i64 = 0;
    var seen: std.StringHashMapUnmanaged(void) = .empty;

    if (try scanner.next() != .object_begin) return error.NotALatch;
    while (true) {
        const name = switch (try scanner.nextAllocMax(arena, .alloc_always, max)) {
            .allocated_string => |s| s,
            .object_end => break,
            else => return error.NotALatch,
        };
        if ((try seen.getOrPut(arena, name)).found_existing) return error.NotALatch;

        if (std.mem.eql(u8, name, "at")) {
            at = try optionalString(arena, &scanner, max);
        } else if (std.mem.eql(u8, name, "ecu")) {
            ecu = try optionalString(arena, &scanner, max);
        } else if (std.mem.eql(u8, name, "job")) {
            job = try optionalString(arena, &scanner, max);
        } else if (std.mem.eql(u8, name, "what")) {
            what = try optionalString(arena, &scanner, max);
        } else if (std.mem.eql(u8, name, "reason")) {
            reason = try optionalString(arena, &scanner, max);
        } else if (std.mem.eql(u8, name, "concept")) {
            concept = try optionalString(arena, &scanner, max);
        } else if (std.mem.eql(u8, name, "frame")) {
            frame = try optionalString(arena, &scanner, max);
        } else if (std.mem.eql(u8, name, "frameLength")) {
            // As Utf8JsonReader.GetInt32: a plain integer that fits; null is not an int.
            if (try scanner.peekNextTokenType() != .number) return error.NotALatch;
            const digits = (try scanner.nextAllocMax(arena, .alloc_always, max)).allocated_number;
            frame_length = std.fmt.parseInt(i32, digits, 10) catch return error.NotALatch;
        } else {
            try scanner.skipValue();
        }
    }
    if (try scanner.next() != .end_of_document) return error.NotALatch;

    return .{
        .at = at orelse return error.NotALatch,
        .ecu = ecu,
        .job = job,
        .what = what orelse return error.NotALatch,
        .reason = reason orelse return error.NotALatch,
        .concept = concept,
        .frame = frame orelse return error.NotALatch,
        .frameLength = frame_length,
    };
}

/// A string token's text, null for JSON null; any other value is not a latch (std.json would
/// take an array of byte values for a string, which the reference refuses).
fn optionalString(arena: Allocator, scanner: *Scanner, max: usize) ParseError!?[]const u8 {
    switch (try scanner.peekNextTokenType()) {
        .null => {
            _ = try scanner.next();
            return null;
        },
        .string => return (try scanner.nextAllocMax(arena, .alloc_always, max)).allocated_string,
        else => return error.NotALatch,
    }
}

// ---- tests ---------------------------------------------------------------------------------

const testing = std.testing;

const State = state_files.test_support.State;
const Golden = state_files.test_support.Golden;
const skipPrivileged = state_files.test_support.skipPrivileged;

/// latch.json as RefusalLatch.Set writes RefusalLatchTests.Info() (policy/cases/golden/state-files.json).
fn referenceLatch(arena: Allocator) ![]const u8 {
    return (try Golden.load(arena)).latchText("RefusalLatchTests.Info()");
}

fn expectUnreadable(got: ?Info) !void {
    try testing.expect(got != null);
    try testing.expectEqualDeep(unreadable, got.?);
}

test "no file, or no state directory, is no latch" {
    const s = try State.init();
    defer s.deinit();
    try testing.expectEqual(null, try read(testing.io, s.a(), try s.path("latch.json")));
    try testing.expectEqual(null, try read(testing.io, s.a(), try s.path("state/latch.json")));
}

test "a latch the .NET engine wrote is read field by field" {
    const s = try State.init();
    defer s.deinit();
    const dotnet_latch = try referenceLatch(s.a());
    const p = try s.write("latch.json", dotnet_latch);
    try testing.expectEqualDeep(Info{
        .at = "2026-11-30T21:05:09Z",
        .ecu = "NVE_65",
        .job = "FS_LESEN",
        .what = "send",
        .reason = "service",
        .concept = "010F",
        .frame = "83 12 F1 14 FF FF 98",
        .frameLength = 7,
    }, (try read(testing.io, s.a(), p)).?);

    // A concept refusal from LatchInfo.From: null concept, empty frame; unknown keys ignored,
    // null or absent optional fields, a byte order mark read past.
    _ = try s.write("latch.json", "\xEF\xBB\xBF{\"at\": \"2026-11-30T21:05:09Z\", \"ecu\": null, \"what\": \"concept\", \"reason\": \"ds2\", \"concept\": null, \"frame\": \"\", \"later\": [1, {\"x\": null}]}");
    try testing.expectEqualDeep(Info{ .at = "2026-11-30T21:05:09Z", .what = "concept", .reason = "ds2", .frame = "" }, (try read(testing.io, s.a(), p)).?);
}

test "anything at the path that is not a latch is an unreadable latch" {
    const s = try State.init();
    defer s.deinit();
    const p = try s.path("latch.json");
    for ([_][]const u8{
        "",
        "not json",
        "{",
        "[]",
        "null",
        "\"latch\"",
        "{}",
        "{\"at\":\"x\"}",
        // Each required field missing, or null.
        "{\"what\": \"send\", \"reason\": \"r\", \"frame\": \"\"}",
        "{\"at\": \"x\", \"reason\": \"r\", \"frame\": \"\"}",
        "{\"at\": \"x\", \"what\": \"send\", \"frame\": \"\"}",
        "{\"at\": \"x\", \"what\": \"send\", \"reason\": \"r\"}",
        "{\"at\": null, \"what\": \"send\", \"reason\": \"r\", \"frame\": \"\"}",
        // A value of the wrong type, including std.json's array-of-bytes string.
        "{\"at\": [65], \"what\": \"send\", \"reason\": \"r\", \"frame\": \"\"}",
        "{\"at\": \"x\", \"what\": \"send\", \"reason\": \"r\", \"frame\": [65, 66]}",
        "{\"at\": \"x\", \"ecu\": [65], \"what\": \"send\", \"reason\": \"r\", \"frame\": \"\"}",
        "{\"at\": \"x\", \"job\": 1, \"what\": \"send\", \"reason\": \"r\", \"frame\": \"\"}",
        "{\"at\": \"x\", \"concept\": {}, \"what\": \"send\", \"reason\": \"r\", \"frame\": \"\"}",
        "{\"at\": \"x\", \"what\": \"send\", \"reason\": \"r\", \"frame\": \"\", \"frameLength\": \"7\"}",
        "{\"at\": \"x\", \"what\": \"send\", \"reason\": \"r\", \"frame\": \"\", \"frameLength\": 7.5}",
        "{\"at\": \"x\", \"what\": \"send\", \"reason\": \"r\", \"frame\": \"\", \"frameLength\": 2147483648}",
        "{\"at\": \"x\", \"what\": \"send\", \"reason\": \"r\", \"frame\": \"\", \"frameLength\": null}",
        // A key given twice: fail closed.
        "{\"at\": \"x\", \"what\": \"send\", \"reason\": \"r\", \"frame\": \"\", \"what\": \"break\"}",
        // Trailing text, a comment, a trailing comma.
        "{\"at\": \"x\", \"what\": \"send\", \"reason\": \"r\", \"frame\": \"\"} {}",
        "{\"at\": \"x\", \"what\": \"send\", \"reason\": \"r\", \"frame\": \"\"} // c",
        "{\"at\": \"x\", \"what\": \"send\", \"reason\": \"r\", \"frame\": \"\",}",
    }) |text| {
        _ = try s.write("latch.json", text);
        expectUnreadable(try read(testing.io, s.a(), p)) catch |e| {
            std.debug.print("text: {s}\n", .{text});
            return e;
        };
        // Clear removes each of these files.
        try testing.expect(try clear(testing.io, p));
        try testing.expectEqual(null, try read(testing.io, s.a(), p));
    }
}

test "a file that cannot be read is an unreadable latch" {
    const s = try State.init();
    defer s.deinit();
    const dotnet_latch = try referenceLatch(s.a());
    const p = try s.write("latch.json", dotnet_latch);
    const file = try s.tmp.dir.openFile(testing.io, "latch.json", .{});
    try file.setPermissions(testing.io, .fromMode(0));
    file.close(testing.io);
    try expectUnreadable(try read(testing.io, s.a(), p));
    try testing.expect(try clear(testing.io, p));
    try testing.expectEqual(null, try read(testing.io, s.a(), p));
}

test "a directory at the path, or a file where the state directory should be, is an unreadable latch" {
    const s = try State.init();
    defer s.deinit();
    try s.tmp.dir.createDir(testing.io, "latch.json", .default_dir);
    const p = try s.path("latch.json");
    try expectUnreadable(try read(testing.io, s.a(), p));
    try testing.expectError(error.Unremovable, clear(testing.io, p));

    const under_file = try std.fs.path.join(s.a(), &.{ try s.write("state", ""), "latch.json" });
    try expectUnreadable(try read(testing.io, s.a(), under_file));
    try testing.expectError(error.Unremovable, clear(testing.io, under_file));
}

test "clear removes a latch and says whether there was one" {
    const s = try State.init();
    defer s.deinit();
    const dotnet_latch = try referenceLatch(s.a());
    const p = try s.write("latch.json", dotnet_latch);
    try testing.expect(try clear(testing.io, p));
    try testing.expectEqual(null, try read(testing.io, s.a(), p));
    try testing.expect(!try clear(testing.io, p));
    try testing.expect(!try clear(testing.io, try s.path("state/latch.json")));
}

// ---- tests: writing ------------------------------------------------------------------------

/// RefusalLatchTests.Info(job).
/// The case of policy/cases/golden/job-cases.json named `name`.
fn jobCase(a: Allocator, name: []const u8) ?std.json.Value {
    const root = std.json.parseFromSliceLeaky(std.json.Value, a, @embedFile("job_cases"), .{}) catch return null;
    for (root.object.get("cases").?.array.items) |c| {
        if (std.mem.eql(u8, c.object.get("name").?.string, name)) return c;
    }
    std.debug.print("no job case named {s}\n", .{name});
    return null;
}

/// A latch object of job-cases.json as an Info (`at` as given, or "" where the file leaves it out).
fn latchOf(a: Allocator, v: std.json.Value, with_at: bool) !Info {
    _ = a;
    const o = v.object;
    const opt = struct {
        fn get(m: std.json.ObjectMap, k: []const u8) ?[]const u8 {
            const x = m.get(k) orelse return null;
            return if (x == .string) x.string else null;
        }
    }.get;
    return .{
        .at = if (with_at) opt(o, "at").? else "",
        .ecu = opt(o, "ecu"),
        .job = opt(o, "job"),
        .what = opt(o, "what").?,
        .reason = opt(o, "reason").?,
        .concept = opt(o, "concept"),
        .frame = opt(o, "frame").?,
        .frameLength = o.get("frameLength").?.integer,
    };
}

/// The latch a job case expects (`expect.latch`) or is given.
fn jobCaseLatch(a: Allocator, name: []const u8, part: []const u8) !Info {
    const c = jobCase(a, name) orelse return error.TestUnexpectedResult;
    return latchOf(a, c.object.get(part).?.object.get("latch").?, false);
}

fn testInfo(job: []const u8) Info {
    return .{ .at = "2026-11-30T21:05:09Z", .ecu = "NVE_65", .job = job, .what = "send", .reason = "service", .concept = "010F", .frame = "83 12 F1 14 FF FF 98", .frameLength = 7 };
}

test "set writes the file the reference writes: indented, camelCase, null ecu and job kept, mode 0600 in a 0700 directory" {
    const s = try State.init();
    defer s.deinit();
    const dotnet_latch = try referenceLatch(s.a());
    const io = testing.io;

    // RefusalLatchTests.Info(), into a state directory set creates.
    {
        var l: Latch = .init(io, testing.allocator, try s.path("state/latch.json"), null);
        defer l.deinit();
        l.set(testInfo("FS_LESEN"));
        try testing.expectEqualStrings(dotnet_latch, try s.tmp.dir.readFileAlloc(io, "state/latch.json", s.a(), .unlimited));
        try testing.expectEqualDeep(testInfo("FS_LESEN"), (try read(io, s.a(), try s.path("state/latch.json"))).?);
        try testing.expectEqual(0o600, try s.mode("state/latch.json"));
        try testing.expectEqual(0o700, try s.mode("state"));
        // Only the latch is left: the temp file was renamed.
        try testing.expectEqualStrings("latch.json", try s.listing("state"));
    }

    // Every case of policy/cases/golden/state-files.json, written by RefusalLatch.Set itself: null ecu,
    // job and concept, frames of 0, 64 and 65 bytes, names holding every kind of character the
    // default encoder escapes. Each is written byte for byte as the reference wrote it, and read
    // back as given. A leftover temp file of a writer that crashed is neither in the way nor read.
    const golden = try Golden.load(s.a());
    // The C# test writes nine cases (StateFilesTests); one removed from the file fails here.
    try testing.expectEqual(9, golden.latch.len);
    for (golden.latch, 0..) |c, i| {
        const dir = try std.fmt.allocPrint(s.a(), "case{d}", .{i});
        try s.tmp.dir.createDirPath(io, dir);
        try s.tmp.dir.writeFile(io, .{ .sub_path = try std.fmt.allocPrint(s.a(), "{s}/.latch-0123456789abcdef0123456789abcdef.tmp", .{dir}), .data = "{" });
        const rel = try std.fmt.allocPrint(s.a(), "{s}/latch.json", .{dir});
        var l: Latch = .init(io, testing.allocator, try s.path(rel), null);
        defer l.deinit();
        const g = c.given;
        const info: Info = .{ .at = g.at, .ecu = g.ecu, .job = g.job, .what = g.what, .reason = g.reason, .concept = g.concept, .frame = g.frame, .frameLength = g.frameLength };
        l.set(info);
        testing.expectEqualStrings(c.text, try s.readText(rel)) catch |e| {
            std.debug.print("case: {s}\n", .{c.name});
            return e;
        };
        if (isUnreadable(info)) {
            // LatchInfo.Unreadable written as a latch reads back as one: still latched.
            try expectUnreadable(try read(io, s.a(), try s.path(rel)));
        } else {
            try testing.expectEqualDeep(info, (try read(io, s.a(), try s.path(rel))).?);
        }
        try testing.expectEqualStrings(".latch-0123456789abcdef0123456789abcdef.tmp latch.json", try s.listing(dir));
    }
}

test "set keeps the first refusal: a second set changes nothing" {
    const s = try State.init();
    defer s.deinit();
    const dotnet_latch = try referenceLatch(s.a());
    const io = testing.io;
    const p = try s.path("state/latch.json");

    var l: Latch = .init(io, testing.allocator, p, null);
    defer l.deinit();
    l.set(testInfo("FS_LESEN"));
    l.set(testInfo("ENDE"));
    try testing.expectEqualStrings("FS_LESEN", (try l.current(s.a())).?.job.?);
    try testing.expectEqualStrings(dotnet_latch, try s.tmp.dir.readFileAlloc(io, "state/latch.json", s.a(), .unlimited));

    // Another process's latch on the same file keeps it too.
    var other: Latch = .init(io, testing.allocator, p, null);
    defer other.deinit();
    other.set(testInfo("IDENT"));
    try testing.expectEqualStrings("FS_LESEN", (try other.current(s.a())).?.job.?);
    try testing.expectEqualStrings(dotnet_latch, try s.tmp.dir.readFileAlloc(io, "state/latch.json", s.a(), .unlimited));

    // MemoryLatch: the same rule, in memory.
    var mem: Latch = .init(io, testing.allocator, null, null);
    defer mem.deinit();
    try testing.expectEqual(null, try mem.current(s.a()));
    mem.set(testInfo("FS_LESEN"));
    mem.set(testInfo("ENDE"));
    try testing.expectEqualDeep(testInfo("FS_LESEN"), (try mem.current(s.a())).?);
}

test "set: a file that cannot be read is neither overwritten nor taken as the first refusal; the process stays latched" {
    // Review Focus 2.
    const s = try State.init();
    defer s.deinit();
    const dotnet_latch = try referenceLatch(s.a());
    const io = testing.io;
    var log: std.Io.Writer.Allocating = .init(testing.allocator);
    defer log.deinit();

    // A file that cannot be parsed (RefusalLatchTests.ASetOverAnUnreadableFile_LeavesTheFile_AndKeepsTheRefusal).
    {
        const p = try s.write("latch.json", "{");
        var l: Latch = .init(io, testing.allocator, p, &log.writer);
        defer l.deinit();
        l.set(testInfo("FS_LESEN"));
        try testing.expectEqualStrings("{", try s.tmp.dir.readFileAlloc(io, "latch.json", s.a(), .unlimited));
        try expectUnreadable(try l.current(s.a()));
        try testing.expectEqualStrings(try std.fmt.allocPrint(s.a(), "ediabasd: warning: cannot read the refusal latch {s}; the refusal is kept in memory and this process stays latched until it exits\n", .{p}), log.written());
        // Removed by the owner: this process is still latched, with the refusal it met.
        try s.tmp.dir.deleteFile(io, "latch.json");
        try testing.expectEqualDeep(testInfo("FS_LESEN"), (try l.current(s.a())).?);
        l.set(testInfo("ENDE"));
        try testing.expectEqualDeep(testInfo("FS_LESEN"), (try l.current(s.a())).?);
        // Nothing was written in its place.
        try testing.expectEqual(null, try read(io, s.a(), p));
    }

    // A directory at the path.
    {
        try s.tmp.dir.createDirPath(io, "dir/latch.json");
        var l: Latch = .init(io, testing.allocator, try s.path("dir/latch.json"), null);
        defer l.deinit();
        l.set(testInfo("FS_LESEN"));
        try expectUnreadable(try l.current(s.a()));
        try testing.expectEqualStrings("", try s.listing("dir/latch.json"));
        try s.tmp.dir.deleteDir(io, "dir/latch.json");
        try testing.expectEqualDeep(testInfo("FS_LESEN"), (try l.current(s.a())).?);
    }

    if (try s.privileged()) return skipPrivileged("the two cases of a file or folder of mode 0");

    // A latch the .NET engine wrote, of mode 0: unreadable, and still not overwritten.
    {
        try s.tmp.dir.createDirPath(io, "noread");
        _ = try s.write("noread/latch.json", dotnet_latch);
        try s.chmod("noread/latch.json", 0);
        var l: Latch = .init(io, testing.allocator, try s.path("noread/latch.json"), null);
        defer l.deinit();
        l.set(testInfo("ENDE"));
        try expectUnreadable(try l.current(s.a()));
        try s.chmod("noread/latch.json", 0o600);
        try testing.expectEqualStrings(dotnet_latch, try s.tmp.dir.readFileAlloc(io, "noread/latch.json", s.a(), .unlimited));
        try testing.expectEqualDeep(testInfo("FS_LESEN"), (try l.current(s.a())).?);
        try s.tmp.dir.deleteFile(io, "noread/latch.json");
        try testing.expectEqualDeep(testInfo("ENDE"), (try l.current(s.a())).?);
    }

    // A state directory that cannot be reached (RefusalLatchTests.ARefusalMetWhileTheDirectoryCannotBeReached_IsKept).
    {
        try s.tmp.dir.createDirPath(io, "unreachable");
        var l: Latch = .init(io, testing.allocator, try s.path("unreachable/latch.json"), null);
        defer l.deinit();
        try s.chmod("unreachable", 0);
        l.set(testInfo("FS_LESEN"));
        try s.chmod("unreachable", 0o700);
        try testing.expectEqualStrings("", try s.listing("unreachable"));
        try testing.expectEqualDeep(testInfo("FS_LESEN"), (try l.current(s.a())).?);
        l.set(testInfo("ENDE"));
        try testing.expectEqualDeep(testInfo("FS_LESEN"), (try l.current(s.a())).?);
    }
}

test "set: a directory that cannot be written keeps the refusal in memory and says so once" {
    const s = try State.init();
    defer s.deinit();
    const io = testing.io;

    // A regular file where the state directory should be (RefusalLatchTests.AFailedWrite_KeepsThisProcessLatched_AndThrowsNothing).
    {
        var log: std.Io.Writer.Allocating = .init(testing.allocator);
        defer log.deinit();
        _ = try s.write("state", "");
        var l: Latch = .init(io, testing.allocator, try s.path("state/latch.json"), &log.writer);
        defer l.deinit();
        l.set(testInfo("FS_LESEN"));
        // read takes the path under a file for an unreadable latch (where .NET reads no file and
        // its write then fails): latched either way, and the refusal is kept.
        try expectUnreadable(try l.current(s.a()));
        l.set(testInfo("ENDE"));
        try testing.expectEqual(1, std.mem.count(u8, log.written(), "\n"));
        try testing.expect(std.mem.startsWith(u8, log.written(), "ediabasd: warning: cannot "));
        try testing.expect(std.mem.endsWith(u8, log.written(), "this process stays latched until it exits\n"));
        try s.tmp.dir.deleteFile(io, "state");
        try testing.expectEqualDeep(testInfo("FS_LESEN"), (try l.current(s.a())).?);
    }

    if (try s.privileged()) return skipPrivileged("a state directory of mode 0500");

    // A state directory this process may read but not write.
    {
        var log: std.Io.Writer.Allocating = .init(testing.allocator);
        defer log.deinit();
        try s.tmp.dir.createDirPath(io, "ro");
        const p = try s.path("ro/latch.json");
        try s.chmod("ro", 0o500);
        var l: Latch = .init(io, testing.allocator, p, &log.writer);
        defer l.deinit();
        l.set(testInfo("FS_LESEN"));
        l.set(testInfo("ENDE"));
        try s.chmod("ro", 0o700);
        try testing.expectEqualStrings("", try s.listing("ro"));
        try testing.expectEqualDeep(testInfo("FS_LESEN"), (try l.current(s.a())).?);
        const head = try std.fmt.allocPrint(s.a(), "ediabasd: warning: cannot write the refusal latch {s} (", .{p});
        try testing.expect(std.mem.startsWith(u8, log.written(), head));
        try testing.expect(std.mem.endsWith(u8, log.written(), "); this process stays latched until it exits\n"));
        try testing.expectEqual(1, std.mem.count(u8, log.written(), "\n"));
        // Writable again: a set changes nothing, the refusal this process met stays the latch.
        l.set(testInfo("IDENT"));
        try testing.expectEqualStrings("", try s.listing("ro"));
        try testing.expectEqualDeep(testInfo("FS_LESEN"), (try l.current(s.a())).?);
    }
}

test "folderWritable: a temp file is made beside the path and removed; false with no path or a folder that cannot be written" {
    const s = try State.init();
    defer s.deinit();
    const io = testing.io;

    // A fresh state folder: writable, and nothing is left in it.
    {
        var l: Latch = .init(io, testing.allocator, try s.path("latch.json"), null);
        defer l.deinit();
        try testing.expect(l.folderWritable());
        try testing.expectEqualStrings("", try s.listing("."));
    }
    // The trial holds more than a latch whose every field shares the kept buffer, as set
    // writes it.
    {
        const big = "X" ** (Latch.kept_buf_len / 7);
        var out: std.Io.Writer.Allocating = .init(testing.allocator);
        defer out.deinit();
        try writeLatch(&out.writer, .{ .at = big, .ecu = big, .job = big, .what = big, .reason = big, .concept = big, .frame = big });
        try testing.expect(out.written().len < Latch.probe_len);
    }
    // A state folder not made yet: made 0700, as a latch write makes it, and left empty.
    {
        var l: Latch = .init(io, testing.allocator, try s.path("state/latch.json"), null);
        defer l.deinit();
        try testing.expect(l.folderWritable());
        try testing.expectEqual(0o700, try s.mode("state"));
        try testing.expectEqualStrings("", try s.listing("state"));
    }
    // MemoryLatch: no file a refusal could be written to.
    {
        var l: Latch = .init(io, testing.allocator, null, null);
        defer l.deinit();
        try testing.expect(!l.folderWritable());
    }
    // A regular file where the state folder should be.
    {
        _ = try s.write("file", "");
        var l: Latch = .init(io, testing.allocator, try s.path("file/latch.json"), null);
        defer l.deinit();
        try testing.expect(!l.folderWritable());
        try s.tmp.dir.deleteFile(io, "file");
    }

    if (try s.privileged()) return skipPrivileged("a state folder of mode 0500");

    // A state folder this process may read but not write.
    {
        try s.tmp.dir.createDirPath(io, "ro");
        try s.chmod("ro", 0o500);
        var l: Latch = .init(io, testing.allocator, try s.path("ro/latch.json"), null);
        defer l.deinit();
        try testing.expect(!l.folderWritable());
        try s.chmod("ro", 0o700);
        try testing.expectEqualStrings("", try s.listing("ro"));
        // Writable again, the same Latch says so.
        try testing.expect(l.folderWritable());
        try testing.expectEqualStrings("", try s.listing("ro"));
    }
}

test "current reads the file each time: a latch cleared by another process is gone, one set by another process is seen" {
    const s = try State.init();
    defer s.deinit();
    const dotnet_latch = try referenceLatch(s.a());
    const io = testing.io;
    const p = try s.path("state/latch.json");
    var l: Latch = .init(io, testing.allocator, p, null);
    defer l.deinit();

    l.set(testInfo("FS_LESEN"));
    try testing.expectEqualDeep(testInfo("FS_LESEN"), (try l.current(s.a())).?);
    // `ediabasd unlatch` in a terminal.
    try testing.expect(try clear(io, p));
    try testing.expectEqual(null, try l.current(s.a()));
    // Another engine's refusal.
    _ = try s.write("state/latch.json", dotnet_latch);
    try testing.expectEqualDeep(testInfo("FS_LESEN"), (try l.current(s.a())).?);
    _ = try s.write("state/latch.json", "{");
    try expectUnreadable(try l.current(s.a()));
    try testing.expect(try clear(io, p));
    try testing.expectEqual(null, try l.current(s.a()));
    // Unlatched, this process latches again at its next refusal.
    l.set(testInfo("ENDE"));
    try testing.expectEqualDeep(testInfo("ENDE"), (try read(io, s.a(), p)).?);
}

test "set from two threads at once writes one whole file" {
    // Each round clears the file and releases two threads at once, each setting its own
    // refusal: through one Latch (the worker and the request thread) or through two (two
    // processes on one state directory). Afterwards the file is one whole latch, one of the two,
    // and every Latch's current says the same. Bounded: a fixed number of rounds, no sleep.
    const s = try State.init();
    defer s.deinit();
    const io = testing.io;
    const p = try s.path("state/latch.json");
    const a_info = testInfo("FS_LESEN");
    var b_info = testInfo("ENDE");
    b_info.ecu = "OTHER_ECU_WITH_A_LONGER_NAME";

    const Racer = struct {
        fn run(go: *std.atomic.Value(bool), l: *Latch, info: Info) void {
            while (!go.load(.acquire)) std.atomic.spinLoopHint();
            l.set(info);
        }
    };

    const rounds = 200;
    for (0..rounds) |round| {
        _ = try clear(io, p);
        var a: Latch = .init(io, testing.allocator, p, null);
        defer a.deinit();
        var b: Latch = .init(io, testing.allocator, p, null);
        defer b.deinit();
        const second = if (round % 2 == 0) &a else &b;
        var go: std.atomic.Value(bool) = .init(false);
        const t1 = try std.Thread.spawn(.{}, Racer.run, .{ &go, &a, a_info });
        const t2 = try std.Thread.spawn(.{}, Racer.run, .{ &go, second, b_info });
        go.store(true, .release);
        t1.join();
        t2.join();

        const text = try s.tmp.dir.readFileAlloc(io, "state/latch.json", s.a(), .unlimited);
        const got = (try read(io, s.a(), p)).?;
        const want = if (std.mem.eql(u8, got.job.?, "FS_LESEN")) a_info else b_info;
        try testing.expectEqualDeep(want, got);
        try testing.expectEqualStrings(try latchText(s.a(), want), text);
        try testing.expectEqualDeep(want, (try a.current(s.a())).?);
        try testing.expectEqualDeep(want, (try b.current(s.a())).?);
        try testing.expectEqualStrings("latch.json", try s.listing("state"));
    }
}

/// The text set writes for `info`.
fn latchText(arena: Allocator, info: Info) ![]const u8 {
    var out: std.Io.Writer.Allocating = .init(arena);
    try writeLatch(&out.writer, info);
    return out.written();
}

test "failure: the reference's sentence, with and without at, ecu and job; details carry latched true" {
    // job-cases.json 'latched: every job is refused, before its params are read' and
    // 'latched: an unreadable latch file', read from the file; RefusalLatchTests.TheLatchedMessage_*.
    const s = try State.init();
    defer s.deinit();
    const a = s.a();
    const tail = " Every job is refused until the owner runs \"ediabasd unlatch\" in a terminal.";

    // Each latched case's latch, as given, and the error every job got while it held.
    for ([_][]const u8{ "latched: every job is refused, before its params are read", "latched: an unreadable latch file" }) |name| {
        const c = jobCase(a, name) orelse return error.TestUnexpectedResult;
        const given = c.object.get("given").?.object.get("latch").?;
        const info: Info = if (given == .string) unreadable else try latchOf(a, given, true);
        const want = c.object.get("expect").?.object.get("responses").?.array.items[0].object.get("error").?;
        const got = try failure(a, info);
        try testing.expectEqualStrings(want.object.get("code").?.string, got.code);
        try testing.expectEqualStrings(want.object.get("message").?.string, got.message);
        try testing.expectEqualStrings(try std.json.Stringify.valueAlloc(a, want.object.get("details").?, .{}), try std.json.Stringify.valueAlloc(a, got.details, .{}));
    }

    // job-cases.json 'refused: during ENDE': the latch the job's ENDE met.
    var ende = testInfo("ENDE");
    ende.ecu = "FIX_ENDE";
    try testing.expectEqualStrings("The bridge stopped using the cable at 2026-11-30T21:05:09Z: the frame gate refused a send (service) during FIX_ENDE ENDE." ++ tail, (try failure(a, ende)).message);

    // An empty or absent ecu or job is left out, as string.Join of the non-empty ones.
    var only_job = testInfo("ENDE");
    only_job.ecu = null;
    try testing.expectEqualStrings("The bridge stopped using the cable at 2026-11-30T21:05:09Z: the frame gate refused a send (service) during ENDE." ++ tail, (try failure(a, only_job)).message);
    var only_ecu = testInfo("");
    only_ecu.at = "";
    try testing.expectEqualStrings("The bridge stopped using the cable: the frame gate refused a send (service) during NVE_65." ++ tail, (try failure(a, only_ecu)).message);
    var neither = testInfo("");
    neither.ecu = "";
    neither.what = "break";
    neither.reason = "break";
    try testing.expectEqualStrings("The bridge stopped using the cable at 2026-11-30T21:05:09Z: the frame gate refused a break (break)." ++ tail, (try failure(a, neither)).message);
}

test "failure: a send libkline could not record is worded as the cable layer's, not as a gate refusal (README D73)" {
    // RefusalLatchTests.TheLatchedMessage_ForASendNotRecorded_SaysTheCableLayerRefusedIt.
    const s = try State.init();
    defer s.deinit();
    const a = s.a();
    var info = testInfo("FS_LESEN");
    info.reason = "not_recorded";
    info.concept = null;
    info.frame = "";
    const got = try failure(a, info);
    try testing.expectEqualStrings("The bridge stopped using the cable at 2026-11-30T21:05:09Z: the cable layer could not record a send, so it refused it (not_recorded) during NVE_65 FS_LESEN. Every job is refused until the owner runs \"ediabasd unlatch\" in a terminal.", got.message);
    try testing.expectEqualStrings("frame_refused", got.code);
    try testing.expectEqualStrings("not_recorded", got.details.object.get("reason").?.string);
}

test "a latch the Mac server wrote (policy/cases/golden/mac-latch.json) is read as given and worded as the Mac's (README D72)" {
    const s = try State.init();
    defer s.deinit();
    const a = s.a();
    const root = try std.json.parseFromSliceLeaky(std.json.Value, a, @embedFile("mac_latch"), .{});
    const cases = root.object.get("cases").?.array.items;
    try testing.expectEqual(3, cases.len);
    for (cases) |c| {
        const p = try s.write("latch.json", c.object.get("text").?.string);
        const got = (try read(testing.io, a, p)).?;
        try testing.expectEqualDeep(try latchOf(a, c.object.get("given").?, true), got);
        const f = try failure(a, got);
        try testing.expectEqualStrings("frame_refused", f.code);
        try testing.expectEqualStrings(c.object.get("message").?.string, f.message);
        // The details are the latch's fields, as for any latch.
        try testing.expectEqualStrings(got.what, f.details.object.get("what").?.string);
        try testing.expectEqualStrings(got.reason, f.details.object.get("reason").?.string);
    }
}

test "fromRefusal: a send, a concept and a break; concept as four hex digits; the frame's first 64 bytes as spaced hex" {
    // job-cases.json 'refused: a frame the gate refuses fails the job and latches' and
    // 'refused: during ENDE', read from the file: the latch but its time (which it leaves out).
    const s = try State.init();
    defer s.deinit();
    const a = s.a();
    const frame = [_]u8{ 0x83, 0x12, 0xF1, 0x14, 0xFF, 0xFF, 0x98 };
    const send: Refusal = .{ .what = .send, .reason = .service, .concept = 0x010F, .frame = &frame, .frame_length = frame.len };
    for ([_][]const u8{ "refused: a frame the gate refuses fails the job and latches", "refused: during ENDE" }) |name| {
        const want = try jobCaseLatch(a, name, "expect");
        const got = try fromRefusal(a, send, want.ecu, want.job, 1796072709);
        try testing.expectEqualStrings("2026-11-30T21:05:09Z", got.at);
        try testing.expectEqualDeep(want, Info{ .at = "", .ecu = got.ecu, .job = got.job, .what = got.what, .reason = got.reason, .concept = got.concept, .frame = got.frame, .frameLength = got.frameLength });
    }

    // RefusalLatchTests.From_ACableRefusal_TakesItsDetails_AndAMissingOneIsAnUnknownSend.
    const concept = try fromRefusal(a, .{ .what = .concept, .reason = .ds2, .concept = 0x0006, .frame = "", .frame_length = 0 }, "CMD_TEST1", "TEST_MATH", 0);
    try testing.expectEqualDeep(Info{ .at = "1970-01-01T00:00:00Z", .ecu = "CMD_TEST1", .job = "TEST_MATH", .what = "concept", .reason = "ds2", .concept = "0006", .frame = "", .frameLength = 0 }, concept);
    try testing.expectEqualDeep(Info{ .at = "1970-01-01T00:00:00Z", .ecu = "CMD_TEST1", .job = "TEST_MATH", .what = "send", .reason = "unknown", .frame = "" }, try fromRefusal(a, null, "CMD_TEST1", "TEST_MATH", 0));

    // A break, with no concept; ecu and job absent.
    try testing.expectEqualDeep(Info{ .at = "1970-01-01T00:00:00Z", .what = "break", .reason = "no_concept", .frame = "" }, try fromRefusal(a, .{ .what = .@"break", .reason = .no_concept, .concept = null, .frame = "", .frame_length = 0 }, null, null, 0));

    // Concept as "X4": at least four upper-case digits, more for a larger value (a refused
    // concept above 16 bits is unknown_concept).
    try testing.expectEqualStrings("ABCD", (try fromRefusal(a, .{ .what = .concept, .reason = .ds2, .concept = 0xABCD, .frame = "", .frame_length = 0 }, null, null, 0)).concept.?);
    try testing.expectEqualStrings("10000", (try fromRefusal(a, .{ .what = .concept, .reason = .unknown_concept, .concept = 0x10000, .frame = "", .frame_length = 0 }, null, null, 0)).concept.?);
    try testing.expectEqualStrings("FFFFFFFF", (try fromRefusal(a, .{ .what = .concept, .reason = .unknown_concept, .concept = 0xFFFFFFFF, .frame = "", .frame_length = 0 }, null, null, 0)).concept.?);

    // Every reason is written as its own word.
    inline for (@typeInfo(Refusal.Reason).@"enum".fields) |f| {
        const info = try fromRefusal(a, .{ .what = .send, .reason = @enumFromInt(f.value), .concept = null, .frame = "", .frame_length = 0 }, null, null, 0);
        try testing.expectEqualStrings(f.name, info.reason);
    }

    // The frame: 64, 65 and 200 bytes keep the first 64 and the whole length; a slice shorter
    // than the length stated gives what is there, and one longer gives no more than the length.
    var long: [200]u8 = undefined;
    for (&long, 0..) |*b, i| b.* = @truncate(i);
    const pairs64 = try spacedHex(a, long[0..64]);
    try testing.expectEqual(64 * 3 - 1, pairs64.len);
    try testing.expect(std.mem.endsWith(u8, pairs64, " 3E 3F"));
    for ([_]usize{ 64, 65, 200 }) |n| {
        const info = try fromRefusal(a, .{ .what = .send, .reason = .service, .concept = 0x010F, .frame = long[0..n], .frame_length = n }, null, null, 0);
        try testing.expectEqualStrings(pairs64, info.frame);
        try testing.expectEqual(@as(i64, @intCast(n)), info.frameLength);
    }
    const short = try fromRefusal(a, .{ .what = .send, .reason = .service, .concept = 0x010F, .frame = frame[0..3], .frame_length = 100 }, null, null, 0);
    try testing.expectEqualStrings("83 12 F1", short.frame);
    try testing.expectEqual(100, short.frameLength);
    const longer = try fromRefusal(a, .{ .what = .send, .reason = .service, .concept = 0x010F, .frame = &frame, .frame_length = 2 }, null, null, 0);
    try testing.expectEqualStrings("83 12", longer.frame);
    // A length of 0 with a concept: no frame, the concept kept.
    const none = try fromRefusal(a, .{ .what = .send, .reason = .malformed, .concept = 0x0100, .frame = &frame, .frame_length = 0 }, null, null, 0);
    try testing.expectEqualStrings("", none.frame);
    try testing.expectEqualStrings("0100", none.concept.?);
    try testing.expectEqual(0, none.frameLength);
    // The length as an Int32 holds it (LatchInfo.FrameLength is an int): up to 2147483647, a
    // longer one written as 2147483647 rather than wrapped.
    for ([_]struct { usize, i64 }{ .{ std.math.maxInt(i32), std.math.maxInt(i32) }, .{ @as(usize, std.math.maxInt(i32)) + 1, std.math.maxInt(i32) }, .{ std.math.maxInt(usize), std.math.maxInt(i32) } }) |t| {
        try testing.expectEqual(t[1], (try fromRefusal(a, .{ .what = .send, .reason = .service, .concept = null, .frame = &frame, .frame_length = t[0] }, null, null, 0)).frameLength);
    }

    // `at`: UTC to the second over DateTime's range, the leap days of the Gregorian calendar
    // included; a time outside 0001-01-01T00:00:00Z .. 9999-12-31T23:59:59Z writes the nearer end.
    for ([_]struct { i64, []const u8 }{
        .{ 0, "1970-01-01T00:00:00Z" },
        .{ -1, "1969-12-31T23:59:59Z" },
        .{ 5097599, "1970-02-28T23:59:59Z" },
        .{ 5097600, "1970-03-01T00:00:00Z" },
        .{ 951782400, "2000-02-29T00:00:00Z" },
        .{ 951868800, "2000-03-01T00:00:00Z" },
        .{ 4102444800, "2100-01-01T00:00:00Z" },
        .{ 4107542399, "2100-02-28T23:59:59Z" },
        .{ 4107542400, "2100-03-01T00:00:00Z" },
        .{ -2208988800, "1900-01-01T00:00:00Z" },
        .{ -5359564800, "1800-03-01T00:00:00Z" },
        .{ -11644473600, "1601-01-01T00:00:00Z" },
        .{ -62135596800, "0001-01-01T00:00:00Z" },
        .{ 253402300799, "9999-12-31T23:59:59Z" },
        .{ -62135596801, "0001-01-01T00:00:00Z" },
        .{ 253402300800, "9999-12-31T23:59:59Z" },
        .{ std.math.minInt(i64), "0001-01-01T00:00:00Z" },
        .{ std.math.maxInt(i64), "9999-12-31T23:59:59Z" },
    }) |c| {
        testing.expectEqualStrings(c[1], (try fromRefusal(a, null, null, null, c[0])).at) catch |e| {
            std.debug.print("unix seconds {d}\n", .{c[0]});
            return e;
        };
    }
}

/// A sync that notes what it was given, what stood at the latch's path then and whether the
/// latch's mutex was held, and answers `answer`.
const FakeSync = struct {
    var path: []const u8 = "";
    var of: *Latch = undefined;
    var held: bool = false;
    var answer: state_files.E = .SUCCESS;
    var seen: [4][]const u8 = undefined;
    var count: usize = 0;

    fn sync(fd: std.c.fd_t) state_files.E {
        const f: std.Io.File = .{ .handle = fd, .flags = .{ .nonblocking = false } };
        const st = f.stat(testing.io) catch return .IO;
        const there = if (std.Io.Dir.cwd().access(testing.io, path, .{})) |_| true else |_| false;
        if (count < seen.len) seen[count] = switch (st.kind) {
            .file => if (there) "file after" else "file before",
            .directory => if (there) "folder after" else "folder before",
            else => "other",
        };
        count += 1;
        if (of.mutex.tryLock()) of.mutex.unlock(testing.io) else held = true;
        return answer;
    }

    const with_link: state_files.Steps = .{ .hard_link = state_files.system_steps.hard_link, .rename = state_files.system_steps.rename, .sync = sync };
    const with_rename: state_files.Steps = .{ .hard_link = FakeSteps.refuseLink, .rename = state_files.system_steps.rename, .sync = sync };
};

test "set: the latch is put in place, then synced, then its folder, with the mutex free; a sync that fails is said and the latch stands" {
    const s = try State.init();
    defer s.deinit();
    const text = try (try Golden.load(s.a())).latchText("RefusalLatchTests.Info()");
    defer FakeSync.answer = .SUCCESS;
    for ([_]*const state_files.Steps{ &FakeSync.with_link, &FakeSync.with_rename }, [_][]const u8{ "link", "rename" }) |steps, dir| {
        for ([_]state_files.E{ .SUCCESS, .IO }) |answer| {
            const rel = try std.fmt.allocPrint(s.a(), "{s}-{t}/latch.json", .{ dir, answer });
            var log: std.Io.Writer.Allocating = .init(s.a());
            FakeSync.path = try s.path(rel);
            FakeSync.answer = answer;
            FakeSync.count = 0;
            FakeSync.held = false;
            var l: Latch = .init(testing.io, testing.allocator, FakeSync.path, &log.writer);
            defer l.deinit();
            FakeSync.of = &l;
            l.steps = steps;
            // The trial of the folder writes no latch, so it syncs nothing.
            try testing.expect(l.folderWritable());
            try testing.expectEqual(0, FakeSync.count);
            l.set(testInfo("FS_LESEN"));
            try testing.expectEqual(2, FakeSync.count);
            try testing.expectEqualStrings("file after", FakeSync.seen[0]);
            try testing.expectEqualStrings("folder after", FakeSync.seen[1]);
            // A stuck exit takes the mutex: it must not wait for a disk that hangs.
            try testing.expect(!FakeSync.held);
            try testing.expectEqualStrings(text, try s.readText(rel));
            try testing.expect(l.kept == null);
            const said = try std.fmt.allocPrint(s.a(), "ediabasd: warning: {s} could not be synced to the disk (fsync: EIO): a power cut may lose it\n", .{FakeSync.path});
            const want = if (answer == .SUCCESS) "" else try std.mem.concat(s.a(), u8, &.{ said, said });
            try testing.expectEqualStrings(want, log.written());
        }
    }
}

/// Steps that refuse the link, as a file system without hard links does (and, when `other` is
/// set, put another process's file at the path first), and a rename that fails.
const FakeSteps = struct {
    var other: ?[]const u8 = null;

    fn refuseLink(temp: [*:0]const u8, path: [*:0]const u8) state_files.E {
        _ = temp;
        if (other) |text| std.Io.Dir.cwd().writeFile(testing.io, .{ .sub_path = std.mem.span(path), .data = text }) catch return .IO;
        return .PERM;
    }

    fn failRename(temp: [*:0]const u8, path: [*:0]const u8) state_files.E {
        _ = temp;
        _ = path;
        return .IO;
    }

    const no_link: state_files.Steps = .{ .hard_link = refuseLink, .rename = state_files.system_steps.rename };
    const nothing_works: state_files.Steps = .{ .hard_link = refuseLink, .rename = failRename };
};

test "set: where the link step fails, the path is read again: a latch there stands, else the temp is renamed as the reference does" {
    // Ruling P5-R20 (a): a file system that refuses the no-replace step must still get the
    // latch on disk wherever the reference's File.Move(overwrite: true) would put it.
    const s = try State.init();
    defer s.deinit();
    const io = testing.io;
    const golden = try Golden.load(s.a());
    const dotnet_latch = try golden.latchText("RefusalLatchTests.Info()");
    const other_latch = try golden.latchText("job-cases.json: refused: a frame the gate refuses fails the job and latches");
    defer FakeSteps.other = null;

    // Not supported, no file there: written by the rename, nothing said.
    {
        var log: std.Io.Writer.Allocating = .init(testing.allocator);
        defer log.deinit();
        FakeSteps.other = null;
        var l: Latch = .init(io, testing.allocator, try s.path("one/latch.json"), &log.writer);
        defer l.deinit();
        l.steps = &FakeSteps.no_link;
        l.set(testInfo("FS_LESEN"));
        try testing.expectEqualStrings(dotnet_latch, try s.readText("one/latch.json"));
        try testing.expectEqualStrings("latch.json", try s.listing("one"));
        try testing.expectEqual(0o600, try s.mode("one/latch.json"));
        try testing.expectEqualStrings("", log.written());
        try testing.expect(l.kept == null);
    }

    // Not supported, and another process's latch got there first: it stands, nothing said.
    {
        var log: std.Io.Writer.Allocating = .init(testing.allocator);
        defer log.deinit();
        FakeSteps.other = other_latch;
        var l: Latch = .init(io, testing.allocator, try s.path("two/latch.json"), &log.writer);
        defer l.deinit();
        l.steps = &FakeSteps.no_link;
        l.set(testInfo("FS_LESEN"));
        try testing.expectEqualStrings(other_latch, try s.readText("two/latch.json"));
        try testing.expectEqualStrings("STATUS_VERBOTEN", (try l.current(s.a())).?.job.?);
        try testing.expectEqualStrings("latch.json", try s.listing("two"));
        try testing.expectEqualStrings("", log.written());
    }

    // Not supported, and what got there cannot be read: left as it is, the refusal kept.
    {
        var log: std.Io.Writer.Allocating = .init(testing.allocator);
        defer log.deinit();
        FakeSteps.other = "{";
        const p = try s.path("three/latch.json");
        var l: Latch = .init(io, testing.allocator, p, &log.writer);
        defer l.deinit();
        l.steps = &FakeSteps.no_link;
        l.set(testInfo("FS_LESEN"));
        try testing.expectEqualStrings("{", try s.readText("three/latch.json"));
        try testing.expectEqualStrings(try std.fmt.allocPrint(s.a(), "ediabasd: warning: cannot read the refusal latch {s}; the refusal is kept in memory and this process stays latched until it exits\n", .{p}), log.written());
        try s.tmp.dir.deleteFile(io, "three/latch.json");
        try testing.expectEqualDeep(testInfo("FS_LESEN"), (try l.current(s.a())).?);
    }

    // Every way to put it in place fails: kept in memory, said once, no temp file left.
    {
        var log: std.Io.Writer.Allocating = .init(testing.allocator);
        defer log.deinit();
        FakeSteps.other = null;
        const p = try s.path("four/latch.json");
        var l: Latch = .init(io, testing.allocator, p, &log.writer);
        defer l.deinit();
        l.steps = &FakeSteps.nothing_works;
        l.set(testInfo("FS_LESEN"));
        l.set(testInfo("ENDE"));
        try testing.expectEqualStrings("", try s.listing("four"));
        try testing.expectEqualDeep(testInfo("FS_LESEN"), (try l.current(s.a())).?);
        try testing.expectEqualStrings(try std.fmt.allocPrint(s.a(), "ediabasd: warning: cannot write the refusal latch {s} (link: EPERM; rename: EIO); this process stays latched until it exits\n", .{p}), log.written());
    }

    // A symbolic link to nothing at the path (real steps): it reads as no latch; the link step
    // finds it there, and the rename replaces it with the latch, as File.Move(overwrite: true)
    // does in the reference.
    {
        var log: std.Io.Writer.Allocating = .init(testing.allocator);
        defer log.deinit();
        try s.tmp.dir.createDirPath(io, "dangling");
        try s.tmp.dir.symLink(io, "nowhere", "dangling/latch.json", .{});
        var l: Latch = .init(io, testing.allocator, try s.path("dangling/latch.json"), &log.writer);
        defer l.deinit();
        l.set(testInfo("FS_LESEN"));
        try testing.expectEqualStrings(dotnet_latch, try s.readText("dangling/latch.json"));
        try testing.expectEqualStrings("latch.json", try s.listing("dangling"));
        var buf: [64]u8 = undefined;
        try testing.expectError(error.NotLink, s.tmp.dir.readLink(io, "dangling/latch.json", &buf));
        try testing.expectEqualStrings("", log.written());
        try testing.expect(l.kept == null);
    }
}
