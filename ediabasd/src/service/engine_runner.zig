//! The engine runner (plan 5, task 9): the job service's `runner_mod.Runner` on the native engine, a
//! port of reference/engine/ediabasd-net/NativeEdiabasApi.cs. An offline engine for jobs whose name starts
//! with '_' (made once, kept for the process), a live engine made fresh for each request on a
//! Live over the front's cable, and one worker thread per job.
//!
//! Finished means joined: the worker publishes its outcome as its last act and touches nothing
//! of the runner afterwards; `end` and `deinit` join a worker whose outcome is published, then
//! run ENDE (closing the live engine), latch what the cable refused (job ENDE) and close the
//! cable. A worker that has not published is a stuck request: nothing is joined, closed or
//! freed (preflight P5-F4), and the process exits.
//!
//! Threads: everything but the worker's run happens on the request thread, and only while no
//! worker runs: engines are made and disposed there (SharedMemory has no lock), the request's
//! memory is reset there, and publish and join order the worker's writes before the request
//! thread's reads. `cancel` is the one call made while a worker runs: it sets the interpreter's
//! flag and cancels the cable (Live.cancel, under the link's handle lock).

const std = @import("std");
const builtin = @import("builtin");
const Allocator = std.mem.Allocator;
const runner_mod = @import("runner.zig");
const error_map = @import("error_map.zig");
const request = @import("request.zig");
const cable_mod = @import("cable.zig");
const latch = @import("../latch.zig");
const policy = @import("../policy.zig");
const variants = @import("../variants.zig");
const ecu_folder = @import("../ecu_folder.zig");
const engine = @import("../interp/engine.zig");
const clock = @import("../interp/clock.zig");
const container = @import("../interp/container.zig");
const iface = @import("../interp/iface.zig");
const iface_offline = @import("../interp/iface_offline.zig");
const machine = @import("../interp/machine.zig");
const errors = @import("../interp/errors.zig");
const props = @import("../interp/props.zig");
const results = @import("../interp/results.zig");
const run = @import("../interp/run.zig");
const live = @import("../link/live.zig");
const win1252 = @import("../win1252.zig");

const native = error_map.native;

pub const Options = struct {
    io: std.Io,
    gpa: Allocator,
    /// The Ecu folder: both engines serve it, and the group check reads it.
    ecu_path: []const u8,
    cable: cable_mod.Cable,
    latch: *latch.Latch,
    /// The job policy, for the check of a group's variant (README D70). The front points it at
    /// its own policy before each request (the Front moves once init returns).
    policy: *const policy.Policy,
    variants_path: []const u8,
    /// NativeEdiabasApi's traceDir: each live job's instruction lines go to `<trace_dir>/ifh.trc`.
    trace_dir: ?[]const u8 = null,
    /// The interpreter's clock; the runner gives the engines this clock with its sleeps cut into
    /// slices that end early on a cancel (preflight P5-F7).
    clock: clock.Clock,
    /// Warnings (the variant cache's); one lock with every other writer of the same log.
    log: ?*std.Io.Writer = null,
    /// How long `end` waits for ENDE before the request is stuck (preflight P5-F8): the service's
    /// grace after a break. Real time (the Io's awake clock), not `clock`: ENDE runs on the
    /// worker, which owns the engine and its clock while it runs, and the request thread waits
    /// for its outcome on an event. Null: no deadline (tests, ruling P5-R28: no test's outcome
    /// may hang on a real-time bound that includes a thread start).
    ende_grace_ms: ?u64 = 10_000,
};

/// The longest single sleep of a job: a cancel is seen within one (preflight P5-F7).
pub const sleep_slice_ms = 50;
/// The most one job's trace may write to ifh.trc (preflight P5-F9).
pub const trace_cap_bytes: u64 = 64 * 1024 * 1024;
/// The job the reference ran when the screen resolved a group at the car (EdiabasService's
/// `_JOBCOMMENTS` read): the job a refusal there is latched with.
const resolution_job = "_JOBCOMMENTS";
/// What a latch that could not be read for want of memory answers (ruling P5-R20 c): latched.
pub const latch_unknown_text = "The refusal latch could not be read (out of memory): the cable is not used, as if a refusal were latched.";
/// NativeEdiabasApi's variant_changed sentence (:375).
const variant_changed_fmt = "{s} is {s} on this car, but its job was checked against {s} (remembered from an earlier session). The job was not run. {s} is remembered now: run the same call once more.";

const sys_0000: errors.Code = @enumFromInt(90);
const ifh_0003: errors.Code = @enumFromInt(13);

/// For tests only: called by the worker before it runs a job, and after it has published.
pub const TestHooks = struct {
    ctx: *anyopaque,
    before_run: ?*const fn (ctx: *anyopaque) void = null,
    after_publish: ?*const fn (ctx: *anyopaque) void = null,
};

/// One engine, its Ecu folder handle and loader, and for the live one its Live and trace sink.
/// Heap-allocated: the Live's address is the interface's for its whole life (ruling P5-R27).
const Box = struct {
    arena: std.heap.ArenaAllocator,
    cache: std.heap.ArenaAllocator,
    dir: std.Io.Dir,
    loader: container.DirLoader,
    offline: iface_offline.Offline,
    cable_live: ?live.Live,
    trace: ?Trace,
    e: engine.Engine,
};

/// What a job came to: published by the worker as its last act.
const Outcome = struct {
    state: runner_mod.State = .ready,
    /// NativeEdiabasApi's Break: the job ended while cancelled. Its error is none, and the
    /// cable's reason does not replace it (MapCableReason leaves a state other than Error).
    broke: bool = false,
    code: u32 = 0,
    text: []const u8 = "",
    sets: ?[]const results.Set = null,
    /// Not run: the policy refuses the job for the group's variant (README D70). The rule
    /// (static) and the variant as the car named it (in the job's memory).
    refused_rule: ?[]const u8 = null,
    refused_ecu: ?[]const u8 = null,
};

/// What `start` hands the worker.
const Plan = struct {
    kind: enum { job, resolve, ende },
    ecu: []const u8 = "",
    job: []const u8 = "",
    args: []const u8 = "",
    results: []const u8 = "",
    /// The engine the job runs on, and the live one when the job uses the cable.
    ed: ?*engine.Engine = null,
    live_box: ?*Box = null,
    /// The .grp's SHA-256 (lower-case hex) when `ecu` is a group.
    group_hash: ?[]const u8 = null,
    /// The cached variant an underscore job on a group runs on.
    variant: ?[]const u8 = null,
    /// The variant `file` answered for this group in this request, for a live job.
    screened: ?[]const u8 = null,
};

/// For tests: see `EngineRunner.box_probe`.
pub const BoxProbe = struct {
    ctx: *anyopaque,
    f: *const fn (ctx: *anyopaque, r: *EngineRunner, at: At) void,

    pub const At = enum { read, cancel, clear };
};

