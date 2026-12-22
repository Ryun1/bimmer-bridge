//! The only place a recording is opened in place of a cable: for tests and the dev runner, never
//! the installed ediabasd (the structure tests in src/structure_test.zig and the symbol check in
//! src/main.zig hold that). It is KlineTransport.Replay's half of the .NET binding
//! (reference/engine/EdiabasLib.Native/KlineTransport.cs:56): the recording, strict or lenient and
//! recorded or not, opened afresh at each connect, with what each session leaves behind kept
//! across sessions.

const std = @import("std");
const kline = @import("kline");
const obd = @import("../link/obd.zig");

/// How the recording is replayed (libkline's ReplayOptions; KlineTransport.Replay's `strict` and
/// `recordDir`).
pub const Options = struct {
    /// Every call must be the recording's next event, with the same values.
    strict: bool = false,
    /// Record the replayed session there, as a device session is recorded.
    record_dir: ?[]const u8 = null,
};

/// A recording to open in place of the cable, one session at a time.
pub const Replay = struct {
    gpa: std.mem.Allocator,
    io: std.Io,
    path: []const u8,
    options: Options,
    /// The session open now; null between a close and the next open.
    current: ?*kline.Session = null,
    opened: u32 = 0,
    /// How many sessions `close` has closed (for the dev runner's tests: one per open).
    closed: u32 = 0,
    /// The first mismatch of a session already closed (owned): a later session never replaces it.
    kept_mismatch: ?[]u8 = null,
    /// The last closed session's events not yet used.
    kept_remaining: usize = 0,
    /// Set when a mismatch's text could not be copied at close.
    lost_mismatch: bool = false,

    /// `path` and `options.record_dir` must outlive the Replay. `io` is for the check `open`
    /// makes of the path.
    pub fn init(gpa: std.mem.Allocator, io: std.Io, path: []const u8, options: Options) Replay {
        return .{ .gpa = gpa, .io = io, .path = path, .options = options };
    }

    /// Opens the recording from its first event (libkline's C replay open, KlineTransport.cs:251).
    /// One session at a time: while one is open, another open is Locked, as a held cable is.
    ///
    /// Only a regular file is a recording (ruling P4-R10 b). libkline's recording open is a plain
    /// open(2) of whatever path it is given (kline/src/recording.zig:144), and opening a serial
    /// device node moves its DTR and RTS lines; so the path is looked at first, a symbolic link
    /// followed and its target judged, and anything but a regular file (a device, a folder, a
    /// pipe) is Io with libkline never called. A missing path is NoDevice, as libkline answers.
    /// A cancel of the job seen during that look is `cancelled`, as libkline answers an open made
    /// while cancelled (re-armed for the job's next cancelation point), never Io.
    /// Not defended: the path changing between this look and libkline's open (a swap of the file
    /// for a device node in that instant). The path comes from a developer (a test, the dev
    /// runner's command line), not from an SGBD or a request, so a swap needs someone already able
    /// to run the developer's commands; libkline checks the file it has opened
    /// itself too (kline/src/recording.zig).
    /// `noinline`: a needle of the installed executable's symbol check (src/main.zig), found by
    /// name in the dev build by src/dev/replay_main.zig's test, ReleaseSafe included.
    pub noinline fn openSession(self: *Replay) obd.OpenResult {
        if (self.current != null) return .{ .failed = .locked };
        switch (look(self.io, self.path)) {
            .file => {},
            .missing => return .{ .failed = .no_device },
            .other => return .{ .failed = .io },
            // The job's cancel, seen during the look (and re-armed there): a cancelled open, as
            // libkline answers an open made while cancelled, never Io (final review A2, Minor 1).
            .canceled => return .{ .failed = .cancelled },
        }
        const s = kline.Session.openReplayOpts(self.gpa, self.path, .{
            .strict = self.options.strict,
            .record_dir = self.options.record_dir,
        }) catch |e| return .{ .failed = kline.session.reasonOf(e) };
        self.current = s;
        self.opened += 1;
        return .{ .session = s };
    }

    /// Closes a session this Replay opened, keeping its first mismatch (unless an earlier session
    /// had one) and its remaining count first (KlineTransport.Disconnect, KlineTransport.cs:272).
    pub fn close(self: *Replay, session: *kline.Session) void {
        if (self.kept_mismatch == null and !self.lost_mismatch) {
            if (session.replayMismatch()) |m| {
                if (self.gpa.dupe(u8, m)) |copy| self.kept_mismatch = copy else |_| self.lost_mismatch = true;
            }
        }
        self.kept_remaining = session.replayRemaining();
        if (self.current == session) self.current = null;
        self.closed += 1;
        session.close();
    }

    /// The opener a link's `Obd` takes.
    pub fn opener(self: *Replay) obd.Opener {
        return .{ .ctx = self, .openFn = openFn, .closeFn = closeFn };
    }

    fn openFn(ctx: *anyopaque) obd.OpenResult {
        const self: *Replay = @ptrCast(@alignCast(ctx));
        return self.openSession();
    }

    fn closeFn(ctx: *anyopaque, session: *kline.Session) void {
        const self: *Replay = @ptrCast(@alignCast(ctx));
        self.close(session);
    }

    /// KlineTransport.ReplayOpens, KlineTransport.cs:65: how many sessions have been opened.
    pub fn opens(self: *const Replay) u32 {
        return self.opened;
    }

    /// KlineTransport.ReplayMismatch, KlineTransport.cs:71: the first mismatch of any session,
    /// the open one's included; null when there is none. Valid until the next call on the Replay.
    pub fn mismatch(self: *const Replay) ?[]const u8 {
        if (self.kept_mismatch) |m| return m;
        if (self.lost_mismatch) return "replay mismatch (no memory for its text)";
        const s = self.current orelse return null;
        return s.replayMismatch();
    }

    /// KlineTransport.ReplayRemaining, KlineTransport.cs:84: the open session's events not yet
    /// used, or the last closed one's.
    pub fn remaining(self: *const Replay) usize {
        const s = self.current orelse return self.kept_remaining;
        return s.replayRemaining();
    }

    /// Closes a session still open (an Obd holding it must not use it again) and frees what was
    /// kept.
    pub fn deinit(self: *Replay) void {
        if (self.current) |s| self.close(s);
        if (self.kept_mismatch) |m| self.gpa.free(m);
        self.* = undefined;
    }
};

