//! The state directory's files (`latch.json`, `variants.json`) put on disk as
//! reference/engine/ediabasd-net puts them (RefusalLatch.Write, VariantCache.Store, NativeConfig.cs's
//! OwnerOnly): every missing directory created with mode 0700, the text written into a new temp
//! file beside the target, created exclusive with mode 0600, then moved into place. Strings are
//! written as System.Text.Json's default encoder writes them (`writeJsonString`).
//!
//! The file steps are made as system calls whose errno this file reads itself (libc is linked on
//! every target): std's wrappers map some real errnos (EINVAL from a file system without
//! renameat2's RENAME_NOREPLACE, for one) to a panic in a Debug build (`errnoBug`,
//! lib/std/Io/Threaded.zig:7612-7613 and :14054-14056 in Zig 0.16), and a write of the latch must
//! never panic.

const std = @import("std");
const builtin = @import("builtin");
const c = std.c;

pub const E = c.E;

/// Which step of a write failed. `hard_link` is link(2), written `link` in a warning (the name
/// keeps the structure tests' `.link`, the module's link, out of this file).
pub const Step = enum {
    path,
    mkdir,
    create,
    write,
    close,
    hard_link,
    rename,
    /// fsync(2) of the file or its folder (on macOS F_FULLFSYNC first).
    fsync,
    /// unlink(2) of the temp file, once it is in place or the write failed.
    unlink,

    /// The step as a warning names it: the system call's name.
    fn word(step: Step) []const u8 {
        return if (step == .hard_link) "link" else @tagName(step);
    }
};

/// A write that failed: the step and its errno.
pub const Failure = struct {
    step: Step,
    errno: E,

    /// `step: NAME` (the errno's name, or its number when it has none here), for a warning.
    pub fn format(self: Failure, w: *std.Io.Writer) std.Io.Writer.Error!void {
        if (std.enums.tagName(E, self.errno)) |name| {
            try w.print("{s}: E{s}", .{ self.step.word(), name });
        } else {
            try w.print("{s}: errno {d}", .{ self.step.word(), @intFromEnum(self.errno) });
        }
    }
};

/// The steps that put a written temp file in place and make it last. Tests replace them to show
/// what the writers do where a file system refuses one (no real exotic file system is needed).
pub const Steps = struct {
    /// link(2) the temp file to the path: EEXIST when anything is at the path (a dangling
    /// symbolic link included); never replaces. .NET's LinkOrCopyFile starts the same way.
    hard_link: *const fn (temp: [*:0]const u8, path: [*:0]const u8) E,
    /// rename(2) the temp file over the path, replacing what is there: .NET's
    /// File.Move(overwrite: true) on Unix (FileSystem.Unix.cs MoveFile, Interop.Sys.Rename).
    rename: *const fn (temp: [*:0]const u8, path: [*:0]const u8) E,
    /// Puts an open file's bytes, or an open folder's entries, on the disk itself.
    sync: *const fn (fd: c.fd_t) E = sysSync,
};

pub const system_steps: Steps = .{ .hard_link = sysLink, .rename = sysRename };

fn sysLink(temp: [*:0]const u8, path: [*:0]const u8) E {
    while (true) {
        const e = c.errno(c.linkat(c.AT.FDCWD, temp, c.AT.FDCWD, path, 0));
        if (e != .INTR) return e;
    }
}

fn sysRename(temp: [*:0]const u8, path: [*:0]const u8) E {
    while (true) {
        const e = c.errno(c.renameat(c.AT.FDCWD, temp, c.AT.FDCWD, path));
        if (e != .INTR) return e;
    }
}

/// fsync(2). On macOS that leaves the bytes in the drive's own cache, which a power cut empties, so
/// F_FULLFSYNC is asked first; a file system without it gets the plain one.
fn sysSync(fd: c.fd_t) E {
    if (builtin.os.tag.isDarwin()) {
        while (true) {
            const e = c.errno(c.fcntl(fd, c.F.FULLFSYNC, @as(c_int, 0)));
            if (e == .SUCCESS) return e;
            if (e != .INTR) break;
        }
    }
    while (true) {
        const e = c.errno(c.fsync(fd));
        if (e != .INTR) return e;
    }
}

