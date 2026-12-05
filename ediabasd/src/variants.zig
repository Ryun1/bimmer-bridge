//! The variant cache the .NET engine keeps in `<state>/variants.json`, read as
//! engine/ediabasd-net/VariantCache.cs reads it: which SGBD a group file (.grp) resolved to at
//! the car, keyed by the group's name and the .grp file's SHA-256. This engine only reads it.

const std = @import("std");
const Allocator = std.mem.Allocator;
const Scanner = std.json.Scanner;

/// The variant cached for `group` (its name upper-cased) when the entry's sha256 equals
/// `grp_sha256` without case; else null. A file that cannot be read or parsed counts as empty.
/// The variant is given as stored, allocated in `arena`.
pub fn lookup(io: std.Io, arena: Allocator, path: []const u8, group: []const u8, grp_sha256: []const u8) Allocator.Error!?[]const u8 {
    if (std.mem.indexOfScalar(u8, path, 0) != null) return null;
    const bytes = std.Io.Dir.cwd().readFileAlloc(io, path, arena, .unlimited) catch |e| switch (e) {
        error.OutOfMemory => return error.OutOfMemory,
        else => return null,
    };
    // File.ReadAllText reads past a UTF-8 byte order mark.
    const text = if (std.mem.startsWith(u8, bytes, "\xEF\xBB\xBF")) bytes[3..] else bytes;
    const entry = find(arena, text, group) catch |e| switch (e) {
        error.OutOfMemory => return error.OutOfMemory,
        else => return null,
    } orelse return null;
    return if (std.ascii.eqlIgnoreCase(entry.sha256, grp_sha256)) entry.variant else null;
}

const Entry = struct { sha256: []const u8, variant: []const u8 };
const ParseError = Scanner.NextError || Scanner.AllocError || Scanner.SkipError || Scanner.PeekError || error{NotACache};

/// The entry for `group` in `text`, read as VariantCache.Read reads the file: an object of
/// group names to `{"sha256": ..., "variant": ...}`, extra keys skipped. An entry that is null,
/// or whose sha256 or variant is null or absent, is skipped. Any other value of the wrong type
/// fails the whole file, as JsonSerializer throws on it. Two entries for one group name (in any
/// ASCII case) also fail it, as do two of one key in an entry: no answer rather than a guess.
fn find(arena: Allocator, text: []const u8, group: []const u8) ParseError!?Entry {
    var scanner = Scanner.initCompleteInput(arena, text);
    defer scanner.deinit();
    const max = text.len; // no value is longer than the text it is read from

    var found: ?Entry = null;
    var groups: std.StringHashMapUnmanaged(void) = .empty;
    switch (try scanner.next()) {
        .object_begin => {},
        // `null` deserializes to no dictionary: an empty cache.
        .null => return if (try scanner.next() == .end_of_document) null else error.NotACache,
        else => return error.NotACache,
    }
    while (true) {
        const name = switch (try scanner.nextAllocMax(arena, .alloc_always, max)) {
            .allocated_string => |s| s,
            .object_end => break,
            else => return error.NotACache,
        };
        const upper = try std.ascii.allocUpperString(arena, name);
        if ((try groups.getOrPut(arena, upper)).found_existing) return error.NotACache;
        const entry = try readEntry(arena, &scanner, max) orelse continue;
        if (std.ascii.eqlIgnoreCase(upper, group)) found = entry;
    }
    if (try scanner.next() != .end_of_document) return error.NotACache;
    return found;
}

/// One group's entry: null for JSON null or a missing string; NotACache for any other shape.
fn readEntry(arena: Allocator, scanner: *Scanner, max: usize) ParseError!?Entry {
    switch (try scanner.next()) {
        .object_begin => {},
        .null => return null,
        else => return error.NotACache,
    }
    var sha256: ?[]const u8 = null;
    var variant: ?[]const u8 = null;
    var keys: std.StringHashMapUnmanaged(void) = .empty;
    while (true) {
        const name = switch (try scanner.nextAllocMax(arena, .alloc_always, max)) {
            .allocated_string => |s| s,
            .object_end => break,
            else => return error.NotACache,
        };
        if ((try keys.getOrPut(arena, name)).found_existing) return error.NotACache;
        if (std.mem.eql(u8, name, "sha256")) {
            sha256 = try optionalString(arena, scanner, max);
        } else if (std.mem.eql(u8, name, "variant")) {
            variant = try optionalString(arena, scanner, max);
        } else {
            try scanner.skipValue();
        }
    }
    return .{ .sha256 = sha256 orelse return null, .variant = variant orelse return null };
}

/// A string token's text, null for JSON null; any other value (std.json's array of byte values
/// included) fails the file.
fn optionalString(arena: Allocator, scanner: *Scanner, max: usize) ParseError!?[]const u8 {
    switch (try scanner.peekNextTokenType()) {
        .null => {
            _ = try scanner.next();
            return null;
        },
        .string => return (try scanner.nextAllocMax(arena, .alloc_always, max)).allocated_string,
        else => return error.NotACache,
    }
}