pub const EngineRunner = struct {
    options: Options,
    /// SharedDataDict, one per process.
    shared: machine.SharedMemory,
    /// AbortJobFunc and the clock's slices: set by `cancel`, cleared by `start` and before ENDE.
    abort: std.atomic.Value(bool) = .init(false),
    /// Set by endRequest: what latched the cable by the request's end (`end`'s answer), null
    /// when nothing did.
    end_refused: ?live.Reason = null,
    /// What this request sent (S5): set by `begin` (nothing) and by the request's end (the
    /// Live's frames, copied into `request_arena`). `sent` answers it.
    sent_record: runner_mod.SentRecord = .none,
    offline_box: ?*Box = null,
    /// The request's live engine and its Live. Set and cleared on the request thread, each time
    /// under `box_lock`, which `cancel` also holds while it reads the pointer and cancels the
    /// Live (ruling P5-R32): a cancel from another thread never meets a box being cleared and
    /// freed. Lock order: `box_lock`, then the link's handle lock (inside Live.cancel); neither
    /// is held across a send, a receive or a job.
    live_box: ?*Box = null,
    box_lock: std.Io.Mutex = .init,
    /// The last ended request's latency label (libkline's, static).
    last_latency: ?[]const u8 = null,
    /// For tests: called where `cancel` reads the box, where it cancels the Live, and where the
    /// request's end clears it (ruling P5-R32), each with `box_lock` held.
    box_probe: ?BoxProbe = null,
    /// For tests: how many boxes `destroyBox` has freed (a box freed before it is cleared is
    /// seen by the clear probe).
    boxes_freed: if (builtin.is_test) u32 else void = if (builtin.is_test) 0 else {},
    /// The request's memory: `screened` and the live job's names. Reset by `begin`.
    request_arena: std.heap.ArenaAllocator,
    /// The job's memory: its plan, failure text and anything the worker copies. Reset by `start`.
    job_arena: std.heap.ArenaAllocator,
    /// The variant each group of this request ran or was screened on, by its name upper-cased.
    screened: std.StringHashMapUnmanaged([]const u8) = .empty,
    /// NativeEdiabasApi's _liveEcu and _liveJob: the latch's ecu and job.
    live_ecu: ?[]const u8 = null,
    live_job: ?[]const u8 = null,
    worker: ?std.Thread = null,
    /// Set by the worker as its last act; the request thread reads the outcome after it.
    published: std.atomic.Value(bool) = .init(true),
    /// Set by the worker just before `published`; reset by `spawn` before the next worker
    /// starts. What `wait` and the request's end (`waitPublished`) block on.
    done: std.Io.Event = .unset,
    outcome: Outcome = .{},
    /// A job or ENDE did not finish: nothing more is joined, closed or freed.
    is_stuck: bool = false,
    trace_cap: u64 = trace_cap_bytes,
    test_hooks: ?TestHooks = null,
    /// For tests: set by the request thread just before it joins a worker (finished means
    /// joined: a test releases a held worker only once the join is waiting).
    joining: std.Io.Event = .unset,
    /// For tests: the allocator `Latch.current` reads the latch file with (ruling P5-R20 c).
    latch_allocator: ?Allocator = null,
    /// For tests: engine options the runner does not set (a step limit).
    max_steps: ?u64 = null,
    /// For tests: the worker's thread cannot be started (ruling P5-R43).
    spawn_fails: if (builtin.is_test) bool else void = if (builtin.is_test) false else {},
    /// For tests: the service's waits on a clock with an Io (`wait`), how many of them ended
    /// with the outcome published, and an event `wait` sets as each one begins.
    waits: if (builtin.is_test) u32 else void = if (builtin.is_test) 0 else {},
    waits_published: if (builtin.is_test) u32 else void = if (builtin.is_test) 0 else {},
    wait_begun: if (builtin.is_test) std.Io.Event else void = if (builtin.is_test) .unset else {},

    pub fn init(options: Options) EngineRunner {
        return .{
            .options = options,
            .shared = .init(options.gpa),
            .request_arena = .init(options.gpa),
            .job_arena = .init(options.gpa),
        };
    }

    pub fn runner(self: *EngineRunner) runner_mod.Runner {
        return .{ .ctx = self, .vtable = &vtable };
    }

    const vtable: runner_mod.Runner.VTable = .{
        .begin = begin,
        .file = file,
        .start = start,
        .state = state,
        .wait = wait,
        .cancel = cancelFn,
        .failure = failure,
        .sets = sets,
        .refused = refused,
        .end = end,
        .sent = sent,
    };

    /// KlineTransport.LastOpenLatency: the last live session's open, kept after its request
    /// ended (the reference's is process-wide); null before any open with a label.
    pub fn latency(self: *const EngineRunner) ?[]const u8 {
        if (self.live_box) |b| if (b.cable_live.?.latency()) |l| return l;
        return self.last_latency;
    }

    /// A job or ENDE did not finish: the request is stuck.
    pub fn stuck(self: *const EngineRunner) bool {
        return self.is_stuck;
    }

    /// NativeEdiabasApi.LatchIfRefused(): before a stuck exit, from the request thread, with the
    /// running job's ecu and job. As the reference, it reads the cable's reason while the stuck
    /// job may still be running; a refusal is latched at the refusal itself in any case.
    pub fn latchIfRefused(self: *EngineRunner) void {
        const b = self.live_box orelse return;
        self.latchFrom(&b.cable_live.?, self.live_ecu, self.live_job, .at_exit);
    }

    /// NativeEdiabasApi.Dispose: a job still running is left alone, with everything it can
    /// reach (preflight P5-F4); otherwise the worker is joined, the live engine ended as `end`
    /// ends it, and the offline engine disposed. Safe to call again after a stuck answer.
    pub fn deinit(self: *EngineRunner) void {
        if (!self.published.load(.acquire)) {
            self.is_stuck = true;
            return;
        }
        self.endRequest();
        if (self.is_stuck) return;
        if (self.offline_box) |b| {
            b.e.close() catch {};
            self.destroyBox(b);
            self.offline_box = null;
        }
        self.request_arena.deinit();
        self.job_arena.deinit();
        self.shared.deinit();
    }

    fn of(ctx: *anyopaque) *EngineRunner {
        return @ptrCast(@alignCast(ctx));
    }

    // ---- the runner seam ------------------------------------------------------------------

    /// apiInit: a request starts with no live engine; the offline engine is replaced when it no
    /// longer serves the Ecu folder (a job's EcuPath must not outlive the request).
    fn begin(ctx: *anyopaque) void {
        const self = of(ctx);
        if (self.is_stuck) return;
        self.endRequest();
        if (self.is_stuck) return;
        self.screened = .empty;
        self.live_ecu = null;
        self.live_job = null;
        _ = self.request_arena.reset(.retain_capacity);
        self.sent_record = .none;
        if (self.offline_box) |old| {
            if (!servesFolder(&old.e, self.options.ecu_path)) {
                // The new engine first, so the shared memory is not emptied by the old one's
                // detach.
                self.offline_box = self.makeBox(.offline) catch null;
                old.e.close() catch {};
                self.destroyBox(old);
            }
        }
    }

    /// The file `ecu` is screened against: not a group, itself; a group, the variant this
    /// request ran or was screened on, else the variant cache's, else at_car. A .grp that cannot
    /// be read is answered as itself: the screen never reads a group as an SGBD and fails closed.
    fn file(ctx: *anyopaque, arena: Allocator, ecu: []const u8) Allocator.Error!runner_mod.File {
        const self = of(ctx);
        const hash = (self.groupHash(arena, ecu) catch |e| switch (e) {
            error.OutOfMemory => return error.OutOfMemory,
            error.Unreadable => return .{ .file = ecu },
        }) orelse return .{ .file = ecu };
        if (self.screenedFor(ecu)) |v| return .{ .file = v };
        const v = try variants.lookup(self.options.io, arena, self.options.variants_path, ecu, hash) orelse return .at_car;
        try self.putScreened(ecu, v);
        return .{ .file = self.screenedFor(ecu) orelse v };
    }

    /// NativeEdiabasApi.Job (:240), in its order.
    fn start(ctx: *anyopaque, call: runner_mod.Call) void {
        const self = of(ctx);
        if (self.is_stuck or !self.published.load(.acquire)) return;
        self.joinFinished();
        _ = self.job_arena.reset(.retain_capacity);
        self.abort.store(false, .release);
        self.outcome = .{};
        const planned = self.plan(call) catch |e| switch (e) {
            error.OutOfMemory => return self.publishNow(.{ .state = .failed, .code = @intFromEnum(sys_0000), .text = errors.text(sys_0000) }),
        };
        switch (planned) {
            .fail => |o| self.publishNow(o),
            .run => |p| self.spawn(p),
        }
    }

    fn state(ctx: *anyopaque) runner_mod.State {
        const self = of(ctx);
        if (!self.published.load(.acquire)) return .busy;
        return self.outcome.state;
    }

    /// The service's wait between two reads of `state` (README D74). On a clock with an Io
    /// (System's, whose time is that Io's awake clock) it blocks on `done` until the outcome is
    /// published or `ms` of that time have passed: a job that ends at once is seen at once, not
    /// at the next poll. `done` is set just before `published`, so a wake there finds the
    /// outcome or yields until the worker's next store makes it visible; `spawn` resets `done`
    /// before the next worker starts, so no wait sees an earlier job's signal. The worker's
    /// order stays signal-then-store: with the store first, the request thread could see the
    /// outcome, join and start the next job (`spawn` resetting `done`) before the old worker's
    /// late `set`, which would then stand as the new job's signal. A std.Io cancel
    /// ends the wait and is re-armed, as System's sleep does. On a clock with no Io (a test's,
    /// whose sleep decides how its time passes) it is the clock's sleep, as the poll was.
    fn wait(ctx: *anyopaque, clk: clock.Clock, ms: u64) void {
        const self = of(ctx);
        const io = clk.io orelse return clk.sleep(ms);
        if (builtin.is_test) {
            self.waits += 1;
            self.wait_begun.set(io);
        }
        const until = std.Io.Clock.awake.now(io).toMilliseconds() +| @as(i64, @intCast(@min(ms, std.math.maxInt(i32))));
        while (!self.published.load(.acquire)) {
            const left = until - std.Io.Clock.awake.now(io).toMilliseconds();
            if (left <= 0) return;
            if (self.done.isSet()) {
                // The worker is between its signal and its store (it may be preempted there on a
                // loaded machine): yield until the store, but never past the deadline, which
                // the check above makes on every turn ("D74: a signal with no outcome …").
                std.Thread.yield() catch {};
                continue;
            }
            self.done.waitTimeout(io, .{ .duration = .{ .raw = .fromMilliseconds(left), .clock = .awake } }) catch |e| switch (e) {
                error.Timeout => {},
                error.Canceled => {
                    io.recancel();
                    return;
                },
            };
        }
        if (builtin.is_test) self.waits_published += 1;
    }

    /// NativeEdiabasApi.Break: the interpreter's flag (seen between instructions and by the
    /// clock's slices), then the cable's cancel (a send or receive in progress returns).
    fn cancelFn(ctx: *anyopaque) void {
        const self = of(ctx);
        // Break: `if (_state != ApiState.Busy) return;`
        if (self.published.load(.acquire)) return;
        self.abort.store(true, .release);
        const io = self.options.io;
        self.box_lock.lockUncancelable(io);
        defer self.box_lock.unlock(io);
        if (self.readLiveBox()) |b| {
            if (builtin.is_test) if (self.box_probe) |p| p.f(p.ctx, self, .cancel);
            b.cable_live.?.cancel();
        }
    }

    /// `live_box`, as `cancel` reads it (under `box_lock`; the probe sees where).
    fn readLiveBox(self: *EngineRunner) ?*Box {
        if (builtin.is_test) if (self.box_probe) |p| p.f(p.ctx, self, .read);
        return self.live_box;
    }

    fn failure(ctx: *anyopaque) error_map.EngineError {
        const self = of(ctx);
        if (!self.published.load(.acquire)) return .{ .code = 0, .text = "" };
        return .{ .code = self.outcome.code, .text = self.outcome.text };
    }

    fn sets(ctx: *anyopaque) ?[]const results.Set {
        const self = of(ctx);
        if (!self.published.load(.acquire)) return null;
        return self.outcome.sets;
    }

    fn refused(ctx: *anyopaque) ?runner_mod.Refused {
        const self = of(ctx);
        if (!self.published.load(.acquire)) return null;
        const rule = self.outcome.refused_rule orelse return null;
        return .{ .rule = rule, .ecu = self.outcome.refused_ecu orelse "" };
    }

    fn end(ctx: *anyopaque) ?error_map.EngineError {
        const self = of(ctx);
        self.endRequest();
        const reason = self.end_refused orelse return null;
        return .{ .code = native.gate_refused, .text = switch (reason) {
            .not_recorded => "(libkline: not_recorded)",
            else => "(libkline: gate_refused)",
        } };
    }

    /// What the request sent (S5). A request that went stuck (or whose job still runs): its
    /// worker owns the session, so its frames cannot be read.
    fn sent(ctx: *anyopaque) runner_mod.SentRecord {
        const self = of(ctx);
        if (self.is_stuck or !self.published.load(.acquire)) return .stuck;
        return self.sent_record;
    }

    // ---- the request's end ------------------------------------------------------------------

    /// DisposeLive (:152), after the join the reference's Dispose lacked before 154ebf4: a
    /// published worker is joined; then ENDE runs on a worker within the grace (preflight P5-F8:
    /// an ENDE that does not finish makes the request stuck, nothing closed); the cable's refusal
    /// is latched with job ENDE; the Live closes the session, from one place on every way out.
    /// A cable latched by then is `end`'s answer (D69).
    fn endRequest(self: *EngineRunner) void {
        self.end_refused = null;
        if (self.is_stuck) return;
        if (!self.published.load(.acquire)) {
            self.is_stuck = true;
            self.sent_record = .stuck;
            return;
        }
        self.joinFinished();
        const b = self.live_box orelse return;
        self.live_job = "ENDE";
        _ = self.job_arena.reset(.retain_capacity);
        self.outcome = .{};
        // A cancelled job leaves the flag set; ENDE runs with its full waits, as upstream's
        // Dispose drops AbortJobFunc before it. Nothing cancels ENDE: cancel is reached only
        // from the service's break, during a job.
        self.abort.store(false, .release);
        self.spawn(.{ .kind = .ende, .live_box = b, .ed = &b.e });
        if (!self.waitPublished(self.options.ende_grace_ms orelse std.math.maxInt(u64))) {
            self.is_stuck = true;
            self.sent_record = .stuck;
            return;
        }
        self.joinFinished();
        self.latchFrom(&b.cable_live.?, self.live_ecu, "ENDE", .synced);
        // The cable's reason is sticky once latched (Obd.lastReason), so this is any refusal of
        // the request: ENDE's, or a job's that the job's own answer did not carry (a timeout).
        const reason = b.cable_live.?.lastReason();
        self.end_refused = if (live.latches(reason)) reason else null;
        if (b.cable_live.?.latency()) |l| self.last_latency = l;
        // The session is handed back first, so its frames are in the Live's (S5).
        b.cable_live.?.close();
        self.sent_record = self.copySent(&b.cable_live.?);
        self.setLiveBox(null);
        self.destroyBox(b);
    }

    /// The Live's sent frames, copied into `request_arena` (the Live's own memory is freed with
    /// its box). No memory for the copy: the record says it is incomplete.
    fn copySent(self: *EngineRunner, l: *const live.Live) runner_mod.SentRecord {
        const a = self.request_arena.allocator();
        const from = l.sentFrames();
        const incomplete: runner_mod.SentRecord = .{ .live = l.wasLive(), .complete = false };
        const frames = a.alloc(runner_mod.Frame, from.len) catch return incomplete;
        for (from, frames) |f, *d| d.* = .{
            .concept = f.concept,
            .bytes = a.dupe(u8, f.bytes) catch return incomplete,
            .status = switch (f.status) {
                .sent => .sent,
                .failed => .failed,
                .cancelled => .cancelled,
            },
        };
        return .{ .live = l.wasLive(), .complete = l.sentComplete(), .frames = frames };
    }

    /// Whether the outcome is published within `ms` of real time (the engine's own time may be
    /// a fixed clock's); maxInt(u64): no deadline.
    fn waitPublished(self: *EngineRunner, ms: u64) bool {
        const io = self.options.io;
        if (ms == std.math.maxInt(u64)) {
            while (!self.published.load(.acquire)) self.done.waitUncancelable(io);
            return true;
        }
        const until = std.Io.Clock.awake.now(io).toMilliseconds() +| @as(i64, @intCast(@min(ms, std.math.maxInt(i32))));
        while (!self.published.load(.acquire)) {
            const left = until - std.Io.Clock.awake.now(io).toMilliseconds();
            if (left <= 0) return self.published.load(.acquire);
            self.done.waitTimeout(io, .{ .duration = .{ .raw = .fromMilliseconds(left), .clock = .awake } }) catch {};
        }
        return true;
    }

    /// Sets or clears `live_box` under `box_lock` (ruling P5-R32). The box is made before and
    /// freed after, outside the lock.
    fn setLiveBox(self: *EngineRunner, b: ?*Box) void {
        const io = self.options.io;
        self.box_lock.lockUncancelable(io);
        defer self.box_lock.unlock(io);
        if (builtin.is_test and b == null) if (self.box_probe) |p| p.f(p.ctx, self, .clear);
        self.live_box = b;
    }

    fn joinFinished(self: *EngineRunner) void {
        if (!self.published.load(.acquire)) return;
        if (self.worker) |t| {
            if (builtin.is_test) self.joining.set(self.options.io);
            t.join();
            self.worker = null;
        }
    }

    // ---- planning a start (the request thread) ---------------------------------------------

    const Planned = union(enum) { fail: Outcome, run: Plan };

    fn plan(self: *EngineRunner, call: runner_mod.Call) Allocator.Error!Planned {
        const a = self.job_arena.allocator();
        const resolve_only = call.job == null;
        const job = call.job orelse resolution_job;
        const offline = !resolve_only and job.len > 0 and job[0] == '_';
        var p: Plan = .{
            .kind = if (resolve_only) .resolve else .job,
            .ecu = try a.dupe(u8, call.ecu),
            .job = try a.dupe(u8, job),
            .args = try request.argBytes(a, call.args),
            .results = try a.dupe(u8, call.results),
        };

        p.group_hash = self.groupHash(a, call.ecu) catch |e| switch (e) {
            error.OutOfMemory => return error.OutOfMemory,
            // Ruling P5-R25: a group check that cannot decide runs nothing.
            error.Unreadable => return .{ .fail = sysFailure() },
        };
        if (p.group_hash) |h| {
            if (offline) {
                p.variant = try variants.lookup(self.options.io, a, self.options.variants_path, call.ecu, h);
                if (p.variant) |v| try self.putScreened(call.ecu, v);
            }
        }

        // A live resolution of the group (a live job, an underscore job with no cached variant,
        // the screen's resolution) needs the live engine; everything else runs offline.
        // NativeEdiabasApi's NeedsCar (9006, an underscore job on a group with no cached
        // variant while the request is not live) is not here: the Zig runner serves only job and
        // jobs requests, which are always live, so such a job resolves the group at the car.
        const resolve_live = resolve_only or (p.group_hash != null and (!offline or p.variant == null));
        const uses_cable = !offline or resolve_live;
        if (uses_cable) {
            if (self.latchedText(self.latch_allocator orelse a)) |text| return .{ .fail = .{ .state = .failed, .code = native.gate_refused, .text = text } };
            if (self.live_box == null) switch (try self.options.cable.holders(a)) {
                .busy => |sentence| return .{ .fail = .{ .state = .failed, .code = native.locked, .text = try a.dupe(u8, sentence) } },
                .none => {},
            };
            if (self.live_box == null) self.setLiveBox(self.makeBox(.live) catch |e| switch (e) {
                error.OutOfMemory => return error.OutOfMemory,
                error.FolderUnreadable => return .{ .fail = sysFailure() },
            });
            const ra = self.request_arena.allocator();
            self.live_ecu = try ra.dupe(u8, call.ecu);
            self.live_job = try ra.dupe(u8, job);
            p.live_box = self.live_box;
            // The cable serves every job of the request: its reason is this job's own from here.
            self.live_box.?.cable_live.?.clearReason();
        }
        if (offline) {
            if (self.offline_box == null) self.offline_box = self.makeBox(.offline) catch |e| switch (e) {
                error.OutOfMemory => return error.OutOfMemory,
                error.FolderUnreadable => return .{ .fail = sysFailure() },
            };
            p.ed = &self.offline_box.?.e;
        } else {
            p.ed = &self.live_box.?.e;
        }
        if (p.group_hash != null and !offline) p.screened = self.screenedFor(call.ecu);
        return .{ .run = p };
    }

    fn sysFailure() Outcome {
        return .{ .state = .failed, .code = @intFromEnum(sys_0000), .text = errors.text(sys_0000) };
    }

    /// The latch's 9005 text when a refusal is latched; an answer that cannot be read is latched.
    fn latchedText(self: *EngineRunner, a: Allocator) ?[]const u8 {
        const info = self.options.latch.current(a) catch return latch_unknown_text;
        const i = info orelse return null;
        const f = latch.failure(a, i) catch return latch_unknown_text;
        return f.message;
    }

    /// GroupFile and Sha256 (:319, :336): the .grp's SHA-256 when `ecu` names a group (a .grp and
    /// no .prg), else null. Judged as the interpreter's loader judges the folder (ruling P5-R25):
    /// a symbolic link is not there. Unreadable: the folder or the .grp could not be read, two
    /// files differ only by case, or the file is a .prg whose header says group (GroupAsPrg,
    /// README D71); the caller fails closed. A .prg is read no further than its header's type
    /// field (ecu_folder.readGroup); a .grp is hashed whole.
    fn groupHash(self: *EngineRunner, a: Allocator, ecu: []const u8) error{ OutOfMemory, Unreadable }!?[]const u8 {
        const found = ecu_folder.readGroup(self.options.io, a, self.options.ecu_path, ecu) catch |e| switch (e) {
            error.OutOfMemory => return error.OutOfMemory,
            else => return error.Unreadable,
        };
        const f = found orelse return null;
        if (!std.mem.eql(u8, f.type, "grp")) return null;
        var digest: [32]u8 = undefined;
        std.crypto.hash.sha2.Sha256.hash(f.data, &digest, .{});
        const hex = std.fmt.bytesToHex(digest, .lower);
        return try a.dupe(u8, &hex);
    }

    /// The variant `ecu` was screened on in this request, by its name in any case. A name longer
    /// than the key buffer is never stored (sweep M21): the buffer holds the longest name the
    /// SGBD lookup takes, which no name the built-in policy lets through exceeds (a test holds
    /// the policy to it).
    fn screenedFor(self: *EngineRunner, ecu: []const u8) ?[]const u8 {
        var key_buf: [ecu_folder.max_name_len]u8 = undefined;
        // The SGBD lookup refuses a name one byte longer than the buffer: if its cap and the
        // buffer ever disagree, this fails to compile.
        comptime std.debug.assert(!ecu_folder.plainName("A" ** (key_buf.len + 1)));
        if (ecu.len > key_buf.len) return null;
        return self.screened.get(std.ascii.upperString(&key_buf, ecu));
    }

    /// `_screened[ecu] = variant`, in the request's memory.
    fn putScreened(self: *EngineRunner, ecu: []const u8, variant: []const u8) Allocator.Error!void {
        const ra = self.request_arena.allocator();
        const key = try std.ascii.allocUpperString(ra, ecu);
        try self.screened.put(ra, key, try ra.dupe(u8, variant));
    }

    // ---- the worker -------------------------------------------------------------------------

    fn spawn(self: *EngineRunner, p: Plan) void {
        self.done.reset();
        self.published.store(false, .release);
        self.worker = if (builtin.is_test and self.spawn_fails) null else std.Thread.spawn(.{}, work, .{ self, p }) catch null;
        // No thread (ruling P5-R43): nothing runs on the request thread, where no timeout,
        // cancel or grace could bound it. A job answers SYS-0000; an ENDE is skipped, and the
        // request's end goes on to the latch read and the close.
        if (self.worker == null) self.publishNow(if (p.kind == .ende) .{} else sysFailure());
    }

    fn publishNow(self: *EngineRunner, o: Outcome) void {
        self.outcome = o;
        self.published.store(true, .release);
    }

    /// Run (:340), then its tail: the latch and the cable's reason; then the outcome is
    /// published, as the worker's last act.
    fn work(self: *EngineRunner, p: Plan) void {
        if (self.test_hooks) |h| if (h.before_run) |f| f(h.ctx);
        var o = self.runPlan(p) catch sysFailure();
        if (p.live_box) |b| {
            if (p.kind != .ende) {
                const l = &b.cable_live.?;
                // A refusal latches whatever became of the job (even one the caller gave up on).
                self.latchFrom(l, p.ecu, p.job, .synced);
                o = self.applyCableReason(o, l.lastReason());
            }
        }
        self.outcome = o;
        const hooks = self.test_hooks;
        self.done.set(self.options.io);
        self.published.store(true, .release);
        // Nothing of the runner is touched from here, but by a test's hook.
        if (hooks) |h| if (h.after_publish) |f| f(h.ctx);
    }

    fn runPlan(self: *EngineRunner, p: Plan) error{ OutOfMemory, WriteFailed }!Outcome {
        const a = self.job_arena.allocator();
        const ed = p.ed orelse return sysFailure();
        if (p.kind == .ende) {
            // Dispose's CloseSgbdFs: its failure is ignored, as Dispose ignores it.
            try ed.close();
            return .{};
        }
        const live_e: ?*engine.Engine = if (p.live_box) |b| &b.e else null;
        var sgbd = p.variant orelse p.ecu;
        // The group's variant this job opens: the cached one, or the one the car just named.
        var variant = p.variant;
        if (p.kind == .resolve or (p.group_hash != null and p.variant == null and live_e != null and live_e != ed)) {
            // The group resolved at the car first (an underscore job, or the screen's own call).
            const l = live_e orelse return sysFailure();
            if (try l.resolveSgbd(p.ecu)) |f| return self.failedOn(l, f);
            sgbd = try a.dupe(u8, l.sgbdName() orelse "");
            if (p.group_hash) |h| self.storeVariant(p.ecu, h, sgbd);
            // Ruling P5-R18: the variant this request runs on is recorded before a ready answer,
            // or the answer is failed.
            self.putScreened(p.ecu, sgbd) catch return sysFailure();
            if (p.kind == .resolve) return .{};
            variant = sgbd;
        }

        if (variant) |v| {
            // README D70: the policy's ECU rules for the variant, before anything of it runs.
            if (try self.refusedFor(a, v, p.job)) |o| return o;
            // A group's variant is the name IDENTIFIKATION gave, and upstream never resolves
            // that name again: it opens <variant>.prg (EdiabasNet.cs:5378), and the job fails with
            // SYS-0000 when there is none, as NativeEdiabasApi.Run answers it. Resolving a .grp
            // of that name would run the group's identification offline. The answer is SYS-0000
            // whatever an earlier job left in the engine's last error.
            const there = ecu_folder.prgExists(self.options.io, self.options.ecu_path, v) catch |e| switch (e) {
                error.Canceled => return self.failedOn(ed, .cancelled),
                error.FolderUnreadable, error.Ambiguous => return sysFailure(),
            };
            if (!there) return sysFailure();
        }

        try ed.setArgs(.{ .binary = p.args });
        try ed.setStdArgs(.{ .binary = "" });
        ed.setResultsRequest(p.results) catch |e| switch (e) {
            error.OutOfMemory => return error.OutOfMemory,
            error.DuplicateName => return self.failedOn(ed, .{ .failed = engine.duplicate_request_message }),
        };
        if (try ed.resolveSgbd(sgbd)) |f| return self.failedOn(ed, f);
        var resolved: ?[]const u8 = null;
        if (p.group_hash != null and live_e == ed) {
            const v = try a.dupe(u8, ed.sgbdName() orelse "");
            if (p.group_hash) |h| self.storeVariant(p.ecu, h, v);
            resolved = v;
        }
        if (p.screened != null and resolved != null and !std.ascii.eqlIgnoreCase(p.screened.?, resolved.?)) {
            // The job's description was checked against another variant: it is not run. The
            // group is the car's variant for the rest of this request too.
            const r = resolved.?;
            self.putScreened(p.ecu, r) catch return sysFailure();
            return .{ .state = .failed, .code = native.variant_changed, .text = try std.fmt.allocPrint(a, variant_changed_fmt, .{ p.ecu, r, p.screened.?, r }) };
        }
        if (resolved) |v| {
            // README D70: the variant the car just named, before the job runs.
            if (try self.refusedFor(a, v, p.job)) |o| return o;
        }
        return switch (try ed.executeJob(p.job)) {
            .ok => |s| .{ .sets = s },
            .failure => |f| self.failedOn(ed, f),
        };
    }

    /// README D70: the outcome of a job the policy refuses for the group's variant `v` (as the
    /// car or the cache named it), or null when it may run.
    fn refusedFor(self: *EngineRunner, a: Allocator, v: []const u8, job: []const u8) Allocator.Error!?Outcome {
        const rule = try self.options.policy.ecuRule(a, v, job) orelse return null;
        return .{ .state = .failed, .refused_rule = rule, .refused_ecu = v };
    }

    /// Run's catch (:394): Break while cancelled; else the error the engine names, the raised
    /// one, or SYS-0000, with the table's text or the failure's message.
    fn failedOn(self: *EngineRunner, e: *const engine.Engine, f: engine.Failure) Allocator.Error!Outcome {
        if (self.abort.load(.acquire)) return .{ .state = .failed, .broke = true };
        const ee = try engineError(self.job_arena.allocator(), e.errorLast(), f);
        return .{ .state = .failed, .code = ee.code, .text = ee.text };
    }

    fn storeVariant(self: *EngineRunner, group: []const u8, hash: []const u8, variant: []const u8) void {
        var scratch = std.heap.ArenaAllocator.init(self.options.gpa);
        defer scratch.deinit();
        variants.store(self.options.io, scratch.allocator(), self.options.variants_path, group, hash, variant, self.options.log);
    }

    /// ApplyCableReason (:419): MapCableReason; a job that turns failed loses its results.
    fn applyCableReason(self: *EngineRunner, o: Outcome, reason: live.Reason) Outcome {
        var m = mapCableReason(self.job_arena.allocator(), o, reason) catch sysFailure();
        if (m.state == .failed and o.state != .failed) m.sets = null;
        return m;
    }

    /// Whether a latch is synced to the disk once written: not before a stuck exit, which must
    /// not wait for a disk that hangs.
    const LatchWrite = enum { synced, at_exit };

    /// LatchIfRefused(cable, ecu, job): the cable's refusal, if it refused.
    fn latchFrom(self: *EngineRunner, l: *live.Live, ecu: ?[]const u8, job: ?[]const u8, how: LatchWrite) void {
        const reason = l.lastReason();
        if (!live.latches(reason)) return;
        self.latchRefusal(reason, l.refusal(), ecu, job, how);
    }

    /// The latch for what latched the cable: a gate refusal from its info (an unknown send
    /// when there is none); a send libkline could not log or record (README D73) as a send
    /// refused for `not_recorded`, with no frame.
    fn latchRefusal(self: *EngineRunner, reason: live.Reason, info: ?live.RefusalInfo, ecu: ?[]const u8, job: ?[]const u8, how: LatchWrite) void {
        var scratch = std.heap.ArenaAllocator.init(self.options.gpa);
        defer scratch.deinit();
        var frame: [64]u8 = undefined;
        const r = if (info) |i| toRefusal(i, &frame) else null;
        const now = std.Io.Clock.real.now(self.options.io).toSeconds();
        const word = if (reason == .not_recorded) "not_recorded" else "unknown";
        // No memory for the text: the refusal with no names and no time still latches.
        var entry = latch.fromRefusal(scratch.allocator(), r, ecu, job, now) catch latch.Info{ .at = "", .what = "send", .reason = word, .frame = "" };
        if (reason == .not_recorded) {
            entry.what = "send";
            entry.reason = word;
            entry.concept = null;
            entry.frame = "";
            entry.frameLength = 0;
        }
        switch (how) {
            .synced => self.options.latch.set(entry),
            .at_exit => self.options.latch.setAtExit(entry),
        }
    }

    /// The Live's onRefused (KlineTransport.OnRefused): latch at the refusal itself, so a kill
    /// before the job ends still leaves the file. On the worker, inside the interface call.
    fn onRefused(ctx: *anyopaque, reason: live.Reason, info: ?live.RefusalInfo) void {
        const self = of(ctx);
        self.latchRefusal(reason, info, self.live_ecu, self.live_job, .synced);
    }

    // ---- engines ----------------------------------------------------------------------------

    const Kind = enum { offline, live };

    fn makeBox(self: *EngineRunner, kind: Kind) error{ OutOfMemory, FolderUnreadable }!*Box {
        const gpa = self.options.gpa;
        const io = self.options.io;
        const b = try gpa.create(Box);
        errdefer gpa.destroy(b);
        b.arena = .init(gpa);
        errdefer b.arena.deinit();
        b.cache = .init(gpa);
        errdefer b.cache.deinit();
        b.dir = std.Io.Dir.cwd().openDir(io, self.options.ecu_path, .{ .iterate = true }) catch return error.FolderUnreadable;
        errdefer b.dir.close(io);
        b.loader = .{ .io = io, .dir = b.dir, .cache = &b.cache };
        b.offline = .{};
        b.cable_live = null;
        b.trace = null;
        const a = b.arena.allocator();
        var interface: iface.Interface = b.offline.interface();
        var sink: ?engine.JobSink = null;
        // A Live made here and not handed on is closed, and ended once (Cable.end) after it
        // hands its session back, whichever step below fails.
        errdefer if (b.cable_live) |*l| {
            l.close();
            self.options.cable.end();
        };
        if (kind == .live) {
            // The config the Live reads (RetryComm) is the engine's, named once it exists.
            const p = try a.create(props.Props);
            p.* = try .init(a, self.options.ecu_path);
            self.options.cable.next();
            b.cable_live = live.Live.init(a, self.options.cable.opener, self.slicedClock(), p);
            b.cable_live.?.onRefused(.{ .ctx = self, .f = onRefused });
            interface = b.cable_live.?.interface();
            if (self.options.trace_dir) |d| {
                b.trace = .{ .io = io, .path = try std.fs.path.join(a, &.{ d, "ifh.trc" }), .cap = self.trace_cap };
                sink = b.trace.?.sink();
            }
        }
        b.e = try engine.Engine.init(a, .{
            .gpa = gpa,
            .loader = .dir(&b.loader),
            .ecu_path = self.options.ecu_path,
            .files_io = io,
            .files_dir = b.dir,
            .interface = interface,
            .clock = self.slicedClock(),
            .shared = &self.shared,
            .no_init_for_vjobs = kind == .offline,
            // NativeEdiabasApi.Run: an underscore job's descriptions are found in any case
            // (JobDescriptions.IgnoreCase; ruling P5-R29). Only the virtual jobs read them.
            .job_comments_ignore_case = true,
            .sink = sink,
            .cancel = &self.abort,
            .max_steps = self.max_steps,
        });
        if (b.cable_live) |*l| l.props = b.e.props();
        return b;
    }

    /// The engine first (its ENDE has run), then the Live, which hands its session back to the
    /// opener once (ruling P5-R27: `close` exactly once, the opener outliving it).
    fn destroyBox(self: *EngineRunner, b: *Box) void {
        if (builtin.is_test) self.boxes_freed += 1;
        b.e.deinit();
        if (b.cable_live) |*l| {
            l.close();
            self.options.cable.end();
        }
        if (b.trace) |*t| t.closeFile();
        b.cache.deinit();
        b.dir.close(self.options.io);
        b.arena.deinit();
        self.options.gpa.destroy(b);
    }

    fn slicedClock(self: *EngineRunner) clock.Clock {
        return .{ .ctx = self, .nowFn = slicedNow, .sleepFn = slicedSleep, .monotonicMsFn = slicedMono, .io = self.options.clock.io };
    }

    fn slicedNow(ctx: *anyopaque) clock.Local {
        return of(ctx).options.clock.now();
    }

    fn slicedMono(ctx: *anyopaque) u64 {
        return of(ctx).options.clock.monotonicMs();
    }

    /// Thread.Sleep in slices of at most sleep_slice_ms, ending early once the job is cancelled
    /// (preflight P5-F7: a wait of up to 60 s does not outlast the service's grace).
    fn slicedSleep(ctx: *anyopaque, ms: u64) void {
        const self = of(ctx);
        var left = ms;
        while (left > 0 and !self.abort.load(.acquire)) {
            const step = @min(left, sleep_slice_ms);
            self.options.clock.sleep(step);
            left -= step;
        }
    }
};

