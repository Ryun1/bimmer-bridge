//! The configured Ecu folder on disk, as reference/engine/Core/EcuFolder.cs reads it:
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
/// the file, but it cannot be opened or read. `Ambiguous`: two or more files of the name and type
/// asked for differ only by letter case (a case-sensitive folder, Linux): none is chosen, because
/// the case of a request comes from the caller or a group file, not from the folder, and the
/// engine's approvals are pinned to one file's contents. `GroupAsPrg`: the file chosen is a
/// `.prg` whose header gives file type 0, a group (README D71): refused as Unreadable is, so
/// that nothing screens it as an SGBD or resolves the group through a `.prg` name.
pub const ReadError = error{ TooLarge, Unreadable, FolderUnreadable, Ambiguous, GroupAsPrg, OutOfMemory };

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
/// neither exists or `ecu` is not a plain SGBD name (1 to 64 of A-Z, a-z, 0-9, _, -), so nothing
/// with a path separator or a dot reaches the file system. Ambiguous when two or more files of
/// the type chosen match (a .prg still wins over two .grp files). One listing, so the file
/// chosen is the file opened. Allocated in `arena`.
pub fn readSgbd(io: std.Io, arena: Allocator, ecu_path: []const u8, ecu: []const u8) ReadError!?SgbdBytes {
    return readSgbdLinks(io, arena, ecu_path, ecu, .follow);
}

/// How a symbolic link in the Ecu folder is judged. `follow`: as the file it points to (the
/// listing and describe, as EcuFolder.cs reads the folder). `missing`: it is not there, wherever
/// it points, as the interpreter's loader judges it (README D31, sgbdEntry): the job service's
/// screen and the engine runner's group check use this, so that what is screened is the file
/// the engine runs (ruling P5-R25).
pub const Links = enum { follow, missing };

/// readSgbd, with symbolic links judged as `links` says. With `missing` the chosen file is
/// opened as the loader opens it (O_NOFOLLOW, O_NONBLOCK; anything but a regular file is
/// Unreadable). A .prg of at least 0x14 bytes whose header gives file type 0 is GroupAsPrg.
pub fn readSgbdLinks(io: std.Io, arena: Allocator, ecu_path: []const u8, ecu: []const u8, links: Links) ReadError!?SgbdBytes {
    return readChosen(io, arena, ecu_path, ecu, links, .whole);
}

/// readSgbdLinks(.missing) for a caller that wants a group's bytes only (the engine runner's
/// group check): the same file chosen and the same errors, a .grp read whole, but a .prg read
/// no further than its header's type field (GroupAsPrg as readSgbdLinks gives it, TooLarge
/// and Unreadable as its whole read would) and answered null, as no file is.
pub fn readGroup(io: std.Io, arena: Allocator, ecu_path: []const u8, ecu: []const u8) ReadError!?SgbdBytes {
    return readChosen(io, arena, ecu_path, ecu, .missing, .group);
}

/// readSgbdLinks, and readGroup with `want` .group.
fn readChosen(io: std.Io, arena: Allocator, ecu_path: []const u8, ecu: []const u8, links: Links, want: enum { whole, group }) ReadError!?SgbdBytes {
    if (!plainName(ecu)) return null;
    var dir = std.Io.Dir.cwd().openDir(io, ecu_path, .{ .iterate = true }) catch return error.FolderUnreadable;
    defer dir.close(io);

    // The first match of each type, and how many there are.
    var prg: Matches = .{};
    var grp: Matches = .{};
    var it = dir.iterate();
    while (it.next(io) catch return error.FolderUnreadable) |entry| {
        const f = ecuFile(entry.name) orelse continue;
        if (!std.ascii.eqlIgnoreCase(f.name, ecu) or !isThere(io, dir, entry, links)) continue;
        try (if (std.mem.eql(u8, f.type, "prg")) &prg else &grp).add(arena, entry.name);
    }
    // A .prg wins over a .grp of the same name, as when EDIABAS loads it.
    const chosen, const kind: []const u8 = if (prg.count > 0) .{ prg, "prg" } else if (grp.count > 0) .{ grp, "grp" } else return null;
    const entry = try chosen.only();
    if (want == .group and prg.count > 0) {
        // `links` is .missing (readGroup): the .prg opened as below, its type field read.
        var buf: [0x14]u8 = undefined;
        const head = readSgbdEntryHead(io, dir, entry, &buf) catch |e| switch (e) {
            error.TooLarge => return error.TooLarge,
            else => return error.Unreadable,
        };
        if (head.len >= 0x14 and std.mem.readInt(u32, head[0x10..0x14], .little) == 0) return error.GroupAsPrg;
        return null;
    }
    const data = switch (links) {
        .follow => try readEntry(io, arena, dir, entry),
        .missing => readSgbdEntry(io, arena, dir, entry) catch |e| switch (e) {
            error.OutOfMemory => return error.OutOfMemory,
            error.TooLarge => return error.TooLarge,
            else => return error.Unreadable,
        },
    };
    // The interpreter decides "group" by the header (GetFileType), not the extension: a .prg
    // of type 0 would be resolved as a group, so it is refused here (README D71). One shorter
    // than the type field is left as it is: the parser and the interpreter refuse it.
    if (prg.count > 0 and data.len >= 0x14 and std.mem.readInt(u32, data[0x10..0x14], .little) == 0) return error.GroupAsPrg;
    return .{ .name = entry[0 .. entry.len - ".prg".len], .type = kind, .data = data };
}

