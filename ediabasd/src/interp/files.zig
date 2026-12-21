//! A job's user files, the ones fopen opens: EdiabasNet's _userFilesArray (EdiabasNet.cs:2524),
//! MaxFiles of them, and the functions that read them (Net:4027 to :4128), under decision C
//! (README D22): a file is opened read-only and only from the Ecu folder, by a plain name.
//!
//! EdiabasLib opens any path that exists (OpFopen, EdOperations.cs:1016) as a
//! MemoryStreamReader, a read-only memory-mapped view (MemoryStreamReader.cs:29). Here a path is
//! opened only when it is the Ecu path the job reads from EcuPath, a `/`, and a plain file name
//! (ecu_folder.plainFileName); the name is found in the Ecu folder as the SGBD loader finds its
//! files (ecu_folder.findFile: without case, two names that differ only by case refused as
//! ambiguous, README D16); the file opened must lie under the folder's real path (a link inside
//! the folder that points out of it is refused); and it is read whole, at most
//! sgbd.max_file_bytes, into memory, as the memory map holds it. Nothing here creates, writes,
//! truncates, renames or deletes a file. Each refusal is an OpenError the opcode turns into
//! BIP-0006, as upstream's failures are; a cancel delivered to an Io call is handed on as
//! Canceled, never a refusal (ruling R-fopencancel).
//!
//! The bytes are held in memory, so the position and line arithmetic of Net:4049 to :4128 needs
//! no further I/O. A file's bytes are allocated from `gpa` and freed when it is closed, so a job
//! that opens and closes a file in a loop does not grow memory. The JobHost closes every file at
//! each job's start and end (CloseAllUserFiles, Net:5790 and :5874) and when the engine is
//! disposed (Net:3390).

const std = @import("std");
const ecu_folder = @import("../ecu_folder.zig");
const sgbd = @import("../sgbd.zig");
const Allocator = std.mem.Allocator;

/// MaxFiles (EdiabasNet.cs:43).
pub const max_files = 5;

/// Why open() opened nothing; the opcode answers each with BIP-0006. NotFound: the folder has
/// no file of that name. Outside: the path is not the Ecu path, a `/` and a plain file name, or
/// the file opened lies outside the folder (a link out of it) or is not a regular file (sweep
/// M12). Ambiguous: two files of the name differ only by letter case (D16). Unreadable: the
/// folder cannot be listed, or the file found cannot be opened or read. Empty: a file of no bytes (upstream's
/// MemoryMappedFile refuses it, an ArgumentException that OpFopen catches). NoHandle: five files
/// are open (StoreUserFile's -1). TooLarge: above sgbd.max_file_bytes (a bound upstream lacks).
/// Canceled is no refusal: the task's cancel request was delivered to one of the open's Io
/// calls, and fopen hands it on so the job ends cancelled (ruling R-fopencancel: a cancel is
/// never an EDIABAS error).
pub const OpenError = error{ NotFound, Outside, Ambiguous, Unreadable, Empty, NoHandle, TooLarge, OutOfMemory, Canceled };

