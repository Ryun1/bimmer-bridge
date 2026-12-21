//! The audit log, `<state>/audit.log`: one line per request, as reference/engine/ediabasd-net/AuditLog.cs
//! writes it with reference/engine/Core/AuditLine.cs. The one difference (D7): every byte
//! outside printable ASCII (0x20 to 0x7E) becomes `_`.

const std = @import("std");
const Allocator = std.mem.Allocator;

/// AuditLine.MaxFieldLength.
const max_field_len = 512;

/// The HTTP status for an error code, as ApiErrors.Status; 500 for anything unknown.
pub fn status(code: []const u8) u16 {
    const table = [_]struct { u16, []const []const u8 }{
        .{ 400, &.{"bad_request"} },
        .{ 401, &.{"unauthorized"} },
        .{ 403, &.{ "forbidden", "job_not_allowed", "job_needs_review", "path_not_allowed", "frame_refused", "telegram_not_allowed" } },
        .{ 404, &.{ "not_found", "ecu_not_found", "job_not_found", "table_not_found", "file_not_found", "window_not_found" } },
        .{ 422, &.{"sgbd_unreadable"} },
        .{ 405, &.{"method_not_allowed"} },
        .{ 409, &.{ "cable_in_use", "window_minimized", "needs_car", "variant_changed" } },
        .{ 502, &.{ "ediabas_error", "cable_not_found", "cable_unsupported", "cable_permission" } },
        .{ 503, &.{ "ediabas_unavailable", "not_run", "desktop_unavailable", "capture_busy", "telegram_check_unavailable" } },
        .{ 500, &.{"capture_failed"} },
        .{ 504, &.{"job_timeout"} },
    };
    for (table) |row| {
        for (row[1]) |c| if (std.mem.eql(u8, c, code)) return row[0];
    }
    return 500;
}

/// AuditLine.Neutralise, for a name quoted in a message: control characters, U+2028, U+2029 and
/// format characters become `_`, everything else is kept, so the text is the reference's. .NET
/// tests UTF-16 units, so only format characters below U+10000 count. No length limit. Not D7:
/// that is the audit line's own (appendField).
pub fn neutralise(arena: Allocator, s: []const u8) Allocator.Error![]u8 {
    var out: std.ArrayList(u8) = .empty;
    // std.json gives names as valid UTF-8; were one not, each byte outside printable ASCII
    // would become `_`.
    const view = std.unicode.Utf8View.init(s) catch {
        for (s) |b| try out.append(arena, if (isPrintable(b)) b else '_');
        return out.items;
    };
    var it = view.iterator();
    while (it.nextCodepointSlice()) |slice| {
        const cp = std.unicode.utf8Decode(slice) catch '_';
        if (isUnsafe(cp)) try out.append(arena, '_') else try out.appendSlice(arena, slice);
    }
    return out.items;
}

/// AuditLine.Unsafe: a character that could forge a line, or make it read differently from what
/// it holds.
fn isUnsafe(cp: u21) bool {
    return switch (cp) {
        // Control (Cc), and the line and paragraph separators.
        0x00...0x1F, 0x7F...0x9F, 0x2028, 0x2029 => true,
        // Format (Cf) in the Basic Multilingual Plane.
        0x00AD, 0x0600...0x0605, 0x061C, 0x06DD, 0x070F, 0x0890, 0x0891, 0x08E2, 0x180E => true,
        0x200B...0x200F, 0x202A...0x202E, 0x2060...0x2064, 0x2066...0x206F, 0xFEFF, 0xFFF9...0xFFFB => true,
        else => false,
    };
}

fn isPrintable(b: u8) bool {
    return b >= 0x20 and b <= 0x7E;
}

/// One audit line, without its line break, as AuditLog.Write formats it with AuditLine.Format:
/// `time origin method method status errorCode durationMs ecu job rule - -`, tab-separated.
/// The time is `unix_ms` (milliseconds since the Unix epoch) as UTC `yyyy-MM-ddTHH:mm:ss.fffZ`,
/// held to the years 1970 to 9999. Each text field is neutralised (D7) and cut at 512 bytes with
/// `...`; null or empty is `-`.
pub fn formatLine(arena: Allocator, unix_ms: i64, origin: []const u8, method: []const u8, http_status: u16, error_code: ?[]const u8, duration_ms: u64, ecu: ?[]const u8, job: ?[]const u8, rule: ?[]const u8) Allocator.Error![]u8 {
    var out: std.ArrayList(u8) = .empty;
    try appendTime(arena, &out, unix_ms);
    for ([_]?[]const u8{ origin, method, method }) |field| try appendField(arena, &out, field);
    try out.print(arena, "\t{d}", .{http_status});
    try appendField(arena, &out, error_code);
    try out.print(arena, "\t{d}", .{duration_ms});
    for ([_]?[]const u8{ ecu, job, rule }) |field| try appendField(arena, &out, field);
    // AuditLog writes no target and no telegram count.
    try out.appendSlice(arena, "\t-\t-");
    return out.toOwnedSlice(arena);
}