/// EcuFolder.Exists: whether the folder holds `ecu`.prg or `ecu`.grp, matched without ASCII
/// case as readSgbd matches it, a file or a link to one (never a directory). Two that differ
/// only by case count: reading one then refuses them as Ambiguous. False for a name readSgbd
/// would not take, or a folder that cannot be listed.
pub fn exists(io: std.Io, ecu_path: []const u8, ecu: []const u8) bool {
    return existsLinks(io, ecu_path, ecu, .follow);
}

/// exists, with symbolic links judged as `links` says (readSgbdLinks).
pub fn existsLinks(io: std.Io, ecu_path: []const u8, ecu: []const u8, links: Links) bool {
    if (!plainName(ecu)) return false;
    var dir = std.Io.Dir.cwd().openDir(io, ecu_path, .{ .iterate = true }) catch return false;
    defer dir.close(io);
    var it = dir.iterate();
    while (it.next(io) catch return false) |entry| {
        const f = ecuFile(entry.name) orelse continue;
        if (std.ascii.eqlIgnoreCase(f.name, ecu) and isThere(io, dir, entry, links)) return true;
    }
    return false;
}

/// Whether `entry` counts as a file: isFile when links are followed, sgbdEntry when a link is
/// missing. A cancel is an entry that is not there.
fn isThere(io: std.Io, dir: std.Io.Dir, entry: std.Io.Dir.Entry, links: Links) bool {
    return switch (links) {
        .follow => isFile(io, dir, entry),
        .missing => sgbdEntry(io, dir, entry) catch false,
    };
}

/// readFile's errors: ReadError's, and Canceled, the task's cancel request delivered to one of
/// its Io calls, handed on as it is (the interpreter's job ends cancelled; ruling R-fopencancel).
pub const FileReadError = ReadError || error{Canceled};

/// The bytes of the file `file_name` (`NAME.prg` or `NAME.grp`, NAME a plain SGBD name as
/// readSgbd takes it) in `dir`, the name and the extension matched without ASCII case,
/// read-only: the interpreter's SGBD loader. Null when there is no such file or `file_name` is
/// not of that form; Ambiguous when two or more match. An entry that is a symbolic link, wherever
/// it points, is not there (README D31, sgbdEntry). `dir` must be open for iteration. Allocated
/// in `arena`.
pub fn readFile(io: std.Io, arena: Allocator, dir: std.Io.Dir, file_name: []const u8) FileReadError!?[]u8 {
    return readFilePart(io, arena, dir, file_name, null);
}

/// readFile, and with `head` set the file found read no further than `head.len` bytes, into
/// `head` (fewer when the file is shorter; TooLarge and a short read as the whole read's).
pub fn readFilePart(io: std.Io, arena: Allocator, dir: std.Io.Dir, file_name: []const u8, head: ?[]u8) FileReadError!?[]u8 {
    const want = ecuFile(file_name) orelse return null;
    if (!plainName(want.name)) return null;
    const entry = try findWith(io, dir, file_name, try arena.alloc(u8, file_name.len), sgbdEntry) orelse return null;
    return readFound(io, arena, dir, entry, head);
}

/// Canceled: the task's cancel request was delivered to one of findFile's Io calls; it is
/// handed on, never taken for a folder that cannot be listed or a file that is not there.
pub const FindError = error{ FolderUnreadable, Ambiguous, Canceled };

/// The one entry of `dir` whose name is `file_name` matched without ASCII case, a regular file
/// or a link to one (never a directory): its name as on disk, written into `out` (at least
/// `file_name.len` bytes: a match has its length). Null when there is none; Ambiguous when two
/// or more match (names that differ only by letter case, a case-sensitive folder). `dir` must be
/// open for iteration. The lookup readFile (the interpreter's SGBD loader) and the interpreter's
/// user files (interp/files.zig) share, so both follow one rule for case.
pub fn findFile(io: std.Io, dir: std.Io.Dir, file_name: []const u8, out: []u8) FindError!?[]u8 {
    return findWith(io, dir, file_name, out, fileEntry);
}