pub const Files = struct {
    gpa: Allocator,
    io: std.Io,
    /// The Ecu folder, open for iteration.
    ecu_dir: std.Io.Dir,
    /// The folder as the SGBD sees it in EcuPath (Props' value, which cfgsg hands the job): a
    /// path a job gives must start with it. Borrowed; it must live as long as the Files.
    ecu_path: []const u8,
    slots: [max_files]?Slot = @splat(null),

    /// One open file: its bytes and the stream's Position. Position is set to any u32 by fseek
    /// and moves by reads only while it is inside the bytes, so a u32 holds it.
    const Slot = struct { data: []u8, pos: u32 = 0 };

    pub fn init(gpa: Allocator, io: std.Io, ecu_dir: std.Io.Dir, ecu_path: []const u8) Files {
        return .{ .gpa = gpa, .io = io, .ecu_dir = ecu_dir, .ecu_path = ecu_path };
    }

    /// Closes every file.
    pub fn deinit(self: *Files) void {
        self.closeAll();
    }

    /// OpFopen's open (EdOperations.cs:1016) and StoreUserFile (Net:4027): the first free
    /// handle, 0 to 4, under decision C (see the file's comment). Upstream checks File.Exists,
    /// opens, then looks for a handle; here the handle is looked for before the bytes are read,
    /// which answers the same (every failure is BIP-0006) without reading a file it would drop.
    pub fn open(self: *Files, path: []const u8) OpenError!u8 {
        const name = insideName(self.ecu_path, path) orelse return error.Outside;
        var buf: [129]u8 = undefined; // plainFileName: 64 + "." + 64
        const found = ecu_folder.findFile(self.io, self.ecu_dir, name, &buf) catch |e| return switch (e) {
            error.FolderUnreadable => error.Unreadable,
            error.Ambiguous => error.Ambiguous,
            error.Canceled => error.Canceled,
        };
        const entry = found orelse return error.NotFound;
        const handle: u8 = for (self.slots, 0..) |s, i| {
            if (s == null) break @intCast(i); // i < max_files
        } else return error.NoHandle;
        const data = try self.readEntry(entry);
        if (data.len == 0) {
            self.gpa.free(data);
            return error.Empty;
        }
        self.slots[handle] = .{ .data = data };
        return handle;
    }

    /// The bytes of `entry`, the name the lookup found in the Ecu folder, allocated from `gpa`.
    /// The open does not block (O_NONBLOCK: a FIFO swapped in after the lookup, or a link to
    /// one, opens at once instead of waiting for a writer) and takes no terminal (O_NOCTTY); a
    /// link is still followed (D22), and inside() then judges what was opened (sweep M12). The
    /// open is a plain openat, not an Io call, so a cancel is not delivered to it (it does not
    /// wait); the stat in inside() is the first cancelation point, as in the SGBD loader.
    fn readEntry(self: *Files, entry: []const u8) OpenError![]u8 {
        const fd = std.posix.openat(self.ecu_dir.handle, entry, .{ .ACCMODE = .RDONLY, .NONBLOCK = true, .NOCTTY = true, .CLOEXEC = true }, 0) catch
            return error.Unreadable;
        // O_NONBLOCK stays set, which changes nothing for the regular file that alone is read.
        var file: std.Io.File = .{ .handle = fd, .flags = .{ .nonblocking = false } };
        defer file.close(self.io);
        try self.inside(file);
        return ecu_folder.readOpen(self.io, self.gpa, file) catch |e| switch (e) {
            error.TooLarge => error.TooLarge,
            error.Unreadable => error.Unreadable,
            error.OutOfMemory => error.OutOfMemory,
            error.Canceled => error.Canceled,
        };
    }

    /// Outside unless the open file is a regular file whose real path lies under the Ecu
    /// folder's: a link inside the folder that points out of it, and anything not a regular file
    /// (a FIFO or a device swapped in after the lookup, as the SGBD loader refuses one), are
    /// refused after the open, on the handle that would be read.
    fn inside(self: *Files, file: std.Io.File) OpenError!void {
        const st = file.stat(self.io) catch |e| return ecu_folder.canceledOr(e, error.Unreadable);
        if (st.kind != .file) return error.Outside;
        var dir_buf: [std.Io.Dir.max_path_bytes]u8 = undefined;
        var file_buf: [std.Io.Dir.max_path_bytes]u8 = undefined;
        const dir_len = self.ecu_dir.realPath(self.io, &dir_buf) catch |e| return ecu_folder.canceledOr(e, error.Unreadable);
        const file_len = file.realPath(self.io, &file_buf) catch |e| return ecu_folder.canceledOr(e, error.Unreadable);
        if (!under(dir_buf[0..dir_len], file_buf[0..file_len])) return error.Outside;
    }

    /// CloseUserFile (Net:4113): false for a handle outside 0 to 4; a free handle is closed
    /// already (true).
    pub fn close(self: *Files, handle: i64) bool {
        if (handle < 0 or handle >= max_files) return false;
        const i: usize = @intCast(handle); // 0 to 4
        if (self.slots[i]) |s| self.gpa.free(s.data);
        self.slots[i] = null;
        return true;
    }

    /// CloseAllUserFiles (Net:4128).
    pub fn closeAll(self: *Files) void {
        for (&self.slots) |*s| {
            if (s.*) |f| self.gpa.free(f.data);
            s.* = null;
        }
    }

    /// GetUserFile (Net:4040): null outside 0 to 4 or for a free handle.
    fn get(self: *Files, handle: i64) ?*Slot {
        if (handle < 0 or handle >= max_files) return null;
        return if (self.slots[@intCast(handle)]) |*s| s else null; // 0 to 4
    }

    /// Stream.ReadByte. Null: no such handle; inner null: the end of the file (-1), Position
    /// unchanged.
    pub fn readByte(self: *Files, handle: i64) ?(?u8) {
        const s = self.get(handle) orelse return null;
        return nextByte(s);
    }

    /// ReadFileLine (Net:4049): the bytes up to the next CR or LF, the CR of a CR LF consumed
    /// with it. Null: no such handle; inner null: the file ended before a CR or LF (quirk,
    /// Net:4066: a last line without one is not returned, though Position moves past it). The
    /// slice is into the file's bytes, valid until the handle is closed.
    pub fn readLine(self: *Files, handle: i64) ?(?[]const u8) {
        const s = self.get(handle) orelse return null;
        const start = s.pos;
        const len = lineEnd(s) orelse return @as(?[]const u8, null);
        return s.data[start..][0..len]; // start + len <= data.len: lineEnd read them
    }

    /// ReadFileLineLength (Net:4081): as readLine, the length only. Null: no such handle; inner
    /// null: -1, the end of the file.
    pub fn lineLength(self: *Files, handle: i64) ?(?u32) {
        const s = self.get(handle) orelse return null;
        return lineEnd(s);
    }

    /// OpFseek's `fs.Position = position` (EdOperations.cs:1144): any position, past the end
    /// too. False: no such handle.
    pub fn seek(self: *Files, handle: i64, pos: u32) bool {
        const s = self.get(handle) orelse return false;
        s.pos = pos;
        return true;
    }

    /// OpFseekln (EdOperations.cs:1167): Position 0, then `line` lines read past, stopping at the
    /// end of the file. False: no such handle.
    pub fn seekLine(self: *Files, handle: i64, line: u32) bool {
        const s = self.get(handle) orelse return false;
        s.pos = 0;
        var i: u32 = 0;
        // Each line read consumes at least one byte, so this ends within the file's length.
        while (i < line) : (i += 1) {
            if (lineEnd(s) == null) break;
        }
        return true;
    }

    /// OpFtell's `(Int32)fs.Position` (EdOperations.cs:1202), as the u32 SetRawData is given.
    /// Null: no such handle.
    pub fn tell(self: *const Files, handle: i64) ?u32 {
        if (handle < 0 or handle >= max_files) return null;
        const s = self.slots[@intCast(handle)] orelse return null; // 0 to 4
        return s.pos;
    }

    /// OpFtellln (EdOperations.cs:1233): from Position 0, the lines read until one ends at or
    /// past the position, counting that one only when it ends exactly there; Position is then
    /// restored. Null: no such handle.
    pub fn tellLine(self: *Files, handle: i64) ?u32 {
        const s = self.get(handle) orelse return null;
        const current = s.pos;
        s.pos = 0;
        var line: u32 = 0;
        while (lineEnd(s) != null) {
            if (s.pos >= current) {
                if (s.pos == current) line +%= 1;
                break;
            }
            line +%= 1;
        }
        s.pos = current;
        return line;
    }
};

