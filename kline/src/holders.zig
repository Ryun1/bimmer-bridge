//! Which other processes have the cable's device open, so a caller can refuse a cable that
//! something else (a VM's USB passthrough, a terminal, another tool) is holding. Opens nothing.

const std = @import("std");
const builtin = @import("builtin");
const darwin = @import("sys/darwin.zig");
const libc = @import("sys/libc.zig");
const Pty = @import("testing/pty.zig").Pty;
const TmpDir = @import("testing/pty.zig").TmpDir;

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

/// The holders of real and of its cu./tty. sibling (when that exists), each pid once: the
/// processes with an open descriptor on either node, found in one pass over every process's
/// descriptors (scanDarwin).
///
/// libproc's proc_listpidspath, which this replaced, also counts a process whose working or
/// root directory, a thread's working directory, or a mapped memory region is the node, and
/// walking every process's memory regions is what made it slow (100-120 ms a call, ~800
/// processes). None of those can be a serial character device: a device node cannot be a
/// directory, and a tty cannot be mapped into memory or run as program text. So for a cable the
/// descriptors are the whole answer.
fn listDarwin(real: [:0]const u8, out: []i32) error{Io}!usize {
    var nodes: [2]Node = undefined;
    nodes[0] = try nodeOf(real) orelse return 0;
    var n_nodes: usize = 1;
    var sib_buf: [std.fs.max_path_bytes]u8 = undefined;
    if (siblingPath(real, &sib_buf)) |sib| {
        if (try nodeOf(sib)) |node| {
            nodes[1] = node;
            n_nodes = 2;
        }
    }
    return scanDarwin(Libproc, nodes[0..n_nodes], std.c.getpid(), out);
}

/// A node as libproc's check_file compares a descriptor's vnode with a path: the filesystem
/// it is on (st_dev) and its inode. A serial device's cu. and tty. nodes are two devfs nodes
/// (two inodes, two minor numbers), so each is matched on its own.
const Node = struct { dev: u32, ino: u64 };

/// The node at path (symbolic links followed); null when there is none.
fn nodeOf(path: [*:0]const u8) error{Io}!?Node {
    var st: std.c.Stat = undefined;
    if (std.c.fstatat(std.c.AT.FDCWD, path, &st, 0) != 0) return switch (libc.errno()) {
        .NOENT, .NOTDIR, .NXIO, .NODEV => null,
        else => error.Io,
    };
    return .{ .dev = @bitCast(st.dev), .ino = st.ino };
}

/// The libproc calls scanDarwin makes; the tests give it a fake with the same three.
const Libproc = struct {
    const listallpids = darwin.proc_listallpids;
    const pidinfo = darwin.proc_pidinfo;
    const pidfdinfo = darwin.proc_pidfdinfo;
};

/// Tries at a list that came back full (a process, or a descriptor, added since it was sized)
/// before the lookup gives up as error.Io.
const max_tries = 8;

/// The processes, other than me, with a descriptor on one of nodes: the first out.len written
/// to out, the whole count returned, each pid once.
///
/// Fails closed. The process list that cannot be read is error.Io. A process is skipped only
/// when it has exited since the list (ESRCH, which is also a zombie's answer) or when this user
/// may not inspect it (EPERM from its descriptor list). A descriptor is skipped only when it
/// was closed or reused for something else since the process's list was read (EBADF), its
/// vnode was revoked, as a tty's is when its device goes (ENOENT, which libproc skips too), or
/// the vnode may not be stat'ed (EPERM: the kernel's stat of the vnode is refused by a MAC
/// policy, as some files of this user's own system agents are on macOS 26; seen on 63 of 5,850
/// descriptors in 6 processes, which still answer for their other descriptors, so only that
/// descriptor is passed over). A process that exits while its descriptors are looked at
/// (ESRCH) is skipped. Any other errno, a short answer or a list that keeps filling its buffer
/// is error.Io, so a caller refuses the cable rather than miss a holder. (libproc's
/// proc_listpidspath skips a whole process on any failure but ENOENT, the refused stat
/// included, which could miss one.)
fn scanDarwin(comptime sys: type, nodes: []const Node, me: c_int, out: []i32) error{Io}!usize {
    const gpa = std.heap.c_allocator;
    const pids = try allPids(sys, gpa);
    defer gpa.free(pids.buf);
    const sorted = pids.buf[0..pids.len];
    // Sorted, so a pid listed twice is seen once (the kernel lists each once; this makes sure).
    std.mem.sort(c_int, sorted, {}, std.sort.asc(c_int));
    var fds: []darwin.proc_fdinfo = &.{};
    defer gpa.free(fds);
    var count: usize = 0;
    var prev: c_int = 0;
    for (sorted) |pid| {
        if (pid <= 0 or pid == me or pid == prev) continue;
        prev = pid;
        if (!try holds(sys, gpa, pid, nodes, &fds)) continue;
        if (count < out.len) out[count] = pid;
        count += 1;
    }
    return count;
}

