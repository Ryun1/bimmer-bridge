//! Which other processes have the cable's device open, so a caller can refuse a cable that
//! something else (a VM's USB passthrough, a terminal, another tool) is holding. Opens nothing.

const std = @import("std");
const builtin = @import("builtin");
const darwin = @import("sys/darwin.zig");
const libc = @import("sys/libc.zig");
const Pty = @import("testing/pty.zig").Pty;

/// The pids, other than the caller's, that have the device at path (resolved with realpath)
/// open. The first out.len are written to out; the result is the whole count, which may be
/// larger. A missing path has none. On macOS a serial device's cu. and tty. nodes are one
/// device, so the holders of both are listed, each pid once.
///
/// Only processes the caller may inspect are seen (its own user's, unless it is root), on
/// macOS and Linux alike: an empty list means none of this user's other processes, not
/// nobody. The lock file and the exclusive open remain the guard against the rest.
pub fn list(path: []const u8, out: []i32) error{Io}!usize {
    var given_buf: [std.fs.max_path_bytes]u8 = undefined;
    const given_z = std.fmt.bufPrintZ(&given_buf, "{s}", .{path}) catch return error.Io;
    var path_buf: [std.fs.max_path_bytes]u8 = undefined;
    const real = std.c.realpath(given_z, &path_buf) orelse return switch (libc.errno()) {
        .NOENT, .NOTDIR, .NXIO, .NODEV => 0,
        else => error.Io,
    };
    const real_z: [:0]const u8 = std.mem.span(real);
    return switch (builtin.os.tag) {
        .macos => listDarwin(real_z, out),
        .linux => listLinux(real_z, out),
        else => @compileError("kline supports macOS and Linux only"),
    };
}

/// The other node of a macOS serial device: /dev/cu.X for /dev/tty.X and the reverse, in the
/// same directory. Null for any other name (a pty's /dev/ttys003, Linux's /dev/ttyUSB0).
pub fn siblingPath(path: []const u8, buf: []u8) ?[:0]const u8 {
    const slash = if (std.mem.lastIndexOfScalar(u8, path, '/')) |i| i + 1 else 0;
    const dir = path[0..slash];
    const name = path[slash..];
    const other = for ([_][2][]const u8{ .{ "cu.", "tty." }, .{ "tty.", "cu." } }) |pair| {
        if (std.mem.startsWith(u8, name, pair[0])) break .{ pair[1], name[pair[0].len..] };
    } else return null;
    return std.fmt.bufPrintZ(buf, "{s}{s}{s}", .{ dir, other[0], other[1] }) catch null;
}

/// The holders of real and of its cu./tty. sibling (when that exists), each pid once.
fn listDarwin(real: [:0]const u8, out: []i32) error{Io}!usize {
    const first = try pidsDarwin(real);
    defer std.heap.c_allocator.free(first.buf);
    var second: Pids = .{ .buf = &.{}, .len = 0 };
    defer if (second.buf.len > 0) std.heap.c_allocator.free(second.buf);
    var sib_buf: [std.fs.max_path_bytes]u8 = undefined;
    if (siblingPath(real, &sib_buf)) |sib| {
        var sib_real_buf: [std.fs.max_path_bytes]u8 = undefined;
        if (std.c.realpath(sib, &sib_real_buf)) |sib_real| {
            second = try pidsDarwin(std.mem.span(sib_real));
        } else switch (libc.errno()) {
            .NOENT, .NOTDIR, .NXIO, .NODEV => {},
            else => return error.Io,
        }
    }
    const me = std.c.getpid();
    var count: usize = 0;
    for (first.slice()) |pid| {
        if (pid == me or pid <= 0) continue;
        if (count < out.len) out[count] = pid;
        count += 1;
    }
    for (second.slice()) |pid| {
        if (pid == me or pid <= 0) continue;
        if (std.mem.indexOfScalar(c_int, first.slice(), pid) != null) continue;
        if (count < out.len) out[count] = pid;
        count += 1;
    }
    return count;
}

const Pids = struct {
    buf: []c_int,
    len: usize,

    fn slice(self: Pids) []const c_int {
        return self.buf[0..self.len];
    }
};

/// libproc's proc_listpidspath: every process with a file reference matching the path's vnode.
/// The caller frees buf.
fn pidsDarwin(real: [:0]const u8) error{Io}!Pids {
    const need = darwin.proc_listpidspath(darwin.PROC_ALL_PIDS, 0, real, 0, null, 0);
    if (need < 0) return error.Io;
    // Room for every process at the sizing call, and some started since.
    const cap = @as(usize, @intCast(need)) / @sizeOf(c_int) + 64;
    const buf = std.heap.c_allocator.alloc(c_int, cap) catch return error.Io;
    errdefer std.heap.c_allocator.free(buf);
    const got = darwin.proc_listpidspath(darwin.PROC_ALL_PIDS, 0, real, 0, buf.ptr, @intCast(cap * @sizeOf(c_int)));
    if (got < 0) return error.Io;
    return .{ .buf = buf, .len = @as(usize, @intCast(got)) / @sizeOf(c_int) };
}