/// Whether an engine still serves `ecu_path`: a job's cfgis EcuPath changed it otherwise.
fn servesFolder(e: *engine.Engine, ecu_path: []const u8) bool {
    if (!std.mem.eql(u8, e.config.ecu_path, ecu_path)) return false;
    const value = e.props().get("EcuPath", .api) orelse return true;
    return std.mem.eql(u8, value, ecu_path);
}

/// Run's catch (:394) for one engine failure (ruling P5-R9 b): the code is ErrorCodeLast when
/// set, else the raised code, else SYS-0000; the text GetErrorDescription(code), or when that is
/// empty the failure's message, made valid UTF-8 (read as Windows-1252 when it is not). The
/// text is copied into `arena` and never formatted.
pub fn engineError(arena: Allocator, last: errors.Code, f: engine.Failure) Allocator.Error!error_map.EngineError {
    const code: errors.Code = if (last != errors.err_none) last else switch (f) {
        .raised => |c| c,
        .failed, .cancelled, .step_limit => sys_0000,
    };
    const table = errors.text(code);
    // .cancelled and .step_limit have no text upstream: a cancelled job is Break there (no
    // error), and EdiabasLib has no step limit. These two are this runner's own, reached only
    // when ErrorCodeLast names a code with no table text (README, with P5-R9 b).
    const message: []const u8 = if (table.len > 0) table else switch (f) {
        .failed => |m| m,
        .raised => "",
        .cancelled => "the job was cancelled",
        .step_limit => "the job ran more instructions than it may",
    };
    const text = if (std.unicode.utf8ValidateSlice(message)) try arena.dupe(u8, message) else try win1252.decodeAlloc(arena, message);
    return .{ .code = @intFromEnum(code), .text = text };
}

/// MapCableReason (:442).
fn mapCableReason(arena: Allocator, o: Outcome, reason: live.Reason) Allocator.Error!Outcome {
    var m = o;
    // A send libkline could not log or record wrote nothing and latched the link: answered as a
    // gate refusal is (README D73), with its own word.
    if (live.latches(reason)) {
        m.state = .failed;
        m.broke = false;
        m.code = native.gate_refused;
        m.text = try withReason(arena, o.text, reason);
        // The cable refused a frame (the group's resolution): that is the answer, not D70's.
        m.refused_rule = null;
        m.refused_ecu = null;
        return m;
    }
    if (o.state != .failed or o.broke) return m;
    const code: u32 = switch (reason) {
        .no_device => native.no_device,
        .locked => native.locked,
        .not_ftdi => native.not_ftdi,
        .permission => native.permission,
        else => 0,
    };
    if (code != 0) {
        m.code = code;
        m.text = try withReason(arena, o.text, reason);
        return m;
    }
    if (o.code == @intFromEnum(ifh_0003) and reason == .ok) m.code = native.echo_mismatch;
    return m;
}

/// WithReason and Snake (:475): libkline's word for the reason is its tag's name.
fn withReason(arena: Allocator, text: []const u8, reason: live.Reason) Allocator.Error![]const u8 {
    return std.fmt.allocPrint(arena, "{s}{s}(libkline: {s})", .{ text, if (text.len > 0) " " else "", @tagName(reason) });
}

/// The session's refusal as latch.Refusal (ruling P5-R19): every tag of libkline's enums maps to
/// the tag of the same name, checked when this compiles (a tag latch.zig lacks fails the build).
/// The frame is copied into `frame`.
pub fn toRefusal(info: live.RefusalInfo, frame: *[64]u8) latch.Refusal {
    frame.* = info.frame;
    return .{
        .what = switch (info.what) {
            inline else => |t| @field(latch.Refusal.What, @tagName(t)),
        },
        .reason = switch (info.reason) {
            inline else => |t| @field(latch.Refusal.Reason, @tagName(t)),
        },
        .concept = info.concept,
        .frame = frame,
        .frame_length = info.frame_len,
    };
}

/// A live engine's job sink when a trace folder is set: each job's instruction lines appended to
/// `<trace_dir>/ifh.trc`, created 0600 and never followed through a link; at most `cap` bytes a
/// job, then one line saying the trace was cut (preflight P5-F9). A trace that cannot be
/// written loses its lines; the job goes on.
const Trace = struct {
    io: std.Io,
    path: []const u8,
    cap: u64,
    file: ?std.Io.File = null,
    file_writer: std.Io.File.Writer = undefined,
    buf: [8192]u8 = undefined,
    writer: std.Io.Writer = .{ .vtable = &writer_vtable, .buffer = &.{} },
    written: u64 = 0,
    cut: bool = false,

    const writer_vtable: std.Io.Writer.VTable = .{ .drain = drain };
    pub const cut_line = "ediabasd: the trace of this job was cut at 64 MiB\n";

    fn sink(t: *Trace) engine.JobSink {
        return .{ .ctx = t, .reads = .quiet, .beginFn = beginJob, .endFn = endJob };
    }

    fn beginJob(ctx: *anyopaque, _: []const u8, _: []const u8, _: machine.JobKind, _: []const u8) anyerror!?*std.Io.Writer {
        const t: *Trace = @ptrCast(@alignCast(ctx));
        t.closeFile();
        t.written = 0;
        t.cut = false;
        const fd = std.posix.openat(std.posix.AT.FDCWD, t.path, .{
            .ACCMODE = .WRONLY,
            .CREAT = true,
            .APPEND = true,
            .NOFOLLOW = true,
            .CLOEXEC = true,
            .NOCTTY = true,
        }, 0o600) catch return null;
        t.file = .{ .handle = fd, .flags = .{ .nonblocking = false } };
        t.file_writer = t.file.?.writerStreaming(t.io, &t.buf);
        return &t.writer;
    }

    fn endJob(ctx: *anyopaque, _: run.Outcome) anyerror!void {
        const t: *Trace = @ptrCast(@alignCast(ctx));
        t.closeFile();
    }

    fn closeFile(t: *Trace) void {
        const f = t.file orelse return;
        t.file_writer.interface.flush() catch {};
        f.close(t.io);
        t.file = null;
    }

    fn drain(w: *std.Io.Writer, data: []const []const u8, splat: usize) std.Io.Writer.Error!usize {
        const t: *Trace = @alignCast(@fieldParentPtr("writer", w));
        var n: usize = 0;
        for (data[0 .. data.len - 1]) |d| {
            t.put(d);
            n += d.len;
        }
        const last = data[data.len - 1];
        for (0..splat) |_| t.put(last);
        return n + last.len * splat;
    }

    fn put(t: *Trace, bytes: []const u8) void {
        if (t.cut or t.file == null or bytes.len == 0) return;
        if (t.written + bytes.len > t.cap) {
            t.cut = true;
            t.file_writer.interface.writeAll(cut_line) catch {};
            return;
        }
        t.written += bytes.len;
        t.file_writer.interface.writeAll(bytes) catch {
            t.cut = true;
        };
    }
};

// ---- tests -------------------------------------------------------------------------------------

const testing = std.testing;
const api = @import("../api.zig");
const best_asm = @import("../testing/best_asm.zig");
const SgbdBuilder = @import("../testing/sgbd_builder.zig").SgbdBuilder;
const cable_rig = @import("../testing/cable_rig.zig");
const reg = best_asm.reg;

fn str(comptime s: []const u8) best_asm.Arg {
    return .{ .imm_str = s ++ "\x00" };
}

const fast_block = [_]u32{ 0x010F, 115200, 1200, 20, 10, 2, 5000 };
/// The sweep's K1 block: BMW-FAST at 1,152,000 baud.
const k1_block = [_]u32{ 0x010F, 1_152_000, 1200, 20, 10, 2, 5000 };
const ident_frame = "\x82\x12\xF1\x1A\x80";
const write_frame = "\x83\x12\xF1\x14\xFF\xFF";

fn longBlock(comptime values: []const u32) best_asm.Arg {
    const bytes = comptime blk: {
        var out: [values.len * 4]u8 = undefined;
        for (values, 0..) |v, i| std.mem.writeInt(u32, out[i * 4 ..][0..4], v, .little);
        const final = out;
        break :blk final;
    };
    return .{ .imm_str = &bytes };
}

/// A job's code: `ops` then two eoj.
fn jobCode(a: Allocator, ops: []const struct { []const u8, best_asm.Arg, best_asm.Arg }) []const u8 {
    var x: best_asm.Asm = .init(a);
    for (ops) |o| _ = x.op(o[0], o[1], o[2]);
    return x.op("eoj", .none, .none).op("eoj", .none, .none).bytes();
}

const connect_ops = .{
    .{ "xconnect", best_asm.Arg.none, best_asm.Arg.none },
    .{ "move", best_asm.Arg{ .reg_s = reg.S1 }, longBlock(&fast_block) },
    .{ "xsetpar", best_asm.Arg{ .reg_s = reg.S1 }, best_asm.Arg.none },
};

