//! The refusal latch the .NET engine keeps in `<state>/latch.json`, read as
//! engine/ediabasd-net/RefusalLatch.cs reads it. While the file exists every job is refused.
//! This engine sends nothing (D1), so it reads and clears the latch but never sets one.

const std = @import("std");
const Allocator = std.mem.Allocator;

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

/// A state directory under .zig-cache/tmp.
const State = struct {
    tmp: testing.TmpDir,
    arena: std.heap.ArenaAllocator,
    dir: []const u8,

    fn init() !*State {
        const s = try testing.allocator.create(State);
        errdefer testing.allocator.destroy(s);
        s.tmp = testing.tmpDir(.{});
        s.arena = std.heap.ArenaAllocator.init(testing.allocator);
        s.dir = try s.tmp.dir.realPathFileAlloc(testing.io, ".", s.arena.allocator());
        return s;
    }

    fn deinit(self: *State) void {
        self.tmp.cleanup();
        self.arena.deinit();
        testing.allocator.destroy(self);
    }

    fn a(self: *State) Allocator {
        return self.arena.allocator();
    }

    fn path(self: *State, rel: []const u8) ![]const u8 {
        return std.fs.path.join(self.a(), &.{ self.dir, rel });
    }

    fn write(self: *State, rel: []const u8, text: []const u8) ![]const u8 {
        try self.tmp.dir.writeFile(testing.io, .{ .sub_path = rel, .data = text });
        return self.path(rel);
    }
};

/// As RefusalLatch.Set writes RefusalLatchTests.Info(): camelCase, indented.
const dotnet_latch =
    \\{
    \\  "at": "2026-11-30T21:05:09Z",
    \\  "ecu": "NVE_65",
    \\  "job": "FS_LESEN",
    \\  "what": "send",
    \\  "reason": "service",
    \\  "concept": "010F",
    \\  "frame": "83 12 F1 14 FF FF 98",
    \\  "frameLength": 7
    \\}
;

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
    const p = try s.write("latch.json", dotnet_latch);
    try testing.expect(try clear(testing.io, p));
    try testing.expectEqual(null, try read(testing.io, s.a(), p));
    try testing.expect(!try clear(testing.io, p));
    try testing.expect(!try clear(testing.io, try s.path("state/latch.json")));
}