fn appendTime(arena: Allocator, out: *std.ArrayList(u8), unix_ms: i64) Allocator.Error!void {
    // DateTimeOffset's range ends at 9999-12-31T23:59:59.999Z; the epoch helpers start at 1970.
    const last_ms = 253402300799999;
    const ms: u64 = @intCast(std.math.clamp(unix_ms, 0, last_ms));
    const secs: std.time.epoch.EpochSeconds = .{ .secs = ms / 1000 };
    const year_day = secs.getEpochDay().calculateYearDay();
    const month_day = year_day.calculateMonthDay();
    const day_secs = secs.getDaySeconds();
    try out.print(arena, "{d:0>4}-{d:0>2}-{d:0>2}T{d:0>2}:{d:0>2}:{d:0>2}.{d:0>3}Z", .{
        year_day.year,
        month_day.month.numeric(),
        @as(u6, month_day.day_index) + 1,
        day_secs.getHoursIntoDay(),
        day_secs.getMinutesIntoHour(),
        day_secs.getSecondsIntoMinute(),
        ms % 1000,
    });
}

/// A tab, then AuditLine.Clean: `-` for null or empty, else the text neutralised, and when it is
/// longer than 512 its first 512 then `...`.
fn appendField(arena: Allocator, out: *std.ArrayList(u8), field: ?[]const u8) Allocator.Error!void {
    try out.append(arena, '\t');
    const text = field orelse "";
    if (text.len == 0) return out.append(arena, '-');
    const kept = text[0..@min(text.len, max_field_len)];
    for (kept) |b| try out.append(arena, if (isPrintable(b)) b else '_');
    if (text.len > max_field_len) try out.appendSlice(arena, "...");
}

/// Appends `line` and a line break to the audit log at `path`, creating its directory 0700 and
/// the file 0600 when missing (existing ones keep their modes). The file is opened with
/// O_APPEND, so this engine's own line lands at the end of the file as it is then; that does not
/// govern how the .NET engine, which appends to the same log, writes its lines. A failure is
/// reported on stderr and never returned: it must not fail the request.
pub fn append(io: std.Io, path: []const u8, line: []const u8) void {
    var buffer: [512]u8 = undefined;
    // Streaming, not positional: with stderr a regular file, each message lands at its end.
    var stderr = std.Io.File.stderr().writerStreaming(io, &buffer);
    appendOrReport(io, path, line, &stderr.interface);
}

/// `append`, reporting a failure on `report` (stderr, or a test's writer).
fn appendOrReport(io: std.Io, path: []const u8, line: []const u8, report: *std.Io.Writer) void {
    write(io, path, line) catch |e| {
        report.print("ediabasd: cannot write the audit log {s}: {s}\n", .{ path, @errorName(e) }) catch {};
        report.flush() catch {};
    };
}

fn write(io: std.Io, path: []const u8, line: []const u8) !void {
    if (std.mem.indexOfScalar(u8, path, 0) != null) return error.BadPathName;
    if (std.fs.path.dirname(path)) |dir| {
        if (dir.len > 0) _ = try std.Io.Dir.cwd().createDirPathStatus(io, dir, .fromMode(0o700));
    }
    // std.Io has no append mode. O_APPEND puts each of this engine's writes at the end of the
    // file; it says nothing about the .NET engine's writes.
    const fd = try std.posix.openat(std.posix.AT.FDCWD, path, .{ .ACCMODE = .WRONLY, .CREAT = true, .APPEND = true, .CLOEXEC = true }, 0o600);
    const file: std.Io.File = .{ .handle = fd, .flags = .{ .nonblocking = false } };
    defer file.close(io);
    // Buffered so that a line of formatLine's size (under 4 KiB) goes in one write.
    var buffer: [8192]u8 = undefined;
    var writer = file.writerStreaming(io, &buffer);
    writer.interface.writeAll(line) catch return writer.err orelse error.WriteFailed;
    writer.interface.writeByte('\n') catch return writer.err orelse error.WriteFailed;
    writer.interface.flush() catch return writer.err orelse error.WriteFailed;
}