/// What a path names, for a recording: a regular file (a symbolic link followed), nothing, or
/// something else (a folder, a device, a pipe), which is never a recording (ruling P4-R10 b).
pub const Kind = enum { file, missing, other };

/// The one check of a recording's path, made before anything opens it: `openSession`'s, and the
/// dev runner's before it reads a recording's text or names one it cannot replay. A cancel seen
/// during the look is `other` here (re-armed): the path is not known to be a recording.
pub fn kindOf(io: std.Io, path: []const u8) Kind {
    return switch (look(io, path)) {
        .file => .file,
        .missing => .missing,
        .other, .canceled => .other,
    };
}

/// `kindOf`'s look, with a cancel told apart: `openSession` answers it as a cancelled open.
fn look(io: std.Io, path: []const u8) enum { file, missing, other, canceled } {
    const stat = std.Io.Dir.cwd().statFile(io, path, .{ .follow_symlinks = true }) catch |e| return switch (e) {
        error.FileNotFound => .missing,
        // A cancel request is the job's, not this path's: re-armed for the next cancelation
        // point (as link/obd.zig's cancelRequested does), and nothing is opened.
        error.Canceled => {
            io.recancel();
            return .canceled;
        },
        else => .other,
    };
    return if (stat.kind == .file) .file else .other;
}

/// A recording's text, at most `max` bytes, for a message about it (the dev runner's strict
/// verdict names the first event left unused). Only a regular file is read (`kindOf`); null
/// for anything else or a read that fails.
pub fn readText(io: std.Io, arena: std.mem.Allocator, path: []const u8, max: usize) ?[]const u8 {
    if (kindOf(io, path) != .file) return null;
    return std.Io.Dir.cwd().readFileAlloc(io, path, arena, .limited(max)) catch null;
}

/// The empty recording a replay with none named replays (Program.cs: an empty file in
/// Path.GetTempPath()): a new file in `folder`, made exclusively (so never another's), removed
/// with `remove`.
pub const EmptyRecording = struct {
    path: []const u8,

    pub fn make(io: std.Io, arena: std.mem.Allocator, folder: []const u8) !EmptyRecording {
        var n: u32 = 0;
        while (true) : (n += 1) {
            var rnd: [8]u8 = undefined;
            io.random(&rnd);
            const name = try std.fmt.allocPrint(arena, "ediabasd-run-empty-{x}.jsonl", .{std.mem.readInt(u64, &rnd, .little)});
            const path = try std.fs.path.join(arena, &.{ folder, name });
            const f = std.Io.Dir.cwd().createFile(io, path, .{ .exclusive = true }) catch |e| switch (e) {
                error.PathAlreadyExists => if (n < 16) continue else return e,
                else => return e,
            };
            f.close(io);
            return .{ .path = path };
        }
    }

    pub fn remove(self: *const EmptyRecording, io: std.Io) void {
        std.Io.Dir.cwd().deleteFile(io, self.path) catch {};
    }
};