/// A temp file written beside `path`, ready to be linked or renamed into place, and removed by
/// `remove` whatever happened (RefusalLatch.Write's `finally File.Delete(temp)`). Holds both
/// paths NUL-terminated in its own buffers: needs no allocator. Not to be moved once made.
pub const Temp = struct {
    temp_buf: [std.fs.max_path_bytes + 1]u8 = undefined,
    temp_len: usize = 0,
    path_buf: [std.fs.max_path_bytes + 1]u8 = undefined,
    path_len: usize = 0,
    /// Where a removal that fails is reported (the process's stderr), or nowhere.
    log: ?*std.Io.Writer = null,
    /// Set for a file that must outlive a power cut (the refusal latch): `create` syncs the
    /// temp file before it returns, and `placed` its folder. A sync that fails is said on `log`
    /// and changes nothing else: the file is written, and every reader sees it.
    sync: ?*const fn (fd: c.fd_t) E = null,

    pub fn tempZ(self: *const Temp) [*:0]const u8 {
        return self.temp_buf[0..self.temp_len :0];
    }

    pub fn pathZ(self: *const Temp) [*:0]const u8 {
        return self.path_buf[0..self.path_len :0];
    }

    /// Makes the directories of `path` (0700, an existing one left as it is), then
    /// `<dir>/.<stem>-<32 hex>.tmp` (exclusive, 0600 at creation) holding `text`, written and
    /// closed; null when it is. On failure nothing is left behind but directories it made.
    pub fn create(self: *Temp, io: std.Io, path: []const u8, stem: []const u8, text: []const u8) ?Failure {
        if (std.mem.indexOfScalar(u8, path, 0) != null) return .{ .step = .path, .errno = .INVAL };
        if (path.len == 0 or path.len > std.fs.max_path_bytes) return .{ .step = .path, .errno = .NAMETOOLONG };
        @memcpy(self.path_buf[0..path.len], path);
        self.path_buf[path.len] = 0;
        self.path_len = path.len;

        const dir = std.fs.path.dirname(path);
        if (dir) |d| if (makeDirs(&self.path_buf, d.len)) |f| return f;

        var random: [16]u8 = undefined;
        io.random(&random);
        const name = std.fmt.bufPrint(self.temp_buf[0..std.fs.max_path_bytes], "{s}{s}.{s}-{s}.tmp", .{
            if (dir) |d| d else "",
            if (dir != null) std.fs.path.sep_str else "",
            stem,
            &std.fmt.bytesToHex(random, .lower),
        }) catch return .{ .step = .path, .errno = .NAMETOOLONG };
        self.temp_buf[name.len] = 0;
        self.temp_len = name.len;

        const flags: c.O = .{ .ACCMODE = .WRONLY, .CREAT = true, .EXCL = true, .CLOEXEC = true };
        const fd = while (true) {
            const rc = c.openat(c.AT.FDCWD, self.tempZ(), flags, @as(c_uint, 0o600));
            const e = c.errno(rc);
            if (e == .SUCCESS) break rc;
            if (e != .INTR) {
                self.temp_len = 0;
                return .{ .step = .create, .errno = e };
            }
        };
        var rest = text;
        while (rest.len > 0) {
            const n = c.write(fd, rest.ptr, rest.len);
            const e = c.errno(n);
            if (e == .INTR) continue;
            if (e != .SUCCESS or n <= 0) {
                _ = c.close(fd);
                self.remove();
                return .{ .step = .write, .errno = if (e == .SUCCESS) .IO else e };
            }
            rest = rest[@min(@as(usize, @intCast(n)), rest.len)..];
        }
        // Before the file is put in place, so what is found at the path after a power cut is
        // never a name without its text.
        if (self.sync) |sync| self.noteSync(sync(fd));
        if (c.errno(c.close(fd)) != .SUCCESS) {
            // A close that fails after the writes may have lost them.
            self.remove();
            return .{ .step = .close, .errno = .IO };
        }
        return null;
    }

    /// The file is in place under its name: with `sync`, the folder that holds the name is
    /// synced too.
    pub fn placed(self: *Temp) void {
        const sync = self.sync orelse return;
        var buf: [std.fs.max_path_bytes + 1]u8 = undefined;
        const dir = std.fs.path.dirname(self.path_buf[0..self.path_len]) orelse ".";
        @memcpy(buf[0..dir.len], dir);
        buf[dir.len] = 0;
        const fd = while (true) {
            const rc = c.openat(c.AT.FDCWD, buf[0..dir.len :0], .{ .ACCMODE = .RDONLY, .DIRECTORY = true, .CLOEXEC = true });
            const e = c.errno(rc);
            if (e == .SUCCESS) break rc;
            if (e != .INTR) return self.noteSync(e);
        };
        defer _ = c.close(fd);
        self.noteSync(sync(fd));
    }

    fn noteSync(self: *Temp, e: E) void {
        if (e == .SUCCESS) return;
        const w = self.log orelse return;
        const failed: Failure = .{ .step = .fsync, .errno = e };
        w.print("ediabasd: warning: {s} could not be synced to the disk ({f}): a power cut may lose it\n", .{ self.path_buf[0..self.path_len], failed }) catch {};
        w.flush() catch {};
    }

    /// Removes the temp file; one already renamed away or never made is no error. A removal
    /// that fails leaves a stray `.<stem>-*.tmp` beside the target (harmless: no reader takes
    /// one) and says so once on `log`, naming it.
    pub fn remove(self: *Temp) void {
        if (self.temp_len == 0) return;
        const e = while (true) {
            const e = c.errno(c.unlinkat(c.AT.FDCWD, self.tempZ(), 0));
            if (e != .INTR) break e;
        };
        if (e != .SUCCESS and e != .NOENT) if (self.log) |w| {
            const failed: Failure = .{ .step = .unlink, .errno = e };
            w.print("ediabasd: warning: cannot remove the temp file {s} ({f})\n", .{ self.temp_buf[0..self.temp_len], failed }) catch {};
            w.flush() catch {};
        };
        self.temp_len = 0;
    }
};

