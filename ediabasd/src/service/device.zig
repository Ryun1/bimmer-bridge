//! The device opener (plan 5, task 15): the cable the installed `ediabasd` gives its front, as
//! reference/engine/ediabasd-net/EdiabasdHost.cs makes its live cable (`LiveCable.Device(ResolvePort(),
//! RecordDir, LatencyMs)`) and asks `CableBusy`. This is the one file that names libkline's
//! device open (`open_device`), and `Device.init`, which takes the open as a function, is the
//! only way to a cable over it: it cannot be made without the latch it reads before it opens,
//! the gate's identity and the holder check (the structure tests in src/structure_test.zig hold both).
//!
//! It is the root of a module of its own, `device`: the only one build.zig gives libkline's device
//! open (`kline_device`), and given in turn only to the installed executable (src/main.zig). The
//! engine module, the dev tools and the test helpers cannot import either; that does not compile.
//!
//! An open, in order, each a reason to open nothing: the latch holds a refusal (`gate_refused`);
//! the latch's folder cannot be written, so a refusal met on this cable could not outlast the
//! process, or the latch has no file path, being kept in memory only (`gate_refused`, with a line on stderr naming the
//! latch's path; the hardening plan's decision 8); the gate is not this engine's own
//! (`gate_refused`; each `gate_refused` door says on stderr which it is, B24); no port resolves
//! (`no_device`); another process holds the cable, or that
//! could not be checked (`locked`); then the device function, with the port, `recordDir`,
//! libkline's default lock folder and `latencyMs`, whose error is libkline's reason
//! (kline.session.reasonOf). The front refuses a latch and a foreign gate, and the engine runner
//! a holder, with their own sentences before any open is asked for (tasks 9 and 10); here they
//! are a second lock on the door itself. The reference checks none of these at its open: it
//! opens the port its host resolved when the request's Live was made, "" when none did
//! (libkline then answers no_device).
//!
//! The latch here is the Device's own `latch.Latch` over the state folder's `latch.json`
//! (src/main.zig makes it): it reads the file, so it cannot see a refusal the front's latch
//! holds only in memory after a write that failed. The first lock is the front's latch check and
//! the engine runner's `latchedText`, both over the front's own latch; this one catches a latch
//! another process wrote since.
//!
//! The port is resolved twice for a request: once by the engine runner's holder check
//! (`holdersFn`, before the first live job) and again by the open. That is benign: the open
//! checks the holders on the path it is about to open, so a cable found the second time that
//! differs from the first is still checked before anything opens it.
//!
//! The open does not scan a second time in one case only (the sweep plan's D10; a scan walks
//! every process's descriptors, up to about 13 ms): the Device's last holder check answered
//! none, for a port byte for byte the one the open has just resolved, less than
//! `holder_reuse_ms` (100 ms) before, on the Device's monotonic clock, which counts sleep. What
//! is reused is that one answer, "none on this path", and it is used by one open at most: every
//! open clears it first, whether it reaches the holder step or stops at an earlier door, and
//! every check replaces it. A busy answer, a check that could not answer, no port, a clock that cannot be
//! read, another port, or an older answer is not reused: the open scans as before. The Device
//! does not know which request asked the check; within a request the engine runner's check
//! comes just before the first live job's open, and requests are served one at a time.
//!
//! A process that opens the cable between the last scan and the open is not seen by either.
//! What the open always takes (rule 4 in docs/safety.md) keeps out only part of that: libkline's
//! lock file stops another open through libkline, and `TIOCEXCL` refuses every open of the device
//! after it is set, but takes nothing from a process that already has the device open, which
//! then reads beside this one ("Limits, accepted" in docs/safety.md).
//!
//! Threads: an open runs on the job's worker, inside the link's connect; a close runs where
//! the link disconnects, under the link's handle lock (link/obd.zig), and takes no lock of its
//! own, so it cannot wait on anything a caller of `Live.cancel` holds.

const std = @import("std");
const builtin = @import("builtin");
const ediabasd = @import("ediabasd");
const kline = @import("kline");
const kline_device = @import("kline_device");
const config = ediabasd.config;
const health = ediabasd.health;
const latch = ediabasd.latch;
const cable_mod = ediabasd.service.cable;
const Allocator = std.mem.Allocator;

/// The cable a Device makes (the installed binary's cable function returns it).
pub const Cable = cable_mod.Cable;

/// libkline's device open, as a function the Device is given.
pub const OpenDeviceFn = *const fn (alloc: Allocator, path: []const u8, record_dir: ?[]const u8, lock_dir: ?[]const u8, latency_ms: u8) kline.session.OpenError!*kline.Session;

/// The one place libkline's device open is named. This file's test build is not given
/// `kline_device`, so a test that names this does not compile (build.zig).
pub const open_device: OpenDeviceFn = kline_device.openDevice;

/// The holder check a Device asks before it opens.
pub const HoldersFn = *const fn (io: std.Io, arena: Allocator, port: []const u8) Allocator.Error!cable_mod.Holders;

/// EdiabasdHost.CableBusy over kline.holders.list (health.cableHolders): none, or the
/// reference's sentence naming who has the cable open; a lookup that fails is busy too, so a
/// failure is never read as none.
pub fn holders(io: std.Io, arena: Allocator, port: []const u8) Allocator.Error!cable_mod.Holders {
    return holdersSentence(arena, port, health.cableHolders(io, arena, port));
}

