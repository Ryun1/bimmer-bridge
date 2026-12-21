//! The K+DCAN cable's serial port: open with a lock and exclusive access, check the cable is
//! an FTDI FT232R, and set and read back line settings.

const std = @import("std");
const builtin = @import("builtin");
const identity = @import("identity.zig");
const libc = @import("sys/libc.zig");
const darwin = @import("sys/darwin.zig");
const linux = @import("sys/linux.zig");
const Pty = @import("testing/pty.zig").Pty;
const TmpDir = @import("testing/pty.zig").TmpDir;

const is_darwin = builtin.os.tag == .macos;
const is_linux = builtin.os.tag == .linux;
comptime {
    if (!is_darwin and !is_linux) @compileError("kline supports macOS and Linux only");
}
const sys = if (is_darwin) darwin else linux;

pub const Parity = enum { none, even, odd };
pub const LineSettings = struct { baud: u32, data_bits: u4, parity: Parity };
pub const OpenOptions = struct {
    /// Refuse anything but an FTDI FT232R (0403:6001).
    require_ftdi: bool = true,
    /// Where the lock file goes; for tests. The default is always /tmp, never taken from the
    /// environment, so a run under sudo or another session still meets the same lock.
    lock_dir: ?[]const u8 = null,
    /// How long a held lock is tried again before the open is Locked, in nanoseconds; for
    /// tests, which give a lock released by another thread room for a slow scheduler.
    lock_wait: u64 = lock_wait_ns,
};
pub const OpenError = error{ NoDevice, Locked, NotFtdi, Permission, Io };
pub const LineError = error{ Unsupported, Io };
pub const IoError = error{Io};
pub const LatencyError = error{ Unsupported, Io };
pub const ReceiveError = error{ Timeout, Io };
pub const CancellableReceiveError = ReceiveError || error{Cancelled};

/// Each read() of a receive that returned bytes: when it returned (the monotonic clock, ns) and
/// how many bytes. Filled by receiveTraced for the recorder's diagnostics; a receive of N bytes
/// makes at most N entries, and the first max_reads are kept, the rest only counted (dropped).
pub const ReadTrace = struct {
    pub const max_reads = 64;
    pub const Read = struct { ns: u64, n: usize };

    entries: [max_reads]Read = undefined,
    len: usize = 0,
    /// Reads past max_reads, not listed.
    dropped: usize = 0,

    pub fn add(self: *ReadTrace, ns: u64, n: usize) void {
        if (self.len < max_reads) {
            self.entries[self.len] = .{ .ns = ns, .n = n };
            self.len += 1;
        } else {
            self.dropped += 1;
        }
    }

    pub fn reads(self: *const ReadTrace) []const Read {
        return self.entries[0..self.len];
    }
};

/// Tests only: every queue query (inputQueued, outputQueued) is counted, and fails while
/// fail_queries is set, so a test can see that a session made none, or that one that fails
/// changes nothing else. Nothing outside the test build has it.
pub const test_hooks = if (builtin.is_test) struct {
    pub var queries: std.atomic.Value(usize) = .init(0);
    pub var fail_queries: bool = false;
    /// The tcflush calls purge made, so a test can tell a purge that flushed from one that
    /// found nothing pending (a pty shows no difference after the fact).
    pub var flushes: std.atomic.Value(usize) = .init(0);
    /// While set, purge's own two queries fail, as on a driver without them.
    pub var fail_purge_queries: bool = false;
} else struct {};

