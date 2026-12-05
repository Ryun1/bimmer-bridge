//! The configured Ecu folder on disk, as vm-agent/EdiabasAgent.Core/EcuFolder.cs reads it:
//! lists the SGBD (`.prg`) and group (`.grp`) files, and reads one file's bytes, read-only.

const std = @import("std");
const sgbd = @import("sgbd.zig");
const Allocator = std.mem.Allocator;

pub const max_entries = 5000;

/// One SGBD or group file: `name` as on disk without the extension, `type` "prg" or "grp".
pub const EcuFile = struct { name: []const u8, type: []const u8 };

/// The answer to `ecus`: `count` is files.len; `truncated` says there were more than `max`.
pub const Listing = struct { ecuPath: []const u8, count: usize, truncated: bool, files: []const EcuFile };

/// An SGBD or group file's bytes: `name` as on disk (without the extension), `type` "prg" or "grp".
pub const SgbdBytes = struct { name: []const u8, type: []const u8, data: []u8 };

/// `FolderUnreadable`: the Ecu folder itself cannot be listed. `Unreadable`: the listing showed
/// the file, but it cannot be opened or read.
pub const ReadError = error{ TooLarge, Unreadable, FolderUnreadable, OutOfMemory };

/// The .prg and .grp files in `ecu_path` whose name contains `filter` (without ASCII case; the
/// caller has checked it is printable ASCII), ordered by name without case and then by type,
/// at most `max` of them. Null when the folder cannot be read. Allocated in `arena`.
pub fn list(io: std.Io, arena: Allocator, ecu_path: []const u8, filter: ?[]const u8, max: usize) Allocator.Error!?Listing {
    var dir = std.Io.Dir.cwd().openDir(io, ecu_path, .{ .iterate = true }) catch return null;
    defer dir.close(io);
    var all: std.ArrayList(EcuFile) = .empty;
    var it = dir.iterate();
    while (it.next(io) catch return null) |entry| {
        const f = ecuFile(entry.name) orelse continue;
        if (filter) |needle| {
            if (needle.len > 0 and std.ascii.findIgnoreCase(f.name, needle) == null) continue;
        }
        if (!isFile(io, dir, entry)) continue;
        try all.append(arena, .{ .name = try arena.dupe(u8, f.name), .type = f.type });
    }
    // Stable, as LINQ's OrderBy is.
    std.mem.sort(EcuFile, all.items, {}, before);
    const n = @min(max, all.items.len);
    return .{ .ecuPath = try arena.dupe(u8, ecu_path), .count = n, .truncated = all.items.len > n, .files = all.items[0..n] };
}

/// The bytes of `ecu`.prg, else `ecu`.grp, matched without ASCII case, read-only. Null when
/// neither exists or `ecu` is not a plain SGBD name (1 to 64 of A-Z, a-z, 0-9, _), so nothing
/// with a path separator or a dot reaches the file system. One listing, so the file chosen is
/// the file opened. Allocated in `arena`.
pub fn readSgbd(io: std.Io, arena: Allocator, ecu_path: []const u8, ecu: []const u8) ReadError!?SgbdBytes {
    if (!plainName(ecu)) return null;
    var dir = std.Io.Dir.cwd().openDir(io, ecu_path, .{ .iterate = true }) catch return error.FolderUnreadable;
    defer dir.close(io);

    var found: ?struct { entry: []const u8, file: EcuFile } = null;
    var it = dir.iterate();
    while (it.next(io) catch return error.FolderUnreadable) |entry| {
        const f = ecuFile(entry.name) orelse continue;
        if (!std.ascii.eqlIgnoreCase(f.name, ecu) or !isFile(io, dir, entry)) continue;
        // A .prg wins over a .grp of the same name, as when EDIABAS loads it.
        if (found) |prev| if (std.mem.eql(u8, prev.file.type, "prg") or std.mem.eql(u8, f.type, "grp")) continue;
        const name = try arena.dupe(u8, entry.name);
        found = .{ .entry = name, .file = .{ .name = name[0..f.name.len], .type = f.type } };
    }
    const chosen = found orelse return null;
    return .{ .name = chosen.file.name, .type = chosen.file.type, .data = try readEntry(io, arena, dir, chosen.entry) };
}

/// The bytes of the file `file_name` (`NAME.prg` or `NAME.grp`, NAME a plain SGBD name as
/// readSgbd takes it) in `dir`, the name and the extension matched without ASCII case,
/// read-only. Null when there is no such file or `file_name` is not of that form. `dir` must be
/// open for iteration. Allocated in `arena`.
pub fn readFile(io: std.Io, arena: Allocator, dir: std.Io.Dir, file_name: []const u8) ReadError!?[]u8 {
    const want = ecuFile(file_name) orelse return null;
    if (!plainName(want.name)) return null;
    var it = dir.iterate();
    while (it.next(io) catch return error.FolderUnreadable) |entry| {
        const f = ecuFile(entry.name) orelse continue;
        if (!std.mem.eql(u8, f.type, want.type) or !std.ascii.eqlIgnoreCase(f.name, want.name) or !isFile(io, dir, entry)) continue;
        return try readEntry(io, arena, dir, try arena.dupe(u8, entry.name));
    }
    return null;
}