/// Whether `name`.prg is in the folder as the interpreter's loader finds an SGBD (letter case as
/// D16, a symbolic link not there as D31), without reading it: what upstream opens for a group's
/// variant (EdiabasNet.cs:5378). False for a name plainName refuses (D30, D32). Ambiguous when
/// two such files differ only by case.
pub fn prgExists(io: std.Io, ecu_path: []const u8, name: []const u8) FindError!bool {
    if (!plainName(name)) return false;
    var buf: [64 + ".prg".len]u8 = undefined;
    const file_name = std.fmt.bufPrint(&buf, "{s}.prg", .{name}) catch return false;
    var dir = std.Io.Dir.cwd().openDir(io, ecu_path, .{ .iterate = true }) catch return error.FolderUnreadable;
    defer dir.close(io);
    var out: [buf.len]u8 = undefined;
    return try findWith(io, dir, file_name, &out, sgbdEntry) != null;
}

/// findFile, the entries that count chosen by `usable`: fileEntry (user files, D22) or sgbdEntry
/// (SGBD and group files, D31). The case rule (D16) is the same for both.
fn findWith(io: std.Io, dir: std.Io.Dir, file_name: []const u8, out: []u8, comptime usable: fn (std.Io, std.Io.Dir, std.Io.Dir.Entry) error{Canceled}!bool) FindError!?[]u8 {
    var count: usize = 0;
    var it = dir.iterate();
    while (it.next(io) catch |e| return canceledOr(e, error.FolderUnreadable)) |entry| {
        if (!std.ascii.eqlIgnoreCase(entry.name, file_name) or !try usable(io, dir, entry)) continue;
        if (count == 0) @memcpy(out[0..entry.name.len], entry.name); // as long as file_name
        count += 1;
    }
    if (count == 0) return null;
    if (count > 1) return error.Ambiguous;
    return out[0..file_name.len];
}

/// The names of `dir`'s entries that are regular files and not symbolic links (sgbdEntry), as on
/// disk: what readListed looks an SGBD or group file up in, taken once so that many lookups list
/// the folder once (interp/container.zig's DirLoader keeps it for an open SGBD; SGBD lookups
/// only, never user files). `dir` must be open for iteration. Allocated in `arena`.
pub fn listFiles(io: std.Io, arena: Allocator, dir: std.Io.Dir) (FindError || Allocator.Error)![]const []const u8 {
    var names: std.ArrayList([]const u8) = .empty;
    var it = dir.iterate();
    while (it.next(io) catch |e| return canceledOr(e, error.FolderUnreadable)) |entry| {
        if (!try sgbdEntry(io, dir, entry)) continue;
        try names.append(arena, try arena.dupe(u8, entry.name));
    }
    return names.items;
}

/// findFile over a listing listFiles took: the one name matched without ASCII case, null when
/// none, Ambiguous when two or more.
pub fn findListed(names: []const []const u8, file_name: []const u8) error{Ambiguous}!?[]const u8 {
    var found: ?[]const u8 = null;
    for (names) |n| {
        if (!std.ascii.eqlIgnoreCase(n, file_name)) continue;
        if (found != null) return error.Ambiguous;
        found = n;
    }
    return found;
}

/// readFile, the name looked up in a listing listFiles took of `dir` instead of in the folder.
pub fn readListed(io: std.Io, arena: Allocator, dir: std.Io.Dir, names: []const []const u8, file_name: []const u8) FileReadError!?[]u8 {
    return readListedPart(io, arena, dir, names, file_name, null);
}

/// readListed, `head` as readFilePart takes it.
pub fn readListedPart(io: std.Io, arena: Allocator, dir: std.Io.Dir, names: []const []const u8, file_name: []const u8, head: ?[]u8) FileReadError!?[]u8 {
    const want = ecuFile(file_name) orelse return null;
    if (!plainName(want.name)) return null;
    const entry = try findListed(names, file_name) orelse return null;
    return readFound(io, arena, dir, entry, head);
}

/// The SGBD or group file `entry` (readSgbdEntry), whole or its first `head.len` bytes; null
/// when it is not a regular file.
fn readFound(io: std.Io, arena: Allocator, dir: std.Io.Dir, entry: []const u8, head: ?[]u8) FileReadError!?[]u8 {
    var file = openSgbdEntry(io, dir, entry) catch |e| switch (e) {
        error.NotRegular => return null,
        else => |other| return other,
    };
    defer file.close(io);
    return if (head) |buf| try readOpenHead(io, file, buf) else try readOpen(io, arena, file);
}

/// The entries of a listing that match one name and type without case: the first, kept, and
/// how many.
const Matches = struct {
    first: []const u8 = "",
    count: usize = 0,

    fn add(m: *Matches, arena: Allocator, entry: []const u8) Allocator.Error!void {
        if (m.count == 0) m.first = try arena.dupe(u8, entry);
        m.count += 1;
    }

    /// The one entry; Ambiguous when there are more (names that differ only by letter case).
    fn only(m: Matches) error{Ambiguous}![]const u8 {
        return if (m.count == 1) m.first else error.Ambiguous;
    }
};