pub const Port = struct {
    fd: c_int,
    lock_fd: c_int,

    /// Opens a serial device for exclusive use: identity check, lock file, open, TIOCEXCL,
    /// raw mode. A missing device is NoDevice, a device another process holds is Locked.
    /// `noinline`: ediabasd's symbol checks find it by name in a binary, ReleaseSafe included
    /// (ediabasd/src/testing/symbols.zig).
    pub noinline fn open(path: []const u8, opts: OpenOptions) OpenError!Port {
        var given_buf: [std.fs.max_path_bytes]u8 = undefined;
        const given_z = std.fmt.bufPrintZ(&given_buf, "{s}", .{path}) catch return error.NoDevice;

        // 1. Present at all? Checked first so a missing cable is never reported as NotFtdi.
        //    Resolved to its real path, so a symlink (/dev/serial/by-id/... on Linux) gets the
        //    same identity and the same lock as the node it points to.
        var path_buf: [std.fs.max_path_bytes]u8 = undefined;
        const real = std.c.realpath(given_z, &path_buf) orelse return switch (libc.errno()) {
            .NOENT, .NOTDIR, .NXIO, .NODEV => error.NoDevice,
            .ACCES, .PERM => error.Permission,
            else => error.Io,
        };
        const path_z: [:0]const u8 = std.mem.span(real);

        // 2. The right cable.
        if (opts.require_ftdi) {
            const ids = identity.lookup(path_z) catch |e| switch (e) {
                error.NotUsb => return error.NotFtdi,
                error.Io => return error.Io,
            };
            if (ids.vid != identity.ftdi_ft232r.vid or ids.pid != identity.ftdi_ft232r.pid) return error.NotFtdi;
        }

        // 3. The lock file. flock is released by the kernel when its holder exits, so a file
        //    left behind by a crashed run never blocks. A held lock is tried again for up to
        //    lock_wait_ns before it is Locked: a health check (cableState) takes the same lock
        //    for an instant to test it, and must not make the open report a holder that is
        //    not there. A session holds it throughout, so it is still Locked, only that much
        //    later.
        var lock_buf: [std.fs.max_path_bytes]u8 = undefined;
        const lock_path = lockPath(&lock_buf, opts.lock_dir orelse default_lock_dir, path_z) catch return error.Io;
        const lock_fd = try openLockFile(lock_path);
        errdefer _ = std.c.close(lock_fd);
        try takeLock(lock_fd, opts.lock_wait);

        // 4. The device itself.
        const fd = std.c.open(path_z, .{ .ACCMODE = .RDWR, .NOCTTY = true, .NONBLOCK = true, .CLOEXEC = true });
        if (fd < 0) return switch (libc.errno()) {
            .NOENT, .NXIO, .NODEV => error.NoDevice,
            .ACCES, .PERM => error.Permission,
            .BUSY => error.Locked,
            else => error.Io,
        };
        errdefer _ = std.c.close(fd);

        // 5. No other open of the device while we hold it.
        if (sys.ioctl(fd, sys.TIOCEXCL) != 0) return error.Io;

        // 6. Raw, 8N1, no flow control, reads return at once.
        var p: Port = .{ .fd = fd, .lock_fd = lock_fd };
        p.makeRaw() catch return error.Io;
        return p;
    }

    /// Releases the device, then the lock. Exclusive mode is cleared first: on Linux it is a
    /// flag on the tty, which outlives this fd wherever something else keeps the tty alive
    /// (a pty's master does), and would refuse the next open with EBUSY.
    pub fn close(self: *Port) void {
        if (self.fd >= 0) {
            // A break left held would keep the K-line low after we have gone. A pty has no
            // break, so the result is ignored.
            _ = sys.ioctl(self.fd, sys.TIOCCBRK);
            _ = sys.ioctl(self.fd, sys.TIOCNXCL);
            _ = std.c.close(self.fd);
        }
        self.fd = -1;
        if (self.lock_fd >= 0) _ = std.c.close(self.lock_fd);
        self.lock_fd = -1;
    }

    /// Sets baud rate, data bits and parity (one stop bit). 9600, 19200, 38400, 57600 and
    /// 115200 are standard rates; any other rate (10400 for KWP init) uses IOSSIOSPEED on
    /// macOS and termios2 BOTHER on Linux, and is Unsupported where the driver refuses it.
    /// A parity change waits for pending output to drain first.
    pub fn setLine(self: *Port, s: LineSettings) LineError!void {
        const size: Tcflag = switch (s.data_bits) {
            5 => sys.CS5,
            6 => sys.CS6,
            7 => sys.CS7,
            8 => sys.CS8,
            else => return error.Unsupported,
        };
        const parity: Tcflag = switch (s.parity) {
            .none => 0,
            .even => sys.PARENB,
            .odd => sys.PARENB | sys.PARODD,
        };
        if (is_darwin) return self.setLineDarwin(s.baud, size, parity);
        return self.setLineLinux(s.baud, size, parity);
    }

    /// The line settings as the driver reports them.
    pub fn getLine(self: *Port) LineError!LineSettings {
        var t: Termios = undefined;
        try self.getAttr(&t);
        return .{
            .baud = @intCast(t.c_ospeed),
            .data_bits = switch (t.c_cflag & sys.CSIZE) {
                sys.CS5 => 5,
                sys.CS6 => 6,
                sys.CS7 => 7,
                else => 8,
            },
            .parity = if (t.c_cflag & sys.PARENB == 0) .none else if (t.c_cflag & sys.PARODD != 0) .odd else .even,
        };
    }

    pub fn setDtr(self: *Port, on: bool) IoError!void {
        return self.modemBits(sys.TIOCM_DTR, on);
    }

    pub fn setRts(self: *Port, on: bool) IoError!void {
        return self.modemBits(sys.TIOCM_RTS, on);
    }

    pub fn getDsr(self: *Port) IoError!bool {
        var bits: c_int = 0;
        if (sys.ioctl(self.fd, sys.TIOCMGET, &bits) != 0) return error.Io;
        return bits & sys.TIOCM_DSR != 0;
    }

    /// Holds the line in break until cleared. The caller times the pulse.
    pub fn setBreak(self: *Port, on: bool) IoError!void {
        if (sys.ioctl(self.fd, if (on) sys.TIOCSBRK else sys.TIOCCBRK) != 0) return error.Io;
    }

    /// Asks the driver to deliver received bytes after 1 ms instead of the FTDI default 16.
    pub fn setLowLatency(self: *Port) LatencyError!void {
        return self.setLatency(1);
    }

    /// Sets the FTDI latency timer explicitly, so a measurement at 16 ms is really at 16 ms
    /// even after an earlier 1 ms setting (both settings outlive the open until replug).
    /// macOS: IOSSDATALAT in milliseconds (never 0). Linux: 1 sets ASYNC_LOW_LATENCY, which
    /// ftdi_sio maps to 1 ms; 16 clears it (the driver default); other values are
    /// Unsupported there. Unsupported when the device is not a serial driver that takes it.
    pub fn setLatency(self: *Port, ms: u8) LatencyError!void {
        if (ms == 0) return error.Unsupported;
        if (is_darwin) {
            var v: c_ulong = ms;
            if (darwin.ioctl(self.fd, darwin.IOSSDATALAT, &v) != 0) return unsupportedOrIo();
            return;
        }
        if (ms != 1 and ms != 16) return error.Unsupported;
        var ss: linux.struct_serial_struct = undefined;
        if (linux.ioctl(self.fd, linux.TIOCGSERIAL, &ss) != 0) return unsupportedOrIo();
        if (ms == 1) ss.flags |= linux.ASYNC_LOW_LATENCY else ss.flags &= ~linux.ASYNC_LOW_LATENCY;
        if (linux.ioctl(self.fd, linux.TIOCSSERIAL, &ss) != 0) return unsupportedOrIo();
    }

    /// Writes all of bytes, waiting for room when the driver's buffer is full. written says how
    /// many of them write(2) accepted, also when it fails part-way (a send that failed is
    /// recorded with it).
    pub fn write(self: *Port, bytes: []const u8, written: *usize) IoError!void {
        written.* = 0;
        var rest = bytes;
        while (rest.len > 0) {
            const n = std.c.write(self.fd, rest.ptr, rest.len);
            if (n > 0) {
                const k: usize = @min(@as(usize, @intCast(n)), rest.len);
                written.* += k;
                rest = rest[k..];
                continue;
            }
            if (n < 0) switch (libc.errno()) {
                .INTR => continue,
                .AGAIN => {
                    var fds = [_]std.c.pollfd{.{ .fd = self.fd, .events = std.c.POLL.OUT, .revents = 0 }};
                    const rc = std.c.poll(&fds, 1, 1000);
                    if (rc < 0 and libc.errno() == .INTR) continue;
                    if (rc != 1 or fds[0].revents & (std.c.POLL.ERR | std.c.POLL.HUP | std.c.POLL.NVAL) != 0) return error.Io;
                    continue;
                },
                else => return error.Io,
            };
            return error.Io;
        }
    }

    /// Drops anything received but not read, and anything written but not yet sent. The
    /// tcflush (on the FTDI driver a USB request of about 4 ms) is made only when the tty
    /// reports something there: unread input (FIONREAD) or unsent output (TIOCOUTQ). When
    /// both are 0 it returns without one; when either query fails, it flushes as before.
    pub fn purge(self: *Port) IoError!void {
        if (self.nothingPending()) return;
        if (builtin.is_test) _ = test_hooks.flushes.fetchAdd(1, .monotonic);
        if (libc.tcflush(self.fd, sys.TCIOFLUSH) != 0) return error.Io;
    }

    /// True only when both of the tty's queues are reported empty; a query that fails is
    /// "something may be there". Local ioctls, no USB request. Not counted in test_hooks.queries,
    /// which counts the recorder's diagnostics.
    fn nothingPending(self: *Port) bool {
        if (builtin.is_test and test_hooks.fail_purge_queries) return false;
        var n: c_int = 0;
        if (sys.ioctl(self.fd, sys.FIONREAD, &n) != 0 or n != 0) return false;
        if (sys.ioctl(self.fd, sys.TIOCOUTQ, &n) != 0 or n != 0) return false;
        return true;
    }

    /// Fills buf exactly. The first byte must arrive within timeout_ms and no later gap may exceed
    /// timeout_tel_end_ms (EdiabasLib ReceiveData semantics, EdInterfaceObd.cs:3381-3450).
    pub fn receive(self: *Port, buf: []u8, timeout_ms: u32, timeout_tel_end_ms: u32) ReceiveError!void {
        return self.receiveCancellable(buf, timeout_ms, timeout_tel_end_ms, null, null) catch |e| switch (e) {
            error.Cancelled => unreachable,
            else => |x| x,
        };
    }

    /// receive, returning Cancelled within about 10 ms once cancel is set (checked between
    /// polls of at most 10 ms). got_out, if given, says how many bytes arrived, also when it
    /// fails (a short read or a drain that ends in a timeout).
    pub fn receiveCancellable(self: *Port, buf: []u8, timeout_ms: u32, timeout_tel_end_ms: u32, cancel: ?*const std.atomic.Value(bool), got_out: ?*usize) CancellableReceiveError!void {
        return self.receiveTraced(buf, timeout_ms, timeout_tel_end_ms, cancel, got_out, null);
    }

    /// receiveCancellable, noting in trace, if given, each read() that returned bytes: when it
    /// returned and how many. The time is the one the gap deadline is taken from, so a trace
    /// adds no system call and changes no wait.
    pub fn receiveTraced(self: *Port, buf: []u8, timeout_ms: u32, timeout_tel_end_ms: u32, cancel: ?*const std.atomic.Value(bool), got_out: ?*usize, trace: ?*ReadTrace) CancellableReceiveError!void {
        var got: usize = 0;
        defer if (got_out) |g| {
            g.* = got;
        };
        var deadline = libc.monotonicNs() + @as(u64, timeout_ms) * std.time.ns_per_ms;
        while (got < buf.len) {
            const now = libc.monotonicNs();
            if (now >= deadline) return error.Timeout;
            if (cancel) |c| if (c.load(.acquire)) return error.Cancelled;
            const slice_ms: u64 = if (cancel != null) 10 else std.math.maxInt(c_int);
            const wait_ms: c_int = @intCast(@min((deadline - now + std.time.ns_per_ms - 1) / std.time.ns_per_ms, slice_ms));
            var fds = [_]std.c.pollfd{.{ .fd = self.fd, .events = std.c.POLL.IN, .revents = 0 }};
            const rc = std.c.poll(&fds, 1, wait_ms);
            if (rc < 0) {
                if (libc.errno() == .INTR) continue;
                return error.Io;
            }
            if (rc == 0) continue; // the deadline check above decides
            const ev = fds[0].revents;
            if (ev & std.c.POLL.IN == 0) {
                if (ev & (std.c.POLL.ERR | std.c.POLL.HUP | std.c.POLL.NVAL) != 0) return error.Io;
                continue;
            }
            const n = std.c.read(self.fd, buf[got..].ptr, buf.len - got);
            if (n > 0) {
                got += @intCast(n);
                const read_ns = libc.monotonicNs();
                deadline = read_ns + @as(u64, timeout_tel_end_ms) * std.time.ns_per_ms;
                if (trace) |t| t.add(read_ns, @intCast(n));
            } else if (n == 0) {
                // With VMIN=0/VTIME=0 a read can return 0 on a spurious wakeup (Linux), so only
                // a hang-up or error means the other end has gone; otherwise the deadline rules.
                if (ev & (std.c.POLL.ERR | std.c.POLL.HUP | std.c.POLL.NVAL) != 0) return error.Io;
            } else switch (libc.errno()) {
                .INTR, .AGAIN => {},
                else => return error.Io,
            }
        }
    }

    /// The bytes the tty holds received and not yet read (FIONREAD), or null when the query
    /// fails. For the recorder's diagnostics: never part of a receive or a send.
    pub fn inputQueued(self: *Port) ?u32 {
        return self.queueCount(sys.FIONREAD);
    }

    /// The bytes written and not yet sent as the tty reports them (TIOCOUTQ), or null when the
    /// query fails. Only the tty's own queue: bytes the driver has taken (into a USB transfer)
    /// or the chip holds are not counted. For the recorder's diagnostics only.
    pub fn outputQueued(self: *Port) ?u32 {
        return self.queueCount(sys.TIOCOUTQ);
    }

    fn queueCount(self: *Port, request: c_ulong) ?u32 {
        if (builtin.is_test) {
            _ = test_hooks.queries.fetchAdd(1, .monotonic);
            if (test_hooks.fail_queries) return null;
        }
        var n: c_int = 0;
        if (sys.ioctl(self.fd, request, &n) != 0) return null;
        return std.math.cast(u32, n);
    }

    fn modemBits(self: *Port, bits: c_int, on: bool) IoError!void {
        var b = bits;
        if (sys.ioctl(self.fd, if (on) sys.TIOCMBIS else sys.TIOCMBIC, &b) != 0) return error.Io;
    }

    fn unsupportedOrIo() LatencyError {
        return switch (libc.errno()) {
            .NOTTY, .INVAL, .OPNOTSUPP => error.Unsupported,
            else => error.Io,
        };
    }

    const Termios = if (is_darwin) darwin.termios else linux.struct_termios2;
    const Tcflag = if (is_darwin) darwin.tcflag_t else linux.tcflag_t;

    fn getAttr(self: *Port, t: *Termios) LineError!void {
        const rc = if (is_darwin) darwin.tcgetattr(self.fd, t) else linux.ioctl(self.fd, linux.TCGETS2, t);
        if (rc != 0) return error.Io;
    }

    fn setAttr(self: *Port, t: *const Termios) LineError!void {
        const rc = if (is_darwin) darwin.tcsetattr(self.fd, darwin.TCSANOW, t) else linux.ioctl(self.fd, linux.TCSETS2, t);
        if (rc != 0) return error.Io;
    }

    fn makeRaw(self: *Port) LineError!void {
        var t: Termios = undefined;
        try self.getAttr(&t);
        if (is_darwin) {
            darwin.cfmakeraw(&t);
        } else {
            // cfmakeraw, on termios2.
            t.c_iflag &= ~(linux.IGNBRK | linux.BRKINT | linux.PARMRK | linux.ISTRIP | linux.INLCR | linux.IGNCR | linux.ICRNL | linux.IXON);
            t.c_oflag &= ~linux.OPOST;
            t.c_lflag &= ~(linux.ECHO | linux.ECHONL | linux.ICANON | linux.ISIG | linux.IEXTEN);
            t.c_cflag &= ~(linux.CSIZE | linux.PARENB);
            t.c_cflag |= linux.CS8;
        }
        t.c_iflag &= ~(sys.IXON | sys.IXOFF | sys.IXANY);
        t.c_cflag &= ~(sys.CSTOPB | sys.CRTSCTS);
        t.c_cflag |= sys.CLOCAL | sys.CREAD;
        t.c_cc[sys.VMIN] = 0;
        t.c_cc[sys.VTIME] = 0;
        try self.setAttr(&t);
    }

    fn drainIfParityChanges(self: *Port, t: *const Termios, parity: Tcflag) LineError!void {
        if (t.c_cflag & (sys.PARENB | sys.PARODD) != parity) {
            if (libc.tcdrain(self.fd) != 0) return error.Io;
        }
    }

    fn setLineDarwin(self: *Port, baud: u32, size: Tcflag, parity: Tcflag) LineError!void {
        var t: Termios = undefined;
        try self.getAttr(&t);
        try self.drainIfParityChanges(&t, parity);
        t.c_cflag &= ~(sys.CSIZE | sys.PARENB | sys.PARODD);
        t.c_cflag |= size | parity;
        if (isStandard(baud)) {
            if (darwin.cfsetspeed(&t, baud) != 0) return error.Unsupported;
            try self.setAttr(&t);
            return;
        }
        // Frame settings first, at whatever standard speed is current, then the custom rate.
        try self.setAttr(&t);
        var speed: darwin.speed_t = baud;
        if (darwin.ioctl(self.fd, darwin.IOSSIOSPEED, &speed) != 0) return switch (libc.errno()) {
            .NOTTY, .INVAL, .OPNOTSUPP => error.Unsupported,
            else => error.Io,
        };
    }

    fn setLineLinux(self: *Port, baud: u32, size: Tcflag, parity: Tcflag) LineError!void {
        var t: Termios = undefined;
        try self.getAttr(&t);
        try self.drainIfParityChanges(&t, parity);
        t.c_cflag &= ~(sys.CSIZE | sys.PARENB | sys.PARODD | linux.CBAUD);
        t.c_cflag |= size | parity | switch (baud) {
            9600 => linux.B9600,
            19200 => linux.B19200,
            38400 => linux.B38400,
            57600 => linux.B57600,
            115200 => linux.B115200,
            else => linux.BOTHER,
        };
        t.c_ispeed = baud;
        t.c_ospeed = baud;
        if (linux.ioctl(self.fd, linux.TCSETS2, &t) != 0) return switch (libc.errno()) {
            .NOTTY, .INVAL => error.Unsupported,
            else => error.Io,
        };
    }
};