const Pids = struct { buf: []c_int, len: usize };

/// Every pid, zombies included. The caller frees buf.
fn allPids(comptime sys: type, gpa: std.mem.Allocator) error{Io}!Pids {
    // A count with room for 20 more processes than there were; 0 is a failure (this process
    // is always there).
    const sized = sys.listallpids(null, 0);
    if (sized <= 0) return error.Io;
    var cap = (std.math.cast(usize, sized) orelse return error.Io) + 64;
    for (0..max_tries) |_| {
        const buf = gpa.alloc(c_int, cap) catch return error.Io;
        const bytes = std.math.cast(c_int, cap * @sizeOf(c_int)) orelse {
            gpa.free(buf);
            return error.Io;
        };
        const got = sys.listallpids(buf.ptr, bytes);
        const n = std.math.cast(usize, got) orelse 0;
        if (n == 0 or n > cap) {
            gpa.free(buf);
            return error.Io;
        }
        // A full buffer may have left processes out: ask again with more room.
        if (n < cap) return .{ .buf = buf, .len = n };
        gpa.free(buf);
        cap *|= 2;
    }
    return error.Io;
}

/// Whether process pid has a descriptor on one of nodes; false for a process skipped (see
/// scanDarwin). fds is a buffer kept across processes, grown as needed; the caller frees it.
fn holds(comptime sys: type, gpa: std.mem.Allocator, pid: c_int, nodes: []const Node, fds: *[]darwin.proc_fdinfo) error{Io}!bool {
    const descs = try fdsOf(sys, gpa, pid, fds) orelse return false;
    for (descs) |fd| {
        if (fd.proc_fdtype != darwin.PROX_FDTYPE_VNODE) continue;
        var vi: darwin.vnode_fdinfo = undefined;
        const got = sys.pidfdinfo(pid, fd.proc_fd, darwin.PROC_PIDFDVNODEINFO, &vi, @sizeOf(darwin.vnode_fdinfo));
        if (got == @sizeOf(darwin.vnode_fdinfo)) {
            const st = vi.pvi.vi_stat;
            // vst_dev 0 is a vnode with no information (libproc's check_file).
            if (st.vst_dev == 0) continue;
            for (nodes) |node| {
                if (st.vst_dev == node.dev and st.vst_ino == node.ino) return true;
            }
            continue;
        }
        if (got != 0) return error.Io;
        switch (libc.errno()) {
            .BADF, .NOENT, .PERM => continue,
            .SRCH => return false,
            else => return error.Io,
        }
    }
    return false;
}

