//! libc calls the port needs that Zig 0.16's std.c does not declare, and a monotonic clock.

const std = @import("std");
const builtin = @import("builtin");

pub extern "c" fn tcdrain(fd: c_int) c_int;
pub extern "c" fn tcflush(fd: c_int, queue: c_int) c_int;
pub extern "c" fn posix_openpt(flags: c_int) c_int;
pub extern "c" fn grantpt(fd: c_int) c_int;
pub extern "c" fn unlockpt(fd: c_int) c_int;
pub extern "c" fn ptsname(fd: c_int) ?[*:0]u8;
pub extern "c" fn mkdtemp(template: [*:0]u8) ?[*:0]u8;
pub extern "c" fn mkfifo(path: [*:0]const u8, mode: std.c.mode_t) c_int;

/// What fileInfo tells of an open file.
pub const FileInfo = struct { regular: bool, size: u64 };

/// Whether the open file `fd` is a regular file, and its size; null when it cannot be asked (on
/// Linux, also when statx did not fill the type or the size).
/// fstat on the Mac; statx on Linux, where Zig 0.16's std.c declares no fstat.
pub fn fileInfo(fd: c_int) ?FileInfo {
    if (builtin.os.tag == .linux) {
        const linux = std.os.linux;
        var sx: linux.Statx = undefined;
        if (std.c.statx(fd, "", linux.AT.EMPTY_PATH, .{ .TYPE = true, .SIZE = true }, &sx) != 0) return null;
        // The kernel may leave a field it was asked for unfilled: then the file cannot be judged.
        if (!sx.mask.TYPE or !sx.mask.SIZE) return null;
        return .{ .regular = linux.S.ISREG(sx.mode), .size = sx.size };
    }
    var st: std.c.Stat = undefined;
    if (std.c.fstat(fd, &st) != 0) return null;
    return .{ .regular = std.c.S.ISREG(st.mode), .size = std.math.cast(u64, st.size) orelse return null };
}

/// errno of the last failed libc call.
pub fn errno() std.c.E {
    return std.c.errno(@as(c_int, -1));
}

/// Nanoseconds on the monotonic clock.
pub fn monotonicNs() u64 {
    var ts: std.c.timespec = undefined;
    if (std.c.clock_gettime(std.c.CLOCK.MONOTONIC, &ts) != 0) unreachable;
    return @as(u64, @intCast(ts.sec)) * std.time.ns_per_s + @as(u64, @intCast(ts.nsec));
}

pub fn sleepNs(ns: u64) void {
    var req: std.c.timespec = .{ .sec = @intCast(ns / std.time.ns_per_s), .nsec = @intCast(ns % std.time.ns_per_s) };
    var rem: std.c.timespec = undefined;
    while (std.c.nanosleep(&req, &rem) != 0) req = rem;
}