/// The latency timer the driver reports for a device, in ms: on Linux the ftdi_sio
/// `latency_timer` in sysfs (what the chip was set to, whatever kline asked for); null when
/// the device or the file is missing or unreadable. macOS: always null, Apple's driver does
/// not report it (docs/history/results/m0-results.md, section 9). Opens nothing but the sysfs file.
pub fn reportedLatencyMs(device: []const u8) ?u8 {
    if (!is_linux) return null;
    var given: [std.fs.max_path_bytes]u8 = undefined;
    const given_z = std.fmt.bufPrintZ(&given, "{s}", .{device}) catch return null;
    var real_buf: [std.fs.max_path_bytes]u8 = undefined;
    const real = std.c.realpath(given_z, &real_buf) orelse return null;
    return readLatencyMsFrom("/sys", std.fs.path.basename(std.mem.span(real)));
}

/// The number in <sysfs_root>/class/tty/<tty_name>/device/latency_timer, or null when the file
/// is missing, is not a decimal number from 0 to 255 followed by at most a newline, or
/// tty_name is not a plain name (empty, ".", ".." or holding a '/').
pub fn readLatencyMsFrom(sysfs_root: []const u8, tty_name: []const u8) ?u8 {
    if (tty_name.len == 0 or std.mem.indexOfScalar(u8, tty_name, '/') != null) return null;
    if (std.mem.eql(u8, tty_name, ".") or std.mem.eql(u8, tty_name, "..")) return null;
    var pbuf: [std.fs.max_path_bytes]u8 = undefined;
    const p = std.fmt.bufPrintZ(&pbuf, "{s}/class/tty/{s}/device/latency_timer", .{ sysfs_root, tty_name }) catch return null;
    const fd = std.c.open(p, .{ .ACCMODE = .RDONLY, .CLOEXEC = true });
    if (fd < 0) return null;
    defer _ = std.c.close(fd);
    // "255\n" is four bytes; anything that fills the buffer is not a latency.
    var buf: [8]u8 = undefined;
    var len: usize = 0;
    while (len < buf.len) {
        const n = std.c.read(fd, buf[len..].ptr, buf.len - len);
        if (n < 0) return null;
        if (n == 0) break;
        len += @intCast(n);
    }
    if (len == buf.len) return null;
    var text: []const u8 = buf[0..len];
    if (std.mem.endsWith(u8, text, "\n")) text = text[0 .. text.len - 1];
    if (text.len == 0) return null;
    for (text) |c| if (c < '0' or c > '9') return null;
    return std.fmt.parseInt(u8, text, 10) catch null;
}