/// Process pid's descriptors, in fds (grown when needed); null for a process skipped.
fn fdsOf(comptime sys: type, gpa: std.mem.Allocator, pid: c_int, fds: *[]darwin.proc_fdinfo) error{Io}!?[]const darwin.proc_fdinfo {
    const size = @sizeOf(darwin.proc_fdinfo);
    // proc_pidinfo answers 0 both for a failure and for a list that is empty, so errno is
    // cleared first and tells them apart.
    std.c._errno().* = 0;
    const sized = sys.pidinfo(pid, darwin.PROC_PIDLISTFDS, 0, null, 0);
    if (sized < 0) return error.Io;
    if (sized == 0) return skipped();
    // The size is the descriptor table's and 20 more; 32 more again for descriptors opened
    // between the two calls.
    var want = (std.math.cast(usize, sized) orelse return error.Io) / size + 32;
    for (0..max_tries) |_| {
        if (fds.len < want) {
            gpa.free(fds.*);
            fds.* = &.{};
            fds.* = gpa.alloc(darwin.proc_fdinfo, want) catch return error.Io;
        }
        const bytes = std.math.cast(c_int, fds.len * size) orelse return error.Io;
        std.c._errno().* = 0;
        const got = sys.pidinfo(pid, darwin.PROC_PIDLISTFDS, 0, fds.ptr, bytes);
        if (got < 0) return error.Io;
        if (got == 0) {
            if (libc.errno() == .SUCCESS) return fds.*[0..0];
            return skipped();
        }
        const got_bytes = std.math.cast(usize, got) orelse return error.Io;
        if (got_bytes % size != 0) return error.Io;
        const n = got_bytes / size;
        if (n > fds.len) return error.Io;
        // A full buffer may have left descriptors out: ask again with more room.
        if (n < fds.len) return fds.*[0..n];
        want = fds.len *| 2;
    }
    return error.Io;
}

/// After a failed proc_pidinfo: null (skip the process) when it has exited or may not be
/// inspected, else error.Io.
fn skipped() error{Io}!?[]const darwin.proc_fdinfo {
    return switch (libc.errno()) {
        .SRCH, .PERM => null,
        else => error.Io,
    };
}

/// Every /proc/<pid>/fd/<n> link that names the path. Fails closed, as scanDarwin does: a process
/// is skipped only when it has exited or this user may not inspect it, a descriptor only when it
/// was closed since (passedOver); any other failure is error.Io, so a caller refuses the cable
/// rather than miss a holder.
fn listLinux(real: [:0]const u8, out: []i32) error{Io}!usize {
    const me = std.c.getpid();
    const proc = std.c.opendir("/proc") orelse return error.Io;
    defer _ = std.c.closedir(proc);
    var count: usize = 0;
    while (nextEntry(proc)) |ent| {
        const name = std.mem.sliceTo(@as([*:0]const u8, @ptrCast(&ent.name)), 0);
        const pid = std.fmt.parseInt(i32, name, 10) catch continue;
        if (pid == me or pid <= 0) continue;
        var dir_buf: [64]u8 = undefined;
        const dir_path = std.fmt.bufPrintZ(&dir_buf, "/proc/{d}/fd", .{pid}) catch return error.Io;
        const fds = std.c.opendir(dir_path) orelse {
            if (passedOver(libc.errno())) continue;
            return error.Io;
        };
        defer _ = std.c.closedir(fds);
        while (nextEntry(fds)) |fe| {
            const fd_name = std.mem.sliceTo(@as([*:0]const u8, @ptrCast(&fe.name)), 0);
            if (std.mem.eql(u8, fd_name, ".") or std.mem.eql(u8, fd_name, "..")) continue;
            var link_buf: [96]u8 = undefined;
            const link = std.fmt.bufPrintZ(&link_buf, "/proc/{d}/fd/{s}", .{ pid, fd_name }) catch return error.Io;
            var target: [std.fs.max_path_bytes]u8 = undefined;
            const n = std.c.readlink(link, &target, target.len);
            if (n < 0) {
                if (passedOver(libc.errno())) continue;
                return error.Io;
            }
            if (std.mem.eql(u8, target[0..@intCast(n)], real)) {
                if (count < out.len) out[count] = pid;
                count += 1;
                break;
            }
        } else {
            const e = libc.errno();
            if (e != .SUCCESS and !passedOver(e)) return error.Io;
        }
    } else if (libc.errno() != .SUCCESS) return error.Io;
    return count;
}

/// The directory's next entry, or null: at its end with errno SUCCESS, else for a failure
/// (readdir answers null for both, so errno is cleared first).
fn nextEntry(dir: *std.c.DIR) ?*std.c.dirent {
    std.c._errno().* = 0;
    return std.c.readdir(dir);
}