/// The bytes of the file `entry` names in `dir`. describe's reads (readSgbd): a cancel there is
/// an unreadable file, as it always was.
fn readEntry(io: std.Io, arena: Allocator, dir: std.Io.Dir, entry: []const u8) ReadError![]u8 {
    return readEntryCancelable(io, arena, dir, entry) catch |e| switch (e) {
        error.Canceled => error.Unreadable,
        else => |other| other,
    };
}

/// The bytes of the SGBD or group file `entry` names in `dir`, opened without following a
/// symbolic link (O_NOFOLLOW on Linux and macOS alike: a link swapped in after the listing fails
/// the open, ELOOP, Unreadable; it is never followed) and without blocking (O_NONBLOCK: a FIFO
/// swapped in opens at once instead of waiting for a writer). NotRegular when what was opened is
/// not a regular file (a FIFO or a device swapped in after the listing): the callers answer it as
/// a missing file. README D31. The open is a plain openat, not an Io call, so a cancel is not
/// delivered to it (it does not wait); the stat right after it is the first cancelation point.
fn readSgbdEntry(io: std.Io, arena: Allocator, dir: std.Io.Dir, entry: []const u8) (FileReadError || error{NotRegular})![]u8 {
    var file = try openSgbdEntry(io, dir, entry);
    defer file.close(io);
    return readOpen(io, arena, file);
}

/// readSgbdEntry, the file read no further than `buf.len` bytes (readOpenHead).
fn readSgbdEntryHead(io: std.Io, dir: std.Io.Dir, entry: []const u8, buf: []u8) (FileReadError || error{NotRegular})![]u8 {
    var file = try openSgbdEntry(io, dir, entry);
    defer file.close(io);
    return readOpenHead(io, file, buf);
}

/// readSgbdEntry's open and its check that what was opened is a regular file. The caller closes
/// the file.
fn openSgbdEntry(io: std.Io, dir: std.Io.Dir, entry: []const u8) (FileReadError || error{NotRegular})!std.Io.File {
    const fd = std.posix.openat(dir.handle, entry, .{ .ACCMODE = .RDONLY, .NOFOLLOW = true, .NONBLOCK = true, .NOCTTY = true, .CLOEXEC = true }, 0) catch
        return error.Unreadable;
    // O_NONBLOCK stays set, which changes nothing for the regular file that alone is read.
    var file: std.Io.File = .{ .handle = fd, .flags = .{ .nonblocking = false } };
    errdefer file.close(io);
    const st = file.stat(io) catch |e| return canceledOr(e, error.Unreadable);
    if (st.kind != .file) return error.NotRegular;
    return file;
}

/// readEntry with a cancel handed on.
fn readEntryCancelable(io: std.Io, arena: Allocator, dir: std.Io.Dir, entry: []const u8) FileReadError![]u8 {
    var file = dir.openFile(io, entry, .{}) catch |e| return canceledOr(e, error.Unreadable);
    defer file.close(io);
    return readOpen(io, arena, file);
}

/// The bytes of the open file `file`, at most sgbd.max_file_bytes of them (TooLarge past that,
/// before anything is read), allocated in `a`. Canceled: the task's cancel request was
/// delivered to a read, handed on.
pub fn readOpen(io: std.Io, a: Allocator, file: std.Io.File) error{ TooLarge, Unreadable, OutOfMemory, Canceled }![]u8 {
    const len = file.length(io) catch |e| return canceledOr(e, error.Unreadable);
    if (len > sgbd.max_file_bytes) return error.TooLarge;
    const data = try a.alloc(u8, @intCast(len)); // at most max_file_bytes
    errdefer a.free(data);
    const got = file.readPositionalAll(io, data, 0) catch |e| return canceledOr(e, error.Unreadable);
    if (got != data.len) return error.Unreadable;
    return data;
}

/// The first `buf.len` bytes of the open file `file` (all of it when it is shorter), in `buf`,
/// checked as readOpen checks the whole: TooLarge past sgbd.max_file_bytes before anything is
/// read, Unreadable when fewer bytes come than the length promised.
pub fn readOpenHead(io: std.Io, file: std.Io.File, buf: []u8) error{ TooLarge, Unreadable, Canceled }![]u8 {
    const len = file.length(io) catch |e| return canceledOr(e, error.Unreadable);
    if (len > sgbd.max_file_bytes) return error.TooLarge;
    const want = buf[0..@intCast(@min(len, buf.len))]; // at most buf.len
    const got = file.readPositionalAll(io, want, 0) catch |e| return canceledOr(e, error.Unreadable);
    if (got != want.len) return error.Unreadable;
    return want;
}

/// error.Canceled when `e` is it (a cancel is handed on, never mistaken for a failure of the
/// file system), else the error `otherwise`.
pub fn canceledOr(e: anyerror, otherwise: anytype) (@TypeOf(otherwise) || error{Canceled}) {
    return if (e == error.Canceled) error.Canceled else otherwise;
}

