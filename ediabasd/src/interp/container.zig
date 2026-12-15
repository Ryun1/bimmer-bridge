//! The run-time view of an SGBD: what EdiabasLib reads when it opens a file to run a job
//! (EdiabasNet.OpenSgbdFs, EdiabasNet.cs:3926): the files it uses, its version, string register
//! size and file type, and the job list merged with the jobs of the files it uses. A port of
//! ReadAllUses (:4687), ReadVersionInfos (:4724), ReadAllJobs (:4838) and GetJobList (:4897),
//! with GetFileType (:5408) and ResolveSgbdFile (:5321) for how a name becomes a file.
//!
//! This reads the header fields itself, not through sgbd.parse: a file EdiabasLib runs must not
//! be refused because the stricter describe-time reader dislikes its info section. It checks
//! what EdiabasLib's reads would fail on, and nothing more: every read is bounds-checked, and a
//! read EdiabasLib would make past the end of the file is NotSgbd here. It does not check the
//! magic, nor a job's code offset (Unit.byte gives null outside the file).
//!
//! Layout as EdiabasLib reads it (header fields are plain little-endian int32s; "XORed" is
//! every byte XOR 0xF7, wherever it lies, as ReadAndDecryptBytes does):
//! - 0x10 the file type (1 a .prg, 0 a group file); 0x18 the string register size (0 is 1024).
//! - 0x7C the uses list (none when negative): a plain int32 count, then 0x100-byte XORed names.
//! - 0x94 the version info (none when negative): 0x6C XORed bytes, BipVersion in the first three.
//! - 0x88 the job table (none when negative): a plain int32 count, then 0x44-byte XORed entries
//!   (the name in 0x40 bytes, then the uint32 offset of the job's code).
//! Names are Windows-1252, trimmed of trailing NULs only (TrimEnd('\0')), and kept as UTF-8.
//!
//! Uses are read one level deep, as ReadAllJobs reads them: only the opened file's list; a used
//! file's own uses, version and tables are never read.

const std = @import("std");
const sgbd = @import("../sgbd.zig");
const ecu_folder = @import("../ecu_folder.zig");
const win1252 = @import("../win1252.zig");
const Allocator = std.mem.Allocator;

/// Ambiguous: two files in the folder have the name asked for in different letter case (a
/// case-sensitive folder, Linux; ecu_folder.ReadError.Ambiguous). Unlike NotSgbd and
/// FileNotFound it is never left out: a used file that is ambiguous fails the open, so a job
/// never runs without base jobs it would have had, nor with one of the two picked by the listing.
/// Canceled: the task's cancel request was delivered to one of the loader's Io calls; it is
/// handed on, never taken for a missing file (ruling R-fopencancel: tabsetex in a job ends it
/// cancelled), and an open it reaches fails with it.
pub const Error = error{ NotSgbd, FileNotFound, Ambiguous, OutOfMemory, Canceled };

/// Why open() failed, for the file opened: the reason it is NotSgbd, FileNotFound or Ambiguous.
pub const Diagnostic = struct { message: []const u8 = "" };

/// One file: the SGBD itself or one it uses.
pub const Unit = struct {
    /// The file's name with its extension, as EdiabasLib names it: lower-cased
    /// (ToLower(InvariantCulture), EdiabasNet.cs:5327 and :4844); the loader matched it without case.
    name: []const u8,
    /// The whole file, still XORed.
    data: []const u8,
    /// 0x10 (GetFileType, :5408): 1 a .prg, 0 a group.
    file_type: u32,
    /// 0x18 as GetJobList reads it (:4899), 0 read as 1024: a job's ArraySize.
    string_size: u32,
    /// BipVersion (ReadVersionInfos, :4749): the first three bytes of the version info; 0 when
    /// the version offset is negative, and for a used file (not read). The trace's
    /// "Version BIP=…, EDIABAS=…" line prints it twice: that line formats {0} for both (:5647).
    bip_version: u32,
    /// 0x7C, the names as written (ReadAllUses, :4687). Not read for a used file: empty.
    uses: []const []const u8,

    /// The decoded byte at `at`, null past the end. The only way code is read.
    pub fn byte(self: *const Unit, at: u32) ?u8 {
        if (at >= self.data.len) return null;
        return self.data[at] ^ sgbd.xor;
    }
};

pub const Job = struct { name: []const u8, unit: u16, offset: u32 };

pub const Program = struct {
    /// [0] is the file opened, then the files it uses in its uses list's order; a used file that
    /// is missing or cannot be read is left out (ReadAllJobs logs it and goes on, :4855, :4862),
    /// and one listed again (or the opened file itself) is not loaded twice: every job it has
    /// is already present, so it would add none.
    units: []const Unit,
    /// Own jobs first, then each used file's; a name already present is left out, and a used
    /// file's INITIALISIERUNG and ENDE always (ReadAllJobs, :4872 to :4890).
    jobs: []const Job,

    /// A job by name, case-insensitive, as GetJobInfo (:3732) looks it up.
    pub fn job(self: *const Program, name: []const u8) ?*const Job {
        for (self.jobs) |*j| {
            if (win1252.eqlIgnoreCase(j.name, name)) return j;
        }
        return null;
    }
};

/// Reads a file of the Ecu folder by the name EdiabasLib opens it by (`name.prg` or
/// `name.grp`, lower-cased). FileNotFound when there is none; NotSgbd when it cannot be one
/// (larger than sgbd.max_file_bytes); Ambiguous when two files differ only by letter case.
pub const Loader = struct {
    ctx: *anyopaque,
    loadFn: *const fn (ctx: *anyopaque, arena: Allocator, name: []const u8) Error![]const u8,
    /// A new open begins (the engine calls it before it resolves or opens an SGBD): a loader
    /// that answers from a listing of the folder lists it again at its next lookup. Null: the
    /// loader keeps nothing between lookups.
    forgetFn: ?*const fn (ctx: *anyopaque) void = null,
    /// The first `buf.len` bytes of `name` (fewer when it is shorter), into `buf`: the file
    /// found, and every error, as loadFn finds and answers it, the file read no further (the
    /// engine's GetFileType reads the type field at 0x10). Null: `head` takes them from
    /// loadFn's bytes, as a loader that holds its files in memory gives them.
    headFn: ?*const fn (ctx: *anyopaque, arena: Allocator, name: []const u8, buf: []u8) Error![]const u8 = null,

    pub fn dir(d: *DirLoader) Loader {
        return .{ .ctx = d, .loadFn = DirLoader.load, .forgetFn = DirLoader.forget, .headFn = DirLoader.head };
    }

    fn load(self: Loader, arena: Allocator, name: []const u8) Error![]const u8 {
        return self.loadFn(self.ctx, arena, name);
    }

    /// headFn, or loadFn's bytes up to `buf.len`.
    pub fn head(self: Loader, arena: Allocator, name: []const u8, buf: []u8) Error![]const u8 {
        if (self.headFn) |f| return f(self.ctx, arena, name, buf);
        const data = try self.loadFn(self.ctx, arena, name);
        const n = @min(data.len, buf.len);
        @memcpy(buf[0..n], data[0..n]);
        return buf[0..n];
    }

    pub fn forget(self: Loader) void {
        if (self.forgetFn) |f| f(self.ctx);
    }
};

