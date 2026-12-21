//! What the job service needs of an engine: reference/engine/ediabasd-net's IEdiabasApi as
//! reference/engine/Core/EdiabasService.cs calls it on the native path (apiInit, apiJob,
//! apiState, apiBreak, apiErrorCode/apiErrorText, the result getters, apiEnd), plus the one
//! thing the Zig screen asks that the reference's `_JOBCOMMENTS` did for it: which SGBD file a
//! job of an ECU is screened against, and whether a group must first be resolved at the car.
//!
//! Not here, because a native request never meets them ("What this plan changes in the
//! roadmap"): TryLoad and Unload (a DLL), apiInitExt (an interface name), and the BMW-tool
//! conflict check. apiInit cannot fail on the native engine (NativeEdiabasApi.Init answers true
//! for no interface), so `begin` returns nothing.
//!
//! The engine runner (task 9) implements this over the interpreter; tests use
//! src/testing/scripted_runner.zig.

const std = @import("std");
const error_map = @import("error_map.zig");
const results = @import("../interp/results.zig");
const clock = @import("../interp/clock.zig");
const Allocator = std.mem.Allocator;

/// apiState after a job was started: still running, finished with results, or finished in an
/// error (EDIABAS's API_STATE_ERROR, or API_STATE_BREAK after a cancel).
pub const State = enum { busy, ready, failed };

/// One apiJob. `job` null: resolve the group `ecu` at the car and store its variant; run
/// nothing. `args` is the request's text; the runner turns it into the job's bytes.
pub const Call = struct { ecu: []const u8, job: ?[]const u8, args: []const u8 = "", results: []const u8 = "" };

/// The SGBD a job of an ECU is screened against: a file of the Ecu folder (the ECU's own .prg,
/// or a group's stored variant), or `at_car`: the ECU is a group whose variant is not known yet.
pub const File = union(enum) { file: []const u8, at_car };

/// A job the runner did not run because the job policy refuses it for the variant a group
/// resolved to (README D70): the rule, and the variant as the car named it.
pub const Refused = struct { rule: []const u8, ecu: []const u8 };

/// One frame the request handed to the cable, as libkline logged it before writing it (S5): the
/// concept in force (null: none), the whole frame, and whether it was written whole.
pub const Frame = struct {
    concept: ?u32,
    bytes: []const u8,
    status: Status,

    pub const Status = enum { sent, failed, cancelled };
};

/// What a request sent (S5, README D73). `live`: a cable session was opened during it.
/// `complete`: false when the frames cannot all be listed (the request went stuck, whose worker
/// still owns its session; or more than 4096 frames). `frames`: every frame of every session of
/// the request, in order.
pub const SentRecord = struct {
    live: bool,
    complete: bool,
    frames: []const Frame = &.{},

    /// A request that opened no session: nothing was sent.
    pub const none: SentRecord = .{ .live = false, .complete = true };
    /// A request that went stuck: what it sent cannot be read.
    pub const stuck: SentRecord = .{ .live = true, .complete = false };
};

pub const Runner = struct {
    ctx: *anyopaque,
    vtable: *const VTable,

    pub const VTable = struct {
        /// apiInit: a new request.
        begin: *const fn (ctx: *anyopaque) void,
        /// The SGBD a job of `ecu` is screened against, allocated in `arena`.
        file: *const fn (ctx: *anyopaque, arena: Allocator, ecu: []const u8) Allocator.Error!File,
        /// apiJob: returns at once; the job runs until `state` is not busy.
        start: *const fn (ctx: *anyopaque, call: Call) void,
        /// apiState.
        state: *const fn (ctx: *anyopaque) State,
        /// The service's wait between two reads of `state` (README D74): returns once the job is
        /// no longer busy, or once `ms` have passed on `clk` (the service's clock), whichever
        /// comes first. A runner its job cannot wake sleeps `clk` for `ms`, as the reference's
        /// poll did. The service reads `state` and its clock again after every wait, so a wait
        /// that returns early costs one more read, never a different answer.
        wait: *const fn (ctx: *anyopaque, clk: clock.Clock, ms: u64) void,
        /// apiBreak.
        cancel: *const fn (ctx: *anyopaque) void,
        /// apiErrorCode and apiErrorText of the job that ended in an error, or whose results
        /// could not be read. The text is the runner's until its next call.
        failure: *const fn (ctx: *anyopaque) error_map.EngineError,
        /// The finished job's result sets, set 0 first; null when they cannot be read
        /// (apiResultSets is false). The runner's until its next call.
        sets: *const fn (ctx: *anyopaque) ?[]const results.Set,
        /// Set when the job ended failed because the policy refuses it for the group's
        /// variant (README D70); valid as `failure` is. The runner's until its next call.
        refused: *const fn (ctx: *anyopaque) ?Refused,
        /// apiEnd. Not null when a frame-gate refusal had latched the cable by the request's end,
        /// in ENDE or in any earlier job of the request: the service then fails the whole request
        /// as frame_refused (README D69). The text is the runner's until its next call.
        end: *const fn (ctx: *anyopaque) ?error_map.EngineError,
        /// What the request sent, read after `end` (or, for a request that went stuck, in its
        /// place). The frames are the runner's until its next `begin`.
        sent: *const fn (ctx: *anyopaque) SentRecord,
    };

    pub fn begin(self: Runner) void {
        self.vtable.begin(self.ctx);
    }

    pub fn file(self: Runner, arena: Allocator, ecu: []const u8) Allocator.Error!File {
        return self.vtable.file(self.ctx, arena, ecu);
    }

    pub fn start(self: Runner, call: Call) void {
        self.vtable.start(self.ctx, call);
    }

    pub fn state(self: Runner) State {
        return self.vtable.state(self.ctx);
    }

    pub fn wait(self: Runner, clk: clock.Clock, ms: u64) void {
        self.vtable.wait(self.ctx, clk, ms);
    }

    pub fn cancel(self: Runner) void {
        self.vtable.cancel(self.ctx);
    }

    pub fn failure(self: Runner) error_map.EngineError {
        return self.vtable.failure(self.ctx);
    }

    pub fn sets(self: Runner) ?[]const results.Set {
        return self.vtable.sets(self.ctx);
    }

    pub fn refused(self: Runner) ?Refused {
        return self.vtable.refused(self.ctx);
    }

    pub fn end(self: Runner) ?error_map.EngineError {
        return self.vtable.end(self.ctx);
    }

    pub fn sent(self: Runner) SentRecord {
        return self.vtable.sent(self.ctx);
    }
};