/// mkdir(2) with mode 0700 for each missing directory of the first `len` bytes of `buf` (a
/// path), as Directory.CreateDirectory(path, UnixFileMode 0700) makes each missing one; one
/// already there is left as it is. `buf` is restored before it returns.
fn makeDirs(buf: *[std.fs.max_path_bytes + 1]u8, len: usize) ?Failure {
    var end: usize = 0;
    while (end < len) {
        end = std.mem.indexOfScalarPos(u8, buf[0..len], end + 1, '/') orelse len;
        const keep = buf[end];
        buf[end] = 0;
        defer buf[end] = keep;
        const e = while (true) {
            const e = c.errno(c.mkdirat(c.AT.FDCWD, buf[0..end :0], 0o700));
            if (e != .INTR) break e;
        };
        switch (e) {
            .SUCCESS, .EXIST => {},
            else => return .{ .step = .mkdir, .errno = e },
        }
    }
    return null;
}

/// A string as System.Text.Json writes it with no encoder set (JavaScriptEncoder.Default), as
/// RefusalLatch and VariantCache write theirs: controls, `"`, `&`, `'`, `+`, `<`, `>`, `\`,
/// the backtick and everything from U+007F on are escaped; the backslash and \b \t \n \f \r
/// short, the quote as \u0022, the rest as \uXXXX in upper-case hex, a surrogate pair above
/// U+FFFF (policy/cases/golden/json-escaping.txt's `calls` writer, on main since c130acd; the texts of
/// policy/cases/golden/state-files.json are written by the reference itself). A byte that
/// is not part of UTF-8 is written as \uFFFD, one per byte (a .NET string cannot hold one; its
/// UTF-8 decoder would have given U+FFFD). It is a copy of the rule of the shared writer
/// (testing/coverage_model.zig's writeJsonString with default_encoder), which this branch has
/// since the merge of plan 4, and it stays one: that writer is a test helper, which an installed
/// file may not import (R-nointerp); its escaping table is the golden file json-escaping.txt,
/// embedded only into the test and dev builds; and it refuses bytes that are not UTF-8, where
/// this one writes U+FFFD. Sharing it means moving it out of testing/ into an installed file
/// with a choice for such bytes: a task of its own, not yet one of plan 5's (merge-p4-report.md,
/// concern 3). policy/cases/golden/state-files.json holds this copy to the reference's own texts.
pub fn writeJsonString(w: *std.Io.Writer, s: []const u8) std.Io.Writer.Error!void {
    try w.writeByte('"');
    var i: usize = 0;
    while (i < s.len) {
        var n: usize = 1;
        var cp: u21 = 0xFFFD;
        if (std.unicode.utf8ByteSequenceLength(s[i])) |len| {
            if (i + len <= s.len) {
                if (std.unicode.utf8Decode(s[i..][0..len])) |decoded| {
                    cp = decoded;
                    n = len;
                } else |_| {}
            }
        } else |_| {}
        switch (cp) {
            '"' => try w.writeAll("\\u0022"),
            '\\' => try w.writeAll("\\\\"),
            0x08 => try w.writeAll("\\b"),
            '\t' => try w.writeAll("\\t"),
            '\n' => try w.writeAll("\\n"),
            0x0C => try w.writeAll("\\f"),
            '\r' => try w.writeAll("\\r"),
            0x00...0x07, 0x0B, 0x0E...0x1F, '&', '\'', '+', '<', '>', '`', 0x7F...0xFFFF => try w.print("\\u{X:0>4}", .{cp}),
            0x10000...0x10FFFF => {
                const v = cp - 0x10000;
                try w.print("\\u{X:0>4}\\u{X:0>4}", .{ 0xD800 + (v >> 10), 0xDC00 + (v & 0x3FF) });
            },
            else => try w.writeAll(s[i..][0..n]),
        }
        i += n;
    }
    try w.writeByte('"');
}