/// The Ecu folder on disk: the file `name` names, matched without case as ecu_folder.zig matches
/// names (ecu_folder.readFile). `dir` must be open for iteration.
///
/// With `cache` set, the folder is listed at most once per open SGBD (ruling F16): at the first
/// lookup after Loader.forget, into `cache` (reset there), and every later lookup (the uses list,
/// tabsetex) is answered from that listing; only the file found is opened and read. So an SGBD
/// whose uses list names thousands of files costs one listing, not one per name. A file added
/// or removed after the listing is not seen until the next open (README D28). Without
/// `cache`, each lookup lists the folder (ecu_folder.readFile).
pub const DirLoader = struct {
    io: std.Io,
    dir: std.Io.Dir,
    cache: ?*std.heap.ArenaAllocator = null,
    /// The listing `cache` holds, null until a lookup takes it.
    names: ?[]const []const u8 = null,
    /// How many times the folder was listed for a lookup (the F16 test counts them).
    listings: usize = 0,

    fn forget(ctx: *anyopaque) void {
        const self: *DirLoader = @ptrCast(@alignCast(ctx));
        self.names = null;
    }

    fn load(ctx: *anyopaque, arena: Allocator, name: []const u8) Error![]const u8 {
        return read(ctx, arena, name, null);
    }

    fn head(ctx: *anyopaque, arena: Allocator, name: []const u8, buf: []u8) Error![]const u8 {
        return read(ctx, arena, name, buf);
    }

    /// load, and with `head_buf` set the file read no further than its length (headFn).
    fn read(ctx: *anyopaque, arena: Allocator, name: []const u8, head_buf: ?[]u8) Error![]const u8 {
        const self: *DirLoader = @ptrCast(@alignCast(ctx));
        const found = if (self.cache) |cache| listed: {
            const names = self.names orelse names: {
                _ = cache.reset(.retain_capacity);
                self.listings += 1;
                const n = ecu_folder.listFiles(self.io, cache.allocator(), self.dir) catch |e| return switch (e) {
                    error.OutOfMemory => error.OutOfMemory,
                    error.Canceled => error.Canceled,
                    error.FolderUnreadable, error.Ambiguous => error.FileNotFound,
                };
                self.names = n;
                break :names n;
            };
            break :listed ecu_folder.readListedPart(self.io, arena, self.dir, names, name, head_buf);
        } else direct: {
            self.listings += 1;
            break :direct ecu_folder.readFilePart(self.io, arena, self.dir, name, head_buf);
        };
        const data = found catch |e| return switch (e) {
            error.OutOfMemory => error.OutOfMemory,
            error.TooLarge => error.NotSgbd,
            error.Ambiguous => error.Ambiguous,
            error.Unreadable, error.GroupAsPrg, error.FolderUnreadable => error.FileNotFound,
            error.Canceled => error.Canceled,
        };
        return data orelse error.FileNotFound;
    }
};

/// Opens `name` (an SGBD name; an extension, if given, is dropped, as ResolveSgbdFile drops it)
/// as EdiabasLib does to run a job: `name.prg`, else `name.grp` (GetFileType, :5408), then the
/// files it uses, `used.prg` only (:4844). Everything lives in `arena`.
pub fn open(arena: Allocator, loader: Loader, name: []const u8, diag: *Diagnostic) Error!Program {
    const stem = try lowerAlloc(arena, if (std.mem.lastIndexOfScalar(u8, name, '.')) |dot| name[0..dot] else name);
    const prg = try std.mem.concat(arena, u8, &.{ stem, ".prg" });
    const grp = try std.mem.concat(arena, u8, &.{ stem, ".grp" });
    var file_name = prg;
    const data = loader.load(arena, prg) catch |e| switch (e) {
        error.FileNotFound => found: {
            file_name = grp;
            break :found loader.load(arena, grp) catch |e2| switch (e2) {
                error.FileNotFound => return report(arena, diag, error.FileNotFound, "{s} and {s} are not in the folder", .{ prg, grp }),
                else => |other| return loadFailed(arena, diag, other, grp),
            };
        },
        else => |other| return loadFailed(arena, diag, other, prg),
    };
    return openData(arena, loader, file_name, data, diag);
}

/// OpenSgbdFs (:3926) as the engine runs it: exactly `file_name`, SgbdFileName with its
/// extension (`x.prg`, or `x.grp` while a group's IDENTIFIKATION runs), lower-cased; no other
/// extension is tried, as Path.Combine(EcuPath, SgbdFileName) tries none. So a group whose
/// IDENTIFIKATION names the group itself (SgbdFileName `x.prg`, with only `x.grp` in the folder)
/// opens nothing, as upstream's. The name goes through the loader's lookup like any other: a
/// name that is not a plain file name of the folder is FileNotFound.
pub fn openFile(arena: Allocator, loader: Loader, file_name: []const u8, diag: *Diagnostic) Error!Program {
    const name = try lowerAlloc(arena, file_name);
    const data = loader.load(arena, name) catch |e| return loadFailed(arena, diag, e, name);
    return openData(arena, loader, name, data, diag);
}

/// GetJobList's names (:4897) of `unit`, in its job table's order, every entry: what ReadAllJobs'
/// JobInfoArray holds of the file (:4887), repeated names included (Program.jobs leaves them
/// out; `_JOBS` lists them). Read from the bytes the open read the same table from.
pub fn jobNames(arena: Allocator, unit: *const Unit) Error![]const []const u8 {
    var diag: Diagnostic = .{};
    const r: Reader = .{ .data = unit.data, .arena = arena, .diag = &diag, .file = unit.name };
    const list = try readJobList(r);
    const out = try arena.alloc([]const u8, list.jobs.len);
    for (out, list.jobs) |*n, j| n.* = j.name;
    return out;
}