fn isStandard(baud: u32) bool {
    return switch (baud) {
        9600, 19200, 38400, 57600, 115200 => true,
        else => false,
    };
}

pub const default_lock_dir = "/tmp";

/// How long Port.open keeps trying a lock someone holds before it is Locked. cableState holds
/// the lock for microseconds to test it; a session holds it for as long as it runs.
pub const lock_wait_ns: u64 = 50 * std.time.ns_per_ms;
const lock_retry_ns: u64 = 5 * std.time.ns_per_ms;

/// Takes the flock on fd, trying every lock_retry_ns until wait has passed on the monotonic
/// clock; the last try is at the deadline. Locked if it is still held then.
fn takeLock(fd: c_int, wait: u64) OpenError!void {
    const deadline = libc.monotonicNs() + wait;
    while (true) {
        if (std.c.flock(fd, std.c.LOCK.EX | std.c.LOCK.NB) == 0) return;
        if (libc.errno() != .AGAIN) return error.Io;
        const now = libc.monotonicNs();
        if (now >= deadline) return error.Locked;
        libc.sleepNs(@min(lock_retry_ns, deadline - now));
    }
}

extern "c" fn fchmod(fd: c_int, mode: std.c.mode_t) c_int;

const FileInfo = struct { mode: u32, nlink: u64 };
const S_IFMT: u32 = 0o170000;
const S_IFREG: u32 = 0o100000;

/// Opens the lock file at path, creating it when absent. /tmp is shared, so whatever is
/// already at the path is not trusted: a symlink is refused by O_NOFOLLOW, and anything but a
/// regular file with one link (a hard link to someone's file) is Io. Only a file this call
/// created is made 0666, so the mode of a file that was there is never changed.
fn openLockFile(path: [:0]const u8) OpenError!c_int {
    // Created and then gone again before the second open: one more try, not a loop.
    var tries: u8 = 0;
    const fd: c_int = while (true) : (tries += 1) {
        const created = std.c.open(path, .{ .ACCMODE = .RDWR, .CREAT = true, .EXCL = true, .CLOEXEC = true, .NOFOLLOW = true }, @as(std.c.mode_t, 0o666));
        if (created >= 0) {
            // Readable and lockable by every user, whoever created it (umask applies at
            // create), so a lock file made under sudo never shuts the user out.
            _ = fchmod(created, 0o666);
            break created;
        }
        switch (libc.errno()) {
            .EXIST => {},
            .ACCES, .PERM => return error.Permission,
            else => return error.Io,
        }
        const existing = std.c.open(path, .{ .ACCMODE = .RDWR, .CLOEXEC = true, .NOFOLLOW = true });
        if (existing >= 0) break existing;
        switch (libc.errno()) {
            .NOENT => if (tries == 0) continue else return error.Io,
            .ACCES, .PERM => return error.Permission,
            else => return error.Io,
        }
    };
    errdefer _ = std.c.close(fd);
    const info = fileInfo(fd) orelse return error.Io;
    if (info.mode & S_IFMT != S_IFREG or info.nlink != 1) return error.Io;
    return fd;
}

/// fstat's mode and link count. Zig's std has no fstat on Linux libc, so statx there.
fn fileInfo(fd: c_int) ?FileInfo {
    if (is_darwin) {
        var st: std.c.Stat = undefined;
        if (std.c.fstat(fd, &st) != 0) return null;
        return .{ .mode = st.mode, .nlink = st.nlink };
    } else {
        var stx: std.os.linux.Statx = undefined;
        if (std.c.statx(fd, "", std.os.linux.AT.EMPTY_PATH, .{ .TYPE = true, .MODE = true, .NLINK = true }, &stx) != 0) return null;
        return .{ .mode = stx.mode, .nlink = stx.nlink };
    }
}

/// <dir>/kline-<name>.lock, where name is the device's basename without macOS's "cu." or
/// "tty." prefix, so /dev/cu.X and /dev/tty.X (the same device) share one lock.
pub fn lockPath(buf: []u8, dir: []const u8, device: []const u8) error{NameTooLong}![:0]const u8 {
    var name = std.fs.path.basename(device);
    inline for (.{ "cu.", "tty." }) |prefix| {
        if (std.mem.startsWith(u8, name, prefix) and name.len > prefix.len) name = name[prefix.len..];
    }
    const trimmed = std.mem.trimEnd(u8, dir, "/");
    return std.fmt.bufPrintZ(buf, "{s}/kline-{s}.lock", .{ trimmed, name }) catch error.NameTooLong;
}

/// Test helper: creates the lock file Port.open would use for device, without locking it.
fn createLockFileFor(dir: []const u8, device: []const u8) !void {
    var buf: [std.fs.max_path_bytes]u8 = undefined;
    const p = try lockPath(&buf, dir, device);
    const fd = std.c.open(p, .{ .ACCMODE = .RDWR, .CREAT = true }, @as(std.c.mode_t, 0o600));
    if (fd < 0) return error.CreateFailed;
    _ = std.c.close(fd);
}

// A Linux pty forces CS8 and no parity whatever is set (the kernel's pty_set_termios), so on
// Linux only the baud rate can be read back from a pty; `kline probe` checks 8E1 on the cable.
const pty_keeps_framing = is_darwin;

test "open a pty, set 9600 8E1 and read it back" {
    var pty = try Pty.open();
    defer pty.close();
    var p = try Port.open(pty.slave_path, .{ .require_ftdi = false });
    defer p.close();
    try p.setLine(.{ .baud = 9600, .data_bits = 8, .parity = .even });
    if (pty_keeps_framing) {
        try std.testing.expectEqual(LineSettings{ .baud = 9600, .data_bits = 8, .parity = .even }, try p.getLine());
    } else {
        try std.testing.expectEqual(@as(u32, 9600), (try p.getLine()).baud);
    }
    try p.setLine(.{ .baud = 115200, .data_bits = 8, .parity = .none });
    try std.testing.expectEqual(@as(u32, 115200), (try p.getLine()).baud);
}