/// The name and type of a .prg or .grp file name (the extension matched without ASCII case,
/// the name everything before the last dot, as Path.GetFileNameWithoutExtension), else null.
fn ecuFile(file_name: []const u8) ?EcuFile {
    const dot = std.mem.lastIndexOfScalar(u8, file_name, '.') orelse return null;
    const ext = file_name[dot..];
    const kind: []const u8 = if (std.ascii.eqlIgnoreCase(ext, ".prg")) "prg" else if (std.ascii.eqlIgnoreCase(ext, ".grp")) "grp" else return null;
    return .{ .name = file_name[0..dot], .type = kind };
}

/// A regular file, or a link to one; never a directory. list and readSgbd (describe's): a
/// cancel there is an entry that is not a file, as it always was.
fn isFile(io: std.Io, dir: std.Io.Dir, entry: std.Io.Dir.Entry) bool {
    return fileEntry(io, dir, entry) catch false;
}

/// isFile, a cancel delivered to the stat handed on.
fn fileEntry(io: std.Io, dir: std.Io.Dir, entry: std.Io.Dir.Entry) error{Canceled}!bool {
    return switch (entry.kind) {
        .file => true,
        .sym_link, .unknown => (dir.statFile(io, entry.name, .{}) catch |e| {
            if (e == error.Canceled) return error.Canceled;
            return false;
        }).kind == .file,
        else => false,
    };
}

/// An entry the SGBD loader may open (README D31): a regular file, never a symbolic link,
/// wherever it points (in the folder, outside it, to a folder, a device or nothing). The kind
/// the listing gives, or, when it gives none, the entry's own (not followed). A cancel delivered
/// to the stat is handed on.
fn sgbdEntry(io: std.Io, dir: std.Io.Dir, entry: std.Io.Dir.Entry) error{Canceled}!bool {
    return switch (entry.kind) {
        .file => true,
        .unknown => (dir.statFile(io, entry.name, .{ .follow_symlinks = false }) catch |e| {
            if (e == error.Canceled) return error.Canceled;
            return false;
        }).kind == .file,
        else => false,
    };
}

/// The longest SGBD name the folder lookup takes (plainName, README D32), and each part of a user
/// file's name (plainFileName). The built-in policy's namePattern caps a request's names at the
/// same length (engine_runner.zig's screenedFor holds the two together).
pub const max_name_len = 64;

/// An SGBD name as the folder lookup takes it (README D32): 1 to 64 of A-Z, a-z, 0-9, `_` and
/// `-`. The hyphen is in because EdiabasLib opens such a file (a group's variant `a-x` is
/// `a-x.prg`, EdiabasNet.cs ResolveSgbdFile :5378 and OpenSgbdFs :3932) and it is no path
/// syntax; a separator, a dot, a space and NUL stay out.
pub fn plainName(name: []const u8) bool {
    return plainChars(name, "-");
}

/// A user file's name as the interpreter's fopen may open it (interp/files.zig): NAME or
/// NAME.EXT, each part 1 to 64 of A-Z, a-z, 0-9, `_` and `-`. So no path separator of either
/// kind, no `.` or `..`, no drive letter, no NUL and no empty name reaches the file system.
pub fn plainFileName(name: []const u8) bool {
    const dot = std.mem.lastIndexOfScalar(u8, name, '.') orelse return plainChars(name, "-");
    return plainChars(name[0..dot], "-") and plainChars(name[dot + 1 ..], "-");
}

/// 1 to 64 of A-Z, a-z, 0-9, `_` and the bytes of `more`.
fn plainChars(name: []const u8, comptime more: []const u8) bool {
    if (name.len < 1 or name.len > max_name_len) return false;
    for (name) |c| {
        if (!std.ascii.isAlphanumeric(c) and c != '_' and std.mem.indexOfScalar(u8, more, c) == null) return false;
    }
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
const caseSensitive = @import("testing/ecu.zig").caseSensitive;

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

test "readSgbdLinks: a .prg with file type 0 is GroupAsPrg; the same bytes as .grp are a group" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var f = try Folder.init(a);
    defer f.deinit();
    // The header's file type is the u32 little-endian at 0x10: 0 a group, 1 an SGBD.
    const group_bytes = [_]u8{0} ** 0x14;
    var sgbd_bytes = [_]u8{0} ** 0x14;
    sgbd_bytes[0x10] = 1;
    try f.file("X.prg", &group_bytes);
    try f.file("Y.prg", &sgbd_bytes);
    // Shorter than the header's type field: the folder reader keeps it as a .prg (the parser
    // and the interpreter refuse it).
    try f.file("S.prg", &([_]u8{0} ** 0x13));

    for ([_]Links{ .follow, .missing }) |links| {
        try testing.expectError(error.GroupAsPrg, readSgbdLinks(testing.io, a, f.path, "X", links));
        const y = (try readSgbdLinks(testing.io, a, f.path, "y", links)) orelse return error.TestUnexpectedResult;
        try testing.expectEqualStrings("prg", y.type);
        try testing.expectEqualSlices(u8, &sgbd_bytes, y.data);
        const s = (try readSgbdLinks(testing.io, a, f.path, "S", links)) orelse return error.TestUnexpectedResult;
        try testing.expectEqualStrings("prg", s.type);
    }

    // The same bytes named .grp are a group, read as they are.
    try f.tmp.dir.deleteFile(testing.io, "X.prg");
    try f.file("X.grp", &group_bytes);
    for ([_]Links{ .follow, .missing }) |links| {
        const x = (try readSgbdLinks(testing.io, a, f.path, "x", links)) orelse return error.TestUnexpectedResult;
        try testing.expectEqualStrings("X", x.name);
        try testing.expectEqualStrings("grp", x.type);
        try testing.expectEqualSlices(u8, &group_bytes, x.data);
    }
}