/// The rest of open and openFile: `data` is `file_name`'s.
fn openData(arena: Allocator, loader: Loader, file_name: []const u8, data: []const u8, diag: *Diagnostic) Error!Program {
    // OpenSgbdFs's order (:3942): uses, version, then the jobs; GetFileType ran before it.
    const r: Reader = .{ .data = data, .arena = arena, .diag = diag, .file = file_name };
    if (data.len > sgbd.max_file_bytes) return r.fail("the file is larger than {d} bytes", .{sgbd.max_file_bytes});
    const file_type = try r.headerU32(0x10, "file type");
    const uses = try readUses(r);
    const bip = try readVersion(r);
    const own = try readJobList(r);

    var units: std.ArrayList(Unit) = .empty;
    var lists: std.ArrayList([]const RawJob) = .empty;
    try units.append(arena, .{ .name = file_name, .data = data, .file_type = file_type, .string_size = own.string_size, .bip_version = bip, .uses = uses });
    try lists.append(arena, own.jobs);

    var loaded: std.StringHashMapUnmanaged(void) = .empty;
    try loaded.put(arena, try foldAlloc(arena, file_name), {});
    for (uses) |used| {
        const used_name = try std.mem.concat(arena, u8, &.{ try lowerAlloc(arena, used), ".prg" });
        const gop = try loaded.getOrPut(arena, try foldAlloc(arena, used_name));
        if (gop.found_existing) continue;
        const unit, const list = (openUsed(arena, loader, used_name) catch |e| return loadFailed(arena, diag, e, used_name)) orelse continue;
        if (units.items.len > std.math.maxInt(u16)) return r.fail("it uses more than {d} files", .{std.math.maxInt(u16)});
        try units.append(arena, unit);
        try lists.append(arena, list);
    }

    // ReadAllJobs's dictionary (:4872): the first job of a name wins, and a used file's
    // INITIALISIERUNG and ENDE never join.
    var jobs: std.ArrayList(Job) = .empty;
    var seen: std.StringHashMapUnmanaged(void) = .empty;
    for (lists.items, 0..) |list, u| {
        const unit: u16 = @intCast(u); // units.len <= maxInt(u16) + 1, checked above
        for (list) |j| {
            if (unit != 0 and (win1252.eqlIgnoreCase(j.name, "INITIALISIERUNG") or win1252.eqlIgnoreCase(j.name, "ENDE"))) continue;
            const s = try seen.getOrPut(arena, try foldAlloc(arena, j.name));
            if (s.found_existing) continue;
            try jobs.append(arena, .{ .name = j.name, .unit = unit, .offset = j.offset });
        }
    }
    return .{ .units = units.items, .jobs = jobs.items };
}

/// A used file and its jobs, or null when ReadAllJobs would leave it out: not found (:4862) or
/// GetJobList failing on it (:4855). Ambiguous is not left out: the open fails.
fn openUsed(arena: Allocator, loader: Loader, name: []const u8) Error!?struct { Unit, []const RawJob } {
    const data = loader.load(arena, name) catch |e| switch (e) {
        error.OutOfMemory, error.Ambiguous, error.Canceled => |fatal| return fatal,
        error.FileNotFound, error.NotSgbd => return null,
    };
    if (data.len > sgbd.max_file_bytes) return null;
    var scratch: Diagnostic = .{};
    const r: Reader = .{ .data = data, .arena = arena, .diag = &scratch, .file = name };
    const list = readJobList(r) catch |e| switch (e) {
        error.OutOfMemory => return error.OutOfMemory,
        else => return null,
    };
    // readJobList read 0x18, so 0x10 is inside the file.
    const file_type = r.headerU32(0x10, "file type") catch return null;
    return .{ .{ .name = name, .data = data, .file_type = file_type, .string_size = list.string_size, .bip_version = 0, .uses = &.{} }, list.jobs };
}

fn loadFailed(arena: Allocator, diag: *Diagnostic, e: Error, file_name: []const u8) Error {
    return switch (e) {
        error.OutOfMemory => error.OutOfMemory,
        error.Canceled => error.Canceled,
        error.NotSgbd => report(arena, diag, error.NotSgbd, "{s}: the file is larger than {d} bytes", .{ file_name, sgbd.max_file_bytes }),
        error.FileNotFound => report(arena, diag, error.FileNotFound, "{s} is not in the folder", .{file_name}),
        error.Ambiguous => report(arena, diag, error.Ambiguous, "{s}: two files in the folder have this name in different letter case", .{file_name}),
    };
}

fn report(arena: Allocator, diag: *Diagnostic, e: Error, comptime fmt: []const u8, args: anytype) Error {
    diag.message = std.fmt.allocPrint(arena, fmt, args) catch return error.OutOfMemory;
    return e;
}

/// ReadAllUses (:4687): the names as written. A negative count is NotSgbd, as `new
/// UsesInfo[usesCount]` throws for one (:4711).
fn readUses(r: Reader) Error![]const []const u8 {
    const at = try r.offset(0x7C, "uses", 4) orelse return &.{};
    const count = try r.int(at);
    if (count < 0 or at + 4 + @as(u64, @intCast(count)) * 0x100 > r.data.len) {
        return r.fail("the uses count {d} does not fit the file", .{count});
    }
    const names = try r.arena.alloc([]const u8, @intCast(count));
    for (names, 0..) |*n, i| n.* = try r.name(at + 4 + i * 0x100, 0x100);
    return names;
}

/// ReadVersionInfos (:4724): BipVersion, the first three bytes of the 0x6C-byte info; 0 when
/// the offset is negative.
fn readVersion(r: Reader) Error!u32 {
    const at = try r.offset(0x94, "version", 0x6C) orelse return 0;
    var info: [3]u8 = undefined;
    r.decode(at, &info);
    return @as(u32, info[2]) << 16 | @as(u32, info[1]) << 8 | info[0];
}

const RawJob = struct { name: []const u8, offset: u32 };
const JobList = struct { string_size: u32, jobs: []const RawJob };