test "odd parity and 7 data bits read back" {
    if (!pty_keeps_framing) return error.SkipZigTest;
    var pty = try Pty.open();
    defer pty.close();
    var p = try Port.open(pty.slave_path, .{ .require_ftdi = false });
    defer p.close();
    try p.setLine(.{ .baud = 19200, .data_bits = 7, .parity = .odd });
    try std.testing.expectEqual(LineSettings{ .baud = 19200, .data_bits = 7, .parity = .odd }, try p.getLine());
}

test "data bits outside 5..8 are Unsupported" {
    var pty = try Pty.open();
    defer pty.close();
    var p = try Port.open(pty.slave_path, .{ .require_ftdi = false });
    defer p.close();
    try std.testing.expectError(error.Unsupported, p.setLine(.{ .baud = 9600, .data_bits = 9, .parity = .none }));
}

test "second open of the same device is Locked" { // Review Focus 4
    var pty = try Pty.open();
    defer pty.close();
    var a = try Port.open(pty.slave_path, .{ .require_ftdi = false });
    defer a.close();
    try std.testing.expectError(error.Locked, Port.open(pty.slave_path, .{ .require_ftdi = false }));
}

test "exclusive access refuses a second open even without the lock file" { // Review Focus 4
    // macOS ptys accept TIOCEXCL but do not enforce it (real serial devices do: EBUSY); Linux
    // ptys enforce it. On macOS this is checked on the cable by `kline probe`.
    if (is_darwin) return error.SkipZigTest;
    var pty = try Pty.open();
    defer pty.close();
    var d1 = try TmpDir.create();
    defer d1.cleanup();
    var d2 = try TmpDir.create();
    defer d2.cleanup();
    var a = try Port.open(pty.slave_path, .{ .require_ftdi = false, .lock_dir = d1.path });
    defer a.close();
    try std.testing.expectError(error.Locked, Port.open(pty.slave_path, .{ .require_ftdi = false, .lock_dir = d2.path }));
}

test "the device can be opened again after close" {
    var pty = try Pty.open();
    defer pty.close();
    var a = try Port.open(pty.slave_path, .{ .require_ftdi = false });
    a.close();
    var b = try Port.open(pty.slave_path, .{ .require_ftdi = false });
    b.close();
}

test "stale lock file not held by anyone does not block" { // Review Focus 5
    var pty = try Pty.open();
    defer pty.close();
    var tmp = try TmpDir.create();
    defer tmp.cleanup();
    // create the lock file the way Port.open names it, without holding flock
    try createLockFileFor(tmp.path, pty.slave_path);
    var p = try Port.open(pty.slave_path, .{ .require_ftdi = false, .lock_dir = tmp.path });
    p.close();
}

test "missing device is NoDevice" { // Review Focus 3
    try std.testing.expectError(error.NoDevice, Port.open("/dev/cu.usbserial-doesnotexist", .{}));
}

test "a pty is not FTDI when FTDI is required" {
    var pty = try Pty.open();
    defer pty.close();
    try std.testing.expectError(error.NotFtdi, Port.open(pty.slave_path, .{}));
}

test "lock names ignore the macOS cu./tty. prefix" {
    var a: [std.fs.max_path_bytes]u8 = undefined;
    var b: [std.fs.max_path_bytes]u8 = undefined;
    try std.testing.expectEqualStrings(
        try lockPath(&a, "/x", "/dev/cu.usbserial-A1"),
        try lockPath(&b, "/x", "/dev/tty.usbserial-A1"),
    );
    try std.testing.expectEqualStrings("/x/kline-ttyUSB0.lock", try lockPath(&a, "/x", "/dev/ttyUSB0"));
}

// ---- Task 6: modem lines, break, latency, timed receive ----

fn writeMaster(pty: *Pty, bytes: []const u8) !void {
    if (std.c.write(pty.master, bytes.ptr, bytes.len) != @as(isize, @intCast(bytes.len))) return error.WriteFailed;
}

fn readMaster(pty: *Pty, buf: []u8, timeout_ms: i32) !usize {
    var fds = [_]std.c.pollfd{.{ .fd = pty.master, .events = std.c.POLL.IN, .revents = 0 }};
    if (std.c.poll(&fds, 1, timeout_ms) != 1) return error.NothingToRead;
    const n = std.c.read(pty.master, buf.ptr, buf.len);
    if (n <= 0) return error.ReadFailed;
    return @intCast(n);
}

test "receive gets bytes written by the other end" {
    var pty = try Pty.open();
    defer pty.close();
    var p = try Port.open(pty.slave_path, .{ .require_ftdi = false });
    defer p.close();
    try writeMaster(&pty, "\x83\xf1\x01");
    var buf: [3]u8 = undefined;
    try p.receive(&buf, 100, 20);
    try std.testing.expectEqualSlices(u8, "\x83\xf1\x01", &buf);
}

test "receive times out when nothing arrives" {
    var pty = try Pty.open();
    defer pty.close();
    var p = try Port.open(pty.slave_path, .{ .require_ftdi = false });
    defer p.close();
    var buf: [1]u8 = undefined;
    const t0 = libc.monotonicNs();
    try std.testing.expectError(error.Timeout, p.receive(&buf, 50, 20));
    try std.testing.expect(libc.monotonicNs() - t0 >= 50 * std.time.ns_per_ms);
}

const GapWriter = struct {
    fn run(pty: *Pty, gap_ms: u64) void {
        writeMaster(pty, "\x01") catch return;
        libc.sleepNs(gap_ms * std.time.ns_per_ms);
        writeMaster(pty, "\x02") catch return;
    }
};

/// Slack over timeout_tel_end for a busy machine's wake-up (see the gap-longer test). Under
/// background priority beside another suite the gap ended at most 38 ms after the receive
/// started (48 runs); 20 + 300 ms still fails a gap timeout that runs 16 times long.
const gap_slack_ns: u64 = 300 * std.time.ns_per_ms;

test "receive times out on a gap longer than timeout_tel_end" {
    var pty = try Pty.open();
    defer pty.close();
    var p = try Port.open(pty.slave_path, .{ .require_ftdi = false });
    defer p.close();
    // The second byte never comes, so the gap after the first is longer than any
    // timeout_tel_end. (A writer thread sending it 60 ms later could, on a busy machine, have it
    // ready by the time a late-woken receive looked again, and the receive then succeeded.)
    try writeMaster(&pty, "\x01");
    var buf: [2]u8 = undefined;
    var got: usize = 0;
    const t0 = libc.monotonicNs();
    try std.testing.expectError(error.Timeout, p.receiveCancellable(&buf, 5000, 20, null, &got));
    const elapsed = libc.monotonicNs() - t0;
    try std.testing.expectEqual(@as(usize, 1), got);
    // The gap ended it no sooner than timeout_tel_end after the first byte (read after t0)...
    try std.testing.expect(elapsed >= 20 * std.time.ns_per_ms);
    // ... and soon after: every telegram's end waits on this timeout, so an overshoot is added
    // to each one. The first byte is written before the receive starts, so no thread start is
    // in the window; the slack is for this thread's own wake-up on a busy machine. (It also
    // rules out the gap being held to the 5000 ms first-byte timeout.)
    try std.testing.expect(elapsed < 20 * std.time.ns_per_ms + gap_slack_ns);
}

test "receive spans a gap shorter than timeout_tel_end" {
    var pty = try Pty.open();
    defer pty.close();
    var p = try Port.open(pty.slave_path, .{ .require_ftdi = false });
    defer p.close();
    const t = try std.Thread.spawn(.{}, GapWriter.run, .{ &pty, 5 });
    defer t.join();
    var buf: [2]u8 = undefined;
    // A 5 ms gap against a 1000 ms timeout_tel_end, and 5000 ms for the thread to start and
    // write the first byte: the old 100 ms and 50 ms also had to cover a busy machine's late
    // thread start and wake-up, which are not what this test is about.
    try p.receive(&buf, 5000, 1000);
    try std.testing.expectEqualSlices(u8, "\x01\x02", &buf);
}