// ---- tests ---------------------------------------------------------------------------------

const testing = std.testing;

/// Test helpers for latch.zig and variants.zig: a state directory under .zig-cache/tmp, file
/// modes, a folder's listing, and the probe for a process that reads past file modes.
pub const test_support = struct {
    pub const State = struct {
        tmp: testing.TmpDir,
        arena: std.heap.ArenaAllocator,
        dir: []const u8,

        pub fn init() !*State {
            const s = try testing.allocator.create(State);
            errdefer testing.allocator.destroy(s);
            s.tmp = testing.tmpDir(.{});
            s.arena = std.heap.ArenaAllocator.init(testing.allocator);
            s.dir = try s.tmp.dir.realPathFileAlloc(testing.io, ".", s.arena.allocator());
            return s;
        }

        pub fn deinit(self: *State) void {
            self.tmp.cleanup();
            self.arena.deinit();
            testing.allocator.destroy(self);
        }

        pub fn a(self: *State) std.mem.Allocator {
            return self.arena.allocator();
        }

        pub fn path(self: *State, rel: []const u8) ![]const u8 {
            return std.fs.path.join(self.a(), &.{ self.dir, rel });
        }

        pub fn write(self: *State, rel: []const u8, text: []const u8) ![]const u8 {
            try self.tmp.dir.writeFile(testing.io, .{ .sub_path = rel, .data = text });
            return self.path(rel);
        }

        pub fn readText(self: *State, rel: []const u8) ![]const u8 {
            return self.tmp.dir.readFileAlloc(testing.io, rel, self.a(), .unlimited);
        }

        pub fn mode(self: *State, rel: []const u8) !std.posix.mode_t {
            const st = try self.tmp.dir.statFile(testing.io, rel, .{});
            return st.permissions.toMode() & 0o777;
        }

        pub fn chmod(self: *State, rel: []const u8, m: std.posix.mode_t) !void {
            try self.tmp.dir.setFilePermissions(testing.io, rel, .fromMode(m), .{});
        }

        /// The names in the folder `rel`, sorted, joined by spaces.
        pub fn listing(self: *State, rel: []const u8) ![]const u8 {
            var dir = try self.tmp.dir.openDir(testing.io, rel, .{ .iterate = true });
            defer dir.close(testing.io);
            var names: std.ArrayList([]const u8) = .empty;
            var it = dir.iterate();
            while (try it.next(testing.io)) |e| try names.append(self.a(), try self.a().dupe(u8, e.name));
            std.mem.sort([]const u8, names.items, {}, struct {
                fn lt(_: void, x: []const u8, y: []const u8) bool {
                    return std.mem.lessThan(u8, x, y);
                }
            }.lt);
            return std.mem.join(self.a(), " ", names.items);
        }

        /// Whether this process reads a file of mode 0 all the same (root, or a file system
        /// without modes): the permission tests then show nothing.
        pub fn privileged(self: *State) !bool {
            try self.tmp.dir.writeFile(testing.io, .{ .sub_path = "probe", .data = "" });
            defer self.tmp.dir.deleteFile(testing.io, "probe") catch {};
            try self.chmod("probe", 0);
            const f = self.tmp.dir.openFile(testing.io, "probe", .{}) catch return false;
            f.close(testing.io);
            return true;
        }
    };

    pub fn skipPrivileged(what: []const u8) error{SkipZigTest} {
        std.debug.print("skipped: {s}: this process reads and writes past file modes (root?), so the test would show nothing\n", .{what});
        return error.SkipZigTest;
    }

    /// policy/cases/golden/state-files.json, written by reference/engine/ediabasd-net.Tests/StateFilesTests.cs:
    /// the bytes RefusalLatch.Set and VariantCache.Store write for each case.
    pub const Golden = struct {
        latch: []const LatchCase,
        variants: []const VariantCase,

        pub const LatchCase = struct { name: []const u8, given: GivenLatch, text: []const u8 };
        pub const GivenLatch = struct { at: []const u8, ecu: ?[]const u8, job: ?[]const u8, what: []const u8, reason: []const u8, concept: ?[]const u8, frame: []const u8, frameLength: i64 };
        pub const VariantCase = struct { name: []const u8, stores: []const Store, text: []const u8, lookups: []const Lookup };
        pub const Store = struct { group: []const u8, sha256: []const u8, variant: []const u8 };
        pub const Lookup = struct { group: []const u8, sha256: []const u8, variant: ?[]const u8 };

        pub fn load(arena: std.mem.Allocator) !Golden {
            return std.json.parseFromSliceLeaky(Golden, arena, @embedFile("state_files_golden"), .{ .ignore_unknown_fields = true });
        }

        pub fn latchText(self: Golden, name: []const u8) ![]const u8 {
            for (self.latch) |l| if (std.mem.eql(u8, l.name, name)) return l.text;
            std.debug.print("no latch case named {s}\n", .{name});
            return error.TestUnexpectedResult;
        }

        pub fn variantText(self: Golden, name: []const u8) ![]const u8 {
            for (self.variants) |v| if (std.mem.eql(u8, v.name, name)) return v.text;
            std.debug.print("no variants case named {s}\n", .{name});
            return error.TestUnexpectedResult;
        }
    };
};