/// GetJobList (:4897): the string register size, then the job table in its order. A negative
/// count is no jobs: the loop never runs (:4975).
fn readJobList(r: Reader) Error!JobList {
    const size = try r.headerU32(0x18, "string size");
    const string_size = if (size == 0) 1024 else size;
    const at = try r.offset(0x88, "job table", 4) orelse return .{ .string_size = string_size, .jobs = &.{} };
    const count = try r.int(at);
    if (count < 0) return .{ .string_size = string_size, .jobs = &.{} };
    if (at + 4 + @as(u64, @intCast(count)) * 0x44 > r.data.len) {
        return r.fail("the job count {d} does not fit the file", .{count});
    }
    const jobs = try r.arena.alloc(RawJob, @intCast(count));
    for (jobs, 0..) |*j, i| {
        const e = at + 4 + i * 0x44;
        var offset: [4]u8 = undefined;
        r.decode(e + 0x40, &offset);
        j.* = .{ .name = try r.name(e, 0x40), .offset = std.mem.readInt(u32, &offset, .little) };
    }
    return .{ .string_size = string_size, .jobs = jobs };
}

/// `utf8` lower-cased code point by code point by win1252.zig's table (others kept), as
/// ToLower(InvariantCulture) lower-cases a Windows-1252 name.
pub fn lowerAlloc(a: Allocator, utf8: []const u8) Allocator.Error![]u8 {
    return mapAlloc(a, utf8, win1252.lower);
}

/// `utf8` upper-cased the same way: two names fold to the same bytes exactly when
/// win1252.eqlIgnoreCase holds between them (as sgbd.zig's foldAlloc).
fn foldAlloc(a: Allocator, utf8: []const u8) Allocator.Error![]u8 {
    return mapAlloc(a, utf8, win1252.upper);
}

fn mapAlloc(a: Allocator, utf8: []const u8, comptime map: fn (u21) ?u21) Allocator.Error![]u8 {
    var out: std.ArrayList(u8) = .empty;
    var it = (std.unicode.Utf8View.init(utf8) catch return a.dupe(u8, utf8)).iterator();
    while (it.nextCodepoint()) |cp| {
        var buf: [4]u8 = undefined;
        // A code point from a valid view, mapped within the table's repertoire, encodes.
        const n = std.unicode.utf8Encode(map(cp) orelse cp, &buf) catch return a.dupe(u8, utf8);
        try out.appendSlice(a, buf[0..n]);
    }
    return out.items;
}

/// Bounds-checked reads of one file. Positions are u64 so that offset plus length cannot wrap.
const Reader = struct {
    data: []const u8,
    arena: Allocator,
    diag: *Diagnostic,
    /// The file's name, which every message starts with.
    file: []const u8,

    fn fail(r: Reader, comptime fmt: []const u8, args: anytype) Error {
        const what = std.fmt.allocPrint(r.arena, fmt, args) catch return error.OutOfMemory;
        return report(r.arena, r.diag, error.NotSgbd, "{s}: {s}", .{ r.file, what });
    }

    /// The header field at `field`, read as EdiabasLib reads it: NotSgbd when the file ends
    /// before it, as its Read would come up short.
    fn headerU32(r: Reader, comptime field: u32, comptime what: []const u8) Error!u32 {
        if (field + 4 > r.data.len) return r.fail("the file ends before its " ++ what ++ " at 0x{X}", .{field});
        return std.mem.readInt(u32, r.data[field..][0..4], .little);
    }

    /// The header field at `field` as the offset of a section with at least `need` bytes there;
    /// null when negative (the section is absent), NotSgbd when it does not fit the file.
    fn offset(r: Reader, comptime field: u32, comptime what: []const u8, need: u64) Error!?u64 {
        const v: i32 = @bitCast(try r.headerU32(field, what ++ " offset"));
        if (v < 0) return null;
        const at: u64 = @intCast(v);
        if (at + need > r.data.len) return r.fail("the " ++ what ++ " offset {d} is outside the file", .{v});
        return at;
    }

    /// The plain int32 at `at`; the caller checked it fits.
    fn int(r: Reader, at: u64) Error!i32 {
        if (at + 4 > r.data.len) return r.fail("a field runs past the end of the file", .{});
        const i: usize = @intCast(at);
        return std.mem.readInt(i32, r.data[i..][0..4], .little);
    }

    /// The XORed bytes at `at` into `out`; the caller checked they fit.
    fn decode(r: Reader, at: u64, out: []u8) void {
        const i: usize = @intCast(at);
        for (out, r.data[i..][0..out.len]) |*d, s| d.* = s ^ sgbd.xor;
    }

    /// A name field of `size` bytes (the caller checked it fits), trimmed of trailing NULs
    /// only (TrimEnd('\0')), decoded from Windows-1252.
    fn name(r: Reader, at: u64, comptime size: usize) Error![]const u8 {
        var buf: [size]u8 = undefined;
        r.decode(at, &buf);
        return win1252.decodeAlloc(r.arena, std.mem.trimEnd(u8, &buf, "\x00"));
    }
};

// ---- tests ---------------------------------------------------------------------------------

const testing = std.testing;
const SgbdBuilder = @import("../testing/sgbd_builder.zig").SgbdBuilder;
const test_ecu = @import("../testing/ecu.zig");
const caseSensitive = test_ecu.caseSensitive;

/// Files by name, as a folder would hold them; also records the names asked for.
const MemLoader = struct {
    files: []const struct { name: []const u8, data: []const u8 },
    asked: std.ArrayList([]const u8) = .empty,
    arena: std.mem.Allocator,

    fn load(ctx: *anyopaque, arena: std.mem.Allocator, name: []const u8) Error![]const u8 {
        const self: *MemLoader = @ptrCast(@alignCast(ctx));
        try self.asked.append(self.arena, try self.arena.dupe(u8, name));
        for (self.files) |f| {
            if (std.ascii.eqlIgnoreCase(f.name, name)) return arena.dupe(u8, f.data);
        }
        return error.FileNotFound;
    }

    fn loader(self: *MemLoader) Loader {
        return .{ .ctx = self, .loadFn = load };
    }
};

fn openUpstream(a: std.mem.Allocator, name: []const u8) !Program {
    const io = testing.io;
    var dir = try test_ecu.openTestEcu(io);
    errdefer dir.close(io);
    var d: DirLoader = .{ .io = io, .dir = dir };
    var diag: Diagnostic = .{};
    const p = open(a, .dir(&d), name, &diag) catch |e| {
        std.debug.print("{s}: {s}\n", .{ name, diag.message });
        return e;
    };
    dir.close(io);
    return p;
}

fn unitOf(p: *const Program, job_name: []const u8) ![]const u8 {
    const j = p.job(job_name) orelse return error.TestUnexpectedResult;
    return p.units[j.unit].name;
}

