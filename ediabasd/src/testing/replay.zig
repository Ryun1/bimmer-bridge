//! The only place a recording is opened in place of a cable: for tests and the dev runner, never
//! the installed ediabasd (the structure tests in src/root.zig and the symbol check in
//! src/main.zig hold that). It is KlineTransport.Replay's half of the .NET binding
//! (engine/EdiabasLib.Native/KlineTransport.cs:56): the recording, strict or lenient and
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
    path: []const u8,
    options: Options,
    /// The session open now; null between a close and the next open.
    current: ?*kline.Session = null,
    opened: u32 = 0,
    /// The first mismatch of a session already closed (owned): a later session never replaces it.
    kept_mismatch: ?[]u8 = null,
    /// The last closed session's events not yet used.
    kept_remaining: usize = 0,
    /// Set when a mismatch's text could not be copied at close.
    lost_mismatch: bool = false,

    /// `path` and `options.record_dir` must outlive the Replay.
    pub fn init(gpa: std.mem.Allocator, path: []const u8, options: Options) Replay {
        return .{ .gpa = gpa, .path = path, .options = options };
    }

    /// Opens the recording from its first event (libkline's C replay open, KlineTransport.cs:251).
    /// One session at a time: while one is open, another open is Locked, as a held cable is.
    pub fn open(self: *Replay) obd.OpenResult {
        if (self.current != null) return .{ .failed = .locked };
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
        session.close();
    }

    /// The opener a link's `Obd` takes.
    pub fn opener(self: *Replay) obd.Opener {
        return .{ .ctx = self, .openFn = openFn, .closeFn = closeFn };
    }

    fn openFn(ctx: *anyopaque) obd.OpenResult {
        const self: *Replay = @ptrCast(@alignCast(ctx));
        return self.open();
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
    var r = Replay.init(testing.allocator, path, .{ .strict = true });
    defer r.deinit();
    try testing.expectEqual(0, r.opens());
    try testing.expectEqual(null, r.mismatch());
    // First session: both events used.
    const s1 = r.open().session;
    try testing.expectEqual(obd.OpenResult{ .failed = .locked }, r.open());
    try testing.expectEqual(.ok, s1.purge());
    try testing.expectEqual(.ok, s1.setDtr(true));
    try testing.expectEqual(0, r.remaining());
    r.close(s1);
    try testing.expectEqual(0, r.remaining());
    // Second session: from the first event again; a mismatch.
    const s2 = r.open().session;
    try testing.expectEqual(2, r.opens());
    try testing.expectEqual(2, r.remaining());
    try testing.expectEqual(.replay_mismatch, s2.setDtr(false));
    const first = try a.dupe(u8, r.mismatch().?);
    r.close(s2);
    try testing.expectEqualStrings(first, r.mismatch().?);
    try testing.expectEqual(2, r.remaining());
    // Third session: another mismatch does not replace the first.
    const s3 = r.open().session;
    try testing.expectEqual(.replay_mismatch, s3.setRts(true));
    try testing.expectEqualStrings(first, r.mismatch().?);
    r.close(s3);
    try testing.expectEqualStrings(first, r.mismatch().?);
    // A session left open is closed by deinit.
    _ = r.open().session;
}

test "Replay: a recording that is not there is NoDevice; a strict one with a receive that says nothing it asked is Io" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const dir = try tmp.dir.realPathFileAlloc(testing.io, ".", a);
    var missing = Replay.init(testing.allocator, try std.fs.path.join(a, &.{ dir, "none.jsonl" }), .{});
    defer missing.deinit();
    try testing.expectEqual(obd.OpenResult{ .failed = .no_device }, missing.open());
    try testing.expectEqual(0, missing.opens());
    const path = try link_cases.writeRecording(a, testing.io, tmp.dir, "old.jsonl", try link_cases.parseEvents(a,
        \\[{"op": "recv", "hex": "00"}]
    ));
    var old = Replay.init(testing.allocator, path, .{ .strict = true });
    defer old.deinit();
    try testing.expectEqual(obd.OpenResult{ .failed = .io }, old.open());
}