test "write reaches the other end" {
    var pty = try Pty.open();
    defer pty.close();
    var p = try Port.open(pty.slave_path, .{ .require_ftdi = false });
    defer p.close();
    var written: usize = 0;
    try p.write("\x55", &written);
    try std.testing.expectEqual(@as(usize, 1), written);
    var buf: [4]u8 = undefined;
    const n = try readMaster(&pty, &buf, 200);
    try std.testing.expectEqualSlices(u8, "\x55", buf[0..n]);
}

test "purge drops unread input" {
    var pty = try Pty.open();
    defer pty.close();
    var p = try Port.open(pty.slave_path, .{ .require_ftdi = false });
    defer p.close();
    try writeMaster(&pty, "\xaa\xbb");
    // Waits until the bytes are there to drop, rather than sleeping 10 ms and hoping: a Linux
    // pty hands written bytes to the other side from a work queue, which a busy machine runs late.
    var fds = [_]std.c.pollfd{.{ .fd = p.fd, .events = std.c.POLL.IN, .revents = 0 }};
    try std.testing.expectEqual(@as(c_int, 1), std.c.poll(&fds, 1, 5000));
    const before = test_hooks.flushes.load(.monotonic);
    try p.purge();
    try std.testing.expectEqual(before + 1, test_hooks.flushes.load(.monotonic));
    var buf: [1]u8 = undefined;
    try std.testing.expectError(error.Timeout, p.receive(&buf, 30, 20));
}

test "purge with nothing pending makes no tcflush, and a byte that comes after it is read" {
    var pty = try Pty.open();
    defer pty.close();
    var p = try Port.open(pty.slave_path, .{ .require_ftdi = false });
    defer p.close();
    // The normal case before a send: the last reply was read to its end.
    try writeMaster(&pty, "\x01\x02");
    var got: [2]u8 = undefined;
    try p.receive(&got, 5000, 1000);
    const before = test_hooks.flushes.load(.monotonic);
    try p.purge();
    try std.testing.expectEqual(before, test_hooks.flushes.load(.monotonic));
    try writeMaster(&pty, "\x5a");
    var buf: [1]u8 = undefined;
    try p.receive(&buf, 5000, 1000);
    try std.testing.expectEqualSlices(u8, "\x5a", &buf);
}

test "purge with unsent output flushes it" {
    // A Linux pty hands what is written straight to the other side and reports 0 in TIOCOUTQ
    // (no chars_in_buffer), so it never holds output to drop; a macOS pty keeps it in the
    // slave's output queue until the master reads it.
    if (!is_darwin) return error.SkipZigTest;
    var pty = try Pty.open();
    defer pty.close();
    var p = try Port.open(pty.slave_path, .{ .require_ftdi = false });
    defer p.close();
    var written: usize = 0;
    try p.write("\x01\x02", &written);
    try std.testing.expectEqual(@as(?u32, 2), p.outputQueued());
    try std.testing.expectEqual(@as(?u32, 0), p.inputQueued());
    const before = test_hooks.flushes.load(.monotonic);
    try p.purge();
    try std.testing.expectEqual(before + 1, test_hooks.flushes.load(.monotonic));
    try std.testing.expectEqual(@as(?u32, 0), p.outputQueued());
    var buf: [4]u8 = undefined;
    try std.testing.expectError(error.NothingToRead, readMaster(&pty, &buf, 50));
}

test "purge flushes when its queries fail, though nothing is pending" {
    var pty = try Pty.open();
    defer pty.close();
    var p = try Port.open(pty.slave_path, .{ .require_ftdi = false });
    defer p.close();
    test_hooks.fail_purge_queries = true;
    defer test_hooks.fail_purge_queries = false;
    const before = test_hooks.flushes.load(.monotonic);
    try p.purge();
    try std.testing.expectEqual(before + 1, test_hooks.flushes.load(.monotonic));
}

test "purge of a closed descriptor: FIONREAD fails, TIOCOUTQ is not asked, the tcflush is tried and is Io" {
    var p: Port = .{ .fd = -1, .lock_fd = -1 };
    const before = test_hooks.flushes.load(.monotonic);
    try std.testing.expectError(error.Io, p.purge());
    try std.testing.expectEqual(before + 1, test_hooks.flushes.load(.monotonic));
}

test "receive after the other end has gone is Io, not a hang" { // Review Focus 3
    var pty = try Pty.open();
    var p = try Port.open(pty.slave_path, .{ .require_ftdi = false });
    defer p.close();
    pty.close();
    var buf: [1]u8 = undefined;
    try std.testing.expectError(error.Io, p.receive(&buf, 100, 20));
}

test "low latency on a pty is Unsupported, not a crash" {
    var pty = try Pty.open();
    defer pty.close();
    var p = try Port.open(pty.slave_path, .{ .require_ftdi = false });
    defer p.close();
    try std.testing.expectError(error.Unsupported, p.setLowLatency());
}

test "break on a pty returns without crashing" {
    var pty = try Pty.open();
    defer pty.close();
    var p = try Port.open(pty.slave_path, .{ .require_ftdi = false });
    defer p.close();
    p.setBreak(true) catch |e| try std.testing.expectEqual(error.Io, e);
    p.setBreak(false) catch |e| try std.testing.expectEqual(error.Io, e);
}

test "setting 16 ms latency on a pty is Unsupported, not a crash" { // review finding 1
    var pty = try Pty.open();
    defer pty.close();
    var p = try Port.open(pty.slave_path, .{ .require_ftdi = false });
    defer p.close();
    try std.testing.expectError(error.Unsupported, p.setLatency(16));
}

test "latency 0 is refused before reaching the driver" {
    var pty = try Pty.open();
    defer pty.close();
    var p = try Port.open(pty.slave_path, .{ .require_ftdi = false });
    defer p.close();
    try std.testing.expectError(error.Unsupported, p.setLatency(0));
}

extern "c" fn setenv(name: [*:0]const u8, value: [*:0]const u8, overwrite: c_int) c_int;
extern "c" fn unsetenv(name: [*:0]const u8) c_int;
extern "c" fn symlink(target: [*:0]const u8, link: [*:0]const u8) c_int;

test "the default lock does not depend on the environment" { // review finding 3
    var pty = try Pty.open();
    defer pty.close();
    var a = try Port.open(pty.slave_path, .{ .require_ftdi = false });
    defer a.close();
    var other = try TmpDir.create();
    defer other.cleanup();
    const saved: ?[*:0]u8 = std.c.getenv("TMPDIR");
    var saved_copy: [std.fs.max_path_bytes:0]u8 = undefined;
    if (saved) |v| _ = try std.fmt.bufPrintZ(&saved_copy, "{s}", .{std.mem.span(v)});
    defer {
        if (saved != null) _ = setenv("TMPDIR", &saved_copy, 1) else _ = unsetenv("TMPDIR");
    }
    _ = setenv("TMPDIR", other.path, 1);
    _ = setenv("XDG_RUNTIME_DIR", other.path, 1);
    defer _ = unsetenv("XDG_RUNTIME_DIR");
    try std.testing.expectError(error.Locked, Port.open(pty.slave_path, .{ .require_ftdi = false }));
}

const hardLink = struct {
    extern "c" fn link(existing: [*:0]const u8, new: [*:0]const u8) c_int;
}.link;

/// Test helper: the lock path Port.open derives for device, resolved as it resolves it.
fn resolvedLockPath(buf: []u8, dir: []const u8, device: [:0]const u8) ![:0]const u8 {
    var real_buf: [std.fs.max_path_bytes]u8 = undefined;
    const real = std.c.realpath(device, &real_buf) orelse return error.NoRealPath;
    return lockPath(buf, dir, std.mem.span(real));
}