fn expectNotSgbd(a: std.mem.Allocator, data: []const u8, message: []const u8) !void {
    var m: MemLoader = .{ .files = &.{.{ .name = "x.prg", .data = data }}, .arena = a };
    var diag: Diagnostic = .{};
    try testing.expectError(error.NotSgbd, open(a, m.loader(), "x", &diag));
    try testing.expectEqualStrings(message, diag.message);
}

fn putI32(data: []u8, at: usize, v: i32) void {
    std.mem.writeInt(i32, data[at..][0..4], v, .little);
}

fn getI32(data: []const u8, at: usize) i32 {
    return std.mem.readInt(i32, data[at..][0..4], .little);
}

test "cmd_test1 uses base1: its own jobs first, then base1's that it does not have" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const p = try openUpstream(a, "cmd_test1");

    try testing.expectEqual(2, p.units.len);
    try testing.expectEqualStrings("cmd_test1.prg", p.units[0].name);
    try testing.expectEqualStrings("base1.prg", p.units[1].name);
    try testing.expectEqual(1, p.units[0].uses.len);
    try testing.expectEqualStrings("base1", p.units[0].uses[0]);

    // cmd_test1's 17 jobs, then the three of base1's five that cmd_test1 does not have: its
    // INITIALISIERUNG and ENDE are left out (EdiabasNet.cs:4878).
    try testing.expectEqual(17 + 3, p.jobs.len);
    try testing.expectEqualStrings("base1.prg", try unitOf(&p, "TEST_SHMID"));
    try testing.expectEqualStrings("base1.prg", try unitOf(&p, "TEST_BASE1_TABLE2"));
    try testing.expectEqualStrings("cmd_test1.prg", try unitOf(&p, "INITIALISIERUNG"));
    try testing.expectEqualStrings("cmd_test1.prg", try unitOf(&p, "ENDE"));
    try testing.expectEqual(160, p.job("INITIALISIERUNG").?.offset);
    try testing.expectEqual(219, p.job("TEST_SHMID").?.offset);
    for (p.jobs[0..17]) |j| try testing.expectEqual(0, j.unit);
    for (p.jobs[17..], [_][]const u8{ "TEST_SHMID", "TEST_BASE1_TABLE1", "TEST_BASE1_TABLE2" }) |j, name| {
        try testing.expectEqual(1, j.unit);
        try testing.expectEqualStrings(name, j.name);
    }
}

test "cmd_test2 uses base1 then base2: a job both have is base1's, as the uses list orders them" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const p = try openUpstream(a, "CMD_TEST2");

    try testing.expectEqual(3, p.units.len);
    try testing.expectEqualStrings("base1.prg", p.units[1].name);
    try testing.expectEqualStrings("base2.prg", p.units[2].name);
    try testing.expectEqualStrings("base1.prg", try unitOf(&p, "TEST_SHMID"));
    try testing.expectEqualStrings("base2.prg", try unitOf(&p, "TEST_BASE2_TABLE1"));
    try testing.expectEqual(34 + 3 + 2, p.jobs.len);
}

test "the job order of a file without uses is its job table's, as sgbd.parse reads it" {
    const io = testing.io;
    var dir = try test_ecu.openTestEcu(io);
    defer dir.close(io);
    for ([_][]const u8{ "cmd_test1.prg", "cmd_test2.prg", "base1.prg", "base2.prg", "cmd_ident.grp" }) |file| {
        var arena = std.heap.ArenaAllocator.init(testing.allocator);
        defer arena.deinit();
        const a = arena.allocator();
        const p = try openUpstream(a, file);
        const data = try dir.readFileAlloc(io, file, a, .limited(sgbd.max_file_bytes + 1));
        var diag: sgbd.Diagnostic = .{};
        const f = try sgbd.parse(a, data, &diag);
        try testing.expectEqualStrings(file, p.units[0].name);
        var own: usize = 0;
        for (p.jobs) |j| {
            if (j.unit != 0) continue;
            try testing.expectEqualStrings(f.jobs[own].name, j.name);
            own += 1;
        }
        try testing.expectEqual(f.jobs.len, own);
    }
}

test "string size 0 reads as 1024; a file's own value is kept" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b0: SgbdBuilder = .init(a);
    var b1: SgbdBuilder = .init(a);
    var m: MemLoader = .{ .files = &.{
        .{ .name = "zero.prg", .data = b0.stringSize(0).uses(&.{"big"}).job("A", "", null).build() },
        .{ .name = "big.prg", .data = b1.stringSize(2048).job("B", "", null).build() },
    }, .arena = a };
    var diag: Diagnostic = .{};
    const p = try open(a, m.loader(), "zero", &diag);
    try testing.expectEqual(1024, p.units[0].string_size);
    // Each file's own (GetJobList reads it per file, EdiabasNet.cs:4899).
    try testing.expectEqual(2048, p.units[1].string_size);
    try testing.expectEqual(2048, (try openUpstream(a, "cmd_test1")).units[0].string_size);
}

test "file type and version are the header's" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b: SgbdBuilder = .init(a);
    var m: MemLoader = .{ .files = &.{.{ .name = "g.grp", .data = b.fileType(0).job("A", "", null).build() }}, .arena = a };
    var diag: Diagnostic = .{};
    const g = try open(a, m.loader(), "g", &diag);
    // NAME.prg first, then NAME.grp (EdiabasNet.GetFileType, :5408).
    try testing.expectEqualStrings("g.prg", m.asked.items[0]);
    try testing.expectEqualStrings("g.grp", m.asked.items[1]);
    try testing.expectEqualStrings("g.grp", g.units[0].name);
    try testing.expectEqual(0, g.units[0].file_type);
    // The builder's version offset is -1: no version info, BipVersion stays 0 (:4740).
    try testing.expectEqual(0, g.units[0].bip_version);

    // The trace prints "Version BIP=00070100, …" for cmd_test1.
    const t1 = try openUpstream(a, "cmd_test1");
    try testing.expectEqual(1, t1.units[0].file_type);
    try testing.expectEqual(0x00070100, t1.units[0].bip_version);
    const ident = try openUpstream(a, "cmd_ident");
    try testing.expectEqualStrings("cmd_ident.grp", ident.units[0].name);
    try testing.expectEqual(0, ident.units[0].file_type);
    try testing.expectEqual(0x00050500, ident.units[0].bip_version);
}