// Tests

const testing = std.testing;
const link_cases = @import("link_cases.zig");

test "Replay: each open starts at the first event; one session at a time; the first mismatch is kept across sessions" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const path = try link_cases.writeRecording(a, testing.io, tmp.dir, "r.jsonl", try link_cases.parseEvents(a,
        \\[{"op": "purge"}, {"op": "dtr", "on": true}]
    ));
    var r = Replay.init(testing.allocator, testing.io, path, .{ .strict = true });
    defer r.deinit();
    try testing.expectEqual(0, r.opens());
    try testing.expectEqual(null, r.mismatch());
    // First session: both events used.
    const s1 = r.openSession().session;
    try testing.expectEqual(obd.OpenResult{ .failed = .locked }, r.openSession());
    try testing.expectEqual(.ok, s1.purge());
    try testing.expectEqual(.ok, s1.setDtr(true));
    try testing.expectEqual(0, r.remaining());
    r.close(s1);
    try testing.expectEqual(0, r.remaining());
    // Second session: from the first event again; a mismatch.
    const s2 = r.openSession().session;
    try testing.expectEqual(2, r.opens());
    try testing.expectEqual(2, r.remaining());
    try testing.expectEqual(.replay_mismatch, s2.setDtr(false));
    const first = try a.dupe(u8, r.mismatch().?);
    r.close(s2);
    try testing.expectEqualStrings(first, r.mismatch().?);
    try testing.expectEqual(2, r.remaining());
    // Third session: another mismatch does not replace the first.
    const s3 = r.openSession().session;
    try testing.expectEqual(.replay_mismatch, s3.setRts(true));
    try testing.expectEqualStrings(first, r.mismatch().?);
    r.close(s3);
    try testing.expectEqualStrings(first, r.mismatch().?);
    // A session left open is closed by deinit.
    _ = r.openSession().session;
}

test "Replay: a recording that is not there is NoDevice; a strict one with a receive that says nothing it asked is Io" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const dir = try tmp.dir.realPathFileAlloc(testing.io, ".", a);
    var missing = Replay.init(testing.allocator, testing.io, try std.fs.path.join(a, &.{ dir, "none.jsonl" }), .{});
    defer missing.deinit();
    try testing.expectEqual(obd.OpenResult{ .failed = .no_device }, missing.openSession());
    try testing.expectEqual(0, missing.opens());
    const path = try link_cases.writeRecording(a, testing.io, tmp.dir, "old.jsonl", try link_cases.parseEvents(a,
        \\[{"op": "recv", "hex": "00"}]
    ));
    var old = Replay.init(testing.allocator, testing.io, path, .{ .strict = true });
    defer old.deinit();
    try testing.expectEqual(obd.OpenResult{ .failed = .io }, old.openSession());
}

test "Replay: only a regular file is opened; a device node, a folder or a link to a device is refused before libkline" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const dir = try tmp.dir.realPathFileAlloc(testing.io, ".", a);
    // A character device (safe to look at; never opened here).
    var dev = Replay.init(testing.allocator, testing.io, "/dev/null", .{});
    defer dev.deinit();
    try testing.expectEqual(obd.OpenResult{ .failed = .io }, dev.openSession());
    try testing.expectEqual(0, dev.opens());
    // A folder.
    var folder = Replay.init(testing.allocator, testing.io, dir, .{});
    defer folder.deinit();
    try testing.expectEqual(obd.OpenResult{ .failed = .io }, folder.openSession());
    try testing.expectEqual(0, folder.opens());
    // A link to the device: the target is judged.
    try tmp.dir.symLink(testing.io, "/dev/null", "dev-link.jsonl", .{});
    var to_dev = Replay.init(testing.allocator, testing.io, try std.fs.path.join(a, &.{ dir, "dev-link.jsonl" }), .{});
    defer to_dev.deinit();
    try testing.expectEqual(obd.OpenResult{ .failed = .io }, to_dev.openSession());
    // A link to a recording opens it.
    _ = try link_cases.writeRecording(a, testing.io, tmp.dir, "r.jsonl", &.{});
    try tmp.dir.symLink(testing.io, "r.jsonl", "r-link.jsonl", .{});
    var to_file = Replay.init(testing.allocator, testing.io, try std.fs.path.join(a, &.{ dir, "r-link.jsonl" }), .{});
    defer to_file.deinit();
    try testing.expect(to_file.openSession() == .session);
    try testing.expectEqual(1, to_file.opens());
}