/// Test helper: the permission bits of the file at path.
fn modeOf(path: [:0]const u8) !u32 {
    const fd = std.c.open(path, .{ .ACCMODE = .RDONLY, .CLOEXEC = true });
    if (fd < 0) return error.OpenFailed;
    defer _ = std.c.close(fd);
    const info = fileInfo(fd) orelse return error.StatFailed;
    return info.mode & 0o777;
}

test "a lock path that is a hard link to another file is refused, and that file is left alone" {
    var dir = try TmpDir.create();
    defer dir.cleanup();
    var pty = try Pty.open();
    defer pty.close();
    var victim_buf: [std.fs.max_path_bytes]u8 = undefined;
    const victim = try std.fmt.bufPrintZ(&victim_buf, "{s}/victim", .{dir.path});
    const vfd = std.c.open(victim, .{ .ACCMODE = .RDWR, .CREAT = true, .CLOEXEC = true }, @as(std.c.mode_t, 0o600));
    try std.testing.expect(vfd >= 0);
    try std.testing.expectEqual(@as(c_int, 0), fchmod(vfd, 0o600));
    _ = std.c.close(vfd);
    var lock_buf: [std.fs.max_path_bytes]u8 = undefined;
    const lp = try resolvedLockPath(&lock_buf, dir.path, pty.slave_path);
    try std.testing.expectEqual(@as(c_int, 0), hardLink(victim, lp));
    try std.testing.expectError(error.Io, Port.open(pty.slave_path, .{ .require_ftdi = false, .lock_dir = dir.path }));
    try std.testing.expectEqual(@as(u32, 0o600), try modeOf(victim));
}

test "an existing lock file keeps its mode" {
    var dir = try TmpDir.create();
    defer dir.cleanup();
    var pty = try Pty.open();
    defer pty.close();
    var lock_buf: [std.fs.max_path_bytes]u8 = undefined;
    const lp = try resolvedLockPath(&lock_buf, dir.path, pty.slave_path);
    const fd = std.c.open(lp, .{ .ACCMODE = .RDWR, .CREAT = true, .CLOEXEC = true }, @as(std.c.mode_t, 0o600));
    try std.testing.expect(fd >= 0);
    try std.testing.expectEqual(@as(c_int, 0), fchmod(fd, 0o600));
    _ = std.c.close(fd);
    var p = try Port.open(pty.slave_path, .{ .require_ftdi = false, .lock_dir = dir.path });
    p.close();
    try std.testing.expectEqual(@as(u32, 0o600), try modeOf(lp));
}

test "a lock file the port creates is readable and lockable by everyone" {
    var dir = try TmpDir.create();
    defer dir.cleanup();
    var pty = try Pty.open();
    defer pty.close();
    var p = try Port.open(pty.slave_path, .{ .require_ftdi = false, .lock_dir = dir.path });
    p.close();
    var lock_buf: [std.fs.max_path_bytes]u8 = undefined;
    try std.testing.expectEqual(@as(u32, 0o666), try modeOf(try resolvedLockPath(&lock_buf, dir.path, pty.slave_path)));
}

test "a symlink to the device takes the same lock" { // review finding 4
    var pty = try Pty.open();
    defer pty.close();
    var tmp = try TmpDir.create();
    defer tmp.cleanup();
    var link_buf: [std.fs.max_path_bytes]u8 = undefined;
    const link = try std.fmt.bufPrintZ(&link_buf, "{s}/cable", .{tmp.path});
    if (symlink(pty.slave_path, link) != 0) return error.SymlinkFailed;
    var a = try Port.open(pty.slave_path, .{ .require_ftdi = false, .lock_dir = tmp.path });
    defer a.close();
    try std.testing.expectError(error.Locked, Port.open(link, .{ .require_ftdi = false, .lock_dir = tmp.path }));
}

/// Test helper: holds the lock file for device the way another session or a health check
/// does, on its own open file description.
fn holdLock(dir: []const u8, device: [:0]const u8) !c_int {
    var lock_buf: [std.fs.max_path_bytes]u8 = undefined;
    const lp = try resolvedLockPath(&lock_buf, dir, device);
    const fd = std.c.open(lp, .{ .ACCMODE = .RDWR, .CREAT = true, .CLOEXEC = true }, @as(std.c.mode_t, 0o600));
    if (fd < 0) return error.OpenFailed;
    errdefer _ = std.c.close(fd);
    if (std.c.flock(fd, std.c.LOCK.EX | std.c.LOCK.NB) != 0) return error.LockFailed;
    return fd;
}

fn releaseLockAfter(fd: c_int, ms: u64) void {
    libc.sleepNs(ms * std.time.ns_per_ms);
    _ = std.c.flock(fd, std.c.LOCK.UN);
}

test "an open that meets a lock released within the wait succeeds" {
    var pty = try Pty.open();
    defer pty.close();
    var dir = try TmpDir.create();
    defer dir.cleanup();
    const fd = try holdLock(dir.path, pty.slave_path);
    defer _ = std.c.close(fd);
    const t = try std.Thread.spawn(.{}, releaseLockAfter, .{ fd, 10 });
    defer t.join();
    // A wait far longer than the 10 ms release: with the default 50 ms, a busy CI runner
    // starting the thread and waking it late (measured up to 44 ms locally under load) failed
    // this test. The default wait itself is covered by the held-throughout test below.
    var p = try Port.open(pty.slave_path, .{ .require_ftdi = false, .lock_dir = dir.path, .lock_wait = 5 * std.time.ns_per_s });
    p.close();
}

test "an open that meets a lock held throughout is Locked after the bounded wait" {
    var pty = try Pty.open();
    defer pty.close();
    var dir = try TmpDir.create();
    defer dir.cleanup();
    const fd = try holdLock(dir.path, pty.slave_path);
    defer _ = std.c.close(fd);
    const start = libc.monotonicNs();
    try std.testing.expectError(error.Locked, Port.open(pty.slave_path, .{ .require_ftdi = false, .lock_dir = dir.path }));
    const elapsed = libc.monotonicNs() - start;
    // The promise: Port.open keeps trying for the whole lock_wait_ns before it gives up.
    try std.testing.expect(elapsed >= lock_wait_ns);
    // And then it gives up, rather than waiting on a lock held throughout (the test would hang)
    // or misreading the wait's unit (50 s for 50 ms). The deadline is absolute, so anything past
    // lock_wait_ns is the machine waking the last 5 ms retry sleep late or preempting the loop,
    // which a busy machine stretches as it likes: not part of the promise. 2 s is 40 times the wait.
    try std.testing.expect(elapsed < 2 * std.time.ns_per_s);
}

// ---- Linux P9 task 3: what the driver reports for the latency timer ----