test "the BIP version is the version info's first three bytes, the fourth not read" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b: SgbdBuilder = .init(a);
    const data = b.job("A", "", null).build();
    // A version block of 0x6C bytes whose first three bytes are 0x03 0x02 0x01, appended.
    var block = [_]u8{0} ** 0x6C;
    block[0] = 3;
    block[1] = 2;
    block[2] = 1;
    block[3] = 9; // not read: BipVersion is three bytes
    for (&block) |*x| x.* ^= sgbd.xor;
    const with = try std.mem.concat(a, u8, &.{ data, &block });
    putI32(with, 0x94, @intCast(data.len));
    var m: MemLoader = .{ .files = &.{.{ .name = "v.prg", .data = with }}, .arena = a };
    var diag: Diagnostic = .{};
    const p = try open(a, m.loader(), "v", &diag);
    try testing.expectEqual(0x010203, p.units[0].bip_version);
}

test "a job name is found whatever its case" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b: SgbdBuilder = .init(a);
    var m: MemLoader = .{ .files = &.{.{ .name = "c.prg", .data = b.job("STATUS_ÄB", "", null).job("Info", "", null).build() }}, .arena = a };
    var diag: Diagnostic = .{};
    const p = try open(a, m.loader(), "c", &diag);
    try testing.expectEqualStrings("STATUS_ÄB", p.job("status_äb").?.name);
    try testing.expectEqualStrings("Info", p.job("INFO").?.name);
    try testing.expect(p.job("INF") == null);

    const t1 = try openUpstream(a, "cmd_test1");
    try testing.expectEqualStrings("TEST_SHMID", t1.job("test_shmid").?.name);
    try testing.expectEqualStrings("INITIALISIERUNG", t1.job("Initialisierung").?.name);
}

test "a job name repeated in a file is its first; a used file's INITIALISIERUNG and ENDE never join" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b0: SgbdBuilder = .init(a);
    var b1: SgbdBuilder = .init(a);
    var m: MemLoader = .{ .files = &.{
        .{ .name = "top.prg", .data = b0.uses(&.{"base"}).job("A", "", &.{1}).job("a", "", &.{2}).build() },
        .{ .name = "base.prg", .data = b1.job("INITIALISIERUNG", "", null).job("Ende", "", null).job("A", "", null).job("B", "", null).build() },
    }, .arena = a };
    var diag: Diagnostic = .{};
    const p = try open(a, m.loader(), "top", &diag);
    // top has neither INITIALISIERUNG nor ENDE, and still none comes from base (EdiabasNet.cs:4878).
    try testing.expectEqual(2, p.jobs.len);
    try testing.expectEqualStrings("A", p.jobs[0].name);
    try testing.expectEqual(0xA0, p.jobs[0].offset);
    try testing.expectEqualStrings("B", p.jobs[1].name);
    try testing.expectEqual(1, p.jobs[1].unit);
    try testing.expect(p.job("INITIALISIERUNG") == null);
    try testing.expect(p.job("ENDE") == null);
}

test "a used file that is missing" {
    // As upstream: ReadAllJobs logs "file not found" and goes on (EdiabasNet.cs:4862), so open
    // succeeds and only that file's jobs are absent; a lookup of one fails as an unknown job.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b0: SgbdBuilder = .init(a);
    var b1: SgbdBuilder = .init(a);
    var m: MemLoader = .{ .files = &.{
        .{ .name = "top.prg", .data = b0.uses(&.{ "Nope", "BASE" }).job("A", "", null).build() },
        .{ .name = "base.prg", .data = b1.job("B", "", null).build() },
    }, .arena = a };
    var diag: Diagnostic = .{};
    const p = try open(a, m.loader(), "top", &diag);
    // A used file is asked for by its name lower-cased, as a .prg only (EdiabasNet.cs:4844).
    try testing.expectEqualStrings("nope.prg", m.asked.items[1]);
    try testing.expectEqualStrings("base.prg", m.asked.items[2]);
    try testing.expectEqual(3, m.asked.items.len);
    try testing.expectEqual(2, p.units.len);
    try testing.expectEqualStrings("base.prg", p.units[1].name);
    try testing.expectEqualStrings("Nope", p.units[0].uses[0]);
    try testing.expectEqual(1, p.job("B").?.unit);
}

test "a used file that cannot be read as an SGBD is left out, as one that is missing" {
    // GetJobList's exception is caught and logged (EdiabasNet.cs:4855).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b0: SgbdBuilder = .init(a);
    var m: MemLoader = .{ .files = &.{
        .{ .name = "top.prg", .data = b0.uses(&.{"short"}).job("A", "", null).build() },
        .{ .name = "short.prg", .data = "@EDIABAS OBJECT" },
    }, .arena = a };
    var diag: Diagnostic = .{};
    const p = try open(a, m.loader(), "top", &diag);
    try testing.expectEqual(1, p.units.len);
    try testing.expectEqual(1, p.jobs.len);
}

test "a used group file is missing: a used file is only ever a .prg" {
    const io = testing.io;
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = testing.tmpDir(.{ .iterate = true });
    defer tmp.cleanup();
    var b0: SgbdBuilder = .init(a);
    var b1: SgbdBuilder = .init(a);
    try tmp.dir.writeFile(io, .{ .sub_path = "TOP.PRG", .data = b0.uses(&.{"grp_only"}).job("A", "", null).build() });
    try tmp.dir.writeFile(io, .{ .sub_path = "grp_only.grp", .data = b1.fileType(0).job("B", "", null).build() });
    try tmp.dir.writeFile(io, .{ .sub_path = "notes.txt", .data = "x" });
    var d: DirLoader = .{ .io = io, .dir = tmp.dir };
    var diag: Diagnostic = .{};
    const p = try open(a, .dir(&d), "top", &diag);
    try testing.expectEqualStrings("top.prg", p.units[0].name);
    try testing.expectEqual(1, p.units.len);
    try testing.expect(p.job("B") == null);
    // The same file opened itself is found as a group file.
    const g = try open(a, .dir(&d), "GRP_ONLY", &diag);
    try testing.expectEqualStrings("grp_only.grp", g.units[0].name);
    try testing.expectError(error.FileNotFound, open(a, .dir(&d), "notes", &diag));
    try testing.expectEqualStrings("notes.prg and notes.grp are not in the folder", diag.message);
    try testing.expectError(error.FileNotFound, open(a, .dir(&d), "../top", &diag));
}