/// Stream.ReadByte on the slot: MemoryStreamReader.Read gives nothing at or past the end.
fn nextByte(s: *Files.Slot) ?u8 {
    if (s.pos >= s.data.len) return null;
    const b = s.data[s.pos];
    s.pos += 1; // pos < data.len <= max_file_bytes
    return b;
}

/// The loop of ReadFileLine and ReadFileLineLength (Net:4049, :4081): the length of the line
/// at Position, Position left past its CR, LF or CR LF; null at the end of the file. A CR
/// followed by a byte other than LF steps back over that byte (`fs.Position--`).
fn lineEnd(s: *Files.Slot) ?u32 {
    var len: u32 = 0;
    const last = while (nextByte(s)) |b| {
        if (b == '\r' or b == '\n') break b;
        len += 1; // at most data.len
    } else return null;
    if (last == '\r') {
        if (nextByte(s)) |next| {
            if (next != '\n') s.pos -= 1; // nextByte moved it past `next`
        }
    }
    return len;
}

/// The file name in `path` when it is `ecu_path`, a `/` (none added when `ecu_path` ends in
/// one) and a plain file name (ecu_folder.plainFileName); else null. An empty Ecu path holds
/// nothing.
pub fn insideName(ecu_path: []const u8, path: []const u8) ?[]const u8 {
    if (ecu_path.len == 0 or !std.mem.startsWith(u8, path, ecu_path)) return null;
    var rest = path[ecu_path.len..];
    if (ecu_path[ecu_path.len - 1] != '/') {
        if (rest.len == 0 or rest[0] != '/') return null;
        rest = rest[1..];
    }
    return if (ecu_folder.plainFileName(rest)) rest else null;
}