/// CableBusy's three sentences (EdiabasdHost.cs:183-207), from a holder lookup's answer on
/// `port`.
fn holdersSentence(arena: Allocator, port: []const u8, found: error{ OutOfMemory, Io }![]const health.Holder) Allocator.Error!cable_mod.Holders {
    const list = found catch |e| switch (e) {
        error.OutOfMemory => return error.OutOfMemory,
        // The reference gives the exception's message in the brackets: KlineLibrary.CableHolders
        // throws "kline_cable_holders failed for " + path (KlineLibrary.cs:48).
        error.Io => return .{ .busy = try std.fmt.allocPrint(arena, "Could not check which processes have the cable open (kline_cable_holders failed for {s}); nothing was opened.", .{port}) },
    };
    if (list.len == 0) return .none;
    var names: std.Io.Writer.Allocating = .init(arena);
    for (list, 0..) |h, i| {
        if (i > 0) names.writer.writeAll(", ") catch return error.OutOfMemory;
        names.writer.print("{s} (pid {d})", .{ h.name, h.pid }) catch return error.OutOfMemory;
    }
    const verb = if (list.len == 1) "has the cable open; close it first." else "have the cable open; close them first.";
    return .{ .busy = try std.fmt.allocPrint(arena, "{s} {s}", .{ names.written(), verb }) };
}

/// EdiabasdHost.ResolvePort: the configured port, else the one FTDI cable present (in `buf`),
/// else null, with the reference's warning on `log` (`ediabasd: warning: ...`). Opens nothing.
pub fn resolvePort(cfg: config.Config, buf: []u8, log: ?*std.Io.Writer) ?[]const u8 {
    return resolveWith(cfg, buf, findCable, log);
}

/// What a cable lookup found: how many FTDI cables, and the path when exactly one.
const Found = struct { count: usize, path: ?[]const u8 };
const FindFn = *const fn (buf: []u8) Found;

/// kline.identity.findCable.
fn findCable(buf: []u8) Found {
    const found = kline.identity.findCable(buf);
    return .{ .count = found.count, .path = if (found.count == 1) found.path else null };
}

fn resolveWith(cfg: config.Config, buf: []u8, find: FindFn, log: ?*std.Io.Writer) ?[]const u8 {
    if (cfg.port) |p| if (p.len > 0) return p;
    const found = find(buf);
    if (found.path) |p| return p;
    // ResolvePort's Log.Warn (EdiabasdHost.cs:168-170; Warn at :273), word for word.
    if (log) |w| {
        if (found.count == 0)
            w.writeAll("ediabasd: warning: no FTDI K+DCAN cable found\n") catch {}
        else
            w.print("ediabasd: warning: {d} FTDI cables found; set \"port\" in config.json to choose one\n", .{found.count}) catch {};
        w.flush() catch {};
    }
    return null;
}

/// How long a holder check's "none" may stand in for the open's own scan of the same port, in
/// milliseconds (the head: what is reused and when it is not).
pub const holder_reuse_ms: u64 = 100;

/// A monotonic clock in milliseconds, or null when it gives no such count.
const MonotonicMsFn = *const fn (io: std.Io) ?u64;

/// The machine's monotonic clock that counts sleep (`boot`: CLOCK_MONOTONIC_RAW on macOS,
/// CLOCK_BOOTTIME on Linux), in milliseconds, so a "none" from before the machine slept is old
/// after it; null if its reading is not a count from zero, so nothing is remembered and nothing
/// reused on it.
fn bootMs(io: std.Io) ?u64 {
    const ns = std.Io.Timestamp.now(io, .boot).nanoseconds;
    return std.math.cast(u64, @divFloor(ns, std.time.ns_per_ms));
}

