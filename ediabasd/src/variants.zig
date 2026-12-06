//! The variant cache the .NET engine keeps in `<state>/variants.json`, read as
//! engine/ediabasd-net/VariantCache.cs reads it: which SGBD a group file (.grp) resolved to at
//! the car, keyed by the group's name and the .grp file's SHA-256; written as VariantCache.Store
//! writes it.

const std = @import("std");
const Allocator = std.mem.Allocator;
const Scanner = std.json.Scanner;
const audit = @import("audit.zig");
const latch = @import("latch.zig");

/// The variant cached for `group` (its name upper-cased) when the entry's sha256 equals
/// `grp_sha256` without case; else null. A file that cannot be read or parsed counts as empty.
/// The variant is given as stored, allocated in `arena`.
pub fn lookup(io: std.Io, arena: Allocator, path: []const u8, group: []const u8, grp_sha256: []const u8) Allocator.Error!?[]const u8 {
    const all = try readAll(io, arena, path);
    for (all.items) |named| {
        if (!std.ascii.eqlIgnoreCase(named.group, group)) continue;
        return if (std.ascii.eqlIgnoreCase(named.entry.sha256, grp_sha256)) named.entry.variant else null;
    }
    return null;
}

/// VariantCache.Read: the file's entries in its order, each group upper-cased; empty when there
/// is no file or it cannot be read or parsed. Allocated in `arena`.
fn readAll(io: std.Io, arena: Allocator, path: []const u8) Allocator.Error!std.ArrayList(Named) {
    if (std.mem.indexOfScalar(u8, path, 0) != null) return .empty;
    const bytes = std.Io.Dir.cwd().readFileAlloc(io, path, arena, .unlimited) catch |e| switch (e) {
        error.OutOfMemory => return error.OutOfMemory,
        else => return .empty,
    };
    // File.ReadAllText reads past a UTF-8 byte order mark.
    const text = if (std.mem.startsWith(u8, bytes, "\xEF\xBB\xBF")) bytes[3..] else bytes;
    return parse(arena, text) catch |e| switch (e) {
        error.OutOfMemory => error.OutOfMemory,
        else => .empty,
    };
}

/// VariantCache.Store: best effort; a failed write is a warning on `log` and nothing else.
/// The cache is read as `lookup` reads it (a file that cannot be read or parsed is empty), the
/// group's entry (its ASCII letters upper-cased) replaced in place or added last, with the
/// hash's ASCII letters lower-cased, and the whole written through a temp file and a rename.
/// Two writers at once: the last rename wins, as in the reference.
pub fn store(io: std.Io, arena: Allocator, path: []const u8, group: []const u8, grp_sha256: []const u8, variant: []const u8, log: ?*std.Io.Writer) void {
    storeOrFail(io, arena, path, group, grp_sha256, variant) catch |e| {
        const w = log orelse return;
        // The group as a name quoted in a message (audit.neutralise), its letters upper-cased.
        const key: []const u8 = if (audit.neutralise(arena, group)) |k| blk: {
            for (k) |*c| c.* = std.ascii.toUpper(c.*);
            break :blk k;
        } else |_| "the group";
        w.print("ediabasd: warning: cannot write the variant cache {s} ({s}); {s} is not remembered\n", .{ path, @errorName(e), key }) catch return;
        w.flush() catch {};
    };
}

fn storeOrFail(io: std.Io, arena: Allocator, path: []const u8, group: []const u8, grp_sha256: []const u8, variant: []const u8) !void {
    if (std.mem.indexOfScalar(u8, path, 0) != null) return error.BadPathName;
    var all = try readAll(io, arena, path);
    const key = try std.ascii.allocUpperString(arena, group);
    const entry: Entry = .{ .sha256 = try std.ascii.allocLowerString(arena, grp_sha256), .variant = variant };
    for (all.items) |*named| {
        if (std.mem.eql(u8, named.group, key)) {
            named.entry = entry;
            break;
        }
    } else try all.append(arena, .{ .group = key, .entry = entry });

    const cwd = std.Io.Dir.cwd();
    const dir = std.fs.path.dirname(path);
    if (dir) |d| _ = try cwd.createDirPathStatus(io, d, .fromMode(0o700));
    var random: [16]u8 = undefined;
    io.random(&random);
    const hex = std.fmt.bytesToHex(random, .lower);
    const temp = if (dir) |d|
        try std.fmt.allocPrint(arena, "{s}" ++ std.fs.path.sep_str ++ ".variants-{s}.tmp", .{ d, &hex })
    else
        try std.fmt.allocPrint(arena, ".variants-{s}.tmp", .{&hex});
    const file = try cwd.createFile(io, temp, .{ .exclusive = true, .permissions = .fromMode(0o600) });
    defer cwd.deleteFile(io, temp) catch {};
    {
        defer file.close(io);
        var buf: [1024]u8 = undefined;
        var w = file.writer(io, &buf);
        writeCache(&w.interface, all.items) catch return w.err orelse error.WriteFailed;
        w.interface.flush() catch return w.err orelse error.WriteFailed;
    }
    try cwd.rename(temp, cwd, path, io);
}