/// True when `file` (a real path) lies under the folder `dir` (a real path).
fn under(dir: []const u8, file: []const u8) bool {
    if (!std.mem.startsWith(u8, file, dir)) return false;
    if (dir.len > 0 and dir[dir.len - 1] == '/') return file.len > dir.len;
    return file.len > dir.len + 1 and file[dir.len] == '/';
}

// ---- tests ---------------------------------------------------------------------------------

const testing = std.testing;
const test_ecu = @import("../testing/ecu.zig");
const caseSensitive = test_ecu.caseSensitive;
const CancelAt = test_ecu.CancelAt;
const cancelingIo = test_ecu.cancelingIo;

/// A temp folder `ecu` (the Ecu folder) inside a temp folder (beside it), and a Files on it.
const Folder = struct {
    tmp: testing.TmpDir,
    ecu: std.Io.Dir,
    ecu_path: [:0]u8,
    files: Files,

    fn create() !*Folder {
        const io = testing.io;
        const f = try testing.allocator.create(Folder);
        errdefer testing.allocator.destroy(f);
        f.tmp = testing.tmpDir(.{ .iterate = true });
        errdefer f.tmp.cleanup();
        try f.tmp.dir.createDir(io, "ecu", .default_dir);
        f.ecu = try f.tmp.dir.openDir(io, "ecu", .{ .iterate = true });
        errdefer f.ecu.close(io);
        f.ecu_path = try f.tmp.dir.realPathFileAlloc(io, "ecu", testing.allocator);
        f.files = .init(testing.allocator, io, f.ecu, f.ecu_path);
        return f;
    }

    fn destroy(f: *Folder) void {
        f.files.deinit();
        testing.allocator.free(f.ecu_path);
        f.ecu.close(testing.io);
        f.tmp.cleanup();
        testing.allocator.destroy(f);
    }

    fn write(f: *Folder, name: []const u8, data: []const u8) !void {
        try f.ecu.writeFile(testing.io, .{ .sub_path = name, .data = data });
    }

    fn path(f: *Folder, name: []const u8) ![]u8 {
        return std.mem.concat(testing.allocator, u8, &.{ f.ecu_path, "/", name });
    }

    fn open(f: *Folder, name: []const u8) OpenError!u8 {
        const p = try f.path(name);
        defer testing.allocator.free(p);
        return f.files.open(p);
    }

    fn openCount(f: *Folder) usize {
        var n: usize = 0;
        for (f.files.slots) |s| n += @intFromBool(s != null);
        return n;
    }
};