pub const Device = struct {
    io: std.Io,
    gpa: Allocator,
    cfg: config.Config,
    latch: *latch.Latch,
    gate: health.Gate,
    /// Where ResolvePort's warning goes (the process's stderr), or nowhere.
    log: ?*std.Io.Writer,
    holders_fn: HoldersFn,
    open_fn: OpenDeviceFn,
    /// Where a port is looked for when none is configured; tests only (outside a test build this
    /// field is `void`, as the front's test options).
    find: if (builtin.is_test) FindFn else void = if (builtin.is_test) findCable else {},
    /// The monotonic clock the remembered holder answer is timed on; tests only (outside a test
    /// build this field is `void`, and the Device reads `bootMs`).
    monotonic_ms: if (builtin.is_test) MonotonicMsFn else void = if (builtin.is_test) bootMs else {},
    /// The last holder check's "none" and the port it was about, or null (the head says when
    /// the open uses it). Under `remembered_lock`.
    remembered: ?Remembered = null,
    /// Guards `remembered`: the check runs where the engine runner asks it, the open on the
    /// job's worker. Held only to copy or clear the answer; nothing else is waited on under it.
    remembered_lock: std.Io.Mutex = .init,

    /// A holder check's "none": a copy of the port it scanned and when it answered.
    const Remembered = struct {
        buf: [std.fs.max_path_bytes]u8,
        len: usize,
        at_ms: u64,

        /// True when `p` is byte for byte the port this answer was about and the answer is less
        /// than `holder_reuse_ms` old at `now_ms`. A clock that cannot be read, or reads earlier
        /// than `at_ms`, is not fresh.
        fn serves(self: *const Remembered, p: []const u8, now_ms: ?u64) bool {
            if (!std.mem.eql(u8, self.buf[0..self.len], p)) return false;
            const now = now_ms orelse return false;
            return now >= self.at_ms and now - self.at_ms < holder_reuse_ms;
        }
    };

    /// The only constructor. A device cable cannot be made without the latch it reads before it
    /// opens, the gate's identity and the holder check. `cfg` and `l` must outlive the Device.
    pub fn init(io: std.Io, gpa: Allocator, cfg: config.Config, l: *latch.Latch, gate: health.Gate, log: ?*std.Io.Writer, holders_fn: HoldersFn, open_fn: OpenDeviceFn) Device {
        return .{ .io = io, .gpa = gpa, .cfg = cfg, .latch = l, .gate = gate, .log = log, .holders_fn = holders_fn, .open_fn = open_fn };
    }

    /// The cable a front is given. Health asks libkline about the device (no healthFn), and a
    /// Live has nothing to do at its start or end. The Device must outlive the cable.
    pub fn cable(self: *Device) cable_mod.Cable {
        return .{ .ctx = self, .opener = .{ .ctx = self, .openFn = openFn, .closeFn = closeFn }, .holdersFn = holdersFn };
    }

    /// The port, resolved anew at each call (see the head: twice a request). `log` is where a
    /// lookup that finds no single cable says so: the open passes the Device's, the holder
    /// check none, so the warning is written once a request, at the open that fails no_device.
    fn port(self: *Device, buf: []u8, log: ?*std.Io.Writer) ?[]const u8 {
        return resolveWith(self.cfg, buf, if (builtin.is_test) self.find else findCable, log);
    }

    /// The open, in this file's order (its head). `noinline`: the installed executable's symbol
    /// check (src/main.zig) requires it by name, ReleaseSafe included.
    noinline fn openFn(ctx: *anyopaque) cable_mod.OpenResult {
        const self: *Device = @ptrCast(@alignCast(ctx));
        // The holder check's remembered answer is taken here, before any door, so every open
        // uses it up, whether it reaches the holder step or not.
        const remembered = self.take();
        var scratch = std.heap.ArenaAllocator.init(self.gpa);
        defer scratch.deinit();
        // Each door below has its own line on stderr; the code stays gate_refused (B24).
        const latch_path = self.latch.path orelse "(no latch path)";
        // Latch.current's out of memory: the caller must answer as latched.
        const held = self.latch.current(scratch.allocator()) catch {
            self.warn("ediabasd: the latch {s} could not be read for want of memory; the cable is not opened\n", .{latch_path});
            return .{ .failed = .gate_refused };
        };
        if (held) |h| {
            if (latch.isUnreadable(h)) {
                self.warn("ediabasd: the latch {s} cannot be read, so it is taken as set; the cable is not opened\n", .{latch_path});
            } else {
                self.warn("ediabasd: the latch {s} holds a refusal; the cable is not opened\n", .{latch_path});
            }
            return .{ .failed = .gate_refused };
        }
        // A refusal met on this cable could not be written to the latch file, so it would not
        // outlast this process: nothing is opened (decision 8).
        if (!self.latch.folderWritable()) {
            self.warn("ediabasd: the latch folder of {s} cannot be written; the cable is not opened\n", .{latch_path});
            return .{ .failed = .gate_refused };
        }
        if (!self.gate.matches) {
            self.warn("ediabasd: the frame gate is not this engine's own ({s}); the cable is not opened\n", .{self.gate.problem orelse "no reason given"});
            return .{ .failed = .gate_refused };
        }
        var buf: [std.fs.max_path_bytes]u8 = undefined;
        const p = self.port(&buf, self.log) orelse return .{ .failed = .no_device };
        // The holders are checked here, on the path this open is about to take (the port is
        // resolved anew), unless the engine runner's check answered none for this same path
        // less than holder_reuse_ms ago (the head). libkline's lock and TIOCEXCL follow either way.
        const reuse = if (remembered) |*m| m.serves(p, self.nowMs()) else false;
        if (!reuse) switch (self.holders_fn(self.io, scratch.allocator(), p) catch return .{ .failed = .locked }) {
            .busy => return .{ .failed = .locked },
            .none => {},
        };
        // A second lock beside config.zig's: 1 or 16 ms, else unsupported before anything is
        // opened, as libkline's C API does (kline/src/capi.zig).
        if (self.cfg.latency_ms != 1 and self.cfg.latency_ms != 16) return .{ .failed = .unsupported };
        const latency: u8 = if (self.cfg.latency_ms == 1) 1 else 16;
        const s = self.open_fn(self.gpa, p, self.cfg.record_dir, null, latency) catch |e| return .{ .failed = kline.session.reasonOf(e) };
        return .{ .session = s };
    }

    /// One line on the log (the process's stderr); a log that fails is ignored.
    fn warn(self: *Device, comptime fmt: []const u8, args: anytype) void {
        const w = self.log orelse return;
        w.print(fmt, args) catch return;
        w.flush() catch {};
    }

    /// The link hands the session back here (under its handle lock): libkline's close.
    fn closeFn(ctx: *anyopaque, session: *kline.Session) void {
        _ = ctx;
        session.close();
    }

    /// NativeEdiabasApi's `_cableBusy`: CableBusy on the port this Device would open; none when
    /// no port resolves (the open then fails with its own reason), as the reference.
    /// A "none" is remembered for the open that follows (the head); any other answer, or no
    /// port, leaves nothing remembered.
    fn holdersFn(ctx: *anyopaque, arena: Allocator) Allocator.Error!cable_mod.Holders {
        const self: *Device = @ptrCast(@alignCast(ctx));
        _ = self.take();
        var buf: [std.fs.max_path_bytes]u8 = undefined;
        const p = self.port(&buf, null) orelse return .none;
        const answer = try self.holders_fn(self.io, arena, p);
        if (answer == .none) self.remember(p);
        return answer;
    }

    /// Keeps a copy of `p` and the time, as the answer "none" on it. A port longer than the
    /// copy can hold, or a clock that cannot be read, leaves nothing remembered (the open then
    /// scans).
    fn remember(self: *Device, p: []const u8) void {
        const at_ms = self.nowMs() orelse return;
        self.remembered_lock.lockUncancelable(self.io);
        defer self.remembered_lock.unlock(self.io);
        self.remembered = null;
        if (p.len > std.fs.max_path_bytes) return;
        self.remembered = .{ .buf = undefined, .len = p.len, .at_ms = at_ms };
        @memcpy(self.remembered.?.buf[0..p.len], p);
    }

    /// The remembered answer, cleared: each is used by one open at most.
    fn take(self: *Device) ?Remembered {
        self.remembered_lock.lockUncancelable(self.io);
        defer self.remembered_lock.unlock(self.io);
        const r = self.remembered;
        self.remembered = null;
        return r;
    }

    /// The Device's monotonic clock, in milliseconds, or null (`bootMs`).
    fn nowMs(self: *Device) ?u64 {
        return if (builtin.is_test) self.monotonic_ms(self.io) else bootMs(self.io);
    }
};