/// The cache as JsonSerializer writes a Dictionary<string, Entry> with WriteIndented: the
/// groups as given (no naming policy on dictionary keys), each entry's keys camelCase, two
/// spaces a level, no newline at the end, strings as the default encoder escapes them.
fn writeCache(w: *std.Io.Writer, all: []const Named) std.Io.Writer.Error!void {
    if (all.len == 0) return w.writeAll("{}");
    try w.writeByte('{');
    for (all, 0..) |named, i| {
        try w.writeAll(if (i == 0) "\n  " else ",\n  ");
        try latch.writeJsonString(w, named.group);
        try w.writeAll(": {\n    \"sha256\": ");
        try latch.writeJsonString(w, named.entry.sha256);
        try w.writeAll(",\n    \"variant\": ");
        try latch.writeJsonString(w, named.entry.variant);
        try w.writeAll("\n  }");
    }
    try w.writeAll("\n}");
}

const Entry = struct { sha256: []const u8, variant: []const u8 };
/// One group's entry, the group upper-cased as Read keys it.
const Named = struct { group: []const u8, entry: Entry };
const ParseError = Scanner.NextError || Scanner.AllocError || Scanner.SkipError || Scanner.PeekError || error{NotACache};

/// The entries in `text`, read as VariantCache.Read reads the file: an object of group names to
/// `{"sha256": ..., "variant": ...}`, extra keys skipped. An entry that is null, or whose sha256
/// or variant is null or absent, is skipped. Any other value of the wrong type fails the whole
/// file, as JsonSerializer throws on it. Two entries for one group name (in any ASCII case) also
/// fail it, as do two of one key in an entry: no answer rather than a guess.
fn parse(arena: Allocator, text: []const u8) ParseError!std.ArrayList(Named) {
    var scanner = Scanner.initCompleteInput(arena, text);
    defer scanner.deinit();
    const max = text.len; // no value is longer than the text it is read from

    var all: std.ArrayList(Named) = .empty;
    var groups: std.StringHashMapUnmanaged(void) = .empty;
    switch (try scanner.next()) {
        .object_begin => {},
        // `null` deserializes to no dictionary: an empty cache.
        .null => return if (try scanner.next() == .end_of_document) all else error.NotACache,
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
        try all.append(arena, .{ .group = upper, .entry = entry });
    }
    if (try scanner.next() != .end_of_document) return error.NotACache;
    return all;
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

// ---- tests: store --------------------------------------------------------------------------

fn mode(s: *State, rel: []const u8) !std.posix.mode_t {
    const st = try s.tmp.dir.statFile(testing.io, rel, .{});
    return st.permissions.toMode() & 0o777;
}

fn chmod(s: *State, rel: []const u8, m: std.posix.mode_t) !void {
    try s.tmp.dir.setFilePermissions(testing.io, rel, .fromMode(m), .{});
}

fn readText(s: *State, rel: []const u8) ![]const u8 {
    return s.tmp.dir.readFileAlloc(testing.io, rel, s.a(), .unlimited);
}

/// The names in the folder `rel`, sorted, joined by spaces.
fn listing(s: *State, rel: []const u8) ![]const u8 {
    var dir = try s.tmp.dir.openDir(testing.io, rel, .{ .iterate = true });
    defer dir.close(testing.io);
    var names: std.ArrayList([]const u8) = .empty;
    var it = dir.iterate();
    while (try it.next(testing.io)) |e| try names.append(s.a(), try s.a().dupe(u8, e.name));
    std.mem.sort([]const u8, names.items, {}, struct {
        fn lt(_: void, x: []const u8, y: []const u8) bool {
            return std.mem.lessThan(u8, x, y);
        }
    }.lt);
    return std.mem.join(s.a(), " ", names.items);
}

/// Whether this process reads a file of mode 0 or writes into a folder of mode 0500 all the
/// same (root, or a file system without modes): the permission tests then show nothing.
fn privileged(s: *State) !bool {
    try s.tmp.dir.writeFile(testing.io, .{ .sub_path = "probe", .data = "" });
    defer s.tmp.dir.deleteFile(testing.io, "probe") catch {};
    try chmod(s, "probe", 0);
    const f = s.tmp.dir.openFile(testing.io, "probe", .{}) catch return false;
    f.close(testing.io);
    return true;
}

fn skipPrivileged(what: []const u8) error{SkipZigTest} {
    std.debug.print("skipped: {s}: this process reads and writes past file modes (root?), so the test would show nothing\n", .{what});
    return error.SkipZigTest;
}

test "store then lookup: the group's ASCII letters upper-cased, the hash lower-cased" {
    const s = try State.init();
    defer s.deinit();
    const io = testing.io;
    const a = s.a();
    const p = try s.path("state/variants.json");

    store(io, a, p, "d_motor", "AA", "N62_TUE2", null);
    try testing.expectEqualStrings("N62_TUE2", (try lookup(io, a, p, "D_MOTOR", "aa")).?);
    try testing.expectEqualStrings("N62_TUE2", (try lookup(io, a, p, "d_motor", "AA")).?);
    try testing.expectEqual(null, try lookup(io, a, p, "D_MOTOR", "bb"));
    // Only ASCII letters change case; the variant is stored as given.
    store(io, a, p, "d_\u{E4}x", "Ab", "Mixed_Case", null);
    try testing.expectEqualStrings(
        \\{
        \\  "D_MOTOR": {
        \\    "sha256": "aa",
        \\    "variant": "N62_TUE2"
        \\  },
        \\  "D_\u00E4X": {
        \\    "sha256": "ab",
        \\    "variant": "Mixed_Case"
        \\  }
        \\}
    , try readText(s, "state/variants.json"));
    try testing.expectEqualStrings("Mixed_Case", (try lookup(io, a, p, "D_\u{E4}X", "AB")).?);
    try testing.expectEqual(null, try lookup(io, a, p, "D_\u{C4}X", "ab"));
}

test "store replaces one group and keeps the others; the file is the reference's text" {
    const s = try State.init();
    defer s.deinit();
    const io = testing.io;
    const a = s.a();
    const p = try s.path("state/variants.json");

    store(io, a, p, "D_MOTOR", "aa", "OLD_VARIANT", null);
    store(io, a, p, "cmd_ident", "0123ABCDEF", "cmd_test1", null);
    // The group keeps its place; only its entry changes.
    store(io, a, p, "d_motor", "aa", "N62_TUE2", null);
    try testing.expectEqualStrings(dotnet_cache, try readText(s, "state/variants.json"));

    // What Read drops is not written back: an entry without both strings, and unknown keys.
    _ = try s.write("{\"A\": {\"sha256\": \"aa\"}, \"B\": null, \"c\": {\"sha256\": \"AB\", \"variant\": \"V\", \"extra\": [1]}}");
    const q = try s.path("variants.json");
    store(io, a, q, "D", "ff", "W", null);
    try testing.expectEqualStrings(
        \\{
        \\  "C": {
        \\    "sha256": "AB",
        \\    "variant": "V"
        \\  },
        \\  "D": {
        \\    "sha256": "ff",
        \\    "variant": "W"
        \\  }
        \\}
    , try readText(s, "variants.json"));
}

test "store: a cache that cannot be read is replaced by one holding the new entry" {
    const s = try State.init();
    defer s.deinit();
    const io = testing.io;
    const a = s.a();
    const one =
        \\{
        \\  "D_MOTOR": {
        \\    "sha256": "aa",
        \\    "variant": "N62_TUE2"
        \\  }
        \\}
    ;
    // VariantCacheTests.CorruptFile_ReadsEmpty_AndIsReplacedOnStore and
    // GroupsThatDifferOnlyInCase_ReadEmpty_AndAreReplacedOnStore.
    for ([_][]const u8{
        "{not json",
        "{\"d_motor\": {\"sha256\": \"aa\", \"variant\": \"A\"}, \"D_MOTOR\": {\"sha256\": \"aa\", \"variant\": \"B\"}, \"OTHER\": {\"sha256\": \"aa\", \"variant\": \"C\"}}",
        "{\"OTHER\": {\"sha256\": \"aa\", \"variant\": [67]}}",
    }) |text| {
        const p = try s.write(text);
        store(io, a, p, "D_MOTOR", "aa", "N62_TUE2", null);
        try testing.expectEqualStrings(one, try readText(s, "variants.json"));
        try testing.expectEqual(null, try lookup(io, a, p, "OTHER", "aa"));
    }

    if (try privileged(s)) return skipPrivileged("a cache file of mode 0");
    const p = try s.write("{\"OTHER\": {\"sha256\": \"aa\", \"variant\": \"C\"}}");
    try chmod(s, "variants.json", 0);
    store(io, a, p, "D_MOTOR", "aa", "N62_TUE2", null);
    try testing.expectEqualStrings(one, try readText(s, "variants.json"));
    try testing.expectEqual(0o600, try mode(s, "variants.json"));
}

test "store: a cache that cannot be written is a warning; lookup still answers from the file" {
    // Review Focus 2.
    const s = try State.init();
    defer s.deinit();
    const io = testing.io;
    const a = s.a();

    // A regular file where the state directory should be (VariantCacheTests.AStoreThatCannotWrite_ThrowsNothing).
    {
        var log: std.Io.Writer.Allocating = .init(testing.allocator);
        defer log.deinit();
        _ = try s.write("");
        const p = try s.path("variants.json/variants.json");
        store(io, a, p, "d_motor", "aa", "N62_TUE2", &log.writer);
        try testing.expectEqual(null, try lookup(io, a, p, "D_MOTOR", "aa"));
        const head = try std.fmt.allocPrint(a, "ediabasd: warning: cannot write the variant cache {s} (", .{p});
        try testing.expect(std.mem.startsWith(u8, log.written(), head));
        try testing.expect(std.mem.endsWith(u8, log.written(), "); D_MOTOR is not remembered\n"));
        try testing.expectEqual(1, std.mem.count(u8, log.written(), "\n"));
        try s.tmp.dir.deleteFile(io, "variants.json");
    }

    if (try privileged(s)) return skipPrivileged("a state directory of mode 0500");

    // A state directory this process may read but not write: the file keeps its entries.
    {
        var log: std.Io.Writer.Allocating = .init(testing.allocator);
        defer log.deinit();
        try s.tmp.dir.createDirPath(io, "ro");
        try s.tmp.dir.writeFile(io, .{ .sub_path = "ro/variants.json", .data = dotnet_cache });
        const p = try s.path("ro/variants.json");
        try chmod(s, "ro", 0o500);
        store(io, a, p, "nve_65", "bb", "NVE_65", &log.writer);
        store(io, a, p, "D_MOTOR", "aa", "CHANGED", &log.writer);
        try testing.expectEqualStrings("N62_TUE2", (try lookup(io, a, p, "D_MOTOR", "aa")).?);
        try testing.expectEqualStrings("cmd_test1", (try lookup(io, a, p, "CMD_IDENT", "0123abcdef")).?);
        try testing.expectEqual(null, try lookup(io, a, p, "NVE_65", "bb"));
        try chmod(s, "ro", 0o700);
        try testing.expectEqualStrings(dotnet_cache, try readText(s, "ro/variants.json"));
        try testing.expectEqualStrings("variants.json", try listing(s, "ro"));
        const head = try std.fmt.allocPrint(a, "ediabasd: warning: cannot write the variant cache {s} (", .{p});
        var lines = std.mem.splitScalar(u8, log.written(), '\n');
        try testing.expect(std.mem.startsWith(u8, lines.next().?, head));
        try testing.expect(std.mem.endsWith(u8, lines.next().?, "); D_MOTOR is not remembered"));
        try testing.expectEqualStrings("", lines.next().?);
        try testing.expectEqual(null, lines.next());
        try testing.expect(std.mem.indexOf(u8, log.written(), "); NVE_65 is not remembered\n") != null);
    }
}

test "store writes through a temp file and a rename, mode 0600" {
    const s = try State.init();
    defer s.deinit();
    const io = testing.io;
    const a = s.a();

    // A new state directory: 0700, the cache 0600, and nothing else left in it.
    const p = try s.path("state/variants.json");
    store(io, a, p, "D_MOTOR", "aa", "N62_TUE2", null);
    try testing.expectEqual(0o700, try mode(s, "state"));
    try testing.expectEqual(0o600, try mode(s, "state/variants.json"));
    try testing.expectEqualStrings("variants.json", try listing(s, "state"));

    // A cache of another mode is replaced, not written in place: a new file (another inode) of
    // mode 0600. Leftover temp files of a writer that crashed (the .NET engine's fixed name, and
    // this engine's) are neither in the way nor read.
    try s.tmp.dir.writeFile(io, .{ .sub_path = "state/variants.json", .data = "{}", .flags = .{ .permissions = .fromMode(0o644) } });
    try chmod(s, "state/variants.json", 0o644);
    try s.tmp.dir.writeFile(io, .{ .sub_path = "state/variants.json.tmp", .data = "{" });
    try s.tmp.dir.writeFile(io, .{ .sub_path = "state/.variants-0123456789abcdef0123456789abcdef.tmp", .data = "{" });
    const before = try s.tmp.dir.statFile(io, "state/variants.json", .{});
    store(io, a, p, "d_motor", "AA", "N62_TUE2", null);
    const after = try s.tmp.dir.statFile(io, "state/variants.json", .{});
    try testing.expect(before.inode != after.inode);
    try testing.expectEqual(0o600, try mode(s, "state/variants.json"));
    try testing.expectEqualStrings(
        \\{
        \\  "D_MOTOR": {
        \\    "sha256": "aa",
        \\    "variant": "N62_TUE2"
        \\  }
        \\}
    , try readText(s, "state/variants.json"));
    try testing.expectEqualStrings(".variants-0123456789abcdef0123456789abcdef.tmp variants.json variants.json.tmp", try listing(s, "state"));
}