test "files: a plain name beside the SGBD opens, matched without case, and reads back" {
    const f = try Folder.create();
    defer f.destroy();
    try f.write("fixture.txt", "line one\nline two\n");
    try testing.expectEqual(0, try f.open("fixture.txt"));
    try testing.expectEqual(1, try f.open("FIXTURE.TXT"));
    try testing.expectEqualStrings("line one", f.files.readLine(1).?.?);
    try testing.expectEqual(9, f.files.tell(1).?);
    try testing.expectEqual(0, f.files.tell(0).?);
}

test "files: the Ecu path with a trailing slash takes the name straight after it" {
    const f = try Folder.create();
    defer f.destroy();
    try f.write("a.txt", "x\n");
    const with_slash = try std.mem.concat(testing.allocator, u8, &.{ f.ecu_path, "/" });
    defer testing.allocator.free(with_slash);
    f.files.ecu_path = with_slash;
    const p = try std.mem.concat(testing.allocator, u8, &.{ with_slash, "a.txt" });
    defer testing.allocator.free(p);
    try testing.expectEqual(0, try f.files.open(p));
}

test "files: every name that is not the Ecu path, a slash and a plain file name is Outside" {
    // Decision C (README D22): separators of both kinds, `.` and `..`, absolute paths, a drive
    // letter, a NUL, an empty name, the folder itself, a path that only starts like the folder.
    const f = try Folder.create();
    defer f.destroy();
    try f.write("in.txt", "in\n");
    try f.tmp.dir.writeFile(testing.io, .{ .sub_path = "out.txt", .data = "out\n" });
    try f.ecu.createDir(testing.io, "sub", .default_dir);
    try f.ecu.writeFile(testing.io, .{ .sub_path = "sub/in.txt", .data = "sub\n" });
    const outside = try f.tmp.dir.realPathFileAlloc(testing.io, "out.txt", testing.allocator);
    defer testing.allocator.free(outside);
    const sibling = try std.mem.concat(testing.allocator, u8, &.{ f.ecu_path, "2/in.txt" });
    defer testing.allocator.free(sibling);
    const suffixes = [_][]const u8{
        "/../out.txt", "/..\\out.txt", "\\in.txt", "/sub/in.txt", "/sub\\in.txt", "/./in.txt",   "/.",          "/..",
        "",            "/",            "//in.txt", "/C:in.txt",   "/C:\\in.txt",  "/in.txt\x00", "/in\x00.txt", "/.in",
        "/in.",        "/a.b.txt",     "/in .txt", "/in.txt/",
    };
    for (suffixes) |suffix| {
        errdefer std.debug.print("suffix \"{s}\" was not refused\n", .{suffix});
        const p = try std.mem.concat(testing.allocator, u8, &.{ f.ecu_path, suffix });
        defer testing.allocator.free(p);
        try testing.expectError(error.Outside, f.files.open(p));
    }
    for ([_][]const u8{ outside, "/etc/hosts", "in.txt", "C:\\ecu\\in.txt", sibling }) |p| {
        errdefer std.debug.print("path \"{s}\" was not refused\n", .{p});
        try testing.expectError(error.Outside, f.files.open(p));
    }
    // An empty Ecu path holds nothing, not even "/in.txt".
    f.files.ecu_path = "";
    try testing.expectError(error.Outside, f.files.open("/in.txt"));
    try testing.expectEqual(0, f.openCount());
}