/// The test SGBDs, built in `a`, by file name.
fn testFiles(a: Allocator) []const struct { []const u8, []const u8 } {
    const init_live = jobCode(a, &(connect_ops ++ .{.{ "ergi", str("DONE"), best_asm.Arg{ .imm16 = 1 } }}));
    const init_plain = jobCode(a, &.{.{ "ergi", str("DONE"), .{ .imm16 = 1 } }});
    const send_ident = jobCode(a, &.{.{ "xsend", .{ .reg_s = reg.S2 }, .{ .imm_str = ident_frame } }});
    const send_write = jobCode(a, &.{.{ "xsend", .{ .reg_s = reg.S2 }, .{ .imm_str = write_frame } }});
    var t: SgbdBuilder = .init(a);
    const t_prg = t.info("ECU:T\n")
        .job("INITIALISIERUNG", "", init_live)
        .job("ENDE", "", send_ident)
        .job("J", "JOBCOMMENT:Reads X\n", jobCode(a, &.{.{ "ergs", str("X"), str("x") }}))
        .job("ARGS", "", jobCode(a, &.{ .{ "pary", .{ .reg_s = reg.S1 }, .none }, .{ "ergy", str("ARGS"), .{ .reg_s = reg.S1 } } }))
        .job("SEND", "", jobCode(a, &.{ .{ "xsend", .{ .reg_s = reg.S2 }, .{ .imm_str = ident_frame } }, .{ "ergy", str("ANTWORT"), .{ .reg_s = reg.S2 } } }))
        .job("REFUSE", "", send_write)
        .job("MASK", "", jobCode(a, &.{ .{ "settmr", .{ .imm32 = @bitCast(@as(i32, -1)) }, .none }, .{ "xsend", .{ .reg_s = reg.S2 }, .{ .imm_str = write_frame } }, .{ "ergs", str("X"), str("x") } }))
        .job("REFUSE_WAIT", "", jobCode(a, &.{ .{ "settmr", .{ .imm32 = @bitCast(@as(i32, -1)) }, .none }, .{ "xsend", .{ .reg_s = reg.S2 }, .{ .imm_str = write_frame } }, .{ "waitex", .{ .imm32 = 60000 }, .none } }))
        .job("TWICE", "", jobCode(a, &(.{ .{ "xsend", best_asm.Arg{ .reg_s = reg.S2 }, best_asm.Arg{ .imm_str = ident_frame } }, .{ "xhangup", best_asm.Arg.none, best_asm.Arg.none } } ++ connect_ops ++ .{ .{ "xsend", best_asm.Arg{ .reg_s = reg.S2 }, best_asm.Arg{ .imm_str = ident_frame } }, .{ "ergy", str("ANTWORT"), best_asm.Arg{ .reg_s = reg.S2 } } })))
        .job("WAIT", "", jobCode(a, &.{.{ "waitex", .{ .imm32 = 60000 }, .none }}))
        .job("ENDLOS", "", jobCode(a, &.{ .{ "waitex", .{ .imm32 = sleep_slice_ms }, .none }, .{ "jump", .{ .imm32 = @bitCast(@as(i32, -6)) }, .none } }))
        .build();
    // q.prg: an INITIALISIERUNG that traps every error, so a failed open leaves the job ready.
    var q: SgbdBuilder = .init(a);
    const q_prg = q.info("ECU:Q\n")
        .job("INITIALISIERUNG", "", jobCode(a, &(.{.{ "settmr", best_asm.Arg{ .imm32 = @bitCast(@as(i32, -1)) }, best_asm.Arg.none }} ++ connect_ops ++ .{.{ "ergi", str("DONE"), best_asm.Arg{ .imm16 = 1 } }})))
        .job("ENDE", "", jobCode(a, &.{}))
        .job("J", "", jobCode(a, &.{.{ "ergs", str("X"), str("x") }}))
        .build();
    // e.prg: its ENDE sends a frame the gate refuses.
    var e: SgbdBuilder = .init(a);
    const e_prg = e.info("ECU:E\n").job("INITIALISIERUNG", "", init_live).job("ENDE", "", send_write).job("J", "", jobCode(a, &.{})).build();
    var u: SgbdBuilder = .init(a);
    // u.prg's info section also describes a job "klein", in lower case, that its table lacks.
    const u_prg = u.info("ECU:U\nJOBNAME:klein\nJOBCOMMENT:Klein geschrieben\n").job("INITIALISIERUNG", "", init_plain).job("ENDE", "", jobCode(a, &.{})).job("J", "", jobCode(a, &.{})).build();
    // w.prg: its ENDE waits 100 ms, two slices of the clock.
    var w: SgbdBuilder = .init(a);
    const w_prg = w.info("ECU:W\n")
        .job("INITIALISIERUNG", "", init_plain)
        .job("ENDE", "", jobCode(a, &.{.{ "waitex", .{ .imm32 = 2 * sleep_slice_ms }, .none }}))
        .job("ENDLOS", "", jobCode(a, &.{ .{ "waitex", .{ .imm32 = sleep_slice_ms }, .none }, .{ "jump", .{ .imm32 = @bitCast(@as(i32, -6)) }, .none } }))
        .build();
    // z.prg: its INITIALISIERUNG sets a BMW-FAST block at ten times BMW-FAST's rate (the sweep's
    // K1), whose line the gate refuses. Not k.prg: the group tests write k.grp and ask for K.
    var z: SgbdBuilder = .init(a);
    const z_prg = z.info("ECU:Z\n")
        .job("INITIALISIERUNG", "", jobCode(a, &.{
            .{ "xconnect", .none, .none },
            .{ "move", .{ .reg_s = reg.S1 }, longBlock(&k1_block) },
            .{ "xsetpar", .{ .reg_s = reg.S1 }, .none },
            .{ "ergi", str("DONE"), .{ .imm16 = 1 } },
        }))
        .job("ENDE", "", jobCode(a, &.{}))
        .job("J", "", jobCode(a, &.{.{ "ergs", str("X"), str("x") }}))
        .build();
    // g.grp names T; h.grp names nothing.
    var g: SgbdBuilder = .init(a);
    const g_grp = g.job("INITIALISIERUNG", "", init_plain).job("IDENTIFIKATION", "", jobCode(a, &.{.{ "ergs", str("VARIANTE"), str("T") }})).fileType(0).build();
    var h: SgbdBuilder = .init(a);
    const h_grp = h.job("INITIALISIERUNG", "", init_plain).job("IDENTIFIKATION", "", jobCode(a, &.{})).fileType(0).build();
    return a.dupe(struct { []const u8, []const u8 }, &.{
        .{ "t.prg", t_prg }, .{ "q.prg", q_prg }, .{ "e.prg", e_prg }, .{ "u.prg", u_prg }, .{ "w.prg", w_prg }, .{ "z.prg", z_prg }, .{ "g.grp", g_grp }, .{ "h.grp", h_grp },
    }) catch @panic("out of memory");
}

/// A clock whose sleeps of one slice (a job's wait; the link's own sleeps are shorter) block,
/// when `block` is set, until the test releases them: a job in a wait is held there, blocked,
/// not spinning.
const HeldClock = struct {
    block: std.atomic.Value(bool) = .init(false),
    sleeping: std.Io.Event = .unset,
    release: std.Io.Event = .unset,
    slices: std.atomic.Value(u32) = .init(0),
    mono: std.atomic.Value(u64) = .init(0),

    fn asClock(self: *HeldClock) clock.Clock {
        return .{ .ctx = self, .nowFn = now, .sleepFn = sleep, .monotonicMsFn = mono_ };
    }

    fn now(_: *anyopaque) clock.Local {
        return .{ .year = 2026, .month = 12, .day = 6, .hour = 12, .minute = 0, .second = 0, .ticks_ms = 0 };
    }

    fn sleep(ctx: *anyopaque, ms: u64) void {
        const self: *HeldClock = @ptrCast(@alignCast(ctx));
        _ = self.mono.fetchAdd(ms, .acq_rel);
        if (ms != sleep_slice_ms) return;
        _ = self.slices.fetchAdd(1, .acq_rel);
        if (!self.block.load(.acquire)) return;
        self.sleeping.set(testing.io);
        self.release.waitUncancelable(testing.io);
    }

    fn mono_(ctx: *anyopaque) u64 {
        const self: *HeldClock = @ptrCast(@alignCast(ctx));
        return self.mono.load(.acquire);
    }
};

/// The runner on the test SGBDs in a temp Ecu folder, a cable over the recording `events`, a
/// latch and a variant cache in a temp state folder.
const Rig = struct {
    arena: std.heap.ArenaAllocator,
    tmp: testing.TmpDir,
    ecu_path: []const u8,
    state_path: []const u8,
    latch_path: []const u8,
    variants_path: []const u8,
    trace_path: []const u8,
    held: HeldClock = .{},
    latch: latch.Latch,
    cab: cable_rig.RecordedCable,
    pol: policy.Policy,
    r: EngineRunner,

    /// `policy_json`: the job policy the runner checks a group's variant against; null, the
    /// built-in one (which names none of the test SGBDs).
    const Setup = struct { events: []const u8 = "[]", strict: bool = false, trace: bool = false, gpa: ?Allocator = null, policy_json: ?[]const u8 = null };

    fn create(setup: Setup) !*Rig {
        const t = try testing.allocator.create(Rig);
        errdefer testing.allocator.destroy(t);
        t.arena = .init(testing.allocator);
        const a = t.arena.allocator();
        t.tmp = testing.tmpDir(.{});
        const io = testing.io;
        try t.tmp.dir.createDirPath(io, "ecu");
        try t.tmp.dir.createDirPath(io, "state");
        try t.tmp.dir.createDirPath(io, "trace");
        const root = try t.tmp.dir.realPathFileAlloc(io, ".", a);
        t.ecu_path = try std.fs.path.join(a, &.{ root, "ecu" });
        t.state_path = try std.fs.path.join(a, &.{ root, "state" });
        t.latch_path = try std.fs.path.join(a, &.{ root, "state", "latch.json" });
        t.variants_path = try std.fs.path.join(a, &.{ root, "state", "variants.json" });
        t.trace_path = try std.fs.path.join(a, &.{ root, "trace" });
        for (testFiles(a)) |f| try t.tmp.dir.writeFile(io, .{ .sub_path = try std.fs.path.join(a, &.{ "ecu", f[0] }), .data = f[1] });
        const recording = try cable_rig.writeRecording(a, io, t.tmp.dir, "cable.jsonl", setup.events);
        t.held = .{};
        t.latch = .init(io, testing.allocator, t.latch_path, null);
        t.cab = .init(testing.allocator, io, recording, setup.strict);
        t.pol = if (setup.policy_json) |j| try policy.parse(a, j) else try policy.embedded(a);
        t.r = .init(.{
            .io = io,
            .gpa = setup.gpa orelse testing.allocator,
            .ecu_path = t.ecu_path,
            .cable = t.cab.cable(),
            .latch = &t.latch,
            .policy = &t.pol,
            .variants_path = t.variants_path,
            .trace_dir = if (setup.trace) t.trace_path else null,
            .clock = t.held.asClock(),
            // No real-time deadline in a test (ruling P5-R28 a).
            .ende_grace_ms = null,
        });
        return t;
    }

    /// A request that went stuck frees nothing the worker can reach (preflight P5-F4, ruling
    /// P5-R28 c): the rig is leaked on purpose, and the leak fails the test.
    fn destroy(t: *Rig) void {
        t.r.deinit();
        if (t.r.stuck()) {
            std.debug.print("the request went stuck: the test rig is left as it is (leaked on purpose)\n", .{});
            return;
        }
        t.cab.deinit();
        t.latch.deinit();
        t.tmp.cleanup();
        t.arena.deinit();
        testing.allocator.destroy(t);
    }

    fn rr(t: *Rig) runner_mod.Runner {
        return t.r.runner();
    }

    /// Starts the call and waits until its outcome is published.
    fn run(t: *Rig, call: runner_mod.Call) runner_mod.State {
        t.rr().start(call);
        _ = t.r.waitPublished(std.math.maxInt(u64));
        return t.rr().state();
    }

    fn expectFailed(t: *Rig, call: runner_mod.Call, want_code: u32, want_text: []const u8) !void {
        try testing.expectEqual(runner_mod.State.failed, t.run(call));
        try testing.expectEqual(want_code, t.rr().failure().code);
        try testing.expectEqualStrings(want_text, t.rr().failure().text);
    }

    fn latched(t: *Rig) !?latch.Info {
        return latch.read(testing.io, t.arena.allocator(), t.latch_path);
    }

    fn groupHash(t: *Rig, name: []const u8) ![]const u8 {
        return (try t.r.groupHash(t.arena.allocator(), name)).?;
    }
};

/// The live job's recording: INITIALISIERUNG's concept and line calls, then ENDE's ident.
const connect_events =
    \\{"op": "concept", "params": [271, 115200, 1200, 20, 10, 2, 5000]},
    \\ {"op": "line", "baud": 115200, "bits": 8, "parity": "none"},
    \\ {"op": "dtr", "on": true}, {"op": "rts", "on": false}, {"op": "interbyte", "ms": 0}
;
const ident_events =
    \\{"op": "interbyte", "ms": 0}, {"op": "purge"}, {"op": "send", "hex": "8212F11A801F"},
    \\ {"op": "recv", "hex": "8212F11A801F", "want": 6, "timeout_ms": 120, "tel_end_ms": 30},
    \\ {"op": "recv", "hex": "82F1125A", "want": 4, "timeout_ms": 1220, "tel_end_ms": 30},
    \\ {"op": "recv", "hex": "805F", "want": 2, "timeout_ms": 30, "tel_end_ms": 30}
;
const job_then_ende = "[" ++ connect_events ++ ", " ++ ident_events ++ "]";

test "a job runs on the live engine: INITIALISIERUNG, the job, and ENDE at end; one open, at the first interface call; closed after ENDE" {
    // Strict: every cable call is the recording's next, so INITIALISIERUNG's and ENDE's calls
    // are both there, in order, once.
    const t = try Rig.create(.{ .events = job_then_ende, .strict = true });
    defer t.destroy();
    t.rr().begin();
    try testing.expectEqual(runner_mod.File{ .file = "T" }, try t.rr().file(t.arena.allocator(), "T"));
    try testing.expectEqual(0, t.cab.opens);
    try testing.expectEqual(runner_mod.State.ready, t.run(.{ .ecu = "T", .job = "J" }));
    try testing.expectEqualStrings("x", t.rr().sets().?[1].get("X").?.value.text);
    try testing.expectEqual(1, t.cab.opens);
    try testing.expectEqual(0, t.cab.closes);
    try testing.expectEqual(6, t.cab.remaining());
    _ = t.rr().end();
    try testing.expectEqual(null, t.cab.mismatch());
    try testing.expectEqual(0, t.cab.remaining());
    try testing.expectEqual(1, t.cab.opens);
    try testing.expectEqual(1, t.cab.closes);
    try testing.expectEqual(1, t.cab.lives);
    // The Live is ended once, after its session is handed back (ILiveCable.Dispose).
    try testing.expectEqual(1, t.cab.ends);
    try testing.expectEqual(1, t.cab.closes_at_end);
    try testing.expect(!t.r.stuck());
}

test "a second job of the request reuses the engine and the open cable; begin drops both" {
    const t = try Rig.create(.{ .events = job_then_ende, .strict = true });
    defer t.destroy();
    t.rr().begin();
    try testing.expectEqual(runner_mod.State.ready, t.run(.{ .ecu = "T", .job = "J" }));
    const engine_before = &t.r.live_box.?.e;
    // The Live does not move after interface() (ruling P5-R27): the engine's interface points at
    // the Live in the request's box, before and after a second job.
    const live_before = &t.r.live_box.?.cable_live.?;
    try testing.expectEqual(@as(*anyopaque, live_before), t.r.live_box.?.e.options.interface.ctx);
    try testing.expectEqual(runner_mod.State.ready, t.run(.{ .ecu = "T", .job = "J" }));
    try testing.expectEqual(engine_before, &t.r.live_box.?.e);
    try testing.expectEqual(live_before, &t.r.live_box.?.cable_live.?);
    try testing.expectEqual(@as(*anyopaque, live_before), t.r.live_box.?.e.options.interface.ctx);
    try testing.expectEqual(1, t.cab.opens);
    try testing.expectEqual(1, t.cab.lives);
    try testing.expectEqual(1, t.cab.holder_checks);
    // The next request's begin ends this one's engine (its ENDE) and closes the cable.
    t.rr().begin();
    try testing.expectEqual(null, t.r.live_box);
    try testing.expectEqual(0, t.cab.remaining());
    try testing.expectEqual(1, t.cab.closes);
}

test "latency: the last live session's open, kept after its request ended" {
    const t = try Rig.create(.{ .events = job_then_ende, .strict = true });
    defer t.destroy();
    t.cab.label = "16ms";
    try testing.expectEqual(null, t.r.latency());
    t.rr().begin();
    try testing.expectEqual(runner_mod.State.ready, t.run(.{ .ecu = "T", .job = "J" }));
    try testing.expectEqualStrings("16ms", t.r.latency().?);
    _ = t.rr().end();
    try testing.expectEqual(null, t.r.live_box);
    try testing.expectEqualStrings("16ms", t.r.latency().?);
}

test "an underscore job runs on the offline engine, without INITIALISIERUNG, and opens nothing" {
    const t = try Rig.create(.{ .strict = true });
    defer t.destroy();
    t.rr().begin();
    try testing.expectEqual(runner_mod.State.ready, t.run(.{ .ecu = "T", .job = "_JOBS" }));
    var names: std.ArrayList([]const u8) = .empty;
    for (t.rr().sets().?[1..]) |s| try names.append(t.arena.allocator(), s.get("JOBNAME").?.value.text);
    try testing.expect(names.items.len >= 3);
    try testing.expectEqual(null, t.r.live_box);
    try testing.expectEqual(0, t.cab.opens);
    try testing.expectEqual(0, t.cab.holder_checks);
    _ = t.rr().end();
    try testing.expectEqual(0, t.cab.closes);
}

test "a job sees its args as Windows-1252 bytes" {
    // Review Focus 5: Win1252.GetBytes of the request's text.
    const t = try Rig.create(.{});
    defer t.destroy();
    t.rr().begin();
    try testing.expectEqual(runner_mod.State.ready, t.run(.{ .ecu = "T", .job = "ARGS", .args = "1;A\u{81}\u{ff}\u{20ac}" }));
    try testing.expectEqualSlices(u8, &.{ 0x31, 0x3B, 0x41, 0x81, 0xFF, 0x80 }, t.rr().sets().?[1].get("ARGS").?.value.binary);
}

test "the holder check runs once, before the request's first live job, and not when latched" {
    // NativeEdiabasApi.cs:279: only while the request has no live engine.
    const t = try Rig.create(.{});
    defer t.destroy();
    t.rr().begin();
    _ = t.run(.{ .ecu = "T", .job = "_JOBS" });
    try testing.expectEqual(0, t.cab.holder_checks);
    _ = t.run(.{ .ecu = "T", .job = "J" });
    _ = t.run(.{ .ecu = "T", .job = "J" });
    try testing.expectEqual(1, t.cab.holder_checks);
    _ = t.rr().end();
    // Latched: the latch answers first.
    t.latch.set(.{ .at = "2026-12-06T00:00:00Z", .what = "send", .reason = "service", .frame = "" });
    t.rr().begin();
    try testing.expectEqual(runner_mod.State.failed, t.run(.{ .ecu = "T", .job = "J" }));
    try testing.expectEqual(native.gate_refused, t.rr().failure().code);
    try testing.expectEqual(1, t.cab.holder_checks);
}

test "a held cable fails the job with 9002 and the holder's sentence, and nothing is opened" {
    const t = try Rig.create(.{});
    defer t.destroy();
    t.cab.holders = .{ .busy = "The cable is open in another program (pid 1)." };
    t.rr().begin();
    try t.expectFailed(.{ .ecu = "T", .job = "J" }, native.locked, "The cable is open in another program (pid 1).");
    try testing.expectEqual(0, t.cab.opens);
    try testing.expectEqual(0, t.cab.lives);
    try testing.expectEqual(null, t.r.live_box);
}