/// What an open made after a wait the job's cancel request ended answers, and whether that
/// request is still armed after it.
const OpenAfterCancel = struct { result: obd.OpenResult, still_cancelled: bool };

/// Waits as a wait opcode does (a cancel request ends it and is re-armed, as clock.System's
/// sleep does), then opens: the request is pending when the path is looked at.
fn openAfterWait(r: *Replay) OpenAfterCancel {
    testing.io.sleep(.fromSeconds(60), .awake) catch testing.io.recancel();
    const result = r.openSession();
    const still_cancelled = if (testing.io.checkCancel()) |_| false else |_| true;
    return .{ .result = result, .still_cancelled = still_cancelled };
}

test "Replay: a cancel seen while the path is looked at is a cancelled open, re-armed, and nothing is opened" {
    // Final review A2, Minor 1: the job's std.Io cancel request fires during the path check.
    // The cancel is the job's, not the path's: the open answers libkline's cancelled (a
    // cancelled job, ruling P4-F2), not Io, and the request stays armed for the job's next
    // cancelation point. Outcome only (ruling P4-R3); a lost request would wait 60 s.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const path = try link_cases.writeRecording(a, testing.io, tmp.dir, "r.jsonl", &.{});
    var r = Replay.init(testing.allocator, testing.io, path, .{});
    defer r.deinit();
    var f = try testing.io.concurrent(openAfterWait, .{&r});
    const got = f.cancel(testing.io);
    try testing.expectEqual(obd.OpenResult{ .failed = .cancelled }, got.result);
    try testing.expect(got.still_cancelled);
    try testing.expectEqual(0, r.opens());
    // The same recording, with no cancel, opens.
    try testing.expect(r.openSession() == .session);
}

test "Replay: a recorded replay writes its session to record_dir" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = testing.tmpDir(.{ .iterate = true });
    defer tmp.cleanup();
    const path = try link_cases.writeRecording(a, testing.io, tmp.dir, "r.jsonl", try link_cases.parseEvents(a,
        \\[{"op": "purge"}]
    ));
    try tmp.dir.createDir(testing.io, "out", .default_dir);
    const out = try std.fs.path.join(a, &.{ try tmp.dir.realPathFileAlloc(testing.io, ".", a), "out" });
    var r = Replay.init(testing.allocator, testing.io, path, .{ .strict = true, .record_dir = out });
    defer r.deinit();
    const s = r.openSession().session;
    try testing.expectEqual(.ok, s.purge());
    r.close(s);
    // One recording, holding the open, the purge and the close.
    var dir = try tmp.dir.openDir(testing.io, "out", .{ .iterate = true });
    defer dir.close(testing.io);
    var it = dir.iterate();
    var files: usize = 0;
    while (try it.next(testing.io)) |entry| {
        files += 1;
        const text = try dir.readFileAlloc(testing.io, entry.name, a, .unlimited);
        try testing.expect(std.mem.indexOf(u8, text, "\"op\":\"purge\"") != null);
        try testing.expect(std.mem.indexOf(u8, text, "\"op\":\"close\"") != null);
    }
    try testing.expectEqual(1, files);
}

test "Replay: a mismatch whose text cannot be kept at close is still reported" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const path = try link_cases.writeRecording(a, testing.io, tmp.dir, "r.jsonl", try link_cases.parseEvents(a,
        \\[{"op": "purge"}]
    ));
    var failing = std.testing.FailingAllocator.init(testing.allocator, .{});
    var r = Replay.init(failing.allocator(), testing.io, path, .{ .strict = true });
    defer r.deinit();
    const s = r.openSession().session;
    try testing.expectEqual(.replay_mismatch, s.setDtr(true));
    // The next allocation (the copy of the mismatch at close) fails.
    failing.fail_index = failing.alloc_index;
    r.close(s);
    try testing.expectEqualStrings("replay mismatch (no memory for its text)", r.mismatch().?);
    // A later session's mismatch does not replace it.
    failing.fail_index = std.math.maxInt(usize);
    const s2 = r.openSession().session;
    try testing.expectEqual(.replay_mismatch, s2.setRts(true));
    try testing.expectEqualStrings("replay mismatch (no memory for its text)", r.mismatch().?);
}