test "files: a link inside the folder that points out of it is Outside; one that stays inside opens" {
    const io = testing.io;
    const f = try Folder.create();
    defer f.destroy();
    try f.write("in.txt", "in\n");
    try f.tmp.dir.writeFile(io, .{ .sub_path = "out.txt", .data = "out\n" });
    const outside = try f.tmp.dir.realPathFileAlloc(io, "out.txt", testing.allocator);
    defer testing.allocator.free(outside);
    try f.ecu.symLink(io, outside, "abs.txt", .{});
    try f.ecu.symLink(io, "../out.txt", "rel.txt", .{});
    try f.ecu.symLink(io, "in.txt", "alias.txt", .{});
    try testing.expectError(error.Outside, f.open("abs.txt"));
    try testing.expectError(error.Outside, f.open("rel.txt"));
    try testing.expectEqual(0, f.openCount());
    try testing.expectEqual(0, try f.open("alias.txt"));
    try testing.expectEqualStrings("in", f.files.readLine(0).?.?);
}

test "files: a link to a folder, a folder and a missing name open nothing" {
    const io = testing.io;
    const f = try Folder.create();
    defer f.destroy();
    try f.ecu.createDir(io, "d.txt", .default_dir);
    try f.ecu.symLink(io, "..", "up.txt", .{});
    try testing.expectError(error.NotFound, f.open("d.txt"));
    try testing.expectError(error.NotFound, f.open("up.txt"));
    try testing.expectError(error.NotFound, f.open("none.txt"));
    try testing.expectEqual(0, f.openCount());
}

test "files: a FIFO swapped in after the lookup, or a link to one, is Outside and its open does not wait for a writer (sweep M12)" {
    // The lookup (findFile) leaves a FIFO out, so only a swap between it and the open reaches
    // one: readEntry is that open, called directly. An open that waits for a writer would hang
    // the test: ecu_folder's watchdog ends the wait after a second, and `waited` fails it.
    const io = testing.io;
    const f = try Folder.create();
    defer f.destroy();
    const in_fifo = try std.fmt.allocPrintSentinel(testing.allocator, "{s}/pipe.txt", .{f.ecu_path}, 0);
    defer testing.allocator.free(in_fifo);
    const beside = try f.tmp.dir.realPathFileAlloc(io, ".", testing.allocator);
    defer testing.allocator.free(beside);
    const out_fifo = try std.fmt.allocPrintSentinel(testing.allocator, "{s}/pipe", .{beside}, 0);
    defer testing.allocator.free(out_fifo);
    try testing.expectEqual(@as(c_int, 0), ecu_folder.mkfifo(in_fifo, 0o600));
    try testing.expectEqual(@as(c_int, 0), ecu_folder.mkfifo(out_fifo, 0o600));
    try f.ecu.symLink(io, "pipe.txt", "in.txt", .{});
    try f.ecu.symLink(io, out_fifo, "out.txt", .{});
    for ([_]struct { name: []const u8, fifo: [:0]const u8 }{
        .{ .name = "pipe.txt", .fifo = in_fifo },
        .{ .name = "in.txt", .fifo = in_fifo },
        .{ .name = "out.txt", .fifo = out_fifo },
    }) |c| {
        errdefer std.debug.print("entry {s}\n", .{c.name});
        var w: ecu_folder.Watchdog = .{ .path = c.fifo };
        const thread = try std.Thread.spawn(.{}, ecu_folder.Watchdog.run, .{&w});
        const got = f.files.readEntry(c.name);
        w.done.store(true, .release);
        thread.join();
        if (got) |data| testing.allocator.free(data) else |_| {}
        try testing.expect(!w.waited.load(.acquire));
        try testing.expectError(error.Outside, got);
    }
    // The lookup itself never names a FIFO: it is a missing file, as today.
    try testing.expectError(error.NotFound, f.open("pipe.txt"));
    try testing.expectError(error.NotFound, f.open("out.txt"));
    try testing.expectEqual(0, f.openCount());
}