// ---- tests ---------------------------------------------------------------------------------
//
// No test here is given libkline's device open: each Device gets `Probe`'s function, which
// records its arguments and answers NoDevice (or the error a test sets), and `Probe`'s holder
// check. Every test config pins `port` to a path that names no device, but the one that has no
// port, whose cable lookup is a function of the test's own.

const testing = std.testing;
const state_files = ediabasd.state_files;

/// The device function and the holder check a test gives a Device: each call counted, the open's
/// arguments kept. One at a time (the functions have no context, so the probe is a global).
const Probe = struct {
    opens: u32 = 0,
    holder_checks: u32 = 0,
    path: [256]u8 = undefined,
    path_len: usize = 0,
    record_dir: ?[]const u8 = null,
    lock_dir: ?[]const u8 = null,
    latency_ms: u8 = 0,
    open_error: kline.session.OpenError = error.NoDevice,
    holders: union(enum) { none, busy: []const u8, out_of_memory } = .none,

    var now: Probe = .{};

    fn open(alloc: Allocator, path: []const u8, record_dir: ?[]const u8, lock_dir: ?[]const u8, latency_ms: u8) kline.session.OpenError!*kline.Session {
        _ = alloc;
        now.opens += 1;
        const n = @min(path.len, now.path.len);
        @memcpy(now.path[0..n], path[0..n]);
        now.path_len = n;
        now.record_dir = record_dir;
        now.lock_dir = lock_dir;
        now.latency_ms = latency_ms;
        return now.open_error;
    }

    fn check(io: std.Io, arena: Allocator, p: []const u8) Allocator.Error!cable_mod.Holders {
        _ = io;
        _ = arena;
        _ = p;
        now.holder_checks += 1;
        return switch (now.holders) {
            .none => .none,
            .busy => |s| .{ .busy = s },
            .out_of_memory => error.OutOfMemory,
        };
    }

    fn openedPath() []const u8 {
        return now.path[0..now.path_len];
    }
};

fn noCable(buf: []u8) Found {
    _ = buf;
    return .{ .count = 0, .path = null };
}

fn twoCables(buf: []u8) Found {
    _ = buf;
    return .{ .count = 2, .path = null };
}

const no_device_port = "/dev/does-not-exist-ediabasd";

fn testConfig(port: ?[]const u8) config.Config {
    return .{
        .ecu_path = "/nowhere",
        .port = port,
        .job_timeout_seconds = 30,
        .max_job_timeout_seconds = 60,
        .reviewed_jobs = &.{},
        .trace_dir = null,
        .record_dir = "/nowhere/records",
        .latency_ms = 16,
        .config_path = "/nowhere/config.json",
        .state_dir = "/nowhere/state",
    };
}

const own_gate: health.Gate = .{ .rule_version = 2, .list = "000000000000", .matches = true, .problem = null };