test "readGroup: the file readSgbdLinks(.missing) chooses and its errors; a .grp whole, a .prg null" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var f = try Folder.init(a);
    defer f.deinit();
    const group_bytes = [_]u8{0} ** 0x14 ++ "group body".*;
    var sgbd_bytes = [_]u8{0} ** 0x30;
    sgbd_bytes[0x10] = 1;
    try f.file("X.prg", &group_bytes); // GroupAsPrg
    try f.file("Y.prg", &sgbd_bytes); // an SGBD
    try f.file("S.prg", &([_]u8{0} ** 0x13)); // shorter than the type field
    try f.file("G.grp", &group_bytes); // a group
    try f.file("B.prg", &sgbd_bytes); // a .prg wins over a .grp
    try f.file("B.grp", &group_bytes);
    try f.tmp.dir.createDirPath(testing.io, "D.grp"); // not a file: not there
    var big = try f.tmp.dir.createFile(testing.io, "BIG.prg", .{});
    defer big.close(testing.io);
    try big.setLength(testing.io, sgbd.max_file_bytes + 1);

    for ([_][]const u8{ "x", "Y", "s", "g", "B", "D", "big", "NOPE", "a.b" }) |name| {
        const whole = readSgbdLinks(testing.io, a, f.path, name, .missing);
        const group = readGroup(testing.io, a, f.path, name);
        if (whole) |w| {
            const g = try group;
            if (w != null and std.mem.eql(u8, w.?.type, "grp")) {
                try testing.expectEqualStrings(w.?.name, g.?.name);
                try testing.expectEqualStrings("grp", g.?.type);
                try testing.expectEqualSlices(u8, w.?.data, g.?.data);
            } else try testing.expectEqual(null, g);
        } else |e| try testing.expectError(e, group);
    }
    try testing.expectError(error.GroupAsPrg, readGroup(testing.io, a, f.path, "X"));
    try testing.expectError(error.TooLarge, readGroup(testing.io, a, f.path, "BIG"));
    try testing.expectEqualSlices(u8, &group_bytes, (try readGroup(testing.io, a, f.path, "G")).?.data);
}

test "readFilePart and readListedPart: the file readFile and readListed find, read no further than asked" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var f = try Folder.init(a);
    defer f.deinit();
    try f.file("Long.prg", "0123456789abcdefghijklmnop");
    try f.file("short.PRG", "0123");
    var big = try f.tmp.dir.createFile(testing.io, "BIG.prg", .{});
    defer big.close(testing.io);
    try big.setLength(testing.io, sgbd.max_file_bytes + 1);
    const names = try listFiles(testing.io, a, f.tmp.dir);
    var buf: [0x14]u8 = undefined;
    for ([_]bool{ false, true }) |listed| {
        const part = struct {
            fn part(dir: std.Io.Dir, al: Allocator, ns: []const []const u8, l: bool, name: []const u8, b: []u8) FileReadError!?[]u8 {
                return if (l) readListedPart(testing.io, al, dir, ns, name, b) else readFilePart(testing.io, al, dir, name, b);
            }
        }.part;
        try testing.expectEqualStrings("0123456789abcdefghij", (try part(f.tmp.dir, a, names, listed, "long.prg", &buf)).?);
        try testing.expectEqualStrings("0123", (try part(f.tmp.dir, a, names, listed, "SHORT.prg", &buf)).?);
        try testing.expectEqual(null, try part(f.tmp.dir, a, names, listed, "none.prg", &buf));
        try testing.expectEqual(null, try part(f.tmp.dir, a, names, listed, "long.txt", &buf));
        try testing.expectError(error.TooLarge, part(f.tmp.dir, a, names, listed, "big.prg", &buf));
    }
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