/// Every /proc/<pid>/fd/<n> link that names the path. A process whose fd directory cannot be
/// read (another user's, or one that has exited) is skipped.
fn listLinux(real: [:0]const u8, out: []i32) error{Io}!usize {
    const me = std.c.getpid();
    const proc = std.c.opendir("/proc") orelse return error.Io;
    defer _ = std.c.closedir(proc);
    var count: usize = 0;
    while (std.c.readdir(proc)) |ent| {
        const name = std.mem.sliceTo(@as([*:0]const u8, @ptrCast(&ent.name)), 0);
        const pid = std.fmt.parseInt(i32, name, 10) catch continue;
        if (pid == me or pid <= 0) continue;
        var dir_buf: [64]u8 = undefined;
        const dir_path = std.fmt.bufPrintZ(&dir_buf, "/proc/{d}/fd", .{pid}) catch continue;
        const fds = std.c.opendir(dir_path) orelse continue;
        defer _ = std.c.closedir(fds);
        while (std.c.readdir(fds)) |fe| {
            const fd_name = std.mem.sliceTo(@as([*:0]const u8, @ptrCast(&fe.name)), 0);
            if (std.mem.eql(u8, fd_name, ".") or std.mem.eql(u8, fd_name, "..")) continue;
            var link_buf: [96]u8 = undefined;
            const link = std.fmt.bufPrintZ(&link_buf, "/proc/{d}/fd/{s}", .{ pid, fd_name }) catch continue;
            var target: [std.fs.max_path_bytes]u8 = undefined;
            const n = std.c.readlink(link, &target, target.len);
            if (n < 0) continue;
            if (std.mem.eql(u8, target[0..@intCast(n)], real)) {
                if (count < out.len) out[count] = pid;
                count += 1;
                break;
            }
        }
    }
    return count;
}

// ---------------------------------------------------------------- tests

const testing = std.testing;

test "a device nobody else has open has no holders, and the caller is not counted" {
    var pty = try Pty.open();
    defer pty.close();
    const fd = std.c.open(pty.slave_path, .{ .ACCMODE = .RDWR, .NOCTTY = true });
    try testing.expect(fd >= 0);
    defer _ = std.c.close(fd);
    var pids: [8]i32 = undefined;
    try testing.expectEqual(@as(usize, 0), try list(pty.slave_path, &pids));
}

test "a child that has the device open is listed" {
    var pty = try Pty.open();
    defer pty.close();
    const child = std.c.fork();
    if (child == 0) {
        _ = std.c.open(pty.slave_path, .{ .ACCMODE = .RDWR, .NOCTTY = true });
        libc.sleepNs(5 * std.time.ns_per_s);
        std.c._exit(0);
    }
    // Checked before the defer: kill(-1) would signal every process this user owns.
    if (child < 0) return error.ForkFailed;
    defer {
        _ = std.c.kill(child, std.c.SIG.KILL);
        _ = std.c.waitpid(child, null, 0);
    }
    var pids: [8]i32 = undefined;
    var n: usize = 0;
    var tries: usize = 0;
    // Up to 4 s for the child to start and open the device (it lives 5 s); the old 1 s also had
    // to cover a busy machine scheduling a new process. A pass still stops at the first sighting.
    while (n == 0 and tries < 200) : (tries += 1) {
        libc.sleepNs(20 * std.time.ns_per_ms);
        n = try list(pty.slave_path, &pids);
    }
    try testing.expectEqual(@as(usize, 1), n);
    try testing.expectEqual(@as(i32, child), pids[0]);
}

test "a missing path has no holders" {
    var pids: [1]i32 = undefined;
    try testing.expectEqual(@as(usize, 0), try list("/dev/does-not-exist", &pids));
}

test "the sibling of a cu. node is its tty. node and the reverse; other names have none" {
    var buf: [std.fs.max_path_bytes]u8 = undefined;
    try testing.expectEqualStrings("/dev/tty.usbserial-A1", siblingPath("/dev/cu.usbserial-A1", &buf).?);
    try testing.expectEqualStrings("/dev/cu.x", siblingPath("/dev/tty.x", &buf).?);
    try testing.expectEqual(@as(?[:0]const u8, null), siblingPath("/dev/ttys003", &buf));
    try testing.expectEqual(@as(?[:0]const u8, null), siblingPath("/dev/ttyUSB0", &buf));
}