test "the Ecu folder on disk: a main file and a used file are found whatever their case on disk" {
    // On Linux this is the proof that a used file named in another case than its uses entry is
    // found; on a Mac's default volume any case would be.
    const io = testing.io;
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = testing.tmpDir(.{ .iterate = true });
    defer tmp.cleanup();
    var b0: SgbdBuilder = .init(a);
    var b1: SgbdBuilder = .init(a);
    try tmp.dir.writeFile(io, .{ .sub_path = "MAIN.PRG", .data = b0.uses(&.{"BASE1"}).job("A", "", null).build() });
    try tmp.dir.writeFile(io, .{ .sub_path = "Base1.PRG", .data = b1.job("B", "", null).build() });
    var d: DirLoader = .{ .io = io, .dir = tmp.dir };
    var diag: Diagnostic = .{};
    const p = try open(a, .dir(&d), "main", &diag);
    try testing.expectEqual(2, p.units.len);
    try testing.expectEqualStrings("main.prg", p.units[0].name);
    try testing.expectEqualStrings("base1.prg", p.units[1].name);
    try testing.expectEqual(1, p.job("B").?.unit);
}

test "Loader.head: the file load finds, read no further; the same errors; one listing with load's" {
    const io = testing.io;
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = testing.tmpDir(.{ .iterate = true });
    defer tmp.cleanup();
    var b0: SgbdBuilder = .init(a);
    const main_bytes = b0.job("A", "", null).build();
    try tmp.dir.writeFile(io, .{ .sub_path = "MAIN.PRG", .data = main_bytes });
    try tmp.dir.writeFile(io, .{ .sub_path = "short.prg", .data = "abc" });
    var big = try tmp.dir.createFile(io, "big.prg", .{});
    defer big.close(io);
    try big.setLength(io, sgbd.max_file_bytes + 1);
    var cache: std.heap.ArenaAllocator = .init(testing.allocator);
    defer cache.deinit();
    var cached: DirLoader = .{ .io = io, .dir = tmp.dir, .cache = &cache };
    var direct: DirLoader = .{ .io = io, .dir = tmp.dir };
    var m: MemLoader = .{ .files = &.{ .{ .name = "main.prg", .data = main_bytes }, .{ .name = "short.prg", .data = "abc" } }, .arena = a };
    for ([_]Loader{ .dir(&cached), .dir(&direct), m.loader() }) |l| {
        var buf: [0x14]u8 = undefined;
        try testing.expectEqualSlices(u8, main_bytes[0..0x14], try l.head(a, "main.prg", &buf));
        try testing.expectEqualStrings("abc", try l.head(a, "short.prg", &buf));
        try testing.expectError(error.FileNotFound, l.head(a, "none.prg", &buf));
        try testing.expectError(error.FileNotFound, l.head(a, "../main.prg", &buf));
    }
    var buf: [0x14]u8 = undefined;
    try testing.expectError(error.NotSgbd, Loader.dir(&cached).head(a, "big.prg", &buf));
    try testing.expectError(error.NotSgbd, Loader.dir(&direct).head(a, "big.prg", &buf));
    // With a cache, head and load share the open's one listing, as two loads do.
    const l = Loader.dir(&cached);
    l.forget();
    const before = cached.listings;
    _ = try l.head(a, "main.prg", &buf);
    try testing.expectEqualSlices(u8, main_bytes, try l.load(a, "main.prg"));
    try testing.expectEqual(before + 1, cached.listings);
}

test "two files that differ only by letter case fail the open, a main file or a used one" {
    // Not left out as a used file that is missing is: the job would run without base jobs it
    // has with either file, or with one of the two picked by the listing.
    const io = testing.io;
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = testing.tmpDir(.{ .iterate = true });
    defer tmp.cleanup();
    if (!try caseSensitive(io, tmp.dir)) return error.SkipZigTest;
    var b0: SgbdBuilder = .init(a);
    var b1: SgbdBuilder = .init(a);
    var b2: SgbdBuilder = .init(a);
    const base = b1.job("B", "", null).build();
    try tmp.dir.writeFile(io, .{ .sub_path = "top.prg", .data = b0.uses(&.{"Base1"}).job("A", "", null).build() });
    try tmp.dir.writeFile(io, .{ .sub_path = "base1.prg", .data = base });
    try tmp.dir.writeFile(io, .{ .sub_path = "BASE1.PRG", .data = base });
    try tmp.dir.writeFile(io, .{ .sub_path = "Dup.prg", .data = b2.job("D", "", null).build() });
    try tmp.dir.writeFile(io, .{ .sub_path = "dup.PRG", .data = b2.build() });
    var d: DirLoader = .{ .io = io, .dir = tmp.dir };
    var diag: Diagnostic = .{};

    try testing.expectError(error.Ambiguous, open(a, .dir(&d), "top", &diag));
    try testing.expectEqualStrings("base1.prg: two files in the folder have this name in different letter case", diag.message);
    try testing.expectError(error.Ambiguous, open(a, .dir(&d), "DUP", &diag));
    try testing.expectEqualStrings("dup.prg: two files in the folder have this name in different letter case", diag.message);
    // Opened itself, the used file is refused the same way.
    try testing.expectError(error.Ambiguous, open(a, .dir(&d), "base1", &diag));
}

test "a file that uses itself: uses are read one level deep, as upstream" {
    // ReadAllJobs reads only the opened file's uses list (EdiabasNet.cs:4842); a used file's
    // own uses are never read, so there is no chain to follow and nothing to stop.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b0: SgbdBuilder = .init(a);
    var b1: SgbdBuilder = .init(a);
    var b2: SgbdBuilder = .init(a);
    var m: MemLoader = .{ .files = &.{
        .{ .name = "self.prg", .data = b0.uses(&.{ "SELF", "b", "b" }).job("A", "", null).build() },
        .{ .name = "b.prg", .data = b1.uses(&.{ "c", "self" }).job("B", "", null).build() },
        .{ .name = "c.prg", .data = b2.job("C", "", null).build() },
    }, .arena = a };
    var diag: Diagnostic = .{};
    const p = try open(a, m.loader(), "self", &diag);
    // A file already loaded adds no job: every name it has is present (its own
    // INITIALISIERUNG and ENDE never join), so it is not loaded twice.
    try testing.expectEqual(2, p.units.len);
    try testing.expectEqualStrings("b.prg", p.units[1].name);
    try testing.expectEqual(0, p.units[1].uses.len);
    try testing.expectEqual(2, p.jobs.len);
    try testing.expect(p.job("C") == null);
}