test "latched: a live job fails with 9005 and nothing is opened; an underscore job still runs" {
    // Ruling P5-R27: no Live is made while the latch is set.
    const t = try Rig.create(.{});
    defer t.destroy();
    const info: latch.Info = .{ .at = "2026-12-06T00:00:00Z", .ecu = "T", .job = "J", .what = "send", .reason = "service", .concept = "010F", .frame = "83 12 F1 14 FF FF 98", .frameLength = 7 };
    t.latch.set(info);
    t.rr().begin();
    const want = (try latch.failure(t.arena.allocator(), info)).message;
    try t.expectFailed(.{ .ecu = "T", .job = "J" }, native.gate_refused, want);
    try testing.expectEqual(0, t.cab.opens);
    try testing.expectEqual(0, t.cab.lives);
    try testing.expectEqual(runner_mod.State.ready, t.run(.{ .ecu = "T", .job = "_JOBS" }));
}

test "a refusal latches at the refusal: the file is there while the job is still running" {
    // Review Focus 1: the job waits after its refused send, held by the clock; the latch file is
    // already written (OnRefused, inside the interface call).
    const t = try Rig.create(.{});
    defer t.destroy();
    t.held.block.store(true, .release);
    t.rr().begin();
    t.rr().start(.{ .ecu = "T", .job = "REFUSE_WAIT" });
    t.held.sleeping.waitUncancelable(testing.io);
    try testing.expectEqual(runner_mod.State.busy, t.rr().state());
    const info = (try t.latched()).?;
    try testing.expectEqualStrings("T", info.ecu.?);
    try testing.expectEqualStrings("REFUSE_WAIT", info.job.?);
    try testing.expectEqualStrings("send", info.what);
    try testing.expectEqualStrings("service", info.reason);
    try testing.expectEqualStrings("83 12 F1 14 FF FF 98", info.frame);
    t.rr().cancel();
    t.held.release.set(testing.io);
    _ = t.r.waitPublished(std.math.maxInt(u64));
    // Cancelled, but refused: 9005 all the same.
    try testing.expectEqual(native.gate_refused, t.rr().failure().code);
    try testing.expectEqual(native.gate_refused, t.rr().end().?.code);
}

test "a refusal the SGBD's own error handling masks still fails the job with 9005" {
    const t = try Rig.create(.{});
    defer t.destroy();
    t.rr().begin();
    try testing.expectEqual(runner_mod.State.failed, t.run(.{ .ecu = "T", .job = "MASK" }));
    try testing.expectEqual(native.gate_refused, t.rr().failure().code);
    try testing.expectEqualStrings("(libkline: gate_refused)", t.rr().failure().text);
    try testing.expectEqual(null, t.rr().sets());
    try testing.expect((try t.latched()) != null);
}

test "a refusal during ENDE latches with job ENDE, closes the cable, and end answers 9005" {
    const t = try Rig.create(.{});
    defer t.destroy();
    t.rr().begin();
    try testing.expectEqual(runner_mod.State.ready, t.run(.{ .ecu = "E", .job = "J" }));
    try testing.expectEqual(null, try t.latched());
    const refused = t.rr().end().?;
    try testing.expectEqual(native.gate_refused, refused.code);
    try testing.expectEqualStrings("(libkline: gate_refused)", refused.text);
    const info = (try t.latched()).?;
    try testing.expectEqualStrings("E", info.ecu.?);
    try testing.expectEqualStrings("ENDE", info.job.?);
    try testing.expectEqualStrings("83 12 F1 14 FF FF 98", info.frame);
    try testing.expectEqual(1, t.cab.closes);
}

test "a line the declared concept does not use (the sweep's K1) fails the job with 9005 and latches a line, line_settings" {
    // Through the link's setter (xsetpar, IFH-0041): libkline refuses the line before it reaches
    // the recording, which holds only the concept.
    const t = try Rig.create(.{ .events =
        \\[{"op": "concept", "params": [271, 1152000, 1200, 20, 10, 2, 5000]}]
    , .strict = true });
    defer t.destroy();
    t.rr().begin();
    try testing.expectEqual(runner_mod.State.failed, t.run(.{ .ecu = "Z", .job = "J" }));
    try testing.expectEqual(native.gate_refused, t.rr().failure().code);
    try testing.expectEqual(null, t.rr().sets());
    try testing.expectEqual(null, t.cab.mismatch());
    try testing.expectEqual(0, t.cab.remaining());
    const info = (try t.latched()).?;
    try testing.expectEqualStrings("Z", info.ecu.?);
    // The request's job, whose INITIALISIERUNG set the block.
    try testing.expectEqualStrings("J", info.job.?);
    try testing.expectEqualStrings("line", info.what);
    try testing.expectEqualStrings("line_settings", info.reason);
    try testing.expectEqualStrings("010F", info.concept.?);
    try testing.expectEqualStrings("", info.frame);
    _ = t.rr().end();
}

test "the screened-variant lookup holds the longest ECU name the built-in policy and the SGBD lookup let through (sweep M21)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    // The built-in policy's namePattern lets max_name_len characters through, not one more.
    const p = try policy.embedded(a);
    const longest = try a.alloc(u8, ecu_folder.max_name_len + 1);
    @memset(longest, 'e');
    try testing.expect(p.name_pattern.?.matches(longest[0..ecu_folder.max_name_len]));
    try testing.expect(!p.name_pattern.?.matches(longest));
    // Such a name, stored in lower case, is found in any case.
    const t = try Rig.create(.{});
    defer t.destroy();
    try t.r.putScreened(longest[0..ecu_folder.max_name_len], "V");
    const upper = try std.ascii.allocUpperString(a, longest[0..ecu_folder.max_name_len]);
    try testing.expectEqualStrings("V", t.r.screenedFor(upper).?);
}

test "a refusal with no detail latches an unknown send" {
    // LatchInfo.From(null): libkline could not say what it refused.
    const t = try Rig.create(.{});
    defer t.destroy();
    t.r.live_ecu = "T";
    t.r.live_job = "J";
    EngineRunner.onRefused(&t.r, .gate_refused, null);
    const info = (try t.latched()).?;
    try testing.expectEqualStrings("send", info.what);
    try testing.expectEqualStrings("unknown", info.reason);
    try testing.expectEqualStrings("", info.frame);
    try testing.expectEqualStrings("J", info.job.?);
}

test "the cable's reason replaces the SGBD's error: no_device 9001, locked 9002, not_ftdi 9003, permission 9004; a ready job stays ready" {
    const cases = [_]struct { live.Reason, u32, []const u8 }{
        .{ .no_device, native.no_device, "no_device" },
        .{ .locked, native.locked, "locked" },
        .{ .not_ftdi, native.not_ftdi, "not_ftdi" },
        .{ .permission, native.permission, "permission" },
    };
    for (cases) |c| {
        const t = try Rig.create(.{});
        defer t.destroy();
        t.cab.fail_with = c[0];
        t.cab.fail_opens = 1;
        t.rr().begin();
        const want = try std.fmt.allocPrint(t.arena.allocator(), "IFH-0018: INITIALIZATION ERROR (libkline: {s})", .{c[2]});
        try t.expectFailed(.{ .ecu = "T", .job = "J" }, c[1], want);
    }
    // Q's INITIALISIERUNG traps the failed open: the job is ready, and stays ready.
    const t = try Rig.create(.{});
    defer t.destroy();
    t.cab.fail_opens = 1;
    t.rr().begin();
    try testing.expectEqual(runner_mod.State.ready, t.run(.{ .ecu = "Q", .job = "J" }));
    try testing.expectEqualStrings("x", t.rr().sets().?[1].get("X").?.value.text);
}

test "IFH-0003 with no cable reason is 9007; with a mismatched recording it stays IFH-0003" {
    {
        // An echo that is not what was sent: IFH-0003, and libkline's reason is ok.
        const t = try Rig.create(.{ .events =
            \\[{"op": "send", "hex": "8212F11A801F"}, {"op": "recv", "hex": "8212F11A8000"}]
        });
        defer t.destroy();
        t.rr().begin();
        try t.expectFailed(.{ .ecu = "T", .job = "SEND" }, native.echo_mismatch, "IFH-0003: DATATRANSMISSION TO INTERFACE DISTURBED");
    }
    {
        // A send the recording does not hold.
        const t = try Rig.create(.{ .events =
            \\[{"op": "send", "hex": "8312F114FFFF98"}]
        });
        defer t.destroy();
        t.rr().begin();
        try testing.expectEqual(runner_mod.State.failed, t.run(.{ .ecu = "T", .job = "SEND" }));
        try testing.expectEqual(@intFromEnum(ifh_0003), t.rr().failure().code);
    }
}

test "a cable reason is forgotten before the next job" {
    // The first job's open fails (locked); the second job opens and fails on its own (SYS-0008,
    // no such job): its error is its own, not the first job's cable reason.
    const t = try Rig.create(.{});
    defer t.destroy();
    t.cab.fail_with = .locked;
    t.cab.fail_opens = 1;
    t.rr().begin();
    try testing.expectEqual(runner_mod.State.failed, t.run(.{ .ecu = "T", .job = "J" }));
    try testing.expectEqual(native.locked, t.rr().failure().code);
    try t.expectFailed(.{ .ecu = "T", .job = "NOPE" }, 98, "SYS-0008: JOB NOT FOUND");
}

test "group: no cached variant answers at_car; a resolve call stores the variant; file then names it" {
    const t = try Rig.create(.{});
    defer t.destroy();
    const a = t.arena.allocator();
    t.rr().begin();
    try testing.expectEqual(runner_mod.File.at_car, try t.rr().file(a, "G"));
    try testing.expectEqual(runner_mod.State.ready, t.run(.{ .ecu = "G", .job = null }));
    try testing.expectEqual(null, t.rr().sets());
    try testing.expectEqualStrings("t", (try variants.lookup(testing.io, a, t.variants_path, "G", try t.groupHash("G"))).?);
    try testing.expectEqualStrings("t", (try t.rr().file(a, "G")).file);
    // The next request reads it from the cache.
    t.rr().begin();
    try testing.expectEqualStrings("t", (try t.rr().file(a, "g")).file);
}

test "group: an underscore job with a cached variant resolves nothing at the car" {
    const t = try Rig.create(.{});
    defer t.destroy();
    variants.store(testing.io, t.arena.allocator(), t.variants_path, "G", try t.groupHash("G"), "t", null);
    t.rr().begin();
    try testing.expectEqualStrings("t", (try t.rr().file(t.arena.allocator(), "G")).file);
    try testing.expectEqual(runner_mod.State.ready, t.run(.{ .ecu = "G", .job = "_JOBS" }));
    try testing.expectEqual(0, t.cab.opens);
    try testing.expectEqual(0, t.cab.holder_checks);
    try testing.expectEqual(null, t.r.live_box);
}

test "group: screened against a cached variant the car contradicts: 9008 with the reference's sentence, nothing run, the new variant stored" {
    const t = try Rig.create(.{});
    defer t.destroy();
    const a = t.arena.allocator();
    variants.store(testing.io, a, t.variants_path, "G", try t.groupHash("G"), "u", null);
    t.rr().begin();
    try testing.expectEqualStrings("u", (try t.rr().file(a, "G")).file);
    try t.expectFailed(.{ .ecu = "G", .job = "J" }, native.variant_changed, "G is t on this car, but its job was checked against u (remembered from an earlier session). The job was not run. t is remembered now: run the same call once more.");
    try testing.expectEqual(null, t.rr().sets());
    try testing.expectEqualStrings("t", (try variants.lookup(testing.io, a, t.variants_path, "G", try t.groupHash("G"))).?);
    try testing.expectEqualStrings("t", (try t.rr().file(a, "G")).file);
    // The same call once more runs.
    try testing.expectEqual(runner_mod.State.ready, t.run(.{ .ecu = "G", .job = "J" }));
}

/// A loaded policy whose `deny.ecuJobs` and `allow.restrictedEcus` are the JSON objects given.
fn d70Policy(comptime deny_ecu_jobs: []const u8, comptime restricted_ecus: []const u8) []const u8 {
    return "{\"version\":1,\"namePattern\":\"^[A-Z_]+$\",\"maxArgLength\":10,\"allow\":{\"globalExact\":[\"J\"],\"patterns\":[]," ++
        "\"restrictedEcus\":" ++ restricted_ecus ++ "},\"deny\":{\"substrings\":[],\"tokens\":[],\"ecuJobs\":" ++ deny_ecu_jobs ++ "}," ++
        "\"descriptionScreen\":{\"terms\":[\"start\"],\"ignore\":[]}}";
}

test "D70: a live job on a group is refused by deny.ecuJobs for the variant the car names, before it runs" {
    const t = try Rig.create(.{ .policy_json = d70Policy("{\"T\":[\"J\",\"REFUSE\"]}", "{}") });
    defer t.destroy();
    try testing.expect(t.pol.loaded());
    t.rr().begin();
    try testing.expectEqual(runner_mod.State.failed, t.run(.{ .ecu = "G", .job = "J" }));
    const r = t.rr().refused().?;
    try testing.expectEqualStrings("deny.ecuJob", r.rule);
    // The variant as the car named it, as the variant_changed sentence names it.
    try testing.expectEqualStrings("t", r.ecu);
    try testing.expectEqual(null, t.rr().sets());
    // REFUSE sends a frame the gate refuses, which latches the cable: refused before it runs,
    // nothing is latched.
    try testing.expectEqual(runner_mod.State.failed, t.run(.{ .ecu = "G", .job = "REFUSE" }));
    try testing.expectEqualStrings("deny.ecuJob", t.rr().refused().?.rule);
    // T asked for by its own name is the service's policy check, not the runner's: it runs, and
    // the last job's refusal is gone.
    try testing.expectEqual(runner_mod.State.ready, t.run(.{ .ecu = "T", .job = "J" }));
    try testing.expectEqual(null, t.rr().refused());
    _ = t.rr().end();
    try testing.expectEqual(null, try t.latched());
}

test "D70: a variant whose ECU rules let the job run runs it (denied for another ECU; on its restricted list)" {
    const t = try Rig.create(.{ .policy_json = d70Policy("{\"U\":[\"J\",\"REFUSE\"]}", "{\"T\":[\"J\",\"REFUSE\"]}") });
    defer t.destroy();
    t.rr().begin();
    try testing.expectEqual(runner_mod.State.ready, t.run(.{ .ecu = "G", .job = "J" }));
    try testing.expectEqual(null, t.rr().refused());
    try testing.expectEqualStrings("x", t.rr().sets().?[1].get("X").?.value.text);
    // The same REFUSE that D70 stops runs here, and latches.
    try testing.expectEqual(runner_mod.State.failed, t.run(.{ .ecu = "G", .job = "REFUSE" }));
    try testing.expectEqual(null, t.rr().refused());
    _ = t.rr().end();
    try testing.expect((try t.latched()) != null);
}

test "D70: an underscore job on a group is refused for its cached variant, before it runs" {
    const t = try Rig.create(.{ .policy_json = d70Policy("{\"T\":[\"_JOBS\"]}", "{}") });
    defer t.destroy();
    variants.store(testing.io, t.arena.allocator(), t.variants_path, "G", try t.groupHash("G"), "t", null);
    t.rr().begin();
    try testing.expectEqual(runner_mod.State.failed, t.run(.{ .ecu = "G", .job = "_JOBS" }));
    try testing.expectEqualStrings("deny.ecuJob", t.rr().refused().?.rule);
    try testing.expectEqualStrings("t", t.rr().refused().?.ecu);
    try testing.expectEqual(null, t.rr().sets());
    try testing.expectEqual(0, t.cab.opens);
}

test "D70: a restricted variant runs only the jobs on its list" {
    const t = try Rig.create(.{ .policy_json = d70Policy("{}", "{\"T\":[\"OTHER\"]}") });
    defer t.destroy();
    t.rr().begin();
    try testing.expectEqual(runner_mod.State.failed, t.run(.{ .ecu = "G", .job = "J" }));
    try testing.expectEqualStrings("ecu_restricted", t.rr().refused().?.rule);
    try testing.expectEqualStrings("t", t.rr().refused().?.ecu);
    try testing.expectEqual(null, t.rr().sets());
}

test "D70: with a policy that failed to load, a group's job is refused for its cached variant before anything opens" {
    // The review of PR #92, test polish: the runner's own check refuses when the policy did not
    // load (rule policy_unavailable, which the service answers as job_not_allowed, as its D70
    // test shows for deny.ecuJob), a live job and an underscore job alike, and nothing of the
    // variant runs: the cable is never opened and nothing is latched.
    const t = try Rig.create(.{ .policy_json = "not a policy" });
    defer t.destroy();
    try testing.expect(!t.pol.loaded());
    variants.store(testing.io, t.arena.allocator(), t.variants_path, "G", try t.groupHash("G"), "t", null);
    t.rr().begin();
    for ([_][]const u8{ "J", "_JOBS" }) |job| {
        try testing.expectEqual(runner_mod.State.failed, t.run(.{ .ecu = "G", .job = job }));
        try testing.expectEqualStrings(policy.rule_unavailable, t.rr().refused().?.rule);
        try testing.expectEqualStrings("t", t.rr().refused().?.ecu);
        try testing.expectEqual(null, t.rr().sets());
    }
    _ = t.rr().end();
    try testing.expectEqual(0, t.cab.opens);
    try testing.expectEqual(null, try t.latched());
}

/// A group file in the rig's Ecu folder whose IDENTIFIKATION names `variant`.
fn writeGroup(t: *Rig, name: []const u8, comptime variant: []const u8) !void {
    const a = t.arena.allocator();
    var g: SgbdBuilder = .init(a);
    const bytes = g.job("INITIALISIERUNG", "", jobCode(a, &.{.{ "ergi", str("DONE"), .{ .imm16 = 1 } }}))
        .job("IDENTIFIKATION", "", jobCode(a, &.{.{ "ergs", str("VARIANTE"), str(variant) }})).fileType(0).build();
    try t.tmp.dir.writeFile(testing.io, .{ .sub_path = try std.fs.path.join(a, &.{ "ecu", name }), .data = bytes });
}