/// The bytes of the file `entry` names in `dir`.
fn readEntry(io: std.Io, arena: Allocator, dir: std.Io.Dir, entry: []const u8) ReadError![]u8 {
    var file = dir.openFile(io, entry, .{}) catch return error.Unreadable;
    defer file.close(io);
    const len = file.length(io) catch return error.Unreadable;
    if (len > sgbd.max_file_bytes) return error.TooLarge;
    const data = try arena.alloc(u8, @intCast(len));
    const got = file.readPositionalAll(io, data, 0) catch return error.Unreadable;
    if (got != data.len) return error.Unreadable;
    return data;
}

/// The name and type of a .prg or .grp file name (the extension matched without ASCII case,
/// the name everything before the last dot, as Path.GetFileNameWithoutExtension), else null.
fn ecuFile(file_name: []const u8) ?EcuFile {
    const dot = std.mem.lastIndexOfScalar(u8, file_name, '.') orelse return null;
    const ext = file_name[dot..];
    const kind: []const u8 = if (std.ascii.eqlIgnoreCase(ext, ".prg")) "prg" else if (std.ascii.eqlIgnoreCase(ext, ".grp")) "grp" else return null;
    return .{ .name = file_name[0..dot], .type = kind };
}

/// A regular file, or a link to one; never a directory.
fn isFile(io: std.Io, dir: std.Io.Dir, entry: std.Io.Dir.Entry) bool {
    return switch (entry.kind) {
        .file => true,
        .sym_link, .unknown => (dir.statFile(io, entry.name, .{}) catch return false).kind == .file,
        else => false,
    };
}

fn plainName(name: []const u8) bool {
    if (name.len < 1 or name.len > 64) return false;
    for (name) |c| if (!std.ascii.isAlphanumeric(c) and c != '_') return false;
    return true;
}

/// By name compared as OrdinalIgnoreCase compares (ASCII upper case, so `_` sorts after the
/// letters), then by type in byte order.
fn before(_: void, a: EcuFile, b: EcuFile) bool {
    const n = @min(a.name.len, b.name.len);
    for (a.name[0..n], b.name[0..n]) |x, y| {
        const ux = std.ascii.toUpper(x);
        const uy = std.ascii.toUpper(y);
        if (ux != uy) return ux < uy;
    }
    if (a.name.len != b.name.len) return a.name.len < b.name.len;
    return std.mem.order(u8, a.type, b.type) == .lt;
}

// ---- tests ---------------------------------------------------------------------------------

const testing = std.testing;

/// A fresh folder under .zig-cache/tmp, with its absolute path.
const Folder = struct {
    tmp: testing.TmpDir,
    path: []const u8,

    fn init(arena: std.mem.Allocator) !Folder {
        var tmp = testing.tmpDir(.{ .iterate = true });
        errdefer tmp.cleanup();
        return .{ .tmp = tmp, .path = try tmp.dir.realPathFileAlloc(testing.io, ".", arena) };
    }

    fn deinit(self: *Folder) void {
        self.tmp.cleanup();
    }

    fn file(self: *Folder, name: []const u8, data: []const u8) !void {
        try self.tmp.dir.writeFile(testing.io, .{ .sub_path = name, .data = data });
    }
};

test "list: .prg and .grp files only, by name without case and then by type" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var f = try Folder.init(a);
    defer f.deinit();
    try f.file("a.prg", "");
    try f.file("B.PRG", "");
    try f.file("c.Grp", "");
    try f.file("notes.txt", "");
    try f.tmp.dir.createDir(testing.io, "d.prg", .default_dir);

    const all = (try list(testing.io, a, f.path, null, max_entries)).?;
    try testing.expectEqualStrings(f.path, all.ecuPath);
    try testing.expectEqual(3, all.count);
    try testing.expect(!all.truncated);
    const want = [_]EcuFile{ .{ .name = "a", .type = "prg" }, .{ .name = "B", .type = "prg" }, .{ .name = "c", .type = "grp" } };
    for (want, all.files) |w, got| {
        try testing.expectEqualStrings(w.name, got.name);
        try testing.expectEqualStrings(w.type, got.type);
    }

    const b = (try list(testing.io, a, f.path, "b", max_entries)).?;
    try testing.expectEqual(1, b.count);
    try testing.expectEqualStrings("B", b.files[0].name);
}