test "README D32: a name with a hyphen is found, without case, as EdiabasLib opens a variant such as a-x.prg" {
    // EdiabasLib lower-cases a group's VARIANTE, appends .prg and opens Path.Combine(EcuPath,
    // it) (EdiabasNet.cs ResolveSgbdFile :5378, OpenSgbdFs :3932): a variant whose file name
    // holds a hyphen opens there, so it is found here too. A hyphen is no path syntax.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var f = try Folder.init(a);
    defer f.deinit();
    try f.file("A-X.prg", &.{7});
    for ([_][]const u8{ "a-x", "A-X", "a-X" }) |name| {
        const got = (try readSgbd(testing.io, a, f.path, name)) orelse return error.TestUnexpectedResult;
        try testing.expectEqualStrings("A-X", got.name);
        try testing.expectEqualSlices(u8, &.{7}, got.data);
        try testing.expect(exists(testing.io, f.path, name));
        try testing.expect((try readSgbdLinks(testing.io, a, f.path, name, .missing)) != null);
    }
    var dir = try std.Io.Dir.cwd().openDir(testing.io, f.path, .{ .iterate = true });
    defer dir.close(testing.io);
    try testing.expectEqualSlices(u8, &.{7}, (try readFile(testing.io, a, dir, "a-x.prg")) orelse return error.TestUnexpectedResult);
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

test "readSgbd: one file is found whatever the case of its name or its extension" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var f = try Folder.init(a);
    defer f.deinit();
    try f.file("E60.PRG", &.{1});
    try f.file("TMode.prg", &.{2});
    try testing.expectEqualStrings("E60", (try readSgbd(testing.io, a, f.path, "e60")).?.name);
    try testing.expectEqualSlices(u8, &.{2}, (try readSgbd(testing.io, a, f.path, "TMODE")).?.data);
}

test "readSgbd: two .prg files that differ only by case are Ambiguous" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var f = try Folder.init(a);
    defer f.deinit();
    if (!try caseSensitive(testing.io, f.tmp.dir)) return error.SkipZigTest;
    try f.file("nve_65.prg", &.{1});
    try f.file("NVE_65.PRG", &.{2});
    // Neither the case of the request nor the order of the listing picks one.
    try testing.expectError(error.Ambiguous, readSgbd(testing.io, a, f.path, "NVE_65"));
    try testing.expectError(error.Ambiguous, readSgbd(testing.io, a, f.path, "nve_65"));
}

test "readSgbd: a .prg still wins over two .grp files that differ only by case" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var f = try Folder.init(a);
    defer f.deinit();
    if (!try caseSensitive(testing.io, f.tmp.dir)) return error.SkipZigTest;
    try f.file("x.grp", &.{1});
    try f.file("X.GRP", &.{2});
    try f.file("X.prg", &.{3});
    try testing.expectEqualSlices(u8, &.{3}, (try readSgbd(testing.io, a, f.path, "x")).?.data);
    try f.tmp.dir.deleteFile(testing.io, "X.prg");
    try testing.expectError(error.Ambiguous, readSgbd(testing.io, a, f.path, "x"));
}

test "readFile: two files of the name and type that differ only by case are Ambiguous" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var f = try Folder.init(a);
    defer f.deinit();
    if (!try caseSensitive(testing.io, f.tmp.dir)) return error.SkipZigTest;
    try f.file("base1.prg", &.{1});
    try f.file("BASE1.prg", &.{2});
    try f.file("base1.grp", &.{3});
    try testing.expectError(error.Ambiguous, readFile(testing.io, a, f.tmp.dir, "base1.prg"));
    try testing.expectEqualSlices(u8, &.{3}, (try readFile(testing.io, a, f.tmp.dir, "BASE1.GRP")).?);
}

test "list: files that differ only by case are both listed" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var f = try Folder.init(a);
    defer f.deinit();
    if (!try caseSensitive(testing.io, f.tmp.dir)) return error.SkipZigTest;
    try f.file("x.prg", "");
    try f.file("X.prg", "");
    try testing.expectEqual(@as(usize, 2), (try list(testing.io, a, f.path, null, max_entries)).?.count);
}