test "a .prg whose header says group is not screened as itself and not run as its variant" {
    const t = try Rig.create(.{});
    defer t.destroy();
    const a = t.arena.allocator();
    const g_bytes = try t.tmp.dir.readFileAlloc(testing.io, "ecu/g.grp", a, .unlimited);
    try t.tmp.dir.writeFile(testing.io, .{ .sub_path = "ecu/g.prg", .data = g_bytes });
    t.rr().begin();
    // The screen is given G itself, whose read now fails closed (job_screen's test).
    try testing.expectEqualStrings("G", (try t.rr().file(a, "G")).file);
    // The group check cannot decide: nothing runs, and t.prg's J is never reached.
    try t.expectFailed(.{ .ecu = "G", .job = "J" }, @intFromEnum(sys_0000), errors.text(sys_0000));
    try testing.expectEqual(0, t.cab.opens);
}

test "a .prg whose header says group is refused as a group's variant: nothing of it runs, screened or not" {
    // k.grp names V, and v.prg holds a group's bytes (type 0) whose INITIALISIERUNG opens the
    // cable and whose J sends a frame the gate refuses (it would latch).
    const t = try Rig.create(.{});
    defer t.destroy();
    const a = t.arena.allocator();
    try writeGroup(t, "k.grp", "V");
    var v: SgbdBuilder = .init(a);
    const v_bytes = v.job("INITIALISIERUNG", "", jobCode(a, &(connect_ops ++ .{.{ "ergi", str("DONE"), best_asm.Arg{ .imm16 = 1 } }})))
        .job("IDENTIFIKATION", "", jobCode(a, &.{.{ "ergs", str("VARIANTE"), str("T") }}))
        .job("J", "", jobCode(a, &.{.{ "xsend", .{ .reg_s = reg.S2 }, .{ .imm_str = write_frame } }})).fileType(0).build();
    try t.tmp.dir.writeFile(testing.io, .{ .sub_path = "ecu/v.prg", .data = v_bytes });
    // Unscreened (a job allowed by name, as allow.global's): no file() call first.
    t.rr().begin();
    try t.expectFailed(.{ .ecu = "K", .job = "J" }, @intFromEnum(sys_0000), errors.text(sys_0000));
    try testing.expectEqual(null, t.rr().sets());
    try testing.expectEqualStrings("v", (try variants.lookup(testing.io, a, t.variants_path, "K", try t.groupHash("K"))).?);
    // Screened: the screen was given the remembered variant, and the car names the same one.
    t.rr().begin();
    try testing.expectEqualStrings("v", (try t.rr().file(a, "K")).file);
    try t.expectFailed(.{ .ecu = "K", .job = "J" }, @intFromEnum(sys_0000), errors.text(sys_0000));
    try testing.expectEqual(null, t.rr().sets());
    _ = t.rr().end();
    // v.prg's INITIALISIERUNG never opened the cable, so its J sent nothing.
    try testing.expectEqual(0, t.cab.opens);
    try testing.expectEqual(null, try t.latched());
}

test "a .prg whose header says group is refused as a file an SGBD uses: nothing of it runs" {
    // m.prg uses n, and n.prg holds a group's bytes (type 0) whose J opens the cable and sends
    // a frame the gate refuses (it would latch). M is asked for by its own name, unscreened.
    const t = try Rig.create(.{});
    defer t.destroy();
    const a = t.arena.allocator();
    var m: SgbdBuilder = .init(a);
    const m_bytes = m.info("ECU:M\n").uses(&.{"N"}).job("INITIALISIERUNG", "", jobCode(a, &.{.{ "ergi", str("DONE"), .{ .imm16 = 1 } }})).job("ENDE", "", jobCode(a, &.{})).build();
    var n: SgbdBuilder = .init(a);
    const n_bytes = n.job("J", "", jobCode(a, &(connect_ops ++ .{.{ "xsend", best_asm.Arg{ .reg_s = reg.S2 }, best_asm.Arg{ .imm_str = write_frame } }}))).fileType(0).build();
    try t.tmp.dir.writeFile(testing.io, .{ .sub_path = "ecu/m.prg", .data = m_bytes });
    try t.tmp.dir.writeFile(testing.io, .{ .sub_path = "ecu/n.prg", .data = n_bytes });
    t.rr().begin();
    try t.expectFailed(.{ .ecu = "M", .job = "J" }, @intFromEnum(sys_0000), errors.text(sys_0000));
    try testing.expectEqual(null, t.rr().sets());
    _ = t.rr().end();
    try testing.expectEqual(0, t.cab.opens);
    try testing.expectEqual(null, try t.latched());
}

test "group: a variant the car just named that exists only as a .grp fails SYS-0000; its identification is not run again" {
    // k.grp names K2, which is only k2.grp, whose own identification would name T. Upstream
    // opens k2.prg (EdiabasNet.cs:5378) and fails; it never resolves K2 as a group.
    const t = try Rig.create(.{});
    defer t.destroy();
    try writeGroup(t, "k.grp", "K2");
    try writeGroup(t, "k2.grp", "T");
    t.rr().begin();
    try t.expectFailed(.{ .ecu = "K", .job = "_JOBS" }, 90, "SYS-0000: INTERNAL ERROR");
    try testing.expectEqualStrings("k2", (try variants.lookup(testing.io, t.arena.allocator(), t.variants_path, "K", try t.groupHash("K"))).?);
}

test "group: a cached variant with no .prg is SYS-0000 whatever an earlier job left in the engine's last error" {
    const t = try Rig.create(.{});
    defer t.destroy();
    const a = t.arena.allocator();
    try writeGroup(t, "k2.grp", "T");
    t.rr().begin();
    // SYS-0008 left in the offline engine.
    try t.expectFailed(.{ .ecu = "T", .job = "_NOPE" }, 98, "SYS-0008: JOB NOT FOUND");
    // Only a .grp, no file at all, and a name with a dot (upstream would open k2.grp.prg).
    for ([_][]const u8{ "k2", "gone", "k2.grp" }) |v| {
        variants.store(testing.io, a, t.variants_path, "G", try t.groupHash("G"), v, null);
        try t.expectFailed(.{ .ecu = "G", .job = "_JOBS" }, 90, "SYS-0000: INTERNAL ERROR");
    }
    try testing.expectEqual(0, t.cab.opens);
}

test "group: a cached variant that is both a .prg and a .grp runs on the .prg" {
    const t = try Rig.create(.{});
    defer t.destroy();
    try writeGroup(t, "t.grp", "G");
    variants.store(testing.io, t.arena.allocator(), t.variants_path, "G", try t.groupHash("G"), "t", null);
    t.rr().begin();
    try testing.expectEqual(runner_mod.State.ready, t.run(.{ .ecu = "G", .job = "_JOBS" }));
    try testing.expectEqual(0, t.cab.opens);
}

test "group: IDENTIFIKATION that gives no variant fails with the reference's code and text" {
    // job-cases.json: 90, "SYS-0000: INTERNAL ERROR" (ResolveSgbdFile's exception, Run's catch).
    const t = try Rig.create(.{});
    defer t.destroy();
    t.rr().begin();
    try t.expectFailed(.{ .ecu = "H", .job = null }, 90, "SYS-0000: INTERNAL ERROR");
    try t.expectFailed(.{ .ecu = "H", .job = "J" }, 90, "SYS-0000: INTERNAL ERROR");
}

test "cancel stops an endless job: the interpreter's flag and the cable's" {
    // ENDLOS waits one slice (held by the clock: the job has started, its session is open), then
    // loops for ever.
    const t = try Rig.create(.{});
    defer t.destroy();
    t.held.block.store(true, .release);
    t.rr().begin();
    t.rr().start(.{ .ecu = "T", .job = "ENDLOS" });
    t.held.sleeping.waitUncancelable(testing.io);
    t.rr().cancel();
    try testing.expect(t.r.abort.load(.acquire));
    try testing.expectEqual(true, t.cab.sessionCancelled().?);
    t.held.block.store(false, .release);
    t.held.release.set(testing.io);
    _ = t.r.waitPublished(std.math.maxInt(u64));
    try testing.expectEqual(runner_mod.State.failed, t.rr().state());
    // Break: no error of its own.
    try testing.expectEqual(0, t.rr().failure().code);
    try testing.expectEqualStrings("", t.rr().failure().text);
    // The next job starts uncancelled (its transmit_cancel(false)).
    try testing.expectEqual(runner_mod.State.ready, t.run(.{ .ecu = "T", .job = "J" }));
    try testing.expectEqual(false, t.cab.sessionCancelled().?);
}

test "the ENDE after a cancelled job keeps its full waits: the cancel is not carried into it" {
    // Upstream's Dispose drops AbortJobFunc before ENDE (EdiabasNet.cs:3380) and Thread.Sleep is
    // never cut short; the runner's clock must not read the cancelled job's flag in ENDE.
    const t = try Rig.create(.{});
    defer t.destroy();
    t.rr().begin();
    t.held.block.store(true, .release);
    t.rr().start(.{ .ecu = "W", .job = "ENDLOS" });
    t.held.sleeping.waitUncancelable(testing.io);
    t.rr().cancel();
    t.held.block.store(false, .release);
    t.held.release.set(testing.io);
    _ = t.r.waitPublished(std.math.maxInt(u64));
    try testing.expectEqual(runner_mod.State.failed, t.rr().state());
    const before = t.held.slices.load(.acquire);
    try testing.expectEqual(null, t.rr().end());
    try testing.expect(!t.r.stuck());
    // ENDE's waitex 100: two slices slept, none skipped.
    try testing.expectEqual(before + 2, t.held.slices.load(.acquire));
}

test "the ENDE after a cancelled job sends and is answered: neither the link's cancel nor libkline's is carried into it" {
    // A cancelled send writes nothing (sweep 2026-12-09 F1); ENDE's start clears the cancel
    // (host.zig beginJob's transmitCancel(false)), so ENDE's ident goes out. Strict: a send that
    // did not go out leaves the recording's ident unused.
    const t = try Rig.create(.{ .events = job_then_ende, .strict = true });
    defer t.destroy();
    t.held.block.store(true, .release);
    t.rr().begin();
    t.rr().start(.{ .ecu = "T", .job = "ENDLOS" });
    t.held.sleeping.waitUncancelable(testing.io);
    t.rr().cancel();
    try testing.expectEqual(true, t.cab.sessionCancelled().?);
    t.held.block.store(false, .release);
    t.held.release.set(testing.io);
    _ = t.r.waitPublished(std.math.maxInt(u64));
    try testing.expectEqual(runner_mod.State.failed, t.rr().state());
    // The job sent nothing: only INITIALISIERUNG's calls are used.
    try testing.expectEqual(6, t.cab.remaining());
    try testing.expectEqual(null, t.rr().end());
    try testing.expectEqual(null, t.cab.mismatch());
    try testing.expectEqual(0, t.cab.remaining());
    try testing.expectEqual(1, t.cab.closes);
    try testing.expect(!t.r.stuck());
}

/// Records, at each place `cancel` reads `live_box` and the request's end clears it, whether
/// `box_lock` was held there (ruling P5-R32).
const BoxLockSeen = struct {
    read_held: ?bool = null,
    cancel_held: ?bool = null,
    clear_held: ?bool = null,
    /// `boxes_freed` when the box was cleared.
    freed_at_clear: ?u32 = null,

    fn probe(self: *BoxLockSeen) BoxProbe {
        return .{ .ctx = self, .f = f };
    }

    fn f(ctx: *anyopaque, r: *EngineRunner, at: BoxProbe.At) void {
        const self: *BoxLockSeen = @ptrCast(@alignCast(ctx));
        const free = r.box_lock.tryLock();
        if (free) r.box_lock.unlock(r.options.io);
        switch (at) {
            .read => self.read_held = !free,
            .cancel => self.cancel_held = !free,
            .clear => {
                self.clear_held = !free;
                self.freed_at_clear = r.boxes_freed;
            },
        }
    }
};

test "a cancel and the request's end never meet on the live box: both hold the box lock (P5-R32)" {
    // Sequenced: a live job held in its wait, a cancel while it runs (the read of the box and
    // the Live's cancel), then the request's end (the box cleared, then freed). At each place the
    // probe sees whether the lock is held: a cancel that read the box outside it could read a box
    // the request thread is clearing and freeing.
    const t = try Rig.create(.{});
    defer t.destroy();
    var seen: BoxLockSeen = .{};
    t.r.box_probe = seen.probe();
    t.held.block.store(true, .release);
    t.rr().begin();
    t.rr().start(.{ .ecu = "T", .job = "ENDLOS" });
    t.held.sleeping.waitUncancelable(testing.io);
    const freed_before = t.r.boxes_freed;
    t.rr().cancel();
    // The box is read under the lock, not before it (fix round 1, B6).
    try testing.expectEqual(@as(?bool, true), seen.read_held);
    try testing.expectEqual(@as(?bool, true), seen.cancel_held);
    try testing.expectEqual(true, t.cab.sessionCancelled().?);
    t.held.block.store(false, .release);
    t.held.release.set(testing.io);
    _ = t.r.waitPublished(std.math.maxInt(u64));
    try testing.expectEqual(@as(?bool, null), seen.clear_held);
    _ = t.rr().end();
    try testing.expectEqual(@as(?bool, true), seen.clear_held);
    // Cleared before it is freed: no box of this request was freed when it was cleared.
    try testing.expectEqual(@as(?u32, freed_before), seen.freed_at_clear);
    try testing.expectEqual(freed_before + 1, t.r.boxes_freed);
    try testing.expectEqual(null, t.r.live_box);
    // Nothing is held after either.
    try testing.expect(t.r.box_lock.tryLock());
    t.r.box_lock.unlock(testing.io);
}

test "a job in waitex 60000 is stopped by cancel within one slice and is not stuck" {
    // Preflight P5-F7: the sleep is cut into slices of 50 ms that end early on a cancel.
    const t = try Rig.create(.{});
    defer t.destroy();
    t.held.block.store(true, .release);
    t.rr().begin();
    t.rr().start(.{ .ecu = "T", .job = "WAIT" });
    t.held.sleeping.waitUncancelable(testing.io);
    try testing.expectEqual(1, t.held.slices.load(.acquire));
    t.rr().cancel();
    t.held.release.set(testing.io);
    _ = t.r.waitPublished(std.math.maxInt(u64));
    try testing.expectEqual(1, t.held.slices.load(.acquire));
    try testing.expectEqual(runner_mod.State.failed, t.rr().state());
    t.held.block.store(false, .release);
    _ = t.rr().end();
    try testing.expect(!t.r.stuck());
}

/// The test hooks of "finished means joined": the worker waits after publishing until released;
/// the releaser releases it only once the request thread is waiting in its join.
const JoinHooks = struct {
    published: std.Io.Event = .unset,
    release: std.Io.Event = .unset,

    fn hooks(self: *JoinHooks) TestHooks {
        return .{ .ctx = self, .after_publish = afterPublish };
    }

    fn afterPublish(ctx: *anyopaque) void {
        const self: *JoinHooks = @ptrCast(@alignCast(ctx));
        self.published.set(testing.io);
        self.release.waitUncancelable(testing.io);
    }

    fn releaser(self: *JoinHooks, r: *EngineRunner) void {
        r.joining.waitUncancelable(testing.io);
        self.release.set(testing.io);
    }
};

test "finished means joined: end waits for a worker that has published its outcome, then runs ENDE, the latch check and the close" {
    // The defect not ported: NativeEdiabasApi.Dispose before 154ebf4 returned early while the
    // worker's thread was still alive, and ENDE never ran. Here the worker is held after
    // publishing until the request thread waits in its join: an `end` that returns without
    // joining (whatever it asks first) returns while the worker is still held, every time,
    // with no timing. E's ENDE sends a refused frame: that it ran shows in the latch.
    const t = try Rig.create(.{});
    defer t.destroy();
    var h: JoinHooks = .{};
    t.r.test_hooks = h.hooks();
    t.rr().begin();
    t.rr().start(.{ .ecu = "E", .job = "J" });
    h.published.waitUncancelable(testing.io);
    try testing.expectEqual(runner_mod.State.ready, t.rr().state());
    t.r.joining.reset();
    const other = try std.Thread.spawn(.{}, JoinHooks.releaser, .{ &h, &t.r });
    t.r.test_hooks = null;
    _ = t.rr().end();
    const released = h.release.isSet();
    // Whatever end did, let the releaser and the worker go before asserting.
    t.r.joining.set(testing.io);
    other.join();
    if (!released) {
        h.release.set(testing.io);
        _ = t.r.waitPublished(std.math.maxInt(u64));
        t.r.joinFinished();
    }
    try testing.expect(released);
    try testing.expectEqual(null, t.r.worker);
    try testing.expect(!t.r.stuck());
    try testing.expectEqual(null, t.r.live_box);
    try testing.expectEqual(1, t.cab.closes);
    const info = (try t.latched()).?;
    try testing.expectEqualStrings("ENDE", info.job.?);
}

/// Before the job runs, the worker waits until released: a job that never stops, blocked.
const HoldHooks = struct {
    release: std.Io.Event = .unset,

    fn hooks(self: *HoldHooks) TestHooks {
        return .{ .ctx = self, .before_run = beforeRun };
    }

    fn beforeRun(ctx: *anyopaque) void {
        const self: *HoldHooks = @ptrCast(@alignCast(ctx));
        self.release.waitUncancelable(testing.io);
    }
};

const state_files = @import("../state_files.zig");

/// The system's steps with a sync that only counts.
const CountedSync = struct {
    var count: std.atomic.Value(usize) = .init(0);
    const steps: state_files.Steps = .{ .hard_link = state_files.system_steps.hard_link, .rename = state_files.system_steps.rename, .sync = sync };

    fn sync(_: std.c.fd_t) state_files.E {
        _ = count.fetchAdd(1, .monotonic);
        return .SUCCESS;
    }
};