/// A state folder in a temp directory: `latch_path` is its `latch.json`, absent at first.
const StateDir = struct {
    tmp: testing.TmpDir,
    arena: std.heap.ArenaAllocator,
    latch_path: []const u8,

    fn init(s: *StateDir) !void {
        s.tmp = testing.tmpDir(.{});
        errdefer s.tmp.cleanup();
        s.arena = .init(testing.allocator);
        errdefer s.arena.deinit();
        const root = try s.tmp.dir.realPathFileAlloc(testing.io, ".", s.arena.allocator());
        s.latch_path = try std.fs.path.join(s.arena.allocator(), &.{ root, "latch.json" });
    }

    fn deinit(s: *StateDir) void {
        s.arena.deinit();
        s.tmp.cleanup();
    }

    /// Another process's refusal: a whole latch file written by a Latch of its own.
    fn writeLatch(s: *StateDir) !void {
        var other: latch.Latch = .init(testing.io, testing.allocator, s.latch_path, null);
        defer other.deinit();
        other.set(.{ .at = "2026-12-07T00:00:00Z", .what = "send", .reason = "write_service", .frame = "2E" });
        try testing.expect(try latch.read(testing.io, s.arena.allocator(), s.latch_path) != null);
    }

    /// The state folder's own mode (0500: it may be read but not written).
    fn chmod(s: *StateDir, mode: std.posix.mode_t) !void {
        try s.tmp.dir.setFilePermissions(testing.io, ".", .fromMode(mode), .{});
    }
};

/// A Device over the probe and the gate given, with its latch read from the `latch.json` of a
/// temp state folder of its own (absent at first), as the installed binary's Device reads the
/// state folder's. A latch kept in memory only would refuse every open (no folder to write to).
const Rig = struct {
    state: StateDir,
    l: latch.Latch,
    log: std.Io.Writer.Allocating,
    device: Device,

    fn init(r: *Rig, port: ?[]const u8, gate: health.Gate) !void {
        try r.state.init();
        Probe.now = .{};
        r.l = .init(testing.io, testing.allocator, r.state.latch_path, null);
        r.log = .init(testing.allocator);
        r.device = .init(testing.io, testing.allocator, testConfig(port), &r.l, gate, &r.log.writer, Probe.check, Probe.open);
        r.device.find = noCable;
    }

    fn deinit(r: *Rig) void {
        r.l.deinit();
        r.log.deinit();
        r.state.deinit();
    }

    fn open(r: *Rig) cable_mod.OpenResult {
        const c = r.device.cable();
        return c.opener.openSession();
    }
};

fn expectFailed(want: kline.session.Reason, got: cable_mod.OpenResult) !void {
    switch (got) {
        .failed => |r| try testing.expectEqual(want, r),
        .session => return error.TestUnexpectedResult,
    }
}

test "open: a latch means the device function is not called" {
    var r: Rig = undefined;
    try r.init(no_device_port, own_gate);
    defer r.deinit();
    r.l.set(.{ .at = "2026-12-07T00:00:00Z", .what = "send", .reason = "write_service", .frame = "2E" });
    try expectFailed(.gate_refused, r.open());
    try testing.expectEqual(0, Probe.now.opens);
    try testing.expectEqual(0, Probe.now.holder_checks);
    // Its own line on stderr (B24), the code still gate_refused.
    try testing.expectEqualStrings(try std.fmt.allocPrint(r.state.arena.allocator(), "ediabasd: the latch {s} holds a refusal; the cable is not opened\n", .{r.state.latch_path}), r.log.written());
}

test "open: a latch read that runs out of memory means the device function is not called" {
    var r: Rig = undefined;
    try r.init(no_device_port, own_gate);
    defer r.deinit();
    try r.state.writeLatch();
    // The Device's allocator fails at its first allocation: the latch file cannot be read
    // (Latch.current's OutOfMemory), and the open must answer as latched.
    var failing = std.testing.FailingAllocator.init(testing.allocator, .{ .fail_index = 0 });
    r.device.gpa = failing.allocator();
    try expectFailed(.gate_refused, r.open());
    try testing.expect(failing.has_induced_failure);
    try testing.expectEqual(0, Probe.now.opens);
    try testing.expectEqual(0, Probe.now.holder_checks);
    try testing.expectEqualStrings(try std.fmt.allocPrint(r.state.arena.allocator(), "ediabasd: the latch {s} could not be read for want of memory; the cable is not opened\n", .{r.state.latch_path}), r.log.written());
}

test "open: a latch file that cannot be read means the device function is not called" {
    var r: Rig = undefined;
    try r.init(no_device_port, own_gate);
    defer r.deinit();
    // A directory at latch.json's path: Latch.current answers the unreadable latch.
    try r.state.tmp.dir.createDir(testing.io, "latch.json", .default_dir);
    try expectFailed(.gate_refused, r.open());
    try testing.expectEqual(0, Probe.now.opens);
    try testing.expectEqual(0, Probe.now.holder_checks);
    // A latch that cannot be read is a latch, and the line says so, not that it holds a refusal.
    try testing.expectEqualStrings(try std.fmt.allocPrint(r.state.arena.allocator(), "ediabasd: the latch {s} cannot be read, so it is taken as set; the cable is not opened\n", .{r.state.latch_path}), r.log.written());
}