test "files: two names that differ only by case are Ambiguous (D16)" {
    // A Mac's default volume cannot hold both names: this skips there; Linux runs it
    // (scripts/linux-suite.sh fails on a skip).
    const f = try Folder.create();
    defer f.destroy();
    if (!try caseSensitive(testing.io, f.ecu)) return error.SkipZigTest;
    try f.write("twin.txt", "a\n");
    try f.write("TWIN.TXT", "b\n");
    try testing.expectError(error.Ambiguous, f.open("twin.txt"));
    try testing.expectError(error.Ambiguous, f.open("Twin.Txt"));
    try testing.expectEqual(0, f.openCount());
}

test "files: a cancel inside the open is handed on as Canceled, never a refusal, and nothing is opened" {
    // Ruling R-fopencancel: a cancel is never an EDIABAS error. A cancel request delivered to
    // any Io call of the open (the listing, a link's stat, the kind and real-path checks, the
    // read; the open itself is a plain openat) comes back as error.Canceled, which fopen hands on so the job ends
    // cancelled; turned into a refusal it would be BIP-0006 and the cancel lost.
    const io = testing.io;
    const f = try Folder.create();
    defer f.destroy();
    try f.write("in.txt", "in\n");
    try f.ecu.symLink(io, "in.txt", "link.txt", .{});
    var vtable: std.Io.VTable = undefined;
    for (std.enums.values(CancelAt)) |at| {
        errdefer std.debug.print("cancel at {s}\n", .{@tagName(at)});
        f.files.io = cancelingIo(&vtable, at);
        // The listing stats a link's entry to see what it points to, not a plain file's.
        try testing.expectError(error.Canceled, f.open(if (at == .dir_stat_file) "link.txt" else "in.txt"));
        try testing.expectEqual(0, f.openCount());
    }
    // With the cancel gone, the same names open.
    f.files.io = io;
    try testing.expectEqual(0, try f.open("in.txt"));
    try testing.expectEqual(1, try f.open("link.txt"));
}

test "files: an empty file is not opened, as upstream's memory map refuses it" {
    const f = try Folder.create();
    defer f.destroy();
    try f.write("empty.txt", "");
    try testing.expectError(error.Empty, f.open("empty.txt"));
    try testing.expectEqual(0, f.openCount());
}

test "files: a file above 32 MiB is TooLarge and nothing is read" {
    const io = testing.io;
    const f = try Folder.create();
    defer f.destroy();
    var big = try f.ecu.createFile(io, "big.txt", .{});
    try big.setLength(io, sgbd.max_file_bytes + 1);
    big.close(io);
    try testing.expectError(error.TooLarge, f.open("big.txt"));
    try testing.expectEqual(0, f.openCount());
}

test "files: five handles, then NoHandle; a closed handle is reused; close and closeAll free" {
    const f = try Folder.create();
    defer f.destroy();
    try f.write("a.txt", "a\n");
    for (0..max_files) |i| try testing.expectEqual(i, try f.open("a.txt"));
    try testing.expectError(error.NoHandle, f.open("a.txt"));
    try testing.expect(f.files.close(2));
    try testing.expect(f.files.close(2)); // closed twice: true
    try testing.expectEqual(2, try f.open("a.txt"));
    try testing.expect(!f.files.close(-1));
    try testing.expect(!f.files.close(max_files));
    f.files.closeAll();
    try testing.expectEqual(0, f.openCount());
    try testing.expectEqual(null, f.files.readByte(0));
}

