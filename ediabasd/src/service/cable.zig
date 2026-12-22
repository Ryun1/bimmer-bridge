//! The cable a front gives the job service (task 9): how a session is opened and handed back,
//! who else holds the cable, and what health says of it. Nothing in service/ can tell a device
//! from a recording: both come as this struct.

const std = @import("std");
const live = @import("../link/live.zig");
const Allocator = std.mem.Allocator;

/// EdiabasdHost.CableBusy's answer: nobody else holds the cable, or the sentence that says who
/// does (or that it could not be checked).
pub const Holders = union(enum) { none, busy: []const u8 };

/// What an opener answers (the link's), for the device opener, which is in a module of its own.
pub const OpenResult = live.OpenResult;

/// The cable a front is given.
pub const Cable = struct {
    ctx: *anyopaque,
    /// Opens a session at the first interface call of a request's live job, and takes it back.
    /// It must outlive every Live made from it (ruling P5-R27).
    opener: live.Opener,
    /// NativeEdiabasApi's `_cableBusy`, asked before a request's first live job.
    holdersFn: *const fn (ctx: *anyopaque, arena: Allocator) Allocator.Error!Holders,
    /// What health says of the cable; null: health asks libkline about the device.
    healthFn: ?*const fn (ctx: *anyopaque, arena: Allocator) Allocator.Error!std.json.Value = null,
    /// Called each time the runner makes a request's Live, before it is used (preflight P5-F6):
    /// a recording meant for one request at a time starts again from its first event.
    nextFn: ?*const fn (ctx: *anyopaque) void = null,
    /// Called once when a Live made after `nextFn` is done with the cable (after its last
    /// session is handed back, or when it is dropped unused): ILiveCable.Dispose. A request that
    /// went stuck never ends its Live. Null for a cable with nothing to do then.
    endFn: ?*const fn (ctx: *anyopaque) void = null,

    pub fn holders(self: Cable, arena: Allocator) Allocator.Error!Holders {
        return self.holdersFn(self.ctx, arena);
    }

    pub fn next(self: Cable) void {
        if (self.nextFn) |f| f(self.ctx);
    }

    pub fn end(self: Cable) void {
        if (self.endFn) |f| f(self.ctx);
    }
};