test "open: a latch file written while the Device is made is seen at the next open" {
    var r: Rig = undefined;
    try r.init(no_device_port, own_gate);
    defer r.deinit();
    // No latch file yet: the device function is called (the probe answers NoDevice).
    try expectFailed(.no_device, r.open());
    try testing.expectEqual(1, Probe.now.opens);
    // Another process latches; this Device reads the file again at its next open.
    try r.state.writeLatch();
    try expectFailed(.gate_refused, r.open());
    try testing.expectEqual(1, Probe.now.opens);
    try testing.expectEqual(1, Probe.now.holder_checks);
}

test "open: a latch folder that cannot be written means the device function is not called" {
    var r: Rig = undefined;
    try r.init(no_device_port, own_gate);
    defer r.deinit();
    try r.state.chmod(0o500);
    defer r.state.chmod(0o700) catch {};
    // A process that writes past file modes (root?) would show nothing here.
    if (r.l.folderWritable()) return state_files.test_support.skipPrivileged("a state folder of mode 0500");
    try expectFailed(.gate_refused, r.open());
    try testing.expectEqual(0, Probe.now.opens);
    try testing.expectEqual(0, Probe.now.holder_checks);
    const line = try std.fmt.allocPrint(r.state.arena.allocator(), "ediabasd: the latch folder of {s} cannot be written; the cable is not opened\n", .{r.state.latch_path});
    try testing.expectEqualStrings(line, r.log.written());
    // Writable again: the device function is called.
    try r.state.chmod(0o700);
    r.log.clearRetainingCapacity();
    try expectFailed(.no_device, r.open());
    try testing.expectEqual(1, Probe.now.opens);
    try testing.expectEqualStrings("", r.log.written());
}

test "open: a gate that is not this engine's own means the device function is not called" {
    var r: Rig = undefined;
    try r.init(no_device_port, .{ .rule_version = 1, .list = "ffffffffffff", .matches = false, .problem = "libkline enforces rule v1 where this engine has rule v2" });
    defer r.deinit();
    try expectFailed(.gate_refused, r.open());
    try testing.expectEqual(0, Probe.now.opens);
    try testing.expectEqual(0, Probe.now.holder_checks);
    try testing.expectEqualStrings("ediabasd: the frame gate is not this engine's own (libkline enforces rule v1 where this engine has rule v2); the cable is not opened\n", r.log.written());
}

test "open: another process holding the cable means the device function is not called, and the reason is locked" {
    var r: Rig = undefined;
    try r.init(no_device_port, own_gate);
    defer r.deinit();
    Probe.now.holders = .{ .busy = "screen (pid 42) has the cable open; close it first." };
    try expectFailed(.locked, r.open());
    try testing.expectEqual(1, Probe.now.holder_checks);
    try testing.expectEqual(0, Probe.now.opens);
}

test "open: a holder lookup that fails means the device function is not called" {
    var r: Rig = undefined;
    try r.init(no_device_port, own_gate);
    defer r.deinit();
    // The lookup's own failure is a busy sentence (`holders`); a check that cannot even answer
    // refuses the same way.
    var sentence_arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer sentence_arena.deinit();
    Probe.now.holders = .{ .busy = (try holdersSentence(sentence_arena.allocator(), no_device_port, error.Io)).busy };
    try expectFailed(.locked, r.open());
    Probe.now.holders = .out_of_memory;
    try expectFailed(.locked, r.open());
    try testing.expectEqual(2, Probe.now.holder_checks);
    try testing.expectEqual(0, Probe.now.opens);
}

test "open: no configured port and no single cable is no_device, without a call" {
    var r: Rig = undefined;
    try r.init(null, own_gate);
    defer r.deinit();
    try expectFailed(.no_device, r.open());
    try testing.expectEqual(0, Probe.now.opens);
    try testing.expectEqual(0, Probe.now.holder_checks);
    // ResolvePort's warning, word for word, once for the open.
    try testing.expectEqualStrings("ediabasd: warning: no FTDI K+DCAN cable found\n", r.log.written());
    // A blank port is no port (NativeConfig's IsNullOrEmpty); several cables are none either.
    r.device.cfg.port = "";
    r.device.find = twoCables;
    r.log.clearRetainingCapacity();
    try expectFailed(.no_device, r.open());
    try testing.expectEqual(0, Probe.now.opens);
    try testing.expectEqualStrings("ediabasd: warning: 2 FTDI cables found; set \"port\" in config.json to choose one\n", r.log.written());
    // And the holder check, asked by the engine runner, has no port to look at: none, and it
    // writes no warning (the open that follows does).
    r.log.clearRetainingCapacity();
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    try testing.expectEqual(cable_mod.Holders.none, try r.device.cable().holders(arena.allocator()));
    try testing.expectEqual(0, Probe.now.holder_checks);
    try testing.expectEqualStrings("", r.log.written());
}