test "README D31: the SGBD loader takes no symbolic link, wherever it points; user files' lookup still follows one" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var f = try Folder.init(a);
    defer f.deinit();
    try f.tmp.dir.createDirPath(testing.io, "ecu/sub.prg");
    try f.tmp.dir.createDirPath(testing.io, "outside");
    try f.file("ecu/real.prg", &.{1});
    try f.file("ecu/real.grp", &.{2});
    try f.file("outside/far.prg", &.{3});
    var ecu = try f.tmp.dir.openDir(testing.io, "ecu", .{ .iterate = true });
    defer ecu.close(testing.io);
    try ecu.symLink(testing.io, "real.prg", "inside.prg", .{});
    try ecu.symLink(testing.io, "../outside/far.prg", "out.prg", .{});
    try ecu.symLink(testing.io, "sub.prg", "dir.prg", .{ .is_directory = true });
    try ecu.symLink(testing.io, "/dev/null", "null.prg", .{});
    try ecu.symLink(testing.io, "nowhere.prg", "dangling.prg", .{});
    try ecu.symLink(testing.io, "real.grp", "group.grp", .{});

    // The regular files are found, by both lookups.
    try testing.expectEqualSlices(u8, &.{1}, (try readFile(testing.io, a, ecu, "REAL.PRG")).?);
    try testing.expectEqualSlices(u8, &.{2}, (try readFile(testing.io, a, ecu, "real.grp")).?);
    const names = try listFiles(testing.io, a, ecu);
    std.mem.sort([]const u8, @constCast(names), {}, struct {
        fn lt(_: void, x: []const u8, y: []const u8) bool {
            return std.mem.order(u8, x, y) == .lt;
        }
    }.lt);
    try testing.expectEqual(@as(usize, 2), names.len);
    try testing.expectEqualStrings("real.grp", names[0]);
    try testing.expectEqualStrings("real.prg", names[1]);
    // Every link is a file that is not there, as is the folder.
    for ([_][]const u8{ "inside.prg", "out.prg", "dir.prg", "null.prg", "dangling.prg", "group.grp", "sub.prg" }) |n| {
        try testing.expectEqual(null, try readFile(testing.io, a, ecu, n));
        try testing.expectEqual(null, try readListed(testing.io, a, ecu, names, n));
    }
    // A link swapped in after the listing is not followed: the open fails.
    try testing.expectError(error.Unreadable, readSgbdEntry(testing.io, a, ecu, "inside.prg"));
    try testing.expectError(error.Unreadable, readSgbdEntry(testing.io, a, ecu, "out.prg"));
    // D22 is unchanged: the user files' lookup takes a link to a file (files.zig checks where it
    // leads on the handle it opens).
    var buf: [16]u8 = undefined;
    try testing.expectEqualStrings("inside.prg", (try findFile(testing.io, ecu, "INSIDE.PRG", &buf)).?);
    try testing.expectEqualStrings("out.prg", (try findFile(testing.io, ecu, "out.prg", &buf)).?);
}

test "README D31: a FIFO swapped in under an SGBD's name after the listing is a missing file, and its open does not wait for a writer" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var f = try Folder.init(a);
    defer f.deinit();
    try f.file("x.prg", &.{1});
    const names = try listFiles(testing.io, a, f.tmp.dir);
    try testing.expectEqual(@as(usize, 1), names.len);
    try f.tmp.dir.deleteFile(testing.io, "x.prg");
    const fifo = try std.fmt.allocPrintSentinel(a, "{s}/x.prg", .{f.path}, 0);
    try testing.expectEqual(@as(c_int, 0), mkfifo(fifo, 0o600));
    // A loader that waits in open (no O_NONBLOCK) for a writer would hang the test: after a
    // second the watchdog opens the FIFO for writing, which only succeeds while a reader has it
    // open, and closes it again, which ends that reader's wait; then the test fails on `waited`.
    var w: Watchdog = .{ .path = fifo };
    const thread = try std.Thread.spawn(.{}, Watchdog.run, .{&w});
    const got = readListed(testing.io, a, f.tmp.dir, names, "x.prg");
    w.done.store(true, .release);
    thread.join();
    try testing.expect(!w.waited.load(.acquire));
    try testing.expectEqual(null, try got);
    // readFile lists the folder again, and its listing (sgbdEntry) already leaves the FIFO out,
    // so it never opens it: its NotRegular branch is reached only when the swap falls between
    // its own listing and its open, which no test times. That open is readSgbdEntry, the one
    // readListed took above; called directly, it refuses the FIFO without waiting.
    try testing.expectError(error.NotRegular, readSgbdEntry(testing.io, a, f.tmp.dir, "x.prg"));
}

pub extern "c" fn mkfifo(path: [*:0]const u8, mode: std.c.mode_t) c_int;

/// Ends a reader's wait in a FIFO's open: after about a second, and every 20 ms after that
/// until `done`, it opens the FIFO for writing without blocking (which succeeds only while a
/// reader holds it open) and closes it at once, setting `waited`.
pub const Watchdog = struct {
    path: [:0]const u8,
    done: std.atomic.Value(bool) = .init(false),
    waited: std.atomic.Value(bool) = .init(false),

    pub fn run(w: *Watchdog) void {
        var ticks: usize = 0;
        while (!w.done.load(.acquire)) : (ticks += 1) {
            testing.io.sleep(.fromMilliseconds(20), .awake) catch {};
            if (ticks < 50 or w.done.load(.acquire)) continue;
            const fd = std.posix.openatZ(std.posix.AT.FDCWD, w.path, .{ .ACCMODE = .WRONLY, .NONBLOCK = true, .CLOEXEC = true }, 0) catch continue;
            w.waited.store(true, .release);
            _ = std.c.close(fd);
        }
    }
};

test "README D31: a link beside a regular file of the same name in another case does not make it Ambiguous" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var f = try Folder.init(a);
    defer f.deinit();
    if (!try caseSensitive(testing.io, f.tmp.dir)) return error.SkipZigTest;
    try f.file("x.prg", &.{1});
    try f.tmp.dir.symLink(testing.io, "x.prg", "X.PRG", .{});
    try testing.expectEqualSlices(u8, &.{1}, (try readFile(testing.io, a, f.tmp.dir, "X.prg")).?);
}