/// A fake sysfs for readLatencyMsFrom: <root>/class/tty/ttyUSB7/device/latency_timer.
const FakeSysfs = struct {
    tmp: TmpDir,
    file: [std.fs.max_path_bytes]u8 = undefined,
    file_len: usize = 0,

    const dirs = [_][]const u8{ "class", "class/tty", "class/tty/ttyUSB7", "class/tty/ttyUSB7/device" };

    fn create() !FakeSysfs {
        var f: FakeSysfs = .{ .tmp = try TmpDir.create() };
        errdefer f.tmp.cleanup();
        for (dirs) |d| {
            var buf: [std.fs.max_path_bytes]u8 = undefined;
            const p = try std.fmt.bufPrintZ(&buf, "{s}/{s}", .{ f.tmp.path, d });
            if (std.c.mkdir(p, 0o700) != 0) return error.MkdirFailed;
        }
        f.file_len = (try std.fmt.bufPrintZ(&f.file, "{s}/class/tty/ttyUSB7/device/latency_timer", .{f.tmp.path})).len;
        return f;
    }

    fn write(self: *FakeSysfs, content: []const u8) !void {
        const p: [:0]const u8 = self.file[0..self.file_len :0];
        const fd = std.c.open(p, .{ .ACCMODE = .WRONLY, .CREAT = true, .TRUNC = true }, @as(std.c.mode_t, 0o600));
        if (fd < 0) return error.OpenFailed;
        defer _ = std.c.close(fd);
        if (std.c.write(fd, content.ptr, content.len) != @as(isize, @intCast(content.len))) return error.WriteFailed;
    }

    /// TmpDir.cleanup removes only a flat folder: take the file and the folders off first.
    fn cleanup(self: *FakeSysfs) void {
        _ = std.c.unlink(self.file[0..self.file_len :0]);
        var i: usize = dirs.len;
        while (i > 0) {
            i -= 1;
            var buf: [std.fs.max_path_bytes]u8 = undefined;
            const p = std.fmt.bufPrintZ(&buf, "{s}/{s}", .{ self.tmp.path, dirs[i] }) catch continue;
            _ = std.c.rmdir(p);
        }
        self.tmp.cleanup();
    }
};

test "readLatencyMsFrom reads the driver's latency_timer, and nothing else" {
    var fs = try FakeSysfs.create();
    defer fs.cleanup();
    const root: []const u8 = fs.tmp.path;
    try fs.write("1\n");
    try std.testing.expectEqual(@as(?u8, 1), readLatencyMsFrom(root, "ttyUSB7"));
    try fs.write("16");
    try std.testing.expectEqual(@as(?u8, 16), readLatencyMsFrom(root, "ttyUSB7"));
    try fs.write("255\n");
    try std.testing.expectEqual(@as(?u8, 255), readLatencyMsFrom(root, "ttyUSB7"));
    for ([_][]const u8{ "abc\n", "300\n", "1 2\n", "", "\n", "1\n\n", " 1\n", "-1\n", "+1\n", "1\r\n", "00000000000000000001\n" }) |bad| {
        try fs.write(bad);
        try std.testing.expectEqual(@as(?u8, null), readLatencyMsFrom(root, "ttyUSB7"));
    }
    try fs.write("1\n");
    try std.testing.expectEqual(@as(?u8, null), readLatencyMsFrom(root, "ttyUSB8")); // no such device
    try std.testing.expectEqual(@as(?u8, null), readLatencyMsFrom(root, "../ttyUSB7")); // not a name
    try std.testing.expectEqual(@as(?u8, null), readLatencyMsFrom(root, "tty/ttyUSB7"));
    try std.testing.expectEqual(@as(?u8, null), readLatencyMsFrom(root, ".."));
    try std.testing.expectEqual(@as(?u8, null), readLatencyMsFrom(root, ""));
}

test "reportedLatencyMs of a pty is null" {
    var pty = try Pty.open();
    defer pty.close();
    try std.testing.expectEqual(@as(?u8, null), reportedLatencyMs(pty.slave_path));
}

test "reportedLatencyMs of a missing device is null" {
    try std.testing.expectEqual(@as(?u8, null), reportedLatencyMs("/dev/kline-no-such-device"));
}

// ---- Recorder diagnostics: each read()'s time and count, and the tty's queue counts ----

test "inputQueued counts what the other end wrote and nothing has read" {
    var pty = try Pty.open();
    defer pty.close();
    var p = try Port.open(pty.slave_path, .{ .require_ftdi = false });
    defer p.close();
    try std.testing.expectEqual(@as(?u32, 0), p.inputQueued());
    try writeMaster(&pty, "\x01\x02\x03");
    var fds = [_]std.c.pollfd{.{ .fd = p.fd, .events = std.c.POLL.IN, .revents = 0 }};
    try std.testing.expectEqual(@as(c_int, 1), std.c.poll(&fds, 1, 5000));
    try std.testing.expectEqual(@as(?u32, 3), p.inputQueued());
}

test "outputQueued of a pty with nothing written is 0" {
    var pty = try Pty.open();
    defer pty.close();
    var p = try Port.open(pty.slave_path, .{ .require_ftdi = false });
    defer p.close();
    try std.testing.expectEqual(@as(?u32, 0), p.outputQueued());
}

test "a queue query the driver refuses is null, not an error" {
    // A closed descriptor: the ioctl fails with EBADF, as a driver without the request fails.
    var p: Port = .{ .fd = -1, .lock_fd = -1 };
    try std.testing.expect(p.inputQueued() == null);
    try std.testing.expect(p.outputQueued() == null);
}

test "the test hook fails queue queries and counts every one" {
    var pty = try Pty.open();
    defer pty.close();
    var p = try Port.open(pty.slave_path, .{ .require_ftdi = false });
    defer p.close();
    const before = test_hooks.queries.load(.monotonic);
    test_hooks.fail_queries = true;
    defer test_hooks.fail_queries = false;
    try std.testing.expect(p.inputQueued() == null);
    try std.testing.expect(p.outputQueued() == null);
    try std.testing.expectEqual(before + 2, test_hooks.queries.load(.monotonic));
}

test "ReadTrace keeps the first max_reads reads and counts the rest" {
    var t: ReadTrace = .{};
    for (0..ReadTrace.max_reads + 3) |i| t.add(1000 + i, 1);
    try std.testing.expectEqual(@as(usize, ReadTrace.max_reads), t.reads().len);
    try std.testing.expectEqual(@as(usize, 3), t.dropped);
    try std.testing.expectEqual(@as(u64, 1000), t.reads()[0].ns);
    try std.testing.expectEqual(@as(u64, 1000 + ReadTrace.max_reads - 1), t.reads()[ReadTrace.max_reads - 1].ns);
}

const LateWriter = struct {
    fn run(pty: *Pty, delay_ms: u64, bytes: []const u8) void {
        libc.sleepNs(delay_ms * std.time.ns_per_ms);
        writeMaster(pty, bytes) catch return;
    }
};

test "a traced receive lists each read() that returned bytes, in order, within the receive" {
    var pty = try Pty.open();
    defer pty.close();
    var p = try Port.open(pty.slave_path, .{ .require_ftdi = false });
    defer p.close();
    try writeMaster(&pty, "\x01\x02");
    const t0 = libc.monotonicNs();
    const th = try std.Thread.spawn(.{}, LateWriter.run, .{ &pty, 30, "\x03\x04" });
    defer th.join();
    var buf: [4]u8 = undefined;
    var trace: ReadTrace = .{};
    try p.receiveTraced(&buf, 5000, 2000, null, null, &trace);
    const t1 = libc.monotonicNs();
    try std.testing.expectEqualSlices(u8, "\x01\x02\x03\x04", &buf);
    const reads = trace.reads();
    // The first two bytes were there before the receive; the last two came about 30 ms later,
    // so two reads at least (one only if this thread was held up 30 ms before its first read).
    try std.testing.expect(reads.len >= 1 and reads.len <= 4);
    try std.testing.expectEqual(@as(usize, 0), trace.dropped);
    var sum: usize = 0;
    var last: u64 = t0;
    for (reads) |r| {
        try std.testing.expect(r.n > 0);
        try std.testing.expect(r.ns >= last and r.ns <= t1);
        last = r.ns;
        sum += r.n;
    }
    try std.testing.expectEqual(@as(usize, 4), sum);
}

test "a traced receive that gets nothing lists no read" {
    var pty = try Pty.open();
    defer pty.close();
    var p = try Port.open(pty.slave_path, .{ .require_ftdi = false });
    defer p.close();
    var buf: [2]u8 = undefined;
    var trace: ReadTrace = .{};
    try std.testing.expectError(error.Timeout, p.receiveTraced(&buf, 20, 20, null, null, &trace));
    try std.testing.expectEqual(@as(usize, 0), trace.reads().len);
}