test "list: names compare as upper case, so an underscore sorts after a letter, and grp before prg" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var f = try Folder.init(a);
    defer f.deinit();
    try f.file("n62_tue.prg", "");
    try f.file("N62A.prg", "");
    try f.file("x.prg", "");
    try f.file("x.grp", "");

    const all = (try list(testing.io, a, f.path, null, max_entries)).?;
    const want = [_]EcuFile{ .{ .name = "N62A", .type = "prg" }, .{ .name = "n62_tue", .type = "prg" }, .{ .name = "x", .type = "grp" }, .{ .name = "x", .type = "prg" } };
    try testing.expectEqual(want.len, all.count);
    for (want, all.files) |w, got| {
        try testing.expectEqualStrings(w.name, got.name);
        try testing.expectEqualStrings(w.type, got.type);
    }
}

test "list: at most max files, and truncated says there were more" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var f = try Folder.init(a);
    defer f.deinit();
    for (0..max_entries + 1) |i| {
        var buf: [16]u8 = undefined;
        try f.file(try std.fmt.bufPrint(&buf, "e{d:0>5}.prg", .{i}), "");
    }
    const r = (try list(testing.io, a, f.path, null, max_entries)).?;
    try testing.expectEqual(max_entries, r.count);
    try testing.expectEqual(max_entries, r.files.len);
    try testing.expect(r.truncated);
    try testing.expectEqualStrings("e00000", r.files[0].name);
}

test "list: a folder that does not exist is null" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var f = try Folder.init(a);
    defer f.deinit();
    const missing = try std.fs.path.join(a, &.{ f.path, "nope" });
    try testing.expect((try list(testing.io, a, missing, null, max_entries)) == null);
}

test "readSgbd: a .prg wins over a .grp, the name matched whole and without case" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var f = try Folder.init(a);
    defer f.deinit();
    try f.file("x.grp", &.{1});
    try f.file("X.PRG", &.{ 2, 3 });
    try f.file("X2.prg", &.{4});

    const prg = (try readSgbd(testing.io, a, f.path, "X")).?;
    try testing.expectEqualStrings("X", prg.name);
    try testing.expectEqualStrings("prg", prg.type);
    try testing.expectEqualSlices(u8, &.{ 2, 3 }, prg.data);

    try f.tmp.dir.deleteFile(testing.io, "X.PRG");
    const grp = (try readSgbd(testing.io, a, f.path, "X")).?;
    try testing.expectEqualStrings("x", grp.name);
    try testing.expectEqualStrings("grp", grp.type);
    try testing.expectEqualSlices(u8, &.{1}, grp.data);

    try testing.expect((try readSgbd(testing.io, a, f.path, "NOPE")) == null);
}

test "readFile: the name and extension matched without case, the extension as given" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var f = try Folder.init(a);
    defer f.deinit();
    try f.file("x.grp", &.{1});
    try f.file("X.PRG", &.{ 2, 3 });
    try f.tmp.dir.createDir(testing.io, "d.prg", .default_dir);

    try testing.expectEqualSlices(u8, &.{ 2, 3 }, (try readFile(testing.io, a, f.tmp.dir, "x.prg")).?);
    try testing.expectEqualSlices(u8, &.{1}, (try readFile(testing.io, a, f.tmp.dir, "X.Grp")).?);
    for ([_][]const u8{ "y.prg", "x", "x.txt", "../x.prg", "a.b.prg", "d.prg" }) |name| {
        try testing.expect((try readFile(testing.io, a, f.tmp.dir, name)) == null);
    }
}

test "readSgbd: a name that is not a plain SGBD name never reaches the folder" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var f = try Folder.init(a);
    defer f.deinit();
    try f.file("a.b.prg", "");
    try f.tmp.dir.createDir(testing.io, "d.prg", .default_dir);
    const long = "A" ** 65;
    for ([_][]const u8{ "", "..", "../x", "a.b", "a b", long }) |name| {
        try testing.expect((try readSgbd(testing.io, a, f.path, name)) == null);
    }
    // A directory named like an SGBD is not a file.
    try testing.expect((try readSgbd(testing.io, a, f.path, "d")) == null);
}

test "readSgbd: a folder that cannot be listed is FolderUnreadable, not a file that cannot be read" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var f = try Folder.init(a);
    defer f.deinit();
    const missing = try std.fs.path.join(a, &.{ f.path, "nope" });
    try testing.expectError(error.FolderUnreadable, readSgbd(testing.io, a, missing, "X"));
    // A regular file where the folder should be cannot be listed either.
    try f.file("plain", "");
    const plain = try std.fs.path.join(a, &.{ f.path, "plain" });
    try testing.expectError(error.FolderUnreadable, readSgbd(testing.io, a, plain, "X"));
}

test "readSgbd: a file over the SGBD size limit is refused before it is read" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var f = try Folder.init(a);
    defer f.deinit();
    var big = try f.tmp.dir.createFile(testing.io, "BIG.prg", .{});
    defer big.close(testing.io);
    try big.setLength(testing.io, sgbd.max_file_bytes + 1);
    try testing.expectError(error.TooLarge, readSgbd(testing.io, a, f.path, "big"));
}