test "a used file's own uses list is not followed: A uses B, B uses C, and C's jobs are not A's" {
    // ReadAllJobs walks only the opened file's uses (EdiabasNet.cs:4842) and calls GetJobList,
    // never ReadAllUses, on a used file: C is never even asked for.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var ba: SgbdBuilder = .init(a);
    var bb: SgbdBuilder = .init(a);
    var bc: SgbdBuilder = .init(a);
    var m: MemLoader = .{ .files = &.{
        .{ .name = "a.prg", .data = ba.uses(&.{"b"}).job("JA", "", null).build() },
        .{ .name = "b.prg", .data = bb.uses(&.{"c"}).job("JB", "", null).build() },
        .{ .name = "c.prg", .data = bc.job("JC", "", null).build() },
    }, .arena = a };
    var diag: Diagnostic = .{};
    const p = try open(a, m.loader(), "a", &diag);
    try testing.expectEqual(2, p.units.len);
    try testing.expectEqual(1, p.job("JB").?.unit);
    try testing.expect(p.job("JC") == null);
    try testing.expectEqual(2, m.asked.items.len);
    for (m.asked.items) |n| try testing.expect(!std.mem.eql(u8, n, "c.prg"));
}

test "an offset outside the file is NotSgbd with a message, for each header field read" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b: SgbdBuilder = .init(a);
    const good = b.uses(&.{"x"}).job("A", "", null).build();
    const len: i32 = @intCast(good.len);
    const fields = .{
        .{ .at = 0x7C, .message = "x.prg: the uses offset {d} is outside the file" },
        .{ .at = 0x94, .message = "x.prg: the version offset {d} is outside the file" },
        .{ .at = 0x88, .message = "x.prg: the job table offset {d} is outside the file" },
    };
    inline for (fields) |f| {
        const data = try a.dupe(u8, good);
        putI32(data, f.at, len - 2);
        try expectNotSgbd(a, data, try std.fmt.allocPrint(a, f.message, .{len - 2}));
    }

    // A file that ends inside its header, with no uses (read first, as OpenSgbdFs does).
    const short = try a.dupe(u8, good[0..0x90]);
    putI32(short, 0x7C, -1);
    try expectNotSgbd(a, short, "x.prg: the file ends before its version offset at 0x94");
    try expectNotSgbd(a, good[0..0x12], "x.prg: the file ends before its file type at 0x10");
}

test "a job's code offset is not checked when the file opens, as upstream; reading it gives null" {
    // GetJobList takes the offset as it is (EdiabasNet.cs:4985); the job fails when it runs.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b: SgbdBuilder = .init(a);
    const data = b.job("A", "", null).build();
    const table_at: usize = @intCast(getI32(data, 0x88));
    const entry = table_at + 4 + 0x40;
    var bad: [4]u8 = undefined;
    std.mem.writeInt(u32, &bad, 0xFFFF_FFF0, .little);
    for (data[entry..][0..4], bad) |*d, s| d.* = s ^ sgbd.xor;
    var m: MemLoader = .{ .files = &.{.{ .name = "x.prg", .data = data }}, .arena = a };
    var diag: Diagnostic = .{};
    const p = try open(a, m.loader(), "x", &diag);
    try testing.expectEqual(0xFFFF_FFF0, p.jobs[0].offset);
    try testing.expect(p.units[0].byte(p.jobs[0].offset) == null);
}

test "a job table count that does not fit the file is NotSgbd" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b: SgbdBuilder = .init(a);
    const data = b.job("A", "", null).job("B", "", null).build();
    const at: usize = @intCast(getI32(data, 0x88));
    putI32(data, at, 3);
    try expectNotSgbd(a, data, "x.prg: the job count 3 does not fit the file");
    putI32(data, at, std.math.maxInt(i32));
    try expectNotSgbd(a, data, "x.prg: the job count 2147483647 does not fit the file");

    // Quirk: a negative count is no jobs, as GetJobList's loop never runs (EdiabasNet.cs:4975).
    putI32(data, at, -1);
    var m: MemLoader = .{ .files = &.{.{ .name = "x.prg", .data = data }}, .arena = a };
    var diag: Diagnostic = .{};
    try testing.expectEqual(0, (try open(a, m.loader(), "x", &diag)).jobs.len);
}

test "a uses count that does not fit the file, or is negative, is NotSgbd" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b: SgbdBuilder = .init(a);
    const data = b.uses(&.{"x"}).job("A", "", null).build();
    const at: usize = @intCast(getI32(data, 0x7C));
    putI32(data, at, 2);
    try expectNotSgbd(a, data, "x.prg: the uses count 2 does not fit the file");
    // new UsesInfo[usesCount] throws for a negative count (EdiabasNet.cs:4711).
    putI32(data, at, -1);
    try expectNotSgbd(a, data, "x.prg: the uses count -1 does not fit the file");
}

test "quirk: a name is trimmed of NULs at its end only, as TrimEnd('\\0')" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b: SgbdBuilder = .init(a);
    const data = b.job("AB", "", null).build();
    const at: usize = @intCast(getI32(data, 0x88));
    // "AB\0C": the NUL inside stays part of the name (EdiabasNet.cs:4980).
    data[at + 4 + 3] = 'C' ^ sgbd.xor;
    var m: MemLoader = .{ .files = &.{.{ .name = "x.prg", .data = data }}, .arena = a };
    var diag: Diagnostic = .{};
    const p = try open(a, m.loader(), "x", &diag);
    try testing.expectEqualStrings("AB\x00C", p.jobs[0].name);
    try testing.expect(p.job("AB") == null);
}

test "Unit.byte is null past the end and decodes with the XOR before it" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b: SgbdBuilder = .init(a);
    const data = b.job("A", "", &.{ 0x1D, 0x42 }).build();
    var m: MemLoader = .{ .files = &.{.{ .name = "x.prg", .data = data }}, .arena = a };
    var diag: Diagnostic = .{};
    const p = try open(a, m.loader(), "x", &diag);
    const u = &p.units[0];
    try testing.expectEqual(0x1D, u.byte(0xA0).?);
    try testing.expectEqual(0x42, u.byte(0xA1).?);
    // Every byte is XORed as code reads it, the plain header included (ReadAndDecryptBytes).
    try testing.expectEqual('@' ^ sgbd.xor, u.byte(0).?);
    try testing.expectEqual(data[data.len - 1] ^ sgbd.xor, u.byte(@intCast(data.len - 1)).?);
    try testing.expect(u.byte(@intCast(data.len)) == null);
    try testing.expect(u.byte(std.math.maxInt(u32)) == null);
}

test "a file larger than an SGBD can be is NotSgbd" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const big = try a.alloc(u8, sgbd.max_file_bytes + 1);
    @memset(big, 0);
    try expectNotSgbd(a, big, "x.prg: the file is larger than 33554432 bytes");
}
