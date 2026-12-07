//! Upstream's test SGBDs (cmd_test1.prg and the rest), read in place from the submodule
//! third_party/ediabaslib by the tests that need them. A plain build need not have the submodule:
//! such a test is skipped when the folder is missing, unless the build says
//! `-Drequire_test_ecu=true` (this checkout's suite command sets it, as a CI should when there is
//! one), and then it fails.

const std = @import("std");
const build_options = @import("build_options");

/// The folder of upstream's test SGBDs (`-Dtest_ecu_dir`, by default the submodule's), open for
/// iteration (a container.DirLoader lists it to match a name without case).
pub fn openTestEcu(io: std.Io) !std.Io.Dir {
    return std.Io.Dir.cwd().openDir(io, build_options.test_ecu_dir, .{ .iterate = true }) catch |e| switch (e) {
        error.FileNotFound, error.NotDir => {
            if (build_options.require_test_ecu) {
                std.debug.print("{s}: upstream's test SGBDs are missing (-Drequire_test_ecu=true): run git submodule update --init third_party/ediabaslib\n", .{build_options.test_ecu_dir});
                return e;
            }
            std.debug.print("skipped: upstream's test SGBDs are not at {s} (the submodule third_party/ediabaslib)\n", .{build_options.test_ecu_dir});
            return error.SkipZigTest;
        },
        else => return e,
    };
}

/// True when `dir` can hold two names that differ only by letter case (a Linux folder; not a
/// Mac's default volume, nor Windows). The tests of two such files ask it and skip elsewhere.
/// Leaves nothing behind.
pub fn caseSensitive(io: std.Io, dir: std.Io.Dir) !bool {
    try dir.writeFile(io, .{ .sub_path = "case.probe", .data = "" });
    defer dir.deleteFile(io, "case.probe") catch {};
    _ = dir.statFile(io, "CASE.PROBE", .{}) catch |e| switch (e) {
        error.FileNotFound => return true,
        else => return e,
    };
    return false;
}

/// Where cancelingIo's Io answers error.Canceled: each Io member a lookup in the Ecu folder, an
/// open or a read of a file there calls (ecu_folder.findFile, interp/files.zig's open,
/// container.DirLoader).
pub const CancelAt = enum { dir_read, dir_stat_file, dir_open_file, file_stat, dir_real_path, file_real_path, file_length, file_read_positional };

/// std.testing.io with the member `at` answering error.Canceled, as a member does when the task's
/// cancel request is delivered to it; every other member is std.testing.io's. `vtable` is the
/// caller's room for the copy, and must outlive the Io.
pub fn cancelingIo(vtable: *std.Io.VTable, at: CancelAt) std.Io {
    vtable.* = std.testing.io.vtable.*;
    switch (at) {
        .dir_read => vtable.dirRead = Canceled.dirRead,
        .dir_stat_file => vtable.dirStatFile = Canceled.dirStatFile,
        .dir_open_file => vtable.dirOpenFile = Canceled.dirOpenFile,
        .file_stat => vtable.fileStat = Canceled.fileStat,
        .dir_real_path => vtable.dirRealPath = Canceled.dirRealPath,
        .file_real_path => vtable.fileRealPath = Canceled.fileRealPath,
        .file_length => vtable.fileLength = Canceled.fileLength,
        .file_read_positional => vtable.fileReadPositional = Canceled.fileReadPositional,
    }
    return .{ .userdata = std.testing.io.userdata, .vtable = vtable };
}

const Canceled = struct {
    const Dir = std.Io.Dir;
    const File = std.Io.File;

    fn dirRead(_: ?*anyopaque, _: *Dir.Reader, _: []Dir.Entry) Dir.Reader.Error!usize {
        return error.Canceled;
    }
    fn dirStatFile(_: ?*anyopaque, _: Dir, _: []const u8, _: Dir.StatFileOptions) Dir.StatFileError!File.Stat {
        return error.Canceled;
    }
    fn dirOpenFile(_: ?*anyopaque, _: Dir, _: []const u8, _: Dir.OpenFileOptions) File.OpenError!File {
        return error.Canceled;
    }
    fn fileStat(_: ?*anyopaque, _: File) File.StatError!File.Stat {
        return error.Canceled;
    }
    fn dirRealPath(_: ?*anyopaque, _: Dir, _: []u8) Dir.RealPathError!usize {
        return error.Canceled;
    }
    fn fileRealPath(_: ?*anyopaque, _: File, _: []u8) File.RealPathError!usize {
        return error.Canceled;
    }
    fn fileLength(_: ?*anyopaque, _: File) File.LengthError!u64 {
        return error.Canceled;
    }
    fn fileReadPositional(_: ?*anyopaque, _: File, _: []const []u8, _: u64) File.ReadPositionalError!usize {
        return error.Canceled;
    }
};