test "open: all clear calls the device function once, with the port, recordDir, the default lock folder and latencyMs" {
    var r: Rig = undefined;
    try r.init(no_device_port, own_gate);
    defer r.deinit();
    try expectFailed(.no_device, r.open());
    try testing.expectEqual(1, Probe.now.holder_checks);
    try testing.expectEqual(1, Probe.now.opens);
    try testing.expectEqualStrings(no_device_port, Probe.openedPath());
    try testing.expectEqualStrings("/nowhere/records", Probe.now.record_dir.?);
    try testing.expectEqual(null, Probe.now.lock_dir);
    try testing.expectEqual(16, Probe.now.latency_ms);
    // The port found when none is configured is the one opened.
    r.device.cfg.port = null;
    r.device.find = struct {
        fn one(buf: []u8) Found {
            const p = "/dev/cu.usbserial-TEST";
            @memcpy(buf[0..p.len], p);
            return .{ .count = 1, .path = buf[0..p.len] };
        }
    }.one;
    try expectFailed(.no_device, r.open());
    try testing.expectEqual(2, Probe.now.opens);
    try testing.expectEqualStrings("/dev/cu.usbserial-TEST", Probe.openedPath());
    // The engine runner's holder check asks about the same port.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    _ = try r.device.cable().holders(arena.allocator());
    try testing.expectEqual(3, Probe.now.holder_checks);
    try testing.expectEqualStrings("", r.log.written());
    // latencyMs other than 1 or 16 is unsupported before the device function (a second
    // lock beside the config's own).
    for ([_]u32{ 0, 2, 15, 17, 256 }) |ms| {
        r.device.cfg.latency_ms = ms;
        try expectFailed(.unsupported, r.open());
    }
    r.device.cfg.latency_ms = 1;
    try expectFailed(.no_device, r.open());
    try testing.expectEqual(1, Probe.now.latency_ms);
    try testing.expectEqual(3, Probe.now.opens);
}

/// The monotonic clock a test sets (`Device.monotonic_ms`): milliseconds, moved by hand.
const TestClock = struct {
    var ms: u64 = 1_000;

    fn now(io: std.Io) ?u64 {
        _ = io;
        return ms;
    }
};

/// A Rig on the test clock, for the holder-reuse tests.
fn reuseRig(r: *Rig) !void {
    try r.init(no_device_port, own_gate);
    TestClock.ms = 1_000;
    r.device.monotonic_ms = TestClock.now;
}

/// The engine runner's holder check, as it asks before a request's first live job.
fn check(r: *Rig) !cable_mod.Holders {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    return switch (try r.device.cable().holders(arena.allocator())) {
        .none => .none,
        // The sentence lives in the probe, not the arena.
        .busy => |s| .{ .busy = s },
    };
}

test "open: a check that answered none on the same port less than 100 ms before is the open's own; the open does not scan again" {
    var r: Rig = undefined;
    try reuseRig(&r);
    defer r.deinit();
    try testing.expectEqual(cable_mod.Holders.none, try check(&r));
    try testing.expectEqual(1, Probe.now.holder_checks);
    TestClock.ms += holder_reuse_ms - 1;
    try expectFailed(.no_device, r.open());
    try testing.expectEqual(1, Probe.now.holder_checks);
    try testing.expectEqual(1, Probe.now.opens);
    try testing.expectEqualStrings(no_device_port, Probe.openedPath());
}

test "open: with no check before it, the open scans" {
    var r: Rig = undefined;
    try reuseRig(&r);
    defer r.deinit();
    try expectFailed(.no_device, r.open());
    try testing.expectEqual(1, Probe.now.holder_checks);
    try testing.expectEqual(1, Probe.now.opens);
}

test "open: a check 100 ms old or more is not reused; the open scans" {
    var r: Rig = undefined;
    try reuseRig(&r);
    defer r.deinit();
    _ = try check(&r);
    TestClock.ms += holder_reuse_ms;
    try expectFailed(.no_device, r.open());
    try testing.expectEqual(2, Probe.now.holder_checks);
    // And older still.
    _ = try check(&r);
    TestClock.ms += 60_000;
    try expectFailed(.no_device, r.open());
    try testing.expectEqual(4, Probe.now.holder_checks);
    try testing.expectEqual(2, Probe.now.opens);
}

test "open: a check on one port is not reused by an open that resolves another; the open scans" {
    var r: Rig = undefined;
    try reuseRig(&r);
    defer r.deinit();
    _ = try check(&r);
    r.device.cfg.port = "/dev/does-not-exist-ediabasd-2";
    try expectFailed(.no_device, r.open());
    try testing.expectEqual(2, Probe.now.holder_checks);
    try testing.expectEqualStrings("/dev/does-not-exist-ediabasd-2", Probe.openedPath());
    // A port that only begins as the checked one does is another port too.
    r.device.cfg.port = no_device_port;
    _ = try check(&r);
    r.device.cfg.port = no_device_port ++ "x";
    try expectFailed(.no_device, r.open());
    try testing.expectEqual(4, Probe.now.holder_checks);
}