// ---- tests ---------------------------------------------------------------------------------

const testing = std.testing;

test "a line is the reference's twelve fields" {
    const a = testing.allocator;
    const line = try formatLine(a, 1764583200123, "zig-stdio", "describe", 403, "job_not_allowed", 12, "NVE_65", "FS_LOESCHEN", "deny.substring:LOESCH");
    defer a.free(line);
    try testing.expectEqualStrings("2025-12-01T10:00:00.123Z\tzig-stdio\tdescribe\tdescribe\t403\tjob_not_allowed\t12\tNVE_65\tFS_LOESCHEN\tdeny.substring:LOESCH\t-\t-", line);
}

test "null and empty fields are -, and the time is UTC with milliseconds" {
    const a = testing.allocator;
    const line = try formatLine(a, 0, "", "ecus", 200, null, 0, null, "", null);
    defer a.free(line);
    try testing.expectEqualStrings("1970-01-01T00:00:00.000Z\t-\tecus\tecus\t200\t-\t0\t-\t-\t-\t-\t-", line);

    const leap = try formatLine(a, 1709251199999, "zig-cli", "jobs", 503, "ediabas_unavailable", 7, null, null, null);
    defer a.free(leap);
    try testing.expectEqualStrings("2024-02-29T23:59:59.999Z\tzig-cli\tjobs\tjobs\t503\tediabas_unavailable\t7\t-\t-\t-\t-\t-", leap);
}

test "D7: every byte outside printable ASCII becomes _" {
    const a = testing.allocator;
    const line = try formatLine(a, 0, "zig-stdio", "job", 200, null, 1, "A\tB\nC", "\xC3\x84", "\x7F~ ");
    defer a.free(line);
    try testing.expectEqualStrings("1970-01-01T00:00:00.000Z\tzig-stdio\tjob\tjob\t200\t-\t1\tA_B_C\t__\t_~ \t-\t-", line);
}

test "neutralise is AuditLine.Neutralise: control and format characters become _, the rest is kept" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    // AuditLineTests.Neutralise_ForLogText's cases.
    try testing.expectEqualStrings("GET /x_y", try neutralise(a, "GET /x\u{202E}y"));
    try testing.expectEqualStrings("GET /x_y_", try neutralise(a, "GET /x\u{200B}y\n"));
    try testing.expectEqualStrings("GET /x_y_", try neutralise(a, "GET /x\u{2028}y\u{2029}"));
    try testing.expectEqualStrings("GET /plain", try neutralise(a, "GET /plain"));
    // One `_` per character, not per byte; printable text outside ASCII stays, astral included.
    try testing.expectEqualStrings("a__b__c", try neutralise(a, "a\r\nb\x00\u{202E}c"));
    try testing.expectEqualStrings("caf\u{E9} \u{1F697}_", try neutralise(a, "caf\u{E9} \u{1F697}\x7F"));
    // Not UTF-8: each byte outside printable ASCII.
    try testing.expectEqualStrings("a__~", try neutralise(a, "a\xC3\xFF~"));
}

test "a field is cut at 512 characters with ..." {
    const a = testing.allocator;
    const long = "J" ** 600;
    const line = try formatLine(a, 0, "zig-stdio", "job", 200, null, 1, "J" ** 512, long, null);
    defer a.free(line);
    try testing.expectEqualStrings("1970-01-01T00:00:00.000Z\tzig-stdio\tjob\tjob\t200\t-\t1\t" ++ "J" ** 512 ++ "\t" ++ "J" ** 512 ++ "...\t-\t-\t-", line);
}

