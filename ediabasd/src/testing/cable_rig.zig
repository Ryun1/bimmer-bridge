//! For the engine runner's tests (service/engine_runner.zig): a cable over a recording, counting
//! the sessions it opens and closes and the Lives made from it, with the holders answer a test
//! sets and an open that fails with a chosen reason. The service's files name no recording
//! module: they reach one only through this file, in tests.

const std = @import("std");
const replay = @import("replay.zig");
const link_cases = @import("link_cases.zig");
const cable_mod = @import("../service/cable.zig");
const live = @import("../link/live.zig");
const Allocator = std.mem.Allocator;
/// The session an opener hands back, as the link's Opener types it (named through the link, so
/// this file names no part of libkline).
const SessionPtr = @typeInfo(@typeInfo(@FieldType(live.Opener, "closeFn")).pointer.child).@"fn".params[1].type.?;

pub const RecordedCable = struct {
    inner: replay.Replay,
    opens: u32 = 0,
    closes: u32 = 0,
    /// How many Lives the runner made (Cable.next), and ended (Cable.end).
    lives: u32 = 0,
    ends: u32 = 0,
    /// `closes` when the last Live ended: every session of a Live is handed back before its end.
    closes_at_end: u32 = 0,
    holders: cable_mod.Holders = .none,
    holder_checks: u32 = 0,
    /// The next `fail_opens` opens fail with this reason (none: they open the recording).
    fail_with: live.Reason = .no_device,
    fail_opens: u32 = 0,
    /// The latency label each session opened gets (a device's open sets one; a recording's
    /// has none).
    label: []const u8 = "",
    /// For the sent-log tests: each session opened logs at most this many frames (libkline's
    /// per-session cap, lowered); null: libkline's own.
    max_frames: ?usize = null,

    /// `path` must outlive the cable.
    pub fn init(gpa: Allocator, io: std.Io, path: []const u8, strict: bool) RecordedCable {
        return .{ .inner = .init(gpa, io, path, .{ .strict = strict }) };
    }

    pub fn deinit(self: *RecordedCable) void {
        self.inner.deinit();
    }

    pub fn cable(self: *RecordedCable) cable_mod.Cable {
        return .{
            .ctx = self,
            .opener = .{ .ctx = self, .openFn = openFn, .closeFn = closeFn },
            .holdersFn = holdersFn,
            .nextFn = nextFn,
            .endFn = endFn,
        };
    }

    /// The recording's first mismatch; null when every call matched.
    pub fn mismatch(self: *const RecordedCable) ?[]const u8 {
        return self.inner.mismatch();
    }

    /// The recording's events not used yet.
    pub fn remaining(self: *const RecordedCable) usize {
        return self.inner.remaining();
    }

    /// Whether the open session's sends and receives are cancelled; null when none is open.
    pub fn sessionCancelled(self: *const RecordedCable) ?bool {
        const s = self.inner.current orelse return null;
        return s.cancelled.load(.acquire);
    }

    fn openFn(ctx: *anyopaque) live.OpenResult {
        const self: *RecordedCable = @ptrCast(@alignCast(ctx));
        if (self.fail_opens > 0) {
            self.fail_opens -= 1;
            return .{ .failed = self.fail_with };
        }
        const r = self.inner.openSession();
        if (r == .session) {
            self.opens += 1;
            r.session.latency_label = self.label;
            if (self.max_frames) |m| r.session.max_frames = m;
        }
        return r;
    }

    fn closeFn(ctx: *anyopaque, session: SessionPtr) void {
        const self: *RecordedCable = @ptrCast(@alignCast(ctx));
        self.closes += 1;
        self.inner.close(session);
    }

    fn holdersFn(ctx: *anyopaque, arena: Allocator) Allocator.Error!cable_mod.Holders {
        const self: *RecordedCable = @ptrCast(@alignCast(ctx));
        self.holder_checks += 1;
        return switch (self.holders) {
            .none => .none,
            .busy => |s| .{ .busy = try arena.dupe(u8, s) },
        };
    }

    fn nextFn(ctx: *anyopaque) void {
        const self: *RecordedCable = @ptrCast(@alignCast(ctx));
        self.lives += 1;
    }

    fn endFn(ctx: *anyopaque) void {
        const self: *RecordedCable = @ptrCast(@alignCast(ctx));
        self.ends += 1;
        self.closes_at_end = self.closes;
    }
};

/// A cable no request may reach (the stdio cases': StdioCasesTests' cable and holder lookup
/// that fail the test if asked): every open and holder lookup is counted, and an open finds no
/// device.
pub const NeverCable = struct {
    opens: u32 = 0,
    holder_checks: u32 = 0,

    pub fn cable(self: *NeverCable) cable_mod.Cable {
        return .{ .ctx = self, .opener = .{ .ctx = self, .openFn = openFn, .closeFn = closeFn }, .holdersFn = holdersFn };
    }

    fn openFn(ctx: *anyopaque) live.OpenResult {
        const self: *NeverCable = @ptrCast(@alignCast(ctx));
        self.opens += 1;
        return .{ .failed = .no_device };
    }

    fn closeFn(ctx: *anyopaque, session: SessionPtr) void {
        _ = ctx;
        _ = session;
    }

    fn holdersFn(ctx: *anyopaque, arena: Allocator) Allocator.Error!cable_mod.Holders {
        _ = arena;
        const self: *NeverCable = @ptrCast(@alignCast(ctx));
        self.holder_checks += 1;
        return .none;
    }
};

/// Writes the events of `json` (a JSON array) as a recording named `name` in `dir`; its path.
pub fn writeRecording(arena: Allocator, io: std.Io, dir: std.Io.Dir, name: []const u8, json: []const u8) ![]const u8 {
    return link_cases.writeRecording(arena, io, dir, name, try link_cases.parseEvents(arena, json));
}