test "open: a busy check is not remembered; the next open scans and refuses on its own answer" {
    var r: Rig = undefined;
    try reuseRig(&r);
    defer r.deinit();
    Probe.now.holders = .{ .busy = "screen (pid 42) has the cable open; close it first." };
    try testing.expectEqualStrings("screen (pid 42) has the cable open; close it first.", (try check(&r)).busy);
    try expectFailed(.locked, r.open());
    try testing.expectEqual(2, Probe.now.holder_checks);
    try testing.expectEqual(0, Probe.now.opens);
    // A none, then a busy: the busy replaces the none, so the open scans.
    Probe.now.holders = .none;
    _ = try check(&r);
    Probe.now.holders = .{ .busy = "screen (pid 42) has the cable open; close it first." };
    _ = try check(&r);
    try expectFailed(.locked, r.open());
    try testing.expectEqual(5, Probe.now.holder_checks);
    try testing.expectEqual(0, Probe.now.opens);
    // A check that cannot answer is not remembered either.
    Probe.now.holders = .none;
    _ = try check(&r);
    Probe.now.holders = .out_of_memory;
    try testing.expectError(error.OutOfMemory, check(&r));
    try expectFailed(.locked, r.open());
    try testing.expectEqual(8, Probe.now.holder_checks);
    try testing.expectEqual(0, Probe.now.opens);
}

test "open: a clock that cannot be read means nothing is reused; the open scans" {
    var r: Rig = undefined;
    try reuseRig(&r);
    defer r.deinit();
    r.device.monotonic_ms = struct {
        fn none(io: std.Io) ?u64 {
            _ = io;
            return null;
        }
    }.none;
    _ = try check(&r);
    try expectFailed(.no_device, r.open());
    try testing.expectEqual(2, Probe.now.holder_checks);
    // A clock that reads earlier at the open than at the check is not fresh either.
    r.device.monotonic_ms = TestClock.now;
    _ = try check(&r);
    TestClock.ms -= 1;
    try expectFailed(.no_device, r.open());
    try testing.expectEqual(4, Probe.now.holder_checks);
}

test "open: the Device's own clock reads a count that does not go back" {
    // The boot clock (it counts sleep); a test cannot make the machine sleep, so this holds
    // only that it is read and monotonic.
    const first = bootMs(testing.io) orelse return error.TestUnexpectedResult;
    const second = bootMs(testing.io) orelse return error.TestUnexpectedResult;
    try testing.expect(second >= first);
}

test "open: one check serves one open; the second open scans" {
    var r: Rig = undefined;
    try reuseRig(&r);
    defer r.deinit();
    _ = try check(&r);
    try expectFailed(.no_device, r.open());
    try testing.expectEqual(1, Probe.now.holder_checks);
    try expectFailed(.no_device, r.open());
    try testing.expectEqual(2, Probe.now.holder_checks);
    try testing.expectEqual(2, Probe.now.opens);
}

test "open: an open that stops before the holder step still uses up the remembered answer" {
    var r: Rig = undefined;
    try reuseRig(&r);
    defer r.deinit();
    _ = try check(&r);
    // Refused at the gate's identity: no scan, and the check is spent.
    r.device.gate = .{ .rule_version = 1, .list = "ffffffffffff", .matches = false, .problem = "libkline enforces rule v1 where this engine has rule v2" };
    try expectFailed(.gate_refused, r.open());
    try testing.expectEqual(1, Probe.now.holder_checks);
    r.device.gate = own_gate;
    try expectFailed(.no_device, r.open());
    try testing.expectEqual(2, Probe.now.holder_checks);
    // No port at the open: no scan, and the check is spent there too.
    _ = try check(&r);
    r.device.cfg.port = null;
    try expectFailed(.no_device, r.open());
    try testing.expectEqual(3, Probe.now.holder_checks);
    r.device.cfg.port = no_device_port;
    try expectFailed(.no_device, r.open());
    try testing.expectEqual(4, Probe.now.holder_checks);
    try testing.expectEqual(2, Probe.now.opens);
}

test "open: the device function's errors become libkline's reasons" {
    var r: Rig = undefined;
    try r.init(no_device_port, own_gate);
    defer r.deinit();
    for ([_]struct { kline.session.OpenError, kline.session.Reason }{
        .{ error.NoDevice, .no_device },
        .{ error.Locked, .locked },
        .{ error.NotFtdi, .not_ftdi },
        .{ error.Permission, .permission },
        .{ error.Io, .io },
        .{ error.OutOfMemory, .io },
    }) |c| {
        Probe.now.open_error = c[0];
        try expectFailed(c[1], r.open());
    }
    try testing.expectEqual(6, Probe.now.opens);
}

test "holders: the reference's three sentences" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    try testing.expectEqual(cable_mod.Holders.none, try holdersSentence(a, no_device_port, &.{}));
    const one = [_]health.Holder{.{ .pid = 42, .name = "screen" }};
    try testing.expectEqualStrings("screen (pid 42) has the cable open; close it first.", (try holdersSentence(a, no_device_port, &one)).busy);
    const two = [_]health.Holder{ .{ .pid = 42, .name = "screen" }, .{ .pid = 7, .name = "qemu" } };
    try testing.expectEqualStrings("screen (pid 42), qemu (pid 7) have the cable open; close them first.", (try holdersSentence(a, no_device_port, &two)).busy);
    // The lookup's failure, as KlineLibrary.CableHolders' message in CableBusy's sentence.
    try testing.expectEqualStrings("Could not check which processes have the cable open (kline_cable_holders failed for /dev/does-not-exist-ediabasd); nothing was opened.", (try holdersSentence(a, no_device_port, error.Io)).busy);
    // A port that names no device has no holders: the lookup opens nothing and finds none.
    try testing.expectEqual(cable_mod.Holders.none, try holders(testing.io, a, no_device_port));
}