test "status is ApiErrors.Status" {
    for ([_]struct { []const u8, u16 }{
        .{ "bad_request", 400 },
        .{ "unauthorized", 401 },
        .{ "forbidden", 403 },
        .{ "job_not_allowed", 403 },
        .{ "job_needs_review", 403 },
        .{ "path_not_allowed", 403 },
        .{ "frame_refused", 403 },
        .{ "telegram_not_allowed", 403 },
        .{ "not_found", 404 },
        .{ "ecu_not_found", 404 },
        .{ "job_not_found", 404 },
        .{ "table_not_found", 404 },
        .{ "file_not_found", 404 },
        .{ "window_not_found", 404 },
        .{ "method_not_allowed", 405 },
        .{ "cable_in_use", 409 },
        .{ "window_minimized", 409 },
        .{ "needs_car", 409 },
        .{ "variant_changed", 409 },
        .{ "sgbd_unreadable", 422 },
        .{ "ediabas_error", 502 },
        .{ "cable_not_found", 502 },
        .{ "cable_unsupported", 502 },
        .{ "cable_permission", 502 },
        .{ "ediabas_unavailable", 503 },
        .{ "not_run", 503 },
        .{ "desktop_unavailable", 503 },
        .{ "capture_busy", 503 },
        .{ "telegram_check_unavailable", 503 },
        .{ "capture_failed", 500 },
        .{ "job_timeout", 504 },
        .{ "internal_error", 500 },
        .{ "Bad_Request", 500 },
        .{ "", 500 },
        .{ "anything", 500 },
    }) |case| {
        testing.expectEqual(case[1], status(case[0])) catch |e| {
            std.debug.print("code: {s}\n", .{case[0]});
            return e;
        };
    }
}

test "append creates the state directory 0700 and the file 0600, then adds lines" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const root = try tmp.dir.realPathFileAlloc(testing.io, ".", a);
    const path = try std.fs.path.join(a, &.{ root, "state", "bimmer-bridge", "audit.log" });

    append(testing.io, path, "one");
    append(testing.io, path, "two");

    try testing.expectEqualStrings("one\ntwo\n", try tmp.dir.readFileAlloc(testing.io, "state/bimmer-bridge/audit.log", a, .unlimited));
    try testing.expectEqual(0o700, (try tmp.dir.statFile(testing.io, "state", .{})).permissions.toMode() & 0o777);
    try testing.expectEqual(0o700, (try tmp.dir.statFile(testing.io, "state/bimmer-bridge", .{})).permissions.toMode() & 0o777);
    try testing.expectEqual(0o600, (try tmp.dir.statFile(testing.io, "state/bimmer-bridge/audit.log", .{})).permissions.toMode() & 0o777);
}

test "append leaves an existing directory's and file's modes as they are" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    try tmp.dir.createDir(testing.io, "state", .fromMode(0o750));
    try tmp.dir.writeFile(testing.io, .{ .sub_path = "state/audit.log", .data = "old\n", .flags = .{ .permissions = .fromMode(0o640) } });
    const path = try std.fs.path.join(a, &.{ try tmp.dir.realPathFileAlloc(testing.io, ".", a), "state", "audit.log" });

    append(testing.io, path, "new");

    try testing.expectEqualStrings("old\nnew\n", try tmp.dir.readFileAlloc(testing.io, "state/audit.log", a, .unlimited));
    try testing.expectEqual(0o750, (try tmp.dir.statFile(testing.io, "state", .{})).permissions.toMode() & 0o777);
    try testing.expectEqual(0o640, (try tmp.dir.statFile(testing.io, "state/audit.log", .{})).permissions.toMode() & 0o777);
}

test "a failed append is reported, not returned" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    // A regular file where the state directory should be.
    try tmp.dir.writeFile(testing.io, .{ .sub_path = "state", .data = "" });
    const path = try std.fs.path.join(a, &.{ try tmp.dir.realPathFileAlloc(testing.io, ".", a), "state", "audit.log" });

    var out: std.Io.Writer.Allocating = .init(a);
    appendOrReport(testing.io, path, "line", &out.writer);
    const want = try std.fmt.allocPrint(a, "ediabasd: cannot write the audit log {s}: ", .{path});
    try testing.expectStringStartsWith(out.written(), want);
    try testing.expectStringEndsWith(out.written(), "\n");
    try testing.expect(out.written().len > want.len + 1);

    // A directory at the file's path.
    try tmp.dir.createDirPath(testing.io, "d/audit.log");
    const dir_path = try std.fs.path.join(a, &.{ try tmp.dir.realPathFileAlloc(testing.io, ".", a), "d", "audit.log" });
    out.clearRetainingCapacity();
    appendOrReport(testing.io, dir_path, "line", &out.writer);
    try testing.expectStringStartsWith(out.written(), "ediabasd: cannot write the audit log ");
}