test "Temp: a removal that fails says so once on the log, naming the file; one already gone says nothing" {
    const s = try test_support.State.init();
    defer s.deinit();
    if (try s.privileged()) return test_support.skipPrivileged("a temp file in a folder of mode 0500");
    const io = testing.io;
    var log: std.Io.Writer.Allocating = .init(s.a());
    var t: Temp = .{ .log = &log.writer };
    try testing.expectEqual(null, t.create(io, try s.path("d/x.json"), "x", "text"));
    const temp = try s.a().dupe(u8, std.mem.span(t.tempZ()));
    try s.chmod("d", 0o500);
    defer s.chmod("d", 0o700) catch {};
    t.remove();
    try testing.expectEqualStrings(try std.fmt.allocPrint(s.a(), "ediabasd: warning: cannot remove the temp file {s} (unlink: EACCES)\n", .{temp}), log.written());
    // Once: a second remove of the same Temp does nothing.
    t.remove();
    try testing.expectEqual(1, std.mem.count(u8, log.written(), "\n"));
    try s.chmod("d", 0o700);
    try testing.expectEqualStrings(std.fs.path.basename(temp), try s.listing("d"));

    // A temp renamed away (the rename's own way of putting it in place) is no failure.
    log.clearRetainingCapacity();
    var u: Temp = .{ .log = &log.writer };
    try testing.expectEqual(null, u.create(io, try s.path("d/y.json"), "y", "text"));
    try testing.expectEqual(E.SUCCESS, system_steps.rename(u.tempZ(), u.pathZ()));
    u.remove();
    try testing.expectEqualStrings("", log.written());
}

test "Temp: 0700 directories, a 0600 temp file, link refuses what is there, rename replaces it" {
    const s = try test_support.State.init();
    defer s.deinit();
    const io = testing.io;
    const p = try s.path("a/b/target.json");

    var t: Temp = .{};
    try testing.expectEqual(null, t.create(io, p, "target", "one"));
    try testing.expectEqual(0o700, try s.mode("a"));
    try testing.expectEqual(0o700, try s.mode("a/b"));
    try testing.expectEqual(E.SUCCESS, system_steps.hard_link(t.tempZ(), t.pathZ()));
    t.remove();
    try testing.expectEqualStrings("one", try s.readText("a/b/target.json"));
    try testing.expectEqual(0o600, try s.mode("a/b/target.json"));

    var u: Temp = .{};
    try testing.expectEqual(null, u.create(io, p, "target", "two"));
    try testing.expectEqual(E.EXIST, system_steps.hard_link(u.tempZ(), u.pathZ()));
    try testing.expectEqualStrings("one", try s.readText("a/b/target.json"));
    try testing.expectEqual(E.SUCCESS, system_steps.rename(u.tempZ(), u.pathZ()));
    u.remove();
    try testing.expectEqualStrings("two", try s.readText("a/b/target.json"));
    try testing.expectEqualStrings("target.json", try s.listing("a/b"));

    // A path that cannot be made: a regular file where a directory should be; a NUL.
    _ = try s.write("file", "");
    var v: Temp = .{};
    const blocked = v.create(io, try s.path("file/target.json"), "target", "x");
    try testing.expectEqual(Step.create, blocked.?.step);
    const nul = v.create(io, "a\x00b/target.json", "target", "x");
    try testing.expectEqual(Step.path, nul.?.step);
}