test "a job that never stops: deinit joins nothing and closes nothing, and latchIfRefused writes what the cable refused" {
    // The job refused a send and waits, held by the clock (blocked, not spinning; preflight
    // P5-F15). The latch the refusal wrote is removed, to see latchIfRefused write it again.
    const t = try Rig.create(.{});
    defer t.destroy();
    CountedSync.count.store(0, .monotonic);
    t.latch.steps = &CountedSync.steps;
    t.held.block.store(true, .release);
    t.rr().begin();
    t.rr().start(.{ .ecu = "T", .job = "REFUSE_WAIT" });
    t.held.sleeping.waitUncancelable(testing.io);
    try testing.expectEqual(2, CountedSync.count.load(.monotonic));
    try testing.expect(try latch.clear(testing.io, t.latch_path));
    t.r.latchIfRefused();
    // The exit waits for no disk: this write is not synced.
    try testing.expectEqual(2, CountedSync.count.load(.monotonic));
    try testing.expectEqualStrings("REFUSE_WAIT", (try t.latched()).?.job.?);
    t.r.deinit();
    try testing.expect(t.r.stuck());
    try testing.expectEqual(runner_mod.State.busy, t.rr().state());
    try testing.expectEqual(1, t.cab.opens);
    try testing.expectEqual(0, t.cab.closes);
    try testing.expect(t.r.live_box != null);
    // Let it go, so the test frees what it made: the runner is no longer stuck once published.
    t.rr().cancel();
    t.held.release.set(testing.io);
    _ = t.r.waitPublished(std.math.maxInt(u64));
    t.r.is_stuck = false;
}

test "an ENDE that does not finish within the grace makes the request stuck, and nothing is closed" {
    // Preflight P5-F8: ENDE runs on a worker under the grace (0 here; the worker is held).
    const t = try Rig.create(.{});
    defer t.destroy();
    t.rr().begin();
    try testing.expectEqual(runner_mod.State.ready, t.run(.{ .ecu = "T", .job = "J" }));
    var h: HoldHooks = .{};
    t.r.test_hooks = h.hooks();
    t.r.options.ende_grace_ms = 0;
    _ = t.rr().end();
    try testing.expect(t.r.stuck());
    try testing.expectEqual(0, t.cab.closes);
    h.release.set(testing.io);
    _ = t.r.waitPublished(std.math.maxInt(u64));
    t.r.is_stuck = false;
    t.r.test_hooks = null;
    t.r.options.ende_grace_ms = null;
}

test "traceDir: each live job's instruction lines are appended to ifh.trc; with none, nothing is written" {
    const io = testing.io;
    {
        const t = try Rig.create(.{ .trace = true });
        defer t.destroy();
        t.rr().begin();
        _ = t.run(.{ .ecu = "T", .job = "J" });
        _ = t.run(.{ .ecu = "T", .job = "_JOBS" });
        const a = t.arena.allocator();
        const path = try std.fs.path.join(a, &.{ t.trace_path, "ifh.trc" });
        const first = try std.Io.Dir.cwd().readFileAlloc(io, path, a, .unlimited);
        try testing.expect(first.len > 0);
        _ = t.run(.{ .ecu = "T", .job = "J" });
        const second = try std.Io.Dir.cwd().readFileAlloc(io, path, a, .unlimited);
        try testing.expect(std.mem.startsWith(u8, second, first) and second.len > first.len);
        const st = try std.Io.Dir.cwd().statFile(io, path, .{});
        try testing.expectEqual(@as(std.posix.mode_t, 0o600), @as(std.posix.mode_t, @intCast(st.permissions.toMode() & 0o777)));
        // A job's trace past the cap ends with one line saying it was cut (preflight P5-F9).
        t.r.live_box.?.trace.?.cap = 0;
        _ = t.run(.{ .ecu = "T", .job = "J" });
        const third = try std.Io.Dir.cwd().readFileAlloc(io, path, a, .unlimited);
        try testing.expectEqualStrings(Trace.cut_line, third[second.len..]);
    }
    {
        const t = try Rig.create(.{});
        defer t.destroy();
        t.rr().begin();
        _ = t.run(.{ .ecu = "T", .job = "J" });
        var dir = try std.Io.Dir.cwd().openDir(io, t.trace_path, .{ .iterate = true });
        defer dir.close(io);
        var it = dir.iterate();
        try testing.expectEqual(null, try it.next(io));
    }
}

/// p.prg: TRAP leaves every error masked and gives X; STRAY loads an index past the string's
/// limit from S1 through that same index, so reading its operand again after the step is
/// BIP-0001; STRAY_MASKED is STRAY with the error masked, then raises what the trap bit names.
fn strayFile(a: Allocator) []const u8 {
    const mask_all: best_asm.Arg = .{ .imm32 = @bitCast(@as(i32, -1)) };
    const load: best_asm.Arg = .{ .idx_reg = .{ .r = reg.S1, .ri = reg.I0 } };
    var p: SgbdBuilder = .init(a);
    return p.info("ECU:P\n")
        .job("INITIALISIERUNG", "", jobCode(a, &.{.{ "ergi", str("DONE"), .{ .imm16 = 1 } }}))
        .job("ENDE", "", jobCode(a, &.{}))
        .job("TRAP", "", jobCode(a, &.{ .{ "settmr", mask_all, .none }, .{ "ergs", str("X"), str("x") } }))
        .job("STRAY", "", jobCode(a, &.{
            .{ "move", .{ .reg_s = reg.S1 }, .{ .imm_str = "\xFF\xFF" } },
            .{ "clear", .{ .reg_i = reg.I0 }, .none },
            .{ "move", .{ .reg_i = reg.I0 }, load },
            .{ "ergw", str("X"), .{ .reg_i = reg.I0 } },
        }))
        .job("STRAY_MASKED", "", jobCode(a, &.{
            .{ "settmr", mask_all, .none },
            .{ "move", .{ .reg_s = reg.S1 }, .{ .imm_str = "\xFF\xFF" } },
            .{ "clear", .{ .reg_i = reg.I0 }, .none },
            .{ "move", .{ .reg_i = reg.I0 }, load },
            .{ "eerr", .none, .none },
            .{ "ergw", str("X"), .{ .reg_i = reg.I0 } },
        }))
        .build();
}

test "a job the SGBD lacks is SYS-0008 with no sets, also after a job that left every error masked (README D76)" {
    const t = try Rig.create(.{});
    defer t.destroy();
    try t.tmp.dir.writeFile(testing.io, .{ .sub_path = "ecu/p.prg", .data = strayFile(t.arena.allocator()) });
    t.rr().begin();
    try testing.expectEqual(runner_mod.State.ready, t.run(.{ .ecu = "P", .job = "TRAP" }));
    try testing.expectEqualStrings("x", t.rr().sets().?[1].get("X").?.value.text);
    try t.expectFailed(.{ .ecu = "P", .job = "NOPE" }, 98, "SYS-0008: JOB NOT FOUND");
    try testing.expectEqual(null, t.rr().sets());
    // The request goes on.
    try testing.expectEqual(runner_mod.State.ready, t.run(.{ .ecu = "P", .job = "TRAP" }));
}

test "traceDir changes no job: an operand whose text cannot be read leaves the outcome and the trap as they are (README D77)" {
    for ([_]bool{ false, true }) |traced| {
        const t = try Rig.create(.{ .trace = traced });
        defer t.destroy();
        try t.tmp.dir.writeFile(testing.io, .{ .sub_path = "ecu/p.prg", .data = strayFile(t.arena.allocator()) });
        t.rr().begin();
        for ([_][]const u8{ "STRAY", "STRAY_MASKED" }) |job| {
            try testing.expectEqual(runner_mod.State.ready, t.run(.{ .ecu = "P", .job = job }));
            try testing.expectEqual(0xFFFF, t.rr().sets().?[1].get("X").?.value.integer);
        }
        if (!traced) continue;
        const a = t.arena.allocator();
        const text = try std.Io.Dir.cwd().readFileAlloc(testing.io, try std.fs.path.join(a, &.{ t.trace_path, "ifh.trc" }), a, .unlimited);
        // Both of each job's lines for the step are there, the second with no bytes to show, and
        // no SetError line: the job set no error.
        try testing.expectEqual(2, std.mem.count(u8, text, "move I0: $FFFF, S1[I0: $FFFF]: { }\n"));
        try testing.expectEqual(null, std.mem.indexOf(u8, text, "SetError"));
    }
}

test "every way out of a request hands back what it opened: opens equal closes (P5-R27)" {
    const Way = struct { []const u8, ?[]const u8, u32 };
    const ways = [_]Way{
        .{ "T", "J", 0 }, // ready
        .{ "T", "NOPE", 0 }, // failed
        .{ "T", "REFUSE", 0 }, // refused
        .{ "T", "ENDLOS", 0 }, // cancelled
        .{ "T", "J", 1 }, // the opener failing
    };
    for (ways) |w| {
        const t = try Rig.create(.{});
        defer t.destroy();
        t.cab.fail_opens = w[2];
        t.rr().begin();
        t.rr().start(.{ .ecu = w[0], .job = w[1] });
        if (std.mem.eql(u8, w[1].?, "ENDLOS")) t.rr().cancel();
        _ = t.r.waitPublished(std.math.maxInt(u64));
        _ = t.rr().end();
        try testing.expectEqual(t.cab.opens, t.cab.closes);
        try testing.expectEqual(1, t.cab.lives);
    }
}

test "a job whose thread cannot start answers SYS-0000 and runs nothing; the request still ends and closes (P5-R43)" {
    const t = try Rig.create(.{ .events = job_then_ende, .strict = true });
    defer t.destroy();
    t.rr().begin();
    t.r.spawn_fails = true;
    // Published at once: no worker to wait for, and nothing run on the request thread.
    t.rr().start(.{ .ecu = "T", .job = "J" });
    try testing.expect(t.r.published.load(.acquire));
    try testing.expectEqual(runner_mod.State.failed, t.rr().state());
    try testing.expectEqual(@intFromEnum(sys_0000), t.rr().failure().code);
    try testing.expectEqualStrings(errors.text(sys_0000), t.rr().failure().text);
    try testing.expectEqual(null, t.rr().sets());
    // INITIALISIERUNG did not run: the cable was never opened.
    try testing.expectEqual(0, t.cab.opens);
    _ = t.rr().end();
    try testing.expect(!t.r.stuck());
    try testing.expectEqual(null, t.r.live_box);
    try testing.expectEqual(t.cab.opens, t.cab.closes);
    try testing.expectEqual(t.cab.lives, t.cab.ends);
}

test "an ENDE whose thread cannot start is skipped: the request still ends, closes the cable and is not stuck (P5-R43)" {
    const t = try Rig.create(.{ .events = job_then_ende, .strict = true });
    defer t.destroy();
    t.rr().begin();
    try testing.expectEqual(runner_mod.State.ready, t.run(.{ .ecu = "T", .job = "J" }));
    try testing.expectEqual(6, t.cab.remaining());
    t.r.spawn_fails = true;
    _ = t.rr().end();
    try testing.expect(!t.r.stuck());
    // ENDE's ident was not sent: it did not run, here or anywhere.
    try testing.expectEqual(6, t.cab.remaining());
    try testing.expectEqual(null, t.r.live_box);
    try testing.expectEqual(1, t.cab.opens);
    try testing.expectEqual(1, t.cab.closes);
    try testing.expectEqual(1, t.cab.ends);
}

test "engineError: the engine's code, the raised one or SYS-0000, with the table's text or the message as it is (P5-R9 b)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    // A message with format characters is not formatted; one that is not UTF-8 is read as 1252.
    const none = errors.err_none;
    const unknown: errors.Code = @enumFromInt(9);
    try testing.expectEqualDeep(error_map.EngineError{ .code = 90, .text = "SYS-0000: INTERNAL ERROR" }, try engineError(a, none, .{ .failed = "{} 100%" }));
    try testing.expectEqualDeep(error_map.EngineError{ .code = 9, .text = "{} 100%" }, try engineError(a, unknown, .{ .failed = "{} 100%" }));
    try testing.expectEqualDeep(error_map.EngineError{ .code = 9, .text = "" }, try engineError(a, unknown, .{ .failed = "" }));
    try testing.expectEqualDeep(error_map.EngineError{ .code = 9, .text = "caf\u{e9} \u{20ac}" }, try engineError(a, unknown, .{ .failed = "caf\xE9 \x80" }));
    try testing.expectEqualDeep(error_map.EngineError{ .code = 9, .text = "" }, try engineError(a, none, .{ .raised = unknown }));
    try testing.expectEqualDeep(error_map.EngineError{ .code = 98, .text = "SYS-0008: JOB NOT FOUND" }, try engineError(a, none, .{ .raised = @enumFromInt(98) }));
    try testing.expectEqualDeep(error_map.EngineError{ .code = 28, .text = "IFH-0018: INITIALIZATION ERROR" }, try engineError(a, @enumFromInt(28), .cancelled));
    try testing.expectEqualDeep(error_map.EngineError{ .code = 90, .text = "SYS-0000: INTERNAL ERROR" }, try engineError(a, none, .step_limit));
}

test "toRefusal: every tag of libkline's refusal maps to the reference's word, the frame copied (P5-R19)" {
    const Info = live.RefusalInfo;
    const what_tags = @typeInfo(@FieldType(Info, "what")).@"enum".fields;
    const reason_tags = @typeInfo(@FieldType(Info, "reason")).@"enum".fields;
    var frame: [64]u8 = undefined;
    inline for (what_tags) |w| inline for (reason_tags) |r| {
        var info: Info = .{ .what = @enumFromInt(w.value), .reason = @enumFromInt(r.value), .concept = 0x10F, .frame_len = 3, .frame = @splat(0xAB) };
        const got = toRefusal(info, &frame);
        info.frame = @splat(0);
        try testing.expectEqualStrings(w.name, @tagName(got.what));
        try testing.expectEqualStrings(r.name, @tagName(got.reason));
        try testing.expectEqual(0xAB, got.frame[0]);
        try testing.expectEqual(3, got.frame_length);
    };
    // The rule's seven reasons and libkline's own line_settings.
    try testing.expectEqual(8, reason_tags.len);
}

test "a symbolic link is not there to the screen nor to the group check: one decision for both (P5-R25)" {
    // The interpreter's loader never opens a link (README D31) and falls back from a .prg it
    // cannot take to the .grp. The reference follows links: a difference, named in the README.
    const job_screen = @import("job_screen.zig");
    const t = try Rig.create(.{});
    defer t.destroy();
    const io = testing.io;
    const a = t.arena.allocator();
    var ecu = try std.Io.Dir.cwd().openDir(io, t.ecu_path, .{});
    defer ecu.close(io);
    // A .prg link beside a regular .grp: the group is what the engine loads.
    try ecu.symLink(io, "t.prg", "g.prg", .{});
    // A plain link, with nothing else of its name.
    try ecu.symLink(io, "t.prg", "l.prg", .{});
    var files: job_screen.Files = .init(a, io, t.ecu_path);
    const source = files.source();
    try testing.expect(source.exists("G"));
    try testing.expect(!source.exists("L"));
    try testing.expect(source.exists("T"));
    // The screen reads G as the group (never an SGBD: it fails closed); L is not there.
    try testing.expect((try source.description(a, "G", "J")) == .failed);
    try testing.expectEqual(api.Code.ecu_not_found, (try source.description(a, "L", "J")).failed.code);
    try testing.expectEqualDeep(job_screen.Text{ .lines = &.{"Reads X"} }, try source.description(a, "T", "J"));
    // The runner: G is a group (its .grp's hash), L is no group, and a job on L is not found.
    try testing.expect((try t.r.groupHash(a, "G")) != null);
    try testing.expectEqual(null, try t.r.groupHash(a, "L"));
    t.rr().begin();
    try testing.expectEqual(runner_mod.File.at_car, try t.rr().file(a, "G"));
    try testing.expectEqual(runner_mod.State.ready, t.run(.{ .ecu = "G", .job = null }));
    try testing.expectEqualStrings("t", (try t.rr().file(a, "G")).file);
    try testing.expectEqual(runner_mod.State.failed, t.run(.{ .ecu = "L", .job = "J" }));
}

test "a shaped response is unchanged after end ran ENDE and after a second item ran" {
    // Preflight P5-F5: the engine's sets are valid until its next job; the service shapes them
    // (copies) before it starts another job or ends the request.
    const shaping = @import("shaping.zig");
    const t = try Rig.create(.{});
    defer t.destroy();
    const a = t.arena.allocator();
    t.rr().begin();
    try testing.expectEqual(runner_mod.State.ready, t.run(.{ .ecu = "T", .job = "J" }));
    const shaped = try shaping.shape(a, t.rr().sets().?);
    const before = try std.json.Stringify.valueAlloc(a, shaped.sets, .{});
    try testing.expectEqual(runner_mod.State.ready, t.run(.{ .ecu = "T", .job = "ARGS", .args = "zz" }));
    _ = t.rr().end();
    try testing.expectEqualStrings(before, try std.json.Stringify.valueAlloc(a, shaped.sets, .{}));
}

test "an allocation failure reading the latch is answered as latched: 9005, nothing opened (P5-R20 c)" {
    const t = try Rig.create(.{});
    defer t.destroy();
    // A latch file is there; reading it fails for want of memory.
    t.latch.set(.{ .at = "2026-12-06T00:00:00Z", .what = "send", .reason = "service", .frame = "" });
    var failing = std.testing.FailingAllocator.init(testing.allocator, .{ .fail_index = 0 });
    t.r.latch_allocator = failing.allocator();
    t.rr().begin();
    try t.expectFailed(.{ .ecu = "T", .job = "J" }, native.gate_refused, latch_unknown_text);
    try testing.expect(failing.has_induced_failure);
    try testing.expectEqual(0, t.cab.opens);
    try testing.expectEqual(0, t.cab.lives);
    try testing.expectEqual(null, t.r.live_box);
}

test "a request that connects twice plays its one recording twice from the start and counts one open (P5-F6: one Live; the opener is called at each connect)" {
    // TWICE sends, hangs up, connects and sends again: the second session starts again from the
    // recording's first event.
    const t = try Rig.create(.{ .events =
        \\[{"op": "send", "hex": "8212F11A801F"}, {"op": "recv", "hex": "8212F11A801F"}, {"op": "recv", "hex": "82F1125A805F"}]
    });
    defer t.destroy();
    t.rr().begin();
    try testing.expectEqual(runner_mod.State.ready, t.run(.{ .ecu = "T", .job = "TWICE" }));
    try testing.expectEqualSlices(u8, "\x82\xF1\x12\x5A\x80\x5F", t.rr().sets().?[1].get("ANTWORT").?.value.binary);
    try testing.expectEqual(2, t.cab.opens);
    try testing.expectEqual(1, t.cab.lives);
    // Two sessions, one Live: not ended at the hang-up, once at the request's end, after both
    // sessions are handed back (P5-R37).
    try testing.expectEqual(0, t.cab.ends);
    _ = t.rr().end();
    try testing.expectEqual(2, t.cab.closes);
    try testing.expectEqual(1, t.cab.ends);
    try testing.expectEqual(2, t.cab.closes_at_end);
}