/// The errors of a /proc lookup that mean there is nothing for this user to see: the process may
/// not be inspected (another user's), or it, or the descriptor, has gone. Running out of
/// descriptors or memory is not among them: it says nothing about who holds the cable.
fn passedOver(e: std.c.E) bool {
    return switch (e) {
        .ACCES, .PERM, .NOENT, .SRCH => true,
        else => false,
    };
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

/// A child that opens each path and sleeps 5 s; the caller kills and reaps it.
fn holdingChild(paths: []const [:0]const u8) !std.c.pid_t {
    const child = std.c.fork();
    if (child == 0) {
        for (paths) |p| _ = std.c.open(p, .{ .ACCMODE = .RDWR, .NOCTTY = true });
        libc.sleepNs(5 * std.time.ns_per_s);
        std.c._exit(0);
    }
    if (child < 0) return error.ForkFailed;
    return child;
}

fn reap(child: std.c.pid_t) void {
    _ = std.c.kill(child, std.c.SIG.KILL);
    _ = std.c.waitpid(child, null, 0);
}

/// libproc's own answer for path, without this process, sorted: the oracle the scan is held to.
fn oracle(path: [:0]const u8, buf: []c_int) ![]c_int {
    const got = darwin.proc_listpidspath(darwin.PROC_ALL_PIDS, 0, path, 0, buf.ptr, @intCast(buf.len * @sizeOf(c_int)));
    if (got < 0) return error.OracleFailed;
    var n: usize = 0;
    for (buf[0 .. @as(usize, @intCast(got)) / @sizeOf(c_int)]) |pid| {
        if (pid == std.c.getpid()) continue;
        buf[n] = pid;
        n += 1;
    }
    std.mem.sort(c_int, buf[0..n], {}, std.sort.asc(c_int));
    return buf[0..n];
}

test "on macOS the scan lists the same holders as libproc's proc_listpidspath" {
    if (builtin.os.tag != .macos) return error.SkipZigTest;
    var pty = try Pty.open();
    defer pty.close();
    // Held by this process only: none, by both.
    const fd = std.c.open(pty.slave_path, .{ .ACCMODE = .RDWR, .NOCTTY = true });
    try testing.expect(fd >= 0);
    defer _ = std.c.close(fd);
    var want_buf: [64]c_int = undefined;
    var pids: [64]i32 = undefined;
    try testing.expectEqual(@as(usize, 0), (try oracle(pty.slave_path, &want_buf)).len);
    try testing.expectEqual(@as(usize, 0), try list(pty.slave_path, &pids));

    // Held by a child too: the child, by both.
    const child = try holdingChild(&.{pty.slave_path});
    defer reap(child);
    var n: usize = 0;
    var tries: usize = 0;
    while (n == 0 and tries < 200) : (tries += 1) {
        libc.sleepNs(20 * std.time.ns_per_ms);
        n = try list(pty.slave_path, &pids);
    }
    const want = try oracle(pty.slave_path, &want_buf);
    try testing.expectEqualSlices(c_int, &.{child}, want);
    try testing.expectEqualSlices(i32, &.{child}, pids[0..n]);
}

test "a process holding only the sibling node is listed, and one holding both nodes once" {
    if (builtin.os.tag != .macos) return error.SkipZigTest;
    // Two ptys stand in for a device's cu. and tty. nodes: links named cu.x and tty.x in a
    // temporary directory, given to listDarwin as the real path (list would resolve them).
    var cu = try Pty.open();
    defer cu.close();
    var tty = try Pty.open();
    defer tty.close();
    var dir = try TmpDir.create();
    defer dir.cleanup();
    var cu_buf: [std.fs.max_path_bytes]u8 = undefined;
    const cu_link = try std.fmt.bufPrintZ(&cu_buf, "{s}/cu.x", .{dir.path});
    var tty_buf: [std.fs.max_path_bytes]u8 = undefined;
    const tty_link = try std.fmt.bufPrintZ(&tty_buf, "{s}/tty.x", .{dir.path});
    try testing.expectEqual(@as(c_int, 0), std.c.symlink(cu.slave_path, cu_link));
    try testing.expectEqual(@as(c_int, 0), std.c.symlink(tty.slave_path, tty_link));

    const sibling_only = try holdingChild(&.{tty.slave_path});
    defer reap(sibling_only);
    const both = try holdingChild(&.{ cu.slave_path, tty.slave_path });
    defer reap(both);
    var pids: [8]i32 = undefined;
    var n: usize = 0;
    var tries: usize = 0;
    while (n < 2 and tries < 200) : (tries += 1) {
        libc.sleepNs(20 * std.time.ns_per_ms);
        n = try listDarwin(cu_link, &pids);
    }
    try testing.expectEqual(@as(usize, 2), n);
    std.mem.sort(i32, pids[0..n], {}, std.sort.asc(i32));
    var want = [_]i32{ sibling_only, both };
    std.mem.sort(i32, &want, {}, std.sort.asc(i32));
    try testing.expectEqualSlices(i32, &want, pids[0..n]);
    // From the other node, the same two.
    try testing.expectEqual(@as(usize, 2), try listDarwin(tty_link, &pids));
}

/// A fake libproc for scanDarwin: a process table, and the errno a call fails with.
const Fake = struct {
    const Fd = struct {
        fd: i32,
        kind: u32 = darwin.PROX_FDTYPE_VNODE,
        node: Node = other,
        /// pidfdinfo fails with this, when set.
        fails: ?std.c.E = null,
        /// pidfdinfo answers fewer bytes than a vnode_fdinfo.
        short: bool = false,
    };
    const Proc = struct {
        pid: c_int,
        fds: []const Fd = &.{},
        /// pidinfo fails with this, when set.
        fails: ?std.c.E = null,
        /// What the sizing call counts (the real one counts the descriptor table); else fds.len.
        sized: ?usize = null,
    };
    const cable: Node = .{ .dev = 7, .ino = 100 };
    const sibling: Node = .{ .dev = 7, .ino = 101 };
    const other: Node = .{ .dev = 7, .ino = 5 };

    var procs: []const Proc = &.{};
    /// listallpids fails with this, when set.
    var list_fails: ?std.c.E = null;
    /// What listallpids's sizing call counts; else procs.len.
    var sized: ?usize = null;
    var listallpids_calls: usize = 0;

    fn reset(table: []const Proc) void {
        procs = table;
        list_fails = null;
        sized = null;
        listallpids_calls = 0;
    }

    fn fail(e: std.c.E) c_int {
        std.c._errno().* = @intFromEnum(e);
        return 0;
    }

    fn find(pid: c_int) ?Proc {
        for (procs) |p| if (p.pid == pid) return p;
        return null;
    }

    fn listallpids(buffer: ?*anyopaque, size: c_int) c_int {
        listallpids_calls += 1;
        if (list_fails) |e| return fail(e);
        const b = buffer orelse return @intCast((sized orelse procs.len) + 20);
        const out: [*]c_int = @ptrCast(@alignCast(b));
        const n = @min(@as(usize, @intCast(size)) / @sizeOf(c_int), procs.len);
        for (procs[0..n], 0..) |p, i| out[i] = p.pid;
        return @intCast(n);
    }

    fn pidinfo(pid: c_int, flavor: c_int, arg: u64, buffer: ?*anyopaque, size: c_int) c_int {
        std.debug.assert(flavor == darwin.PROC_PIDLISTFDS and arg == 0);
        const p = find(pid) orelse return fail(.SRCH);
        if (p.fails) |e| return fail(e);
        const b = buffer orelse return @intCast(((p.sized orelse p.fds.len) + 20) * @sizeOf(darwin.proc_fdinfo));
        const out: [*]darwin.proc_fdinfo = @ptrCast(@alignCast(b));
        const n = @min(@as(usize, @intCast(size)) / @sizeOf(darwin.proc_fdinfo), p.fds.len);
        for (p.fds[0..n], 0..) |f, i| out[i] = .{ .proc_fd = f.fd, .proc_fdtype = f.kind };
        return @intCast(n * @sizeOf(darwin.proc_fdinfo));
    }

    fn pidfdinfo(pid: c_int, fd: c_int, flavor: c_int, buffer: ?*anyopaque, size: c_int) c_int {
        std.debug.assert(flavor == darwin.PROC_PIDFDVNODEINFO and size == @sizeOf(darwin.vnode_fdinfo));
        const p = find(pid) orelse return fail(.SRCH);
        const f = for (p.fds) |f| {
            if (f.fd == fd) break f;
        } else return fail(.BADF);
        std.debug.assert(f.kind == darwin.PROX_FDTYPE_VNODE);
        if (f.fails) |e| return fail(e);
        if (f.short) return 8;
        const vi: *darwin.vnode_fdinfo = @ptrCast(@alignCast(buffer.?));
        vi.* = std.mem.zeroes(darwin.vnode_fdinfo);
        vi.pvi.vi_stat.vst_dev = f.node.dev;
        vi.pvi.vi_stat.vst_ino = f.node.ino;
        return @sizeOf(darwin.vnode_fdinfo);
    }
};

const both_nodes = [_]Node{ Fake.cable, Fake.sibling };

test "scan: a process list or a descriptor list that filled its buffer is asked again, so nothing is missed" {
    // 300 processes where the sizing call counted 1; the last holds the cable as its 200th
    // descriptor where its sizing call counted none.
    var fds: [200]Fake.Fd = undefined;
    for (&fds, 0..) |*f, i| f.* = .{ .fd = @intCast(i) };
    fds[199].node = Fake.cable;
    var table: [300]Fake.Proc = undefined;
    for (&table, 0..) |*p, i| p.* = .{ .pid = @intCast(1000 + i) };
    table[299] = .{ .pid = 1299, .fds = &fds, .sized = 0 };
    Fake.reset(&table);
    Fake.sized = 1;
    var pids: [4]i32 = undefined;
    try testing.expectEqual(@as(usize, 1), try scanDarwin(Fake, &both_nodes, 1, &pids));
    try testing.expectEqual(@as(i32, 1299), pids[0]);
    try testing.expect(Fake.listallpids_calls > 2);
}

test "scan: a process list that cannot be read is error.Io" {
    Fake.reset(&.{.{ .pid = 5, .fds = &.{.{ .fd = 3, .node = Fake.cable }} }});
    Fake.list_fails = .PERM;
    var pids: [4]i32 = undefined;
    try testing.expectError(error.Io, scanDarwin(Fake, &both_nodes, 1, &pids));
}

test "scan: a process that exited or may not be inspected is skipped; any other failure is error.Io" {
    const holder: []const Fake.Fd = &.{.{ .fd = 3, .node = Fake.cable }};
    Fake.reset(&.{
        .{ .pid = 5, .fds = holder, .fails = .SRCH },
        .{ .pid = 6, .fds = holder, .fails = .PERM },
        .{ .pid = 7, .fds = holder },
    });
    var pids: [4]i32 = undefined;
    try testing.expectEqual(@as(usize, 1), try scanDarwin(Fake, &both_nodes, 1, &pids));
    try testing.expectEqual(@as(i32, 7), pids[0]);
    for ([_]std.c.E{ .INVAL, .NOMEM, .IO, .SUCCESS }) |e| {
        Fake.reset(&.{ .{ .pid = 5, .fails = e }, .{ .pid = 7, .fds = holder } });
        try testing.expectError(error.Io, scanDarwin(Fake, &both_nodes, 1, &pids));
    }
}

test "scan: a descriptor closed, revoked or not stat-able is skipped, not its process; another failure or a short answer is error.Io" {
    Fake.reset(&.{
        .{ .pid = 5, .fds = &.{ .{ .fd = 3, .fails = .BADF }, .{ .fd = 4, .fails = .NOENT }, .{ .fd = 5, .node = Fake.cable } } },
        // Exited while its descriptors were looked at: skipped, though a later one is the cable.
        .{ .pid = 6, .fds = &.{ .{ .fd = 3, .fails = .SRCH }, .{ .fd = 4, .node = Fake.cable } } },
        // One descriptor's stat refused (a MAC policy): the next is still looked at.
        .{ .pid = 8, .fds = &.{ .{ .fd = 3, .fails = .PERM }, .{ .fd = 4, .node = Fake.cable } } },
    });
    var pids: [4]i32 = undefined;
    try testing.expectEqual(@as(usize, 2), try scanDarwin(Fake, &both_nodes, 1, &pids));
    try testing.expectEqualSlices(i32, &.{ 5, 8 }, pids[0..2]);
    for ([_]std.c.E{ .IO, .NXIO, .INVAL, .TIMEDOUT }) |e| {
        Fake.reset(&.{.{ .pid = 5, .fds = &.{ .{ .fd = 3, .fails = e }, .{ .fd = 4, .node = Fake.cable } } }});
        try testing.expectError(error.Io, scanDarwin(Fake, &both_nodes, 1, &pids));
    }
    Fake.reset(&.{.{ .pid = 5, .fds = &.{.{ .fd = 3, .short = true }} }});
    try testing.expectError(error.Io, scanDarwin(Fake, &both_nodes, 1, &pids));
}

test "scan: either node is a match; the caller, pid 0, a pid listed twice and non-vnode descriptors are not; the whole count is returned" {
    const socket: u32 = 2;
    Fake.reset(&.{
        .{ .pid = 0, .fds = &.{.{ .fd = 3, .node = Fake.cable }} },
        .{ .pid = 9, .fds = &.{.{ .fd = 3, .node = Fake.cable }} }, // the caller
        .{ .pid = 12, .fds = &.{ .{ .fd = 3 }, .{ .fd = 4, .node = Fake.sibling } } },
        .{ .pid = 11, .fds = &.{ .{ .fd = 3, .node = Fake.cable }, .{ .fd = 4, .node = Fake.sibling } } },
        .{ .pid = 12, .fds = &.{.{ .fd = 4, .node = Fake.sibling }} },
        .{ .pid = 13, .fds = &.{.{ .fd = 3, .kind = socket, .node = Fake.cable }} },
        .{ .pid = 14, .fds = &.{.{ .fd = 3, .node = .{ .dev = 8, .ino = 100 } }} }, // another filesystem
        .{ .pid = 15 }, // no descriptors at all
    });
    var pids: [1]i32 = undefined;
    try testing.expectEqual(@as(usize, 2), try scanDarwin(Fake, &both_nodes, 9, &pids));
    try testing.expectEqual(@as(i32, 11), pids[0]);
    var all: [4]i32 = undefined;
    try testing.expectEqual(@as(usize, 2), try scanDarwin(Fake, &both_nodes, 9, &all));
    try testing.expectEqualSlices(i32, &.{ 11, 12 }, all[0..2]);
    // With the cable's node only, the sibling's holders are not listed.
    try testing.expectEqual(@as(usize, 1), try scanDarwin(Fake, &.{Fake.cable}, 9, &all));
    try testing.expectEqual(@as(i32, 11), all[0]);
    // No room: still the whole count.
    try testing.expectEqual(@as(usize, 2), try scanDarwin(Fake, &both_nodes, 9, all[0..0]));
}

test "a /proc lookup passes over what has gone or may not be inspected, and nothing else" {
    for ([_]std.c.E{ .ACCES, .PERM, .NOENT, .SRCH }) |e| try testing.expect(passedOver(e));
    for ([_]std.c.E{ .MFILE, .NFILE, .NOMEM, .IO, .INVAL, .LOOP, .SUCCESS }) |e| try testing.expect(!passedOver(e));
}

test "the sibling of a cu. node is its tty. node and the reverse; other names have none" {
    var buf: [std.fs.max_path_bytes]u8 = undefined;
    try testing.expectEqualStrings("/dev/tty.usbserial-A1", siblingPath("/dev/cu.usbserial-A1", &buf).?);
    try testing.expectEqualStrings("/dev/cu.x", siblingPath("/dev/tty.x", &buf).?);
    try testing.expectEqual(@as(?[:0]const u8, null), siblingPath("/dev/ttys003", &buf));
    try testing.expectEqual(@as(?[:0]const u8, null), siblingPath("/dev/ttyUSB0", &buf));
}