// ---- tests ---------------------------------------------------------------------------------

const testing = std.testing;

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

    fn write(self: *State, text: []const u8) ![]const u8 {
        try self.tmp.dir.writeFile(testing.io, .{ .sub_path = "variants.json", .data = text });
        return self.path("variants.json");
    }
};

/// As VariantCache.Store("d_motor", "aa", "N62_TUE2") and Store("CMD_IDENT", <hash>, "cmd_test1")
/// write it: the group upper-cased, the hash lower-cased, camelCase, indented.
const dotnet_cache =
    \\{
    \\  "D_MOTOR": {
    \\    "sha256": "aa",
    \\    "variant": "N62_TUE2"
    \\  },
    \\  "CMD_IDENT": {
    \\    "sha256": "0123abcdef",
    \\    "variant": "cmd_test1"
    \\  }
    \\}
;

test "a cache the .NET engine wrote gives the variant for the group and hash in any case" {
    const s = try State.init();
    defer s.deinit();
    const p = try s.write(dotnet_cache);
    const a = s.a();
    try testing.expectEqualStrings("N62_TUE2", (try lookup(testing.io, a, p, "D_MOTOR", "aa")).?);
    try testing.expectEqualStrings("N62_TUE2", (try lookup(testing.io, a, p, "d_motor", "AA")).?);
    try testing.expectEqualStrings("cmd_test1", (try lookup(testing.io, a, p, "Cmd_Ident", "0123ABCDEF")).?);
    try testing.expectEqual(null, try lookup(testing.io, a, p, "D_MOTOR", "bb"));
    try testing.expectEqual(null, try lookup(testing.io, a, p, "D_MOTOR", ""));
    try testing.expectEqual(null, try lookup(testing.io, a, p, "NVE_65", "aa"));

    // A group name stored in another case is matched upper-cased, as Read upper-cases keys.
    _ = try s.write("{\"d_motor\": {\"sha256\": \"AA\", \"variant\": \"N62_TUE2\", \"extra\": 1}}");
    try testing.expectEqualStrings("N62_TUE2", (try lookup(testing.io, a, p, "D_MOTOR", "aa")).?);
}

test "an entry without both strings is skipped" {
    const s = try State.init();
    defer s.deinit();
    const a = s.a();
    const p = try s.write(
        \\{"A": {"sha256": "aa"}, "B": {"variant": "V"}, "C": {"sha256": null, "variant": "V"},
        \\ "D": {"sha256": "aa", "variant": null}, "E": null, "F": {"sha256": "aa", "variant": "F1"}}
    );
    for ([_][]const u8{ "A", "B", "C", "D", "E" }) |g| try testing.expectEqual(null, try lookup(testing.io, a, p, g, "aa"));
    try testing.expectEqualStrings("F1", (try lookup(testing.io, a, p, "F", "aa")).?);
}

test "a file that cannot be read or parsed is an empty cache" {
    const s = try State.init();
    defer s.deinit();
    const a = s.a();
    try testing.expectEqual(null, try lookup(testing.io, a, try s.path("variants.json"), "D_MOTOR", "aa"));
    try testing.expectEqual(null, try lookup(testing.io, a, try s.path("state/variants.json"), "D_MOTOR", "aa"));
    const good = "\"D_MOTOR\": {\"sha256\": \"aa\", \"variant\": \"N62_TUE2\"}";
    for ([_][]const u8{
        "",
        "not json",
        "{not json",
        "[]",
        "null",
        "{" ++ good ++ ",}",
        "{" ++ good ++ "} // c",
        // A value of the wrong type anywhere fails the whole file, as JsonSerializer throws.
        "{" ++ good ++ ", \"X\": 1}",
        "{" ++ good ++ ", \"X\": {\"sha256\": 1, \"variant\": \"V\"}}",
        "{" ++ good ++ ", \"X\": {\"sha256\": \"aa\", \"variant\": [65]}}",
        "{\"D_MOTOR\": {\"sha256\": [97, 97], \"variant\": \"N62_TUE2\"}}",
        "{\"D_MOTOR\": {\"sha256\": \"aa\", \"variant\": [78]}}",
        // Two entries for one group (in any case): no answer rather than a guess.
        "{" ++ good ++ ", " ++ good ++ "}",
        "{" ++ good ++ ", \"d_motor\": {\"sha256\": \"aa\", \"variant\": \"OTHER\"}}",
        "{\"D_MOTOR\": {\"sha256\": \"aa\", \"sha256\": \"aa\", \"variant\": \"N62_TUE2\"}}",
    }) |text| {
        const p = try s.write(text);
        testing.expectEqual(null, try lookup(testing.io, a, p, "D_MOTOR", "aa")) catch |e| {
            std.debug.print("text: {s}\n", .{text});
            return e;
        };
    }

    // A directory at the path.
    try s.tmp.dir.createDir(testing.io, "dir.json", .default_dir);
    try testing.expectEqual(null, try lookup(testing.io, a, try s.path("dir.json"), "D_MOTOR", "aa"));
}