test "an allocation failing at any step of a whole request: opens equal closes and nothing leaks (P5-R27)" {
    // A failing allocator for the runner, stepped across begin, a live job, end and deinit:
    // at every index the request answers (any state), hands back what it opened, and frees
    // everything (the testing allocator under it checks). The recording, the latch and the
    // cable rig keep the testing allocator: they are the front's, not the runner's.
    var index: usize = 0;
    while (index < 100_000) : (index += 1) {
        var failing = std.testing.FailingAllocator.init(testing.allocator, .{ .fail_index = index });
        const t = try Rig.create(.{ .gpa = failing.allocator() });
        t.rr().begin();
        _ = t.run(.{ .ecu = "T", .job = "J" });
        _ = t.rr().end();
        const opens = t.cab.opens;
        const closes = t.cab.closes;
        const stuck = t.r.stuck();
        // And every Live made is ended once, whichever step failed.
        const lives = t.cab.lives;
        const ends = t.cab.ends;
        t.destroy();
        testing.expect(!stuck and opens == closes and lives == ends) catch |e| {
            std.debug.print("at allocation {d}: opens {d}, closes {d}, lives {d}, ends {d}, stuck {}\n", .{ index, opens, closes, lives, ends, stuck });
            return e;
        };
        if (!failing.has_induced_failure) break;
    } else return error.TestUnexpectedResult;
    try testing.expect(index > 10);
}

test "an underscore job finds a description written in lower case, as the .NET service's JobDescriptions.IgnoreCase does (P5-F16, ruling P5-R29)" {
    const t = try Rig.create(.{});
    defer t.destroy();
    t.rr().begin();
    try testing.expectEqual(runner_mod.State.ready, t.run(.{ .ecu = "U", .job = "_JOBCOMMENTS", .args = "KLEIN" }));
    const sets = t.rr().sets().?;
    try testing.expectEqual(2, sets.len);
    try testing.expectEqualStrings("Klein geschrieben", sets[1].get("JOBCOMMENT0").?.value.text);
    try testing.expectEqual(0, t.cab.opens);
}

test "cancel with no job running does nothing, as Break returns unless the state is Busy" {
    const t = try Rig.create(.{});
    defer t.destroy();
    t.rr().begin();
    t.rr().cancel();
    try testing.expect(!t.r.abort.load(.acquire));
    try testing.expectEqual(runner_mod.State.ready, t.run(.{ .ecu = "T", .job = "J" }));
    t.rr().cancel();
    try testing.expect(!t.r.abort.load(.acquire));
    try testing.expectEqual(runner_mod.State.ready, t.rr().state());
}

// ---- what a request sent (S5, README D73) -------------------------------------------------

const ident_hex = "82 12 F1 1A 80 1F";

fn expectFrames(rec: runner_mod.SentRecord, want: []const []const u8) !void {
    try testing.expectEqual(want.len, rec.frames.len);
    var buf: [64]u8 = undefined;
    for (want, rec.frames) |w, f| {
        var at: usize = 0;
        for (f.bytes, 0..) |b, i| {
            const pair = std.fmt.bytesToHex([1]u8{b}, .upper);
            buf[at] = pair[0];
            buf[at + 1] = pair[1];
            at += 2;
            if (i + 1 < f.bytes.len) {
                buf[at] = ' ';
                at += 1;
            }
        }
        try testing.expectEqualStrings(w, buf[0..at]);
        try testing.expectEqual(@as(?u32, 0x010F), f.concept);
        try testing.expectEqual(runner_mod.Frame.Status.sent, f.status);
    }
}

test "sent: a two-job request lists both jobs' frames and ENDE's, in order, once the request ends" {
    const t = try Rig.create(.{ .events = "[" ++ connect_events ++ ", " ++ ident_events ++ ", " ++ ident_events ++ ", " ++ ident_events ++ "]", .strict = true });
    defer t.destroy();
    t.rr().begin();
    try testing.expectEqual(runner_mod.SentRecord.none, t.rr().sent());
    try testing.expectEqual(runner_mod.State.ready, t.run(.{ .ecu = "T", .job = "SEND" }));
    try testing.expectEqual(runner_mod.State.ready, t.run(.{ .ecu = "T", .job = "SEND" }));
    try testing.expectEqual(null, t.rr().end());
    try testing.expectEqual(null, t.cab.mismatch());
    const rec = t.rr().sent();
    try testing.expect(rec.live and rec.complete);
    try expectFrames(rec, &.{ ident_hex, ident_hex, ident_hex });
}

test "sent: a reconnect within a request keeps the first session's frames" {
    // TWICE sends, hangs up (its session handed back), connects and sends again; ENDE sends on
    // the second session (lenient: the recording has no answer for it, so the send fails).
    const t = try Rig.create(.{ .events =
        \\[{"op": "send", "hex": "8212F11A801F"}, {"op": "recv", "hex": "8212F11A801F"}, {"op": "recv", "hex": "82F1125A805F"}]
    });
    defer t.destroy();
    t.rr().begin();
    try testing.expectEqual(runner_mod.State.ready, t.run(.{ .ecu = "T", .job = "TWICE" }));
    _ = t.rr().end();
    try testing.expectEqual(2, t.cab.opens);
    const rec = t.rr().sent();
    try testing.expect(rec.live and rec.complete);
    // The first session's one frame, then the second's: TWICE's and ENDE's.
    try testing.expectEqual(3, rec.frames.len);
    try expectFrames(.{ .live = true, .complete = true, .frames = rec.frames[0..2] }, &.{ ident_hex, ident_hex });
    try testing.expectEqualSlices(u8, ident_frame ++ "\x1F", rec.frames[2].bytes);
}

test "sent: a request with no live job sent nothing; a stuck request is not complete" {
    {
        const t = try Rig.create(.{});
        defer t.destroy();
        t.rr().begin();
        try testing.expectEqual(runner_mod.State.ready, t.run(.{ .ecu = "T", .job = "_JOBS" }));
        _ = t.rr().end();
        try testing.expectEqual(runner_mod.SentRecord.none, t.rr().sent());
    }
    // ENDE does not finish within the grace (0; the worker is held): the request is stuck.
    const t = try Rig.create(.{});
    defer t.destroy();
    t.rr().begin();
    try testing.expectEqual(runner_mod.State.ready, t.run(.{ .ecu = "T", .job = "J" }));
    var h: HoldHooks = .{};
    t.r.test_hooks = h.hooks();
    t.r.options.ende_grace_ms = 0;
    _ = t.rr().end();
    try testing.expect(t.r.stuck());
    const rec = t.rr().sent();
    try testing.expect(rec.live and !rec.complete);
    try testing.expectEqual(0, rec.frames.len);
    h.release.set(testing.io);
    _ = t.r.waitPublished(std.math.maxInt(u64));
    t.r.is_stuck = false;
    t.r.test_hooks = null;
    t.r.options.ende_grace_ms = null;
}

test "sent: each request opens its own sessions, so libkline's per-session cap never adds up across requests" {
    // Every session may log 2 frames: a session kept across requests would refuse the third
    // request's sends. Each request sends 2 (SEND's, ENDE's) and lists only its own.
    const t = try Rig.create(.{ .events = "[" ++ connect_events ++ ", " ++ ident_events ++ ", " ++ ident_events ++ "]" });
    defer t.destroy();
    t.cab.max_frames = 2;
    for (0..3) |i| {
        t.rr().begin();
        try testing.expectEqual(runner_mod.State.ready, t.run(.{ .ecu = "T", .job = "SEND" }));
        try testing.expectEqual(null, t.rr().end());
        try expectFrames(t.rr().sent(), &.{ ident_hex, ident_hex });
        try testing.expectEqual(i + 1, t.cab.opens);
        try testing.expectEqual(i + 1, t.cab.closes);
    }
    try testing.expectEqual(null, try t.latched());
}

test "sent: a send libkline cannot log is not written, fails the job as frame_refused, latches, and nothing more is sent" {
    // libkline's cap lowered to 0: the first send is refused with not_recorded (S4).
    const t = try Rig.create(.{ .events = "[" ++ connect_events ++ ", " ++ ident_events ++ ", " ++ ident_events ++ "]" });
    defer t.destroy();
    t.cab.max_frames = 0;
    t.rr().begin();
    try testing.expectEqual(runner_mod.State.failed, t.run(.{ .ecu = "T", .job = "SEND" }));
    try testing.expectEqual(native.gate_refused, t.rr().failure().code);
    try testing.expect(std.mem.endsWith(u8, t.rr().failure().text, "(libkline: not_recorded)"));
    const info = (try t.latched()).?;
    try testing.expectEqualStrings("send", info.what);
    try testing.expectEqualStrings("not_recorded", info.reason);
    try testing.expectEqualStrings("T", info.ecu.?);
    try testing.expectEqualStrings("SEND", info.job.?);
    // ENDE's send is refused by the link's latch: libkline is not asked again.
    const remaining = t.cab.remaining();
    const ended = t.rr().end().?;
    try testing.expectEqual(native.gate_refused, ended.code);
    try testing.expectEqualStrings("(libkline: not_recorded)", ended.text);
    try testing.expectEqual(remaining, t.cab.remaining());
    const rec = t.rr().sent();
    try testing.expect(rec.live and rec.complete);
    try testing.expectEqual(0, rec.frames.len);
    // The next request is refused at the latch, before any session is opened.
    t.rr().begin();
    try testing.expectEqual(runner_mod.State.failed, t.run(.{ .ecu = "T", .job = "SEND" }));
    try testing.expectEqual(1, t.cab.opens);
    _ = t.rr().end();
    try testing.expectEqual(runner_mod.SentRecord.none, t.rr().sent());
}

// ---- the service's wait (README D74) ------------------------------------------------------

const service_mod = @import("service.zig");
const screen_files = @import("job_screen.zig");
const screen = @import("../screen.zig");

/// Before the job runs, the worker waits until the request thread's wait has begun (10 s at
/// most, so a service that never waits on the runner still gets its answer): the job is busy at
/// the first read of its state, and ends at once after the wait begins.
const WaitHooks = struct {
    r: *EngineRunner,

    fn hooks(self: *WaitHooks) TestHooks {
        return .{ .ctx = self, .before_run = beforeRun };
    }

    fn beforeRun(ctx: *anyopaque) void {
        const self: *WaitHooks = @ptrCast(@alignCast(ctx));
        const io = testing.io;
        const until = std.Io.Clock.awake.now(io).toMilliseconds() + 10_000;
        while (!self.r.wait_begun.isSet()) {
            const left = until - std.Io.Clock.awake.now(io).toMilliseconds();
            if (left <= 0) return;
            self.r.wait_begun.waitTimeout(io, .{ .duration = .{ .raw = .fromMilliseconds(left), .clock = .awake } }) catch {};
        }
    }
};

/// The machine's clock, as the service has it outside tests, counting its sleeps.
const CountedSystem = struct {
    system: clock.System,
    sleeps: u32 = 0,

    fn asClock(self: *CountedSystem) clock.Clock {
        return .{ .ctx = self, .nowFn = now, .sleepFn = sleep, .monotonicMsFn = mono, .io = self.system.io };
    }

    fn now(ctx: *anyopaque) clock.Local {
        const self: *CountedSystem = @ptrCast(@alignCast(ctx));
        return self.system.clock().now();
    }

    fn sleep(ctx: *anyopaque, ms: u64) void {
        const self: *CountedSystem = @ptrCast(@alignCast(ctx));
        self.sleeps += 1;
        self.system.clock().sleep(ms);
    }

    fn mono(ctx: *anyopaque) u64 {
        const self: *CountedSystem = @ptrCast(@alignCast(ctx));
        return self.system.clock().monotonicMs();
    }
};

/// A loaded policy that lets `_JOBS` run unscreened, and nothing else.
const jobs_policy = "{\"version\":1,\"namePattern\":\"^[A-Z_]+$\",\"maxArgLength\":10,\"allow\":{\"globalExact\":[\"_JOBS\"],\"patterns\":[],\"restrictedEcus\":{}}," ++
    "\"deny\":{\"substrings\":[],\"tokens\":[],\"ecuJobs\":{}},\"descriptionScreen\":{\"terms\":[\"start\"],\"ignore\":[]}}";

fn awakeMs() i64 {
    return std.Io.Clock.awake.now(testing.io).toMilliseconds();
}

test "D74: the service on the machine's clock sees a job that ends at once without a poll's sleep: it waits on the worker's signal" {
    // Structural, not a stopwatch (other suites load this machine): the worker is held until
    // the service's wait begins, so the job is busy at the service's first read; a service that
    // polls sleeps on its clock (counted), one that waits on the runner never does.
    const t = try Rig.create(.{ .policy_json = jobs_policy });
    defer t.destroy();
    try testing.expect(t.pol.loaded());
    var h: WaitHooks = .{ .r = &t.r };
    t.r.test_hooks = h.hooks();
    defer t.r.test_hooks = null;
    var counted: CountedSystem = .{ .system = .{ .io = testing.io } };
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const none = try screen.ApprovalList.init(a, &.{});
    var maker: screen_files.Files.Maker = .{ .io = testing.io, .ecu_path = t.ecu_path };
    var svc: service_mod.Service = .init(.{ .policy = &t.pol, .approvals = &none, .sources = maker.sources(), .runner = t.rr(), .clock = counted.asClock(), .job_timeout_seconds = 30, .max_job_timeout_seconds = 60 });
    var audit: service_mod.Audit = .{};
    const got = try svc.runJob(a, .{ .request = .{ .ecu = "T", .job = "_JOBS" }, .timeout_seconds = null }, &audit);
    try testing.expect(got == .ok);
    try testing.expect(t.r.waits >= 1);
    try testing.expectEqual(0, counted.sleeps);
    try testing.expect(!svc.stuck());
}

test "D74: wait returns as the worker publishes, not at its bound, and the next job's worker starts with the signal reset" {
    const t = try Rig.create(.{});
    defer t.destroy();
    var h: WaitHooks = .{ .r = &t.r };
    t.r.test_hooks = h.hooks();
    defer t.r.test_hooks = null;
    var system: clock.System = .{ .io = testing.io };
    t.rr().begin();
    for (0..2) |_| {
        t.r.wait_begun.reset();
        const before = t.r.waits_published;
        t.rr().start(.{ .ecu = "T", .job = "_JOBS" });
        // The worker is held until the wait begins: no outcome yet, and no signal (the first
        // job's was reset before the second worker started).
        try testing.expectEqual(runner_mod.State.busy, t.rr().state());
        try testing.expect(!t.r.done.isSet());
        const started = awakeMs();
        t.rr().wait(system.clock(), 60_000);
        try testing.expectEqual(runner_mod.State.ready, t.rr().state());
        try testing.expectEqual(before + 1, t.r.waits_published);
        // Woken by the worker: well inside its minute's bound, whatever the load.
        try testing.expect(awakeMs() - started < 30_000);
    }
    _ = t.rr().end();
}

test "D74: a cancel from another thread while the request thread waits stops the job, and the wait returns as it is published" {
    // ENDLOS holds in its first slice (the clock); the other thread cancels once the wait has
    // begun, then lets the slice end: the job ends cancelled and the wait returns at once.
    const t = try Rig.create(.{});
    defer t.destroy();
    t.held.block.store(true, .release);
    t.rr().begin();
    t.r.wait_begun.reset();
    t.rr().start(.{ .ecu = "T", .job = "ENDLOS" });
    const Canceller = struct {
        fn run(rig: *Rig) void {
            rig.held.sleeping.waitUncancelable(testing.io);
            rig.r.wait_begun.waitUncancelable(testing.io);
            rig.rr().cancel();
            rig.held.block.store(false, .release);
            rig.held.release.set(testing.io);
        }
    };
    const other = try std.Thread.spawn(.{}, Canceller.run, .{t});
    var system: clock.System = .{ .io = testing.io };
    const started = awakeMs();
    t.rr().wait(system.clock(), 60_000);
    other.join();
    try testing.expectEqual(runner_mod.State.failed, t.rr().state());
    try testing.expectEqual(0, t.rr().failure().code);
    try testing.expectEqual(1, t.r.waits_published);
    try testing.expect(awakeMs() - started < 30_000);
    _ = t.rr().end();
    try testing.expect(!t.r.stuck());
}

test "D74: on a clock with no Io (a test's) wait is the clock's own sleep, and a wait on a finished job returns at once" {
    const t = try Rig.create(.{});
    defer t.destroy();
    var fixed: clock.Fixed = .{ .gpa = testing.allocator, .local = clock.localAt(0, 0) };
    defer fixed.deinit();
    t.rr().begin();
    try testing.expectEqual(runner_mod.State.ready, t.run(.{ .ecu = "T", .job = "_JOBS" }));
    t.rr().wait(fixed.clock(), 50);
    try testing.expectEqualSlices(u64, &.{50}, fixed.slept.items);
    try testing.expectEqual(0, t.r.waits);
    var system: clock.System = .{ .io = testing.io };
    const started = awakeMs();
    t.rr().wait(system.clock(), 60_000);
    try testing.expect(awakeMs() - started < 30_000);
    try testing.expectEqual(1, t.r.waits);
    try testing.expectEqual(1, t.r.waits_published);
    _ = t.rr().end();
}

test "D74: a signal with no outcome yet (the worker preempted between them) does not hold a wait past its bound" {
    // The window between the worker's `done.set` and its `published` store, made by hand and
    // held open: no worker runs.
    const t = try Rig.create(.{});
    defer t.destroy();
    var system: clock.System = .{ .io = testing.io };
    t.r.published.store(false, .release);
    t.r.done.set(testing.io);
    const started = awakeMs();
    t.rr().wait(system.clock(), 50);
    const took = awakeMs() - started;
    try testing.expectEqual(runner_mod.State.busy, t.rr().state());
    try testing.expectEqual(1, t.r.waits);
    try testing.expectEqual(0, t.r.waits_published);
    // Not before its bound; and it returned (a wait that ignored the deadline would never have).
    try testing.expect(took >= 50);
    t.r.published.store(true, .release);
}
