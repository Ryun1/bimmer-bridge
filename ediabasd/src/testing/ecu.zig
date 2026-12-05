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