test "files: lines end at CR, LF or CR LF; a last line without one is the end of the file" {
    const f = try Folder.create();
    defer f.destroy();
    try f.write("l.txt", "a\r\nbb\rc\n\nd\r\rtail");
    const h = try f.open("l.txt");
    try testing.expectEqualStrings("a", f.files.readLine(h).?.?);
    try testing.expectEqual(3, f.files.tell(h).?);
    try testing.expectEqualStrings("bb", f.files.readLine(h).?.?);
    // The CR's look-ahead read `c` and stepped back over it.
    try testing.expectEqual(6, f.files.tell(h).?);
    try testing.expectEqualStrings("c", f.files.readLine(h).?.?);
    try testing.expectEqualStrings("", f.files.readLine(h).?.?);
    try testing.expectEqualStrings("d", f.files.readLine(h).?.?);
    try testing.expectEqualStrings("", f.files.readLine(h).?.?);
    // Quirk (Net:4066): "tail" has no line end, so it is not returned; Position is at the end.
    try testing.expectEqual(null, f.files.readLine(h).?);
    try testing.expectEqual(16, f.files.tell(h).?);
    try testing.expectEqual(null, f.files.readByte(h).?);
    try testing.expectEqual(null, f.files.lineLength(h).?);
}

test "files: a CR as the last byte ends its line; seek past the end reads nothing" {
    const f = try Folder.create();
    defer f.destroy();
    try f.write("cr.txt", "ab\r");
    const h = try f.open("cr.txt");
    try testing.expectEqual(2, f.files.lineLength(h).?.?);
    try testing.expectEqual(3, f.files.tell(h).?);
    try testing.expect(f.files.seek(h, 0xFFFF_FFFF));
    try testing.expectEqual(0xFFFF_FFFF, f.files.tell(h).?);
    try testing.expectEqual(null, f.files.readByte(h).?);
    try testing.expectEqual(null, f.files.readLine(h).?);
    try testing.expectEqual(0xFFFF_FFFF, f.files.tell(h).?);
    // ftellln from past the end: every line ends before it.
    try testing.expectEqual(1, f.files.tellLine(h).?);
    try testing.expectEqual(0xFFFF_FFFF, f.files.tell(h).?);
}

test "files: seekLine and tellLine as fseekln and ftellln count them" {
    const f = try Folder.create();
    defer f.destroy();
    try f.write("t.txt", "one\ntwo\nthree\n");
    const h = try f.open("t.txt");
    try testing.expect(f.files.seekLine(h, 2));
    try testing.expectEqual(8, f.files.tell(h).?);
    try testing.expectEqual(2, f.files.tellLine(h).?);
    try testing.expectEqual(8, f.files.tell(h).?);
    // Inside a line: the line it is in is not counted.
    try testing.expect(f.files.seek(h, 5));
    try testing.expectEqual(1, f.files.tellLine(h).?);
    try testing.expectEqual(5, f.files.tell(h).?);
    // At 0: no line ends at or before it but the first, which ends past it.
    try testing.expect(f.files.seek(h, 0));
    try testing.expectEqual(0, f.files.tellLine(h).?);
    // More lines than the file has: the end of the file.
    try testing.expect(f.files.seekLine(h, 0xFFFF_FFFF));
    try testing.expectEqual(14, f.files.tell(h).?);
    try testing.expectEqual(3, f.files.tellLine(h).?);
    try testing.expect(!f.files.seekLine(4, 0));
    try testing.expect(!f.files.seek(-1, 0));
    try testing.expectEqual(null, f.files.tellLine(7));
    try testing.expectEqual(null, f.files.tell(3));
}

test "files: insideName, the path rule alone" {
    try testing.expectEqualStrings("a.txt", insideName("/e", "/e/a.txt").?);
    try testing.expectEqualStrings("a.txt", insideName("/e/", "/e/a.txt").?);
    try testing.expectEqualStrings("A-b_1", insideName("/e", "/e/A-b_1").?);
    try testing.expectEqual(null, insideName("/e", "/e"));
    try testing.expectEqual(null, insideName("/e", "/ex/a.txt"));
    try testing.expectEqual(null, insideName("/e", "/E/a.txt"));
}
