//! The job service: what screens, runs, times and audits a `job` or `jobs` request, over a
//! `runner.Runner`. A port of reference/engine/Core/EdiabasService.cs as a native request
//! goes through it: `EffectiveTimeout`, `RunJob` and `RunJobIn`, `RunJobs`, `RunBatch`,
//! `RunItem`, `AgentJob` (the screen's group read), `Execute`, `UnreadableResults`,
//! `BreakAndSettle`, `EdiabasFailure`, and the nested `Session` (`BudgetLeftMs`, `EnsureInit`,
//! `Poisoned`, `Dispose`). Messages are copied from there, but for D79's. policy/cases/golden/service-cases.json holds the
//! reference's answers, run here through src/testing/scripted_runner.zig on a clock.Fixed.
//!
//! One item, in RunItem's order: an earlier job that did not stop is `not_run`; a budget that is
//! used up is `not_run`; a `jobs` request that has run for its `startWithinSeconds` is `not_run`
//! (the Zig engine's own; the reference has no such limit); the policy verdict; the file exists
//! (`ecu_not_found`); `begin` once per request (EnsureInit); if the verdict asks for the screen,
//! the SGBD it is screened against (`runner.file`: a group with no stored variant is first resolved
//! at the car, as the reference's `_JOBCOMMENTS` resolved it, under the item's timeout) and
//! `job_screen.screenJob`; then the job. A `frame_refused` from the screen (the group's resolution
//! included) or from the job fails the whole request. `execute` is the one loop the job and the
//! resolution run in: start, then the state after each wait on the runner (`runner.wait`: up to 50
//! ms of the clock, the reference's poll, ended early by a runner whose job has finished, README
//! D74); at the limit (the timeout, or what is left of the request's budget) a cancel, then up to
//! 10 s more of the same waits; a job still busy then poisons the request: nothing more is started,
//! `end` is never called, and the service is stuck for good. `end` is called once, when the request
//! ends, if `begin` was and no job is stuck.
//!
//! "Start" in `startWithinSeconds` is the moment the engine turns to the item: the limit is
//! checked once, there, before the policy verdict, so an item it lets through may then run its
//! description screen, a group's resolution at the car and the job, under the item's own
//! timeout, after the limit has passed.
//!
//! Left out of EdiabasService.cs, statement by statement (line numbers at this branch):
//!
//! - Listed in "What this plan changes in the roadmap" (a native request never meets them):
//!   - the queue wait: `WaitedTooLong` (:1362; called :236, :283) and `queuedMs` in the
//!     Session (:1392-1396);
//!   - a client that has gone: every `ct.IsCancellationRequested` (:787, :1084, :1110);
//!   - the BMW-tool conflict check: `ConflictFailure` (:1304; called :241, :288),
//!     `ToolStartedSince` (:1317; called :817, :1098, :1129-1147, :1461), `ToolStartedNotRun`
//!     (:1343), `ToolStartedFailure` (:1350; called :265), `ConflictRecheckMs` (:66),
//!     `LastConflictCheckMs`, `ToolStarted`, `ToolStoppedJob`;
//!   - the DLL: `TryLoad` (:1445-1457), the idle release (:148-194; `_loaded`, `_openSessions`
//!     :1400 and :1530, `_lastUseMs` :1529, `_handleMayBeOpen` :1189), `DllLoadState`
//!     (`_dll.Stuck` :1190, `_dll.Loaded`), an `apiEnd` that throws (:1513-1524).
//! - Dead on the native host, which builds its service without them
//!   (reference/engine/ediabasd-net/EdiabasdHost.cs:46-58; NativeEdiabasApi.Init, NativeEdiabasApi.cs:115,
//!   answers true for no interface): `RequestRefusal` (:1276; called :231, :278: the telegram
//!   check's latch and `requireGate`; the Zig front's latch and gate identity are front.zig's),
//!   `TelegramCheck` Begin (:1470-1479) and End (`InSession` :1254-1267), `apiInitExt` and the
//!   failing apiInit (:1483-1495), `_approvals?.Refresh()` (:228, :272; the front gives each
//!   request its approvals), `CableUse.Mark` (:1481), `session.JobStarted` (:1103; only the
//!   telegram check reads it), Execute's `Initialised` guard (:1076-1080; `runItem` begins
//!   before anything starts) and its "unexpected apiState" warning (:1154-1157; `runner.State`
//!   has no other states).
//!
//! The screen's own reads of a plain file and of a resolved group's variant are file reads
//! (job_screen.zig), not jobs: they take no time, but each passes the reference's budget check
//! before it (`ReadGate`, P5-R17).
//!
//! Memory: every response and audit string is allocated in the request's arena (or is the
//! caller's request text); results and failure texts are copied out of the runner before its
//! next call (P5-F5), so nothing points into the runner's storage once a request ends.

const std = @import("std");
const policy = @import("../policy.zig");
const screen = @import("../screen.zig");
const api = @import("../api.zig");
const describe = @import("../describe.zig");
/// The interpreter's clock, which the service and the front time requests on.
pub const clock = @import("../interp/clock.zig");
const request = @import("request.zig");
const error_map = @import("error_map.zig");
const shaping = @import("shaping.zig");
const job_screen = @import("job_screen.zig");
const runner = @import("runner.zig");
const Allocator = std.mem.Allocator;
const Value = std.json.Value;
const Failure = api.Failure;

/// EdiabasService.PollIntervalMs: the longest wait between two reads of a job's state (README
/// D74: the runner ends it early once the job has finished).
pub const poll_interval_ms = 50;
/// EdiabasService.BreakGraceMs.
pub const break_grace_ms = 10_000;

/// One audit entry for one item of a batch (the reference's ItemAudit).
pub const ItemAudit = struct { index: usize, error_code: ?api.Code, duration_ms: u64, ecu: ?[]const u8, job: ?[]const u8, rule: ?[]const u8 };
/// What the front writes to the audit log for a request (RequestAudit's Ecu, Job, Rule, Items).
pub const Audit = struct { ecu: ?[]const u8 = null, job: ?[]const u8 = null, rule: ?[]const u8 = null, items: []const ItemAudit = &.{} };

pub const Options = struct {
    policy: *const policy.Policy,
    approvals: *const screen.ApprovalList,
    /// Asked for one `Source` per request, with that request's arena (P5-R16).
    sources: job_screen.Sources,
    runner: runner.Runner,
    clock: clock.Clock,
    job_timeout_seconds: i32,
    max_job_timeout_seconds: i32,
    /// Where the reference's warnings (`_log.Warn`) go; none when null.
    log: ?*std.Io.Writer = null,
};

/// What a request is answered once a job did not stop. The words are this engine's (README D79):
/// the reference's name the VM's agent and a restart of Windows. The Mac server shows its user the
/// reason, not the message, so the reason says what to do as well.
const stuck_reason = "an earlier job did not stop after its break; restart Claude; the bridge is latched until the owner runs \"ediabasd unlatch\" in a terminal; do not run it yourself";
const stuck_message = "The engine (ediabasd) starts no more jobs: an earlier job did not stop after its break. " ++
    "Restart Claude; the bridge is latched until the owner runs \"ediabasd unlatch\" in a terminal. Do not run it yourself.";
const earlier_job_message = "An earlier job did not stop after its break; no further jobs are started.";

/// The info job whose read resolved a group on the reference (ReadDescription's `_JOBCOMMENTS`):
/// the name the group's resolution is policy-checked, timed and answered under.
const resolution_job = "_JOBCOMMENTS";

pub const Service = struct {
    options: Options,
    default_timeout_seconds: i32,
    max_timeout_seconds: i32,
    /// EdiabasService._stuck: a job was still busy after its cancel and the grace. Nothing
    /// touches the runner again.
    is_stuck: bool = false,
    /// What the last `runJob` or `runJobs` sent (S5, README D73), for the front to answer with:
    /// the runner's record once the request began; nothing when it was refused before `begin`.
    /// The frames are the runner's until its next `begin`.
    last_sent: runner.SentRecord = .none,

    /// The constructor's clamps: the maximum at least 1, the default within 1 and the maximum.
    pub fn init(options: Options) Service {
        const max = @max(1, options.max_job_timeout_seconds);
        return .{ .options = options, .max_timeout_seconds = max, .default_timeout_seconds = std.math.clamp(options.job_timeout_seconds, 1, max) };
    }

    /// EffectiveTimeout (:197): the request's `timeoutSeconds`, defaulted and clamped to the
    /// maximum.
    pub fn effectiveTimeout(self: *const Service, requested: ?i32) i32 {
        const r = requested orelse return self.default_timeout_seconds;
        return std.math.clamp(r, 1, self.max_timeout_seconds);
    }

    /// A job did not stop within the grace: nothing was ended, and the process must answer and
    /// exit.
    pub fn stuck(self: *const Service) bool {
        return self.is_stuck;
    }

    /// RunJob (:226) and RunJobIn (:249).
    /// `noinline`: a canary of the installed executable's symbol check (src/main.zig), found
    /// by name, ReleaseSafe included.
    pub noinline fn runJob(self: *Service, arena: Allocator, body: request.JobBody, audit: *Audit) Allocator.Error!api.Outcome(Value) {
        audit.ecu = body.request.ecu;
        audit.job = body.request.job;
        self.last_sent = .none;
        var session: Session = .init(self);
        errdefer self.last_sent = session.sent();
        errdefer _ = session.dispose();
        const run = try self.runItem(&session, arena, body.request, self.effectiveTimeout(body.timeout_seconds), null);
        audit.ecu = run.ecu;
        audit.job = run.job;
        audit.rule = run.rule;
        const outcome: api.Outcome(Value) = if (run.whole) |whole| .{ .failure = whole } else run.item;
        const answer = try endWith(&session, arena, outcome);
        self.last_sent = session.sent();
        return answer;
    }

    /// RunJobs (:270): 1 to 20 items, run in one request; `{items, durationMs}`, or the
    /// failure of the whole request.
    pub fn runJobs(self: *Service, arena: Allocator, body: request.JobsBody, audit: *Audit) Allocator.Error!api.Outcome(Value) {
        self.last_sent = .none;
        if (body.items.len < 1 or body.items.len > request.max_batch_items) {
            const message = std.fmt.comptimePrint("items must hold 1 to {d} jobs.", .{request.max_batch_items});
            return .{ .failure = try api.badRequest(arena, "items", message) };
        }

        const start = self.nowMs();
        var session: Session = .init(self);
        errdefer self.last_sent = session.sent();
        errdefer _ = session.dispose();
        const outcome = try self.runBatch(&session, arena, body, audit, start);
        const answer = try endWith(&session, arena, outcome);
        self.last_sent = session.sent();
        return answer;
    }

    /// RunBatch (:759): the items in order, `{items, durationMs}`, or the failure of the whole
    /// request; the session is ended by the caller.
    fn runBatch(self: *Service, session: *Session, arena: Allocator, body: request.JobsBody, audit: *Audit, start: i64) Allocator.Error!api.Outcome(Value) {
        const timeout = self.effectiveTimeout(body.timeout_seconds);

        var items = std.json.Array.init(arena);
        try items.ensureTotalCapacity(body.items.len);
        var audits: std.ArrayList(ItemAudit) = .empty;
        try audits.ensureTotalCapacity(arena, body.items.len);
        defer audit.items = audits.items;
        for (body.items, 0..) |item, i| {
            const item_start = self.nowMs();
            const run = try self.runItem(session, arena, item, timeout, body.start_within_seconds);
            const code: ?api.Code = if (run.whole) |w| w.code else switch (run.item) {
                .ok => null,
                .failure => |f| f.code,
            };
            audits.appendAssumeCapacity(.{ .index = i, .error_code = code, .duration_ms = self.elapsedSince(item_start), .ecu = run.ecu, .job = run.job, .rule = run.rule });
            if (run.whole) |whole| return .{ .failure = whole };
            items.appendAssumeCapacity(try batchItem(arena, run.item));
        }

        var response: std.json.ObjectMap = .empty;
        try response.ensureTotalCapacity(arena, 2);
        response.putAssumeCapacity("items", .{ .array = items });
        response.putAssumeCapacity("durationMs", .{ .integer = self.sinceSigned(start) });
        return .{ .ok = .{ .object = response } };
    }

    /// RunItem's answer: the item (a JobResult, or its failure), the names and rule for the
    /// audit, and the failure of the whole request when there is one.
    const ItemRun = struct { item: api.Outcome(Value), ecu: ?[]const u8, job: ?[]const u8, rule: ?[]const u8 = null, whole: ?Failure = null };

    /// RunItem (:779). `start_within` is a `jobs` request's `startWithinSeconds` (null for no
    /// limit, and for a `job`): the Zig engine's own, with no counterpart in RunItem.
    fn runItem(self: *Service, session: *Session, arena: Allocator, req: request.JobRequest, timeout: i32, start_within: ?i32) Allocator.Error!ItemRun {
        const item_start = self.nowMs();
        var run: ItemRun = .{ .item = undefined, .ecu = req.ecu, .job = req.job };

        if (session.poisoned) return fail(run, notRun(earlier_job_message), null);
        if (session.budgetLeftMs() <= 0) {
            return fail(run, notRun(try std.fmt.allocPrint(arena, "The request reached its {d} s limit before this job started.", .{self.max_timeout_seconds})), null);
        }
        // Not in the reference: `startWithinSeconds` bounds when an item may start, never how
        // long a started job runs (its timeout and the request's budget do that, as above).
        if (start_within) |limit| {
            if (self.nowMs() -| session.start_ms >= @as(i64, limit) * 1000) {
                return fail(run, notRun(try std.fmt.allocPrint(arena, "The request reached its {d} s start limit before this job started.", .{limit})), null);
            }
        }

        const verdict = try self.options.policy.evaluate(arena, req.ecu, req.job, req.args, req.results);
        run.ecu = verdict.ecu orelse req.ecu;
        run.job = verdict.job orelse req.job;
        if (!verdict.allowed) return fail(run, try describe.refused(arena, run.ecu, run.job, verdict.rule), verdict.rule);
        // An allowed verdict names both, upper-cased.
        const ecu = verdict.ecu orelse return fail(run, try describe.refused(arena, run.ecu, run.job, verdict.rule), verdict.rule);
        const job = verdict.job orelse return fail(run, try describe.refused(arena, run.ecu, run.job, verdict.rule), verdict.rule);

        const source = try session.source(arena);
        if (!source.exists(ecu)) return fail(run, try describe.ecuNotFound(arena, ecu), null);

        if (try session.ensureInit(arena)) |init_failure| return wholeRequest(run, init_failure);

        if (verdict.screen) {
            if (try self.screenItem(session, arena, source, ecu, job, req.args, timeout)) |screen_failure| {
                // Native engine: the screen's own read (a group resolved at the car) sent a
                // telegram the cable layer refused. As for the job itself, the whole request fails.
                if (screen_failure.code == .frame_refused) return wholeRequest(run, screen_failure);
                return fail(run, screen_failure, if (screen_failure.code == .job_needs_review) job_screen.screen_rule else null);
            }
        }

        const executed = try self.execute(session, arena, ecu, job, .{ .ecu = ecu, .job = job, .args = req.args orelse "", .results = req.results orelse "" }, timeout, true);
        const read = switch (executed) {
            .failure => |f| {
                // Native engine: the cable layer refused a telegram this job tried to send. The
                // whole request fails and nothing more is started, whatever the SGBD made of it.
                if (f.code == .frame_refused) return wholeRequest(run, f);
                if (f.code == .job_not_allowed) {
                    if (self.options.runner.refused()) |r| return fail(run, f, try arena.dupe(u8, r.rule));
                }
                return fail(run, f, null);
            },
            .ok => |r| r orelse return fail(run, try self.unreadableResults(arena, ecu, job), null),
        };

        // JobResult: {ecu, job, variant, jobStatus, systemResults, sets, durationMs}.
        var result: std.json.ObjectMap = .empty;
        try result.ensureTotalCapacity(arena, 7);
        result.putAssumeCapacity("ecu", .{ .string = ecu });
        result.putAssumeCapacity("job", .{ .string = job });
        result.putAssumeCapacity("variant", optString(read.variant));
        result.putAssumeCapacity("jobStatus", optString(read.job_status));
        result.putAssumeCapacity("systemResults", read.system_results);
        result.putAssumeCapacity("sets", read.sets);
        result.putAssumeCapacity("durationMs", .{ .integer = self.sinceSigned(item_start) });
        run.item = .{ .ok = .{ .object = result } };
        return run;
    }

    /// ScreenJob's place in RunItem (:827): the SGBD the job is screened against, resolving a
    /// group at the car first when its variant is not stored, then job_screen.screenJob. Null
    /// when the job may run.
    ///
    /// The resolution stands where the reference's `_JOBCOMMENTS` read stood (AgentJob, :1057):
    /// the poisoned check, then the policy for `_JOBCOMMENTS` with the job as its argument (a
    /// refusal is answered as screenJob answers it, and nothing is resolved), then `execute`
    /// under the item's timeout and the request's budget, its failure kept as the screen's.
    fn screenItem(self: *Service, session: *Session, arena: Allocator, source: job_screen.Source, ecu: []const u8, job: []const u8, args: ?[]const u8, timeout: i32) Allocator.Error!?Failure {
        const runs = self.options.runner;
        var gate: ReadGate = .{ .service = self, .session = session };
        const file = switch (try runs.file(arena, ecu)) {
            .file => |f| f,
            .at_car => file: {
                gate.resolved_here = true;
                if (session.poisoned) return notRun(earlier_job_message);
                if (try job_screen.agentJobRefusal(arena, self.options.policy, ecu, resolution_job, job)) |refusal| return refusal;
                switch (try self.execute(session, arena, ecu, resolution_job, .{ .ecu = ecu, .job = null }, timeout, false)) {
                    .failure => |f| return f,
                    .ok => {},
                }
                break :file switch (try runs.file(arena, ecu)) {
                    .file => |f| f,
                    // Resolved, but no variant was stored: nothing names the SGBD the group
                    // stands for, so the job fails closed, as an SGBD that cannot be read
                    // (the reference always stores the variant it resolved). The read the
                    // screen would make next passes the same policy and gate checks as the
                    // resolution did, so this is where it would fail.
                    .at_car => return try describe.unreadable(arena, ecu, "a group file is not an SGBD; the screen reads its variant"),
                };
            },
        };
        return switch (try job_screen.screenJobGated(arena, self.options.policy, self.options.approvals, source, file, ecu, job, args, gate.gate())) {
            .pass => null,
            .refuse => |f| f,
        };
    }

    /// Execute (:1074): start, then the state after each wait on the runner (at most 50 ms of the
    /// clock, the reference's poll; README D74) until the job is not busy; at the
    /// limit, `min(timeout, the request's budget left)`, a cancel (BreakAndSettle) and
    /// job_timeout. A job that ends in an error is EdiabasFailure; one that ends ready gives its
    /// results shaped into `arena` (null: they could not be read), or nothing for a group's
    /// resolution (`read_results` false). `job` names the job in messages.
    fn execute(self: *Service, session: *Session, arena: Allocator, ecu: []const u8, job: []const u8, call: runner.Call, timeout_seconds: i32, read_results: bool) Allocator.Error!api.Outcome(?shaping.Shaped) {
        // The request budget binds every job, not only the decision to start an item: no job may
        // run past it, so the whole request ends within maxJobTimeoutSeconds plus the grace.
        const budget_left_ms = session.budgetLeftMs();
        if (budget_left_ms <= 0) {
            return .{ .failure = notRun(try std.fmt.allocPrint(arena, "The request reached its {d} s limit before {s} started.", .{ self.max_timeout_seconds, job })) };
        }

        const runs = self.options.runner;
        runs.start(call);
        const started = self.nowMs();
        const timeout_ms = @as(i64, timeout_seconds) * 1000;
        const limit_ms = @min(timeout_ms, budget_left_ms);
        var state = runs.state();
        while (state == .busy) : (state = runs.state()) {
            if (self.nowMs() -| started >= limit_ms) {
                // Broken off before anything is allocated: an allocation that fails must not
                // leave the job running for the request's end (`end` on a busy job).
                const budget_bound = limit_ms < timeout_ms;
                if (budget_bound)
                    self.warn("{s} {s}: still busy when the request reached its {d} s limit; breaking it off", .{ ecu, job, self.max_timeout_seconds })
                else
                    self.warn("{s} {s}: still busy after {d} s; breaking it off", .{ ecu, job, timeout_seconds });
                self.breakAndSettle(session, ecu, job);
                const why = if (budget_bound)
                    try std.fmt.allocPrint(arena, "when the request reached its {d} s limit", .{self.max_timeout_seconds})
                else
                    try std.fmt.allocPrint(arena, "after {d} s", .{timeout_seconds});
                var details: std.json.ObjectMap = .empty;
                try details.put(arena, "timeoutSeconds", .{ .integer = timeout_seconds });
                return .{ .failure = .{
                    .code = .job_timeout,
                    .message = try std.fmt.allocPrint(arena, "{s} was still running {s} and was stopped.", .{ job, why }),
                    .details = .{ .object = details },
                } };
            }
            runs.wait(self.options.clock, poll_interval_ms);
        }

        if (state != .ready) {
            if (runs.refused()) |r| return .{ .failure = try variantRefused(arena, ecu, job, r) };
            return .{ .failure = try self.ediabasFailure(arena, ecu, job) };
        }
        if (!read_results) return .{ .ok = null };
        const sets = runs.sets() orelse return .{ .ok = null };
        return .{ .ok = try shaping.shape(arena, sets) };
    }

    /// UnreadableResults (:1168): the job ended ready but its result sets could not be read.
    /// Whatever EDIABAS says goes in the details, not in the message.
    fn unreadableResults(self: *Service, arena: Allocator, ecu: []const u8, job: []const u8) Allocator.Error!Failure {
        const e = self.options.runner.failure();
        const text = try arena.dupe(u8, e.text);
        self.warn("{s} {s}: finished but its results could not be read (EDIABAS error {d}: {s})", .{ ecu, job, e.code, text });
        var details: std.json.ObjectMap = .empty;
        try details.ensureTotalCapacity(arena, 3);
        details.putAssumeCapacity("errorCode", .{ .integer = e.code });
        details.putAssumeCapacity("errorText", .{ .string = text });
        details.putAssumeCapacity("resultsUnread", .{ .bool = true });
        return .{ .code = .ediabas_error, .message = "The job finished but its results could not be read.", .details = .{ .object = details } };
    }

    /// BreakAndSettle (:1176): cancel, then wait on the runner (at most 50 ms at a time, as
    /// `execute`) for up to the grace. A job still busy then
    /// poisons the request and the service: no end, nothing started again.
    fn breakAndSettle(self: *Service, session: *Session, ecu: []const u8, job: []const u8) void {
        const runs = self.options.runner;
        runs.cancel();
        const since = self.nowMs();
        while (runs.state() == .busy) {
            if (self.nowMs() -| since >= break_grace_ms) {
                self.warn("{s} {s}: still busy {d} ms after its break; it is left running, and this engine starts no more jobs", .{ ecu, job, break_grace_ms });
                session.poisoned = true;
                self.is_stuck = true;
                return;
            }
            runs.wait(self.options.clock, poll_interval_ms);
        }
    }

    /// EdiabasFailure (:1198): the engine's code and text through the error map, logged.
    fn ediabasFailure(self: *Service, arena: Allocator, ecu: []const u8, job: []const u8) Allocator.Error!Failure {
        const e = self.options.runner.failure();
        // Every code is logged, so codes not yet in the map can be added later.
        self.warn("EDIABAS error {d} for {s} {s}: {s}", .{ e.code, ecu, job, e.text });
        return error_map.failure(arena, e);
    }

    fn warn(self: *Service, comptime fmt: []const u8, args: anytype) void {
        const w = self.options.log orelse return;
        // A log that cannot be written loses the line; the answer does not change.
        w.print(fmt ++ "\n", args) catch {};
    }

    fn nowMs(self: *const Service) i64 {
        return std.math.cast(i64, self.options.clock.monotonicMs()) orelse std.math.maxInt(i64);
    }

    fn sinceSigned(self: *const Service, start: i64) i64 {
        return self.nowMs() -| start;
    }

    fn elapsedSince(self: *const Service, start: i64) u64 {
        return std.math.cast(u64, self.sinceSigned(start)) orelse 0;
    }
};

/// Execute's budget check (:1091-1095) for the screen's reads, which are file reads here and
/// take no time (P5-R17): before `_JOBCOMMENTS` and before `_ARGUMENTS`, after each one's
/// policy check, a request whose budget is used up answers not_run "…before _ARGUMENTS
/// started." as the reference does. The description read of a group resolved in this item is
/// the resolution itself, which `execute` checked under the name `_JOBCOMMENTS`: it is not
/// checked twice. (AgentJob's poisoned check, before the policy, cannot be true here: a
/// resolution that poisons the request answers its own failure.)
const ReadGate = struct {
    service: *Service,
    session: *Session,
    resolved_here: bool = false,

    fn gate(self: *ReadGate) job_screen.Gate {
        return .{ .ctx = self, .beforeFn = before };
    }

    fn before(ctx: *anyopaque, arena: Allocator, info_job: []const u8) Allocator.Error!?Failure {
        const self: *ReadGate = @ptrCast(@alignCast(ctx));
        if (self.resolved_here and std.mem.eql(u8, info_job, resolution_job)) return null;
        if (self.session.budgetLeftMs() > 0) return null;
        return notRun(try std.fmt.allocPrint(arena, "The request reached its {d} s limit before {s} started.", .{ self.service.max_timeout_seconds, info_job }));
    }
};

/// The nested Session (:1384): one begin … end cycle. `end` is called once if `begin` was,
/// unless a job never stopped.
const Session = struct {
    service: *Service,
    /// When the request arrived, for its budget.
    start_ms: i64,
    init_called: bool = false,
    /// `begin` was called for this request (kept after `dispose`).
    began: bool = false,
    init_failure: ?Failure = null,
    /// A job of this request was still busy after its cancel and the grace.
    poisoned: bool = false,
    made: ?job_screen.Source = null,

    fn init(service: *Service) Session {
        return .{ .service = service, .start_ms = service.nowMs() };
    }

    /// BudgetLeftMs: what is left of the request's maxJobTimeoutSeconds; zero or less means
    /// no further job may start.
    fn budgetLeftMs(self: *const Session) i64 {
        return (self.start_ms +| @as(i64, self.service.max_timeout_seconds) * 1000) -| self.service.nowMs();
    }

    /// EnsureInit (:1432): `begin` once; on a stuck service, ediabas_unavailable instead, and
    /// the runner is not asked.
    fn ensureInit(self: *Session, arena: Allocator) Allocator.Error!?Failure {
        if (self.init_called or self.init_failure != null) return self.init_failure;
        if (self.service.is_stuck) {
            self.init_failure = .{ .code = .ediabas_unavailable, .message = stuck_message, .details = try api.object(arena, &.{.{ "reason", .{ .string = stuck_reason } }}) };
            return self.init_failure;
        }
        self.service.options.runner.begin();
        self.init_called = true;
        self.began = true;
        return null;
    }

    /// The request's source, made at its first use (P5-R16).
    fn source(self: *Session, arena: Allocator) Allocator.Error!job_screen.Source {
        if (self.made) |s| return s;
        const s = try self.service.options.sources.make(arena);
        self.made = s;
        return s;
    }

    /// Dispose (:1498): `end`, unless `begin` was never called or a job never stopped. Its
    /// refusal, when the cable was latched at the end (README D69). Once: a second call (the
    /// errdefer, when the answer cannot be made after it) ends nothing.
    fn dispose(self: *Session) ?error_map.EngineError {
        if (!self.init_called or self.poisoned) return null;
        self.init_called = false;
        return self.service.options.runner.end();
    }

    /// What the request sent, once it ended (or went stuck): nothing when `begin` was never
    /// called; not complete when a job never stopped (the request is poisoned, `end` was never
    /// called, so the runner's record was never taken: a job that stops after the grace has
    /// still written its frames on a session no one handed back); else the runner's record.
    fn sent(self: *const Session) runner.SentRecord {
        if (!self.began) return .none;
        if (self.poisoned) return .stuck;
        return self.service.options.runner.sent();
    }
};

/// The request's answer once its session is disposed: a cable the gate latched during the
/// request, its ENDE included, fails the whole request as frame_refused, unless it already does
/// (README D69). This step after the session is the Zig engine's own: EdiabasService's InSession
/// now only disposes the session (the VM's telegram check it ran after Dispose went with the
/// agent's EDIABAS path), and the reference answers a refused ENDE as its job ends
/// (src/testing/job_cases.zig).
fn endWith(session: *Session, arena: Allocator, outcome: api.Outcome(Value)) Allocator.Error!api.Outcome(Value) {
    const refused = session.dispose() orelse return outcome;
    switch (outcome) {
        .failure => |f| if (f.code == .frame_refused) return outcome,
        .ok => {},
    }
    return .{ .failure = try error_map.failure(arena, refused) };
}

/// README D70: the engine did not run `job` because the policy refuses it for the variant the
/// group `ecu` resolved to. The refusal names the variant, and says what `ecu` is on this car.
fn variantRefused(arena: Allocator, ecu: []const u8, job: []const u8, r: runner.Refused) Allocator.Error!Failure {
    const variant = try arena.dupe(u8, r.ecu);
    const rule = try arena.dupe(u8, r.rule);
    var f = try describe.refused(arena, variant, job, rule);
    f.message = try std.fmt.allocPrint(arena, "{s} ({s} is {s} on this car.)", .{ f.message, ecu, variant });
    return f;
}

fn fail(run: Service.ItemRun, f: Failure, rule: ?[]const u8) Service.ItemRun {
    var r = run;
    r.item = .{ .failure = f };
    r.rule = rule;
    return r;
}

fn wholeRequest(run: Service.ItemRun, f: Failure) Service.ItemRun {
    var r = run;
    r.item = .{ .failure = f };
    r.rule = null;
    r.whole = f;
    return r;
}

/// ApiFailure.Of(ApiErrors.NotRun, message): no details.
fn notRun(message: []const u8) Failure {
    return .{ .code = .not_run, .message = message, .details = .null };
}

fn optString(v: ?[]const u8) Value {
    return if (v) |s| .{ .string = s } else .null;
}

/// BatchItem: `{ok, result, error}`, the error `{code, message, details}`.
fn batchItem(arena: Allocator, item: api.Outcome(Value)) Allocator.Error!Value {
    var out: std.json.ObjectMap = .empty;
    try out.ensureTotalCapacity(arena, 3);
    switch (item) {
        .ok => |v| {
            out.putAssumeCapacity("ok", .{ .bool = true });
            out.putAssumeCapacity("result", v);
            out.putAssumeCapacity("error", .null);
        },
        .failure => |f| {
            out.putAssumeCapacity("ok", .{ .bool = false });
            out.putAssumeCapacity("result", .null);
            out.putAssumeCapacity("error", try api.errorValue(arena, f));
        },
    }
    return .{ .object = out };
}

// ---- tests -----------------------------------------------------------------------------------

const testing = std.testing;
const scripted_mod = @import("../testing/scripted_runner.zig");
const Scripted = scripted_mod.Scripted;
const SgbdBuilder = @import("../testing/sgbd_builder.zig").SgbdBuilder;

fn field(v: Value, key: []const u8) !Value {
    if (v != .object) return error.NotAnObject;
    return v.object.get(key) orelse error.MissingField;
}

fn string(v: Value) ![]const u8 {
    if (v != .string) return error.NotAString;
    return v.string;
}

fn list(v: Value) ![]const Value {
    if (v != .array) return error.NotAnArray;
    return v.array.items;
}

fn integer(v: Value) !i64 {
    return switch (v) {
        .integer => |n| n,
        .number_string => |s| std.fmt.parseInt(i64, s, 10),
        else => error.NotANumber,
    };
}

fn optField(v: Value, key: []const u8) ?Value {
    if (v != .object) return null;
    const x = v.object.get(key) orelse return null;
    return if (x == .null) null else x;
}

/// A clock.Fixed's clock that counts the reads of the wall time: the service only sleeps on
/// its clock and reads its monotonic count.
const Counted = struct {
    fixed: *clock.Fixed,
    nows: usize = 0,

    fn clock_(self: *Counted) clock.Clock {
        return .{ .ctx = self, .nowFn = now, .sleepFn = sleep, .monotonicMsFn = mono };
    }
    fn now(ctx: *anyopaque) clock.Local {
        const self: *Counted = @ptrCast(@alignCast(ctx));
        self.nows += 1;
        return self.fixed.local;
    }
    fn sleep(ctx: *anyopaque, ms: u64) void {
        const self: *Counted = @ptrCast(@alignCast(ctx));
        self.fixed.clock().sleep(ms);
    }
    fn mono(ctx: *anyopaque) u64 {
        const self: *Counted = @ptrCast(@alignCast(ctx));
        return self.fixed.mono_ms;
    }
};

/// One case's service: its policy, approvals, scripted runner and clock, in the case's arena.
const Case = struct {
    a: Allocator,
    name: []const u8,
    given: Value,
    expect: Value,
    fixed: *clock.Fixed,
    counted: *Counted,
    policy: *policy.Policy,
    approvals: *screen.ApprovalList,
    scripted: *Scripted,
    service: Service,

    fn init(a: Allocator, c: Value) !Case {
        const given = try field(c, "given");
        const fixed = try a.create(clock.Fixed);
        fixed.* = .{ .gpa = a, .local = clock.localAt(0, 0) };
        const counted = try a.create(Counted);
        counted.* = .{ .fixed = fixed };
        const p = try a.create(policy.Policy);
        if (optField(given, "policy")) |name| {
            // ServiceCasesTests: JobPolicy.Parse("{}"), a policy that did not load.
            if (!std.mem.eql(u8, try string(name), "unloaded")) return error.UnknownPolicy;
            p.* = try policy.parse(a, "{}");
            try testing.expect(!p.loaded());
        } else p.* = try policy.embedded(a);
        var reviewed: std.ArrayList([]const u8) = .empty;
        for (try list(try field(given, "reviewedJobs"))) |r| try reviewed.append(a, try string(r));
        const approvals = try a.create(screen.ApprovalList);
        approvals.* = try screen.ApprovalList.init(a, reviewed.items);
        const scripted = try a.create(Scripted);
        scripted.* = try Scripted.init(a, try field(given, "script"), try field(given, "ecus"), fixed);
        return .{
            .a = a,
            .name = try string(try field(c, "name")),
            .given = given,
            .expect = try field(c, "expect"),
            .fixed = fixed,
            .counted = counted,
            .policy = p,
            .approvals = approvals,
            .scripted = scripted,
            .service = .init(.{
                .policy = p,
                .approvals = approvals,
                .sources = scripted.sources(),
                .runner = scripted.runner(),
                .clock = counted.clock_(),
                .job_timeout_seconds = @intCast(try integer(try field(given, "jobTimeoutSeconds"))),
                .max_job_timeout_seconds = @intCast(try integer(try field(given, "maxJobTimeoutSeconds"))),
            }),
        };
    }
};

/// What one request did, as a case's `expect` (or `expect.next`) has it, plus the sleeps.
const Observed = struct { expect: Value, sleeps: []const u64, items: []const request.JobRequest = &.{}, started_with: []const scripted_mod.Args = &.{} };

fn jobRequest(item: Value) !request.JobRequest {
    return .{
        .ecu = try string(try field(item, "ecu")),
        .job = try string(try field(item, "job")),
        .args = if (optField(item, "args")) |x| try string(x) else null,
        .results = if (optField(item, "results")) |x| try string(x) else null,
    };
}

/// The answer as the front writes it: `{ok, result}`, or `{ok, error}` with the error's HTTP
/// status first.
fn responseValue(a: Allocator, outcome: api.Outcome(Value)) !Value {
    var out: std.json.ObjectMap = .empty;
    switch (outcome) {
        .ok => |v| {
            try out.put(a, "ok", .{ .bool = true });
            try out.put(a, "result", v);
        },
        .failure => |f| {
            try out.put(a, "ok", .{ .bool = false });
            try out.put(a, "error", try errorWithStatus(a, f));
        },
    }
    return .{ .object = out };
}

fn errorWithStatus(a: Allocator, f: Failure) !Value {
    var e: std.json.ObjectMap = .empty;
    try e.put(a, "status", .{ .integer = api.status(f.code) });
    try e.put(a, "code", .{ .string = api.text(f.code) });
    try e.put(a, "message", .{ .string = f.message });
    try e.put(a, "details", f.details);
    return .{ .object = e };
}

/// Runs one `{method, request}` of a case on its service, in `ra` (the request's arena), and
/// gives what the case's expect holds for it.
fn runRequest(c: *Case, ra: Allocator, method: []const u8, req: Value) !Observed {
    const s = c.scripted;
    const started_before = s.started.items.len;
    const breaks = s.breaks;
    const begun = s.begun;
    const ended = s.ended;
    const sleeps_before = c.fixed.slept.items.len;
    const start_ms = c.fixed.mono_ms;
    var audit: Audit = .{};
    const timeout: ?i32 = if (optField(req, "timeoutSeconds")) |t| @intCast(try integer(t)) else null;
    var asked: []request.JobRequest = undefined;
    const outcome = if (std.mem.eql(u8, method, "job")) blk: {
        asked = try ra.alloc(request.JobRequest, 1);
        asked[0] = try jobRequest(req);
        break :blk try c.service.runJob(ra, .{ .request = asked[0], .timeout_seconds = timeout }, &audit);
    } else if (std.mem.eql(u8, method, "jobs")) blk: {
        const raw = try list(try field(req, "items"));
        asked = try ra.alloc(request.JobRequest, raw.len);
        for (raw, asked) |r, *i| i.* = try jobRequest(r);
        break :blk try c.service.runJobs(ra, .{ .items = asked, .timeout_seconds = timeout }, &audit);
    } else return error.UnknownMethod;

    var started = std.json.Array.init(ra);
    for (s.started.items[started_before..]) |x| try started.append(.{ .string = x });
    var items = std.json.Array.init(ra);
    for (audit.items) |i| {
        var o: std.json.ObjectMap = .empty;
        try o.put(ra, "index", .{ .integer = @intCast(i.index) });
        try o.put(ra, "ecu", optString(i.ecu));
        try o.put(ra, "job", optString(i.job));
        try o.put(ra, "rule", optString(i.rule));
        try o.put(ra, "errorCode", optString(if (i.error_code) |code| api.text(code) else null));
        try o.put(ra, "durationMs", .{ .integer = @intCast(i.duration_ms) });
        try items.append(.{ .object = o });
    }
    var audit_value: std.json.ObjectMap = .empty;
    try audit_value.put(ra, "ecu", optString(audit.ecu));
    try audit_value.put(ra, "job", optString(audit.job));
    try audit_value.put(ra, "rule", optString(audit.rule));
    try audit_value.put(ra, "items", .{ .array = items });

    var e: std.json.ObjectMap = .empty;
    try e.put(ra, "response", try responseValue(ra, outcome));
    try e.put(ra, "started", .{ .array = started });
    try e.put(ra, "breaks", .{ .integer = s.breaks - breaks });
    try e.put(ra, "begins", .{ .integer = s.begun - begun });
    try e.put(ra, "ended", .{ .bool = s.ended != ended });
    try e.put(ra, "ends", .{ .integer = s.ended - ended });
    try e.put(ra, "stuck", .{ .bool = c.service.stuck() });
    try e.put(ra, "elapsedMs", .{ .integer = @intCast(c.fixed.mono_ms - start_ms) });
    try e.put(ra, "audit", .{ .object = audit_value });
    return .{ .expect = .{ .object = e }, .sleeps = c.fixed.slept.items[sleeps_before..], .items = asked, .started_with = s.started_with.items[started_before..] };
}

/// `want` (a case's expect, `next` left out) is `got`, key by key.
fn expectSameExpect(name: []const u8, want: Value, got: Value) !void {
    var n: usize = 0;
    for (want.object.keys(), want.object.values()) |k, v| {
        if (std.mem.eql(u8, k, "next")) continue;
        n += 1;
        shaping.expectSameJson(v, got.object.get(k) orelse return report(name, error.MissingKey)) catch |e| {
            std.debug.print("key: {s}\n", .{k});
            return report(name, e);
        };
    }
    try testing.expectEqual(got.object.count(), n);
}

fn report(name: []const u8, e: anyerror) anyerror {
    std.debug.print("case: {s}\n", .{name});
    return e;
}

/// The cases' `next` requests whose method is `describe`: the Zig describe reads files
/// (describe.zig) and is not the service's, and a Zig process that is stuck answers and exits
/// (exit 3), so no request follows it. Only "stuck: a describe after a stuck job is refused and
/// reads nothing" has one.
const describe_next = "stuck: a describe after a stuck job is refused and reads nothing";

/// Every request of every case of service-cases.json, through `check` (the case, which request,
/// what was observed, and what the case expects of it). Counts what it ran.
fn forEveryRequest(state: anytype, comptime check: fn (@TypeOf(state), *Case, Observed, Value) anyerror!void) !struct { first: usize, next: usize, skipped: usize } {
    var root_arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer root_arena.deinit();
    const root = try shaping.readServiceCases(root_arena.allocator());
    var firsts: usize = 0;
    var nexts: usize = 0;
    var skipped: usize = 0;
    for (try list(try field(root, "cases"))) |raw| {
        var case_arena = std.heap.ArenaAllocator.init(testing.allocator);
        defer case_arena.deinit();
        var c = try Case.init(case_arena.allocator(), raw);
        defer c.fixed.deinit();
        // Each request in an arena of its own, freed before the next one.
        {
            var req_arena = std.heap.ArenaAllocator.init(testing.allocator);
            defer req_arena.deinit();
            const observed = runRequest(&c, req_arena.allocator(), try string(try field(c.given, "method")), try field(c.given, "request")) catch |e| return report(c.name, e);
            check(state, &c, observed, c.expect) catch |e| return report(c.name, e);
            firsts += 1;
        }
        const next = optField(c.given, "next") orelse continue;
        const method = try string(try field(next, "method"));
        if (std.mem.eql(u8, method, "describe")) {
            try testing.expectEqualStrings(describe_next, c.name);
            skipped += 1;
            continue;
        }
        var req_arena = std.heap.ArenaAllocator.init(testing.allocator);
        defer req_arena.deinit();
        const observed = runRequest(&c, req_arena.allocator(), method, try field(next, "request")) catch |e| return report(c.name, e);
        check(state, &c, observed, try field(c.expect, "next")) catch |e| return report(c.name, e);
        nexts += 1;
    }
    return .{ .first = firsts, .next = nexts, .skipped = skipped };
}

/// D79: the texts of the reference that this engine says in its own words (EdiabasService's
/// StuckReason and StuckMessage, and RunItem's text for the items after a stuck one), each with
/// this engine's.
const d79 = [_]struct { reference: []const u8, zig: []const u8 }{
    .{ .reference = "an earlier job did not stop after apiBreak; the agent must be restarted", .zig = stuck_reason },
    .{ .reference = "EDIABAS cannot be used: an earlier job did not stop after apiBreak, so the agent no longer touches EDIABAS. The agent must be restarted (restart Windows in the VM).", .zig = stuck_message },
    .{ .reference = "An earlier job did not stop after apiBreak; no further jobs are started.", .zig = earlier_job_message },
};

/// `v`, a case's expect, with each whole string of `d79` in this engine's words. Counts them.
fn mapD79(v: *Value, mapped: *usize) void {
    switch (v.*) {
        .object => |*o| for (o.values()) |*x| mapD79(x, mapped),
        .array => |*l| for (l.items) |*x| mapD79(x, mapped),
        .string => |s| for (d79) |d| {
            if (!std.mem.eql(u8, s, d.reference)) continue;
            v.* = .{ .string = d.zig };
            mapped.* += 1;
            return;
        },
        else => {},
    }
}

fn checkWhole(mapped: *usize, c: *Case, observed: Observed, want: Value) anyerror!void {
    var ours = want;
    // `next` is a request of its own, checked (and counted) when it has run.
    if (ours == .object) for (ours.object.keys(), ours.object.values()) |k, *x| {
        if (!std.mem.eql(u8, k, "next")) mapD79(x, mapped);
    };
    try expectSameExpect(c.name, ours, observed.expect);
    try expectStartedWithTheirArgs(observed);
}

/// The golden file's `started` holds `ECU JOB` only (ServiceCasesTests.RunRequest drops the
/// `[parameters] [results]` of the fake's call): each job started is matched, in order, to the
/// request item it came from, and was started with that item's args and results ("" when
/// absent, as RunItem passes `request.Args ?? ""`).
fn expectStartedWithTheirArgs(observed: Observed) !void {
    const started = try list(try field(observed.expect, "started"));
    try testing.expectEqual(started.len, observed.started_with.len);
    var next: usize = 0;
    for (started, observed.started_with) |s, with| {
        const name = try string(s);
        const item = while (next < observed.items.len) : (next += 1) {
            const i = observed.items[next];
            const space = std.mem.indexOfScalar(u8, name, ' ') orelse return error.BadStarted;
            if (std.ascii.eqlIgnoreCase(i.ecu, name[0..space]) and std.ascii.eqlIgnoreCase(i.job, name[space + 1 ..])) break i;
        } else return error.TestStartedJobNotAsked;
        next += 1;
        try testing.expectEqualStrings(item.args orelse "", with.args);
        try testing.expectEqualStrings(item.results orelse "", with.results);
    }
}

test "every case of service-cases.json: the response, the jobs started, the breaks, ended, stuck and the audit" {
    // The 47 cases' first requests and 5 of their 6 next requests (the sixth is a describe:
    // describe_next), each compared whole with its expect: response, started, breaks, begins,
    // ended, ends, stuck, elapsedMs and audit.
    var mapped: usize = 0;
    const ran = try forEveryRequest(&mapped, checkWhole);
    // The four answers of a stuck service that run here (the fifth is the describe), a message and
    // a reason each, and the two items after a stuck one are held to this engine's words
    // (README D79).
    try testing.expectEqual(10, mapped);
    try testing.expectEqual(47, ran.first);
    try testing.expectEqual(5, ran.next);
    try testing.expectEqual(1, ran.skipped);

    // The 10 shaping cases, each run as job E1 IDENT (ServiceCasesTests.ShapingExpect): the
    // answer's variant, jobStatus, systemResults and sets, or its error. shaping.zig's own test
    // shapes 9 of them without the service; "results that cannot be read" is the runner's.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const root = try shaping.readServiceCases(a);
    const p = try policy.embedded(a);
    const none = try screen.ApprovalList.init(a, &.{});
    var shaped: usize = 0;
    for (try list(try field(root, "shaping"))) |c| {
        const name = try string(try field(c, "name"));
        const expect = try field(c, "expect");
        var fixed: clock.Fixed = .{ .gpa = testing.allocator, .local = clock.localAt(0, 0) };
        defer fixed.deinit();
        var scripted = try Scripted.initShaping(a, try field(c, "given"), &fixed);
        var svc: Service = .init(.{ .policy = &p, .approvals = &none, .sources = scripted.sources(), .runner = scripted.runner(), .clock = fixed.clock(), .job_timeout_seconds = 30, .max_job_timeout_seconds = 60 });
        var audit: Audit = .{};
        switch (try svc.runJob(a, .{ .request = .{ .ecu = "E1", .job = "IDENT" }, .timeout_seconds = null }, &audit)) {
            .ok => |v| for ([_][]const u8{ "variant", "jobStatus", "systemResults", "sets" }) |k| {
                shaping.expectSameJson(try field(expect, k), try field(v, k)) catch |e| return report(name, e);
            },
            .failure => |f| shaping.expectSameJson(try field(expect, "error"), try errorWithStatus(a, f)) catch |e| return report(name, e),
        }
        shaped += 1;
    }
    try testing.expectEqual(10, shaped);
}

/// Anti-goal 3, on what one request did (`ours`, an expect-shaped value) against the case's
/// reference (`want`): no job the reference did not start is started (as a multiset: a job the
/// reference started once is started at most once), and no refused job is among those started.
/// Counts the refusals it saw in `refusals`.
fn checkStartedIn(a: Allocator, refusals: *usize, ours_expect: Value, want: Value) !void {
    const reference = try list(try field(want, "started"));
    const ours = try list(try field(ours_expect, "started"));
    const used = try a.alloc(bool, reference.len);
    @memset(used, false);
    for (ours) |o| {
        for (reference, 0..) |r, i| {
            if (!used[i] and std.mem.eql(u8, try string(r), try string(o))) {
                used[i] = true;
                break;
            }
        } else return error.TestStartedAJobTheReferenceDidNot;
    }
    // Each refusal (job_not_allowed, job_needs_review: the request's or an item's) names a job
    // that was not started.
    const response = try field(ours_expect, "response");
    var errors: std.ArrayList(Value) = .empty;
    if (!(try field(response, "ok")).bool) {
        try errors.append(a, try field(response, "error"));
    } else if (optField(try field(response, "result"), "items")) |items| {
        for (try list(items)) |i| if (optField(i, "error")) |e| try errors.append(a, e);
    }
    for (errors.items) |e| {
        const code = try string(try field(e, "code"));
        if (!std.mem.eql(u8, code, "job_not_allowed") and !std.mem.eql(u8, code, "job_needs_review")) continue;
        refusals.* += 1;
        const details = try field(e, "details");
        const job = try std.fmt.allocPrint(a, "{s} {s}", .{ try string(try field(details, "ecu")), try string(try field(details, "job")) });
        for (ours) |o| if (std.ascii.eqlIgnoreCase(try string(o), job)) return error.TestStartedARefusedJob;
    }
}

fn checkStarted(refusals: *usize, c: *Case, observed: Observed, want: Value) anyerror!void {
    try checkStartedIn(c.a, refusals, observed.expect, want);
}

test "started never holds a job the case's reference did not start" {
    var refusals: usize = 0;
    const ran = try forEveryRequest(&refusals, checkStarted);
    try testing.expectEqual(52, ran.first + ran.next);
    // As ServiceCasesTests.Started_never_holds_a_job_the_response_refused measured on the
    // reference: 12 screen refusals, 3 by policy, 4 batch items.
    try testing.expectEqual(19, refusals);

    // Positive controls: a planted extra start, and a refused job that was started anyway
    // (named in another case than the engine was asked: the policy upper-cases), are found.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const parse = struct {
        fn f(x: Allocator, t: []const u8) !Value {
            return std.json.parseFromSliceLeaky(Value, x, t, .{ .parse_numbers = false });
        }
    }.f;
    var n: usize = 0;
    const want = try parse(a, "{\"started\": [\"E1 IDENT\"]}");
    try checkStartedIn(a, &n, try parse(a, "{\"response\": {\"ok\": true, \"result\": {}}, \"started\": [\"E1 IDENT\"]}"), want);
    try testing.expectError(error.TestStartedAJobTheReferenceDidNot, checkStartedIn(a, &n, try parse(a, "{\"response\": {\"ok\": true, \"result\": {}}, \"started\": [\"E1 IDENT\", \"E1 IDENT\"]}"), want));
    try testing.expectError(error.TestStartedAJobTheReferenceDidNot, checkStartedIn(a, &n, try parse(a, "{\"response\": {\"ok\": true, \"result\": {}}, \"started\": [\"E1 FS_LESEN\"]}"), want));
    const refused = try parse(a,
        \\{"response": {"ok": true, "result": {"items": [{"ok": false, "error": {"code": "job_needs_review", "details": {"ecu": "e1", "job": "status_x"}}}]}},
        \\ "started": ["E1 STATUS_X"]}
    );
    n = 0;
    try testing.expectError(error.TestStartedARefusedJob, checkStartedIn(a, &n, refused, try parse(a, "{\"started\": [\"E1 STATUS_X\"]}")));
    try testing.expectEqual(1, n);
}

fn checkClock(_: void, c: *Case, observed: Observed, want: Value) anyerror!void {
    try testing.expectEqual(0, c.counted.nows);
    var total: i64 = 0;
    for (observed.sleeps) |ms| {
        try testing.expectEqual(poll_interval_ms, ms);
        total += @intCast(ms);
    }
    // The clock moved only by the service's sleeps, and as far as the reference's did.
    try testing.expectEqual(try integer(try field(want, "elapsedMs")), total);
    try testing.expectEqual(try integer(try field(want, "elapsedMs")), try integer(try field(observed.expect, "elapsedMs")));
    // Every durationMs: the job's, each batch item's, the batch's and the audit's.
    const ours = try durations(c.a, observed.expect);
    const theirs = try durations(c.a, want);
    try testing.expectEqual(theirs.len, ours.len);
    for (theirs, ours) |t, o| try testing.expectEqual(t, o);
}

/// Every durationMs of an expect, in document order (`next` left out).
fn durations(a: Allocator, expect: Value) ![]const i64 {
    var out: std.ArrayList(i64) = .empty;
    try collect(a, &out, try field(expect, "response"));
    try collect(a, &out, try field(expect, "audit"));
    return out.items;
}

fn collect(a: Allocator, out: *std.ArrayList(i64), v: Value) !void {
    switch (v) {
        .object => |o| for (o.keys(), o.values()) |k, x| {
            if (std.mem.eql(u8, k, "durationMs")) try out.append(a, try integer(x)) else try collect(a, out, x);
        },
        .array => |arr| for (arr.items) |x| try collect(a, out, x),
        else => {},
    }
}

test "the clock is only slept on, 50 ms at a time, and each durationMs is the reference's" {
    const ran = try forEveryRequest({}, checkClock);
    try testing.expectEqual(52, ran.first + ran.next);
}

/// A case of the file by name, in `a`.
fn caseNamed(a: Allocator, name: []const u8) !Value {
    const root = try shaping.readServiceCases(a);
    for (try list(try field(root, "cases"))) |c| {
        if (std.mem.eql(u8, try string(try field(c, "name")), name)) return c;
    }
    return error.CaseMissing;
}

test "a batch whose every item is refused never asks the runner for anything" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();

    // The case, and twenty items each refused by name or by shape: the runner is not called,
    // and no source is even made (the Ecu folder is not looked at).
    var c = try Case.init(a, try caseNamed(a, "batch: every item refused: the engine is never asked"));
    defer c.fixed.deinit();
    const observed = try runRequest(&c, a, "jobs", try field(c.given, "request"));
    try expectSameExpect(c.name, c.expect, observed.expect);
    try testing.expectEqual(0, c.scripted.calls);
    try testing.expectEqual(0, c.scripted.makes);

    var items: [request.max_batch_items]request.JobRequest = undefined;
    const refused = [_]request.JobRequest{
        .{ .ecu = "E1", .job = "FS_LOESCHEN" },
        .{ .ecu = "E1", .job = "STEUERN_X" },
        .{ .ecu = "E1", .job = "IDENT", .args = "\x01" },
        .{ .ecu = "../E1", .job = "IDENT" },
    };
    for (&items, 0..) |*i, n| i.* = refused[n % refused.len];
    var audit: Audit = .{};
    const got = try c.service.runJobs(a, .{ .items = &items, .timeout_seconds = null }, &audit);
    try testing.expectEqual(request.max_batch_items, got.ok.object.get("items").?.array.items.len);
    for (got.ok.object.get("items").?.array.items) |i| try testing.expectEqualStrings("job_not_allowed", i.object.get("error").?.object.get("code").?.string);
    try testing.expectEqual(request.max_batch_items, audit.items.len);
    try testing.expectEqual(0, c.scripted.calls);
    try testing.expectEqual(0, c.scripted.begun);
    try testing.expectEqual(0, c.scripted.makes);
    try testing.expectEqual(0, c.fixed.slept.items.len);
}

/// A service over an empty script, for what needs no case.
fn bare(a: Allocator, fixed: *clock.Fixed, script: []const u8, ecus: []const u8, job_timeout_s: i32, max_timeout_s: i32) !struct { service: Service, scripted: *Scripted } {
    const p = try a.create(policy.Policy);
    p.* = try policy.embedded(a);
    const none = try a.create(screen.ApprovalList);
    none.* = try screen.ApprovalList.init(a, &.{});
    const scripted = try a.create(Scripted);
    scripted.* = try Scripted.init(
        a,
        try std.json.parseFromSliceLeaky(Value, a, script, .{ .parse_numbers = false }),
        try std.json.parseFromSliceLeaky(Value, a, ecus, .{}),
        fixed,
    );
    return .{ .scripted = scripted, .service = .init(.{
        .policy = p,
        .approvals = none,
        .sources = scripted.sources(),
        .runner = scripted.runner(),
        .clock = fixed.clock(),
        .job_timeout_seconds = job_timeout_s,
        .max_job_timeout_seconds = max_timeout_s,
    }) };
}

test "effectiveTimeout: absent is the default, clamped to 1 and the maximum" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var fixed: clock.Fixed = .{ .gpa = testing.allocator, .local = clock.localAt(0, 0) };
    defer fixed.deinit();

    const s = (try bare(a, &fixed, "{}", "[]", 7, 60)).service;
    try testing.expectEqual(7, s.effectiveTimeout(null));
    try testing.expectEqual(30, s.effectiveTimeout(30));
    try testing.expectEqual(60, s.effectiveTimeout(60));
    try testing.expectEqual(60, s.effectiveTimeout(61));
    try testing.expectEqual(60, s.effectiveTimeout(std.math.maxInt(i32)));
    try testing.expectEqual(1, s.effectiveTimeout(1));
    try testing.expectEqual(1, s.effectiveTimeout(0));
    try testing.expectEqual(1, s.effectiveTimeout(std.math.minInt(i32)));

    // The constructor's clamps: the maximum at least 1, the default within 1 and the maximum.
    try testing.expectEqual(60, (try bare(a, &fixed, "{}", "[]", 100, 60)).service.effectiveTimeout(null));
    try testing.expectEqual(1, (try bare(a, &fixed, "{}", "[]", 0, 60)).service.effectiveTimeout(null));
    const tiny = (try bare(a, &fixed, "{}", "[]", 30, -5)).service;
    try testing.expectEqual(1, tiny.effectiveTimeout(null));
    try testing.expectEqual(1, tiny.effectiveTimeout(30));
    try testing.expectEqual(1, tiny.max_timeout_seconds);
}

fn failureOf(item: Value) !Value {
    return try field(item, "error");
}

test "the request's budget starts when the request does, and binds the screen's group read as it binds a job" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var fixed: clock.Fixed = .{ .gpa = testing.allocator, .local = clock.localAt(0, 0) };
    defer fixed.deinit();
    var b = try bare(a, &fixed,
        \\{"E1 IDENT": {"busyMs": 3000}, "G1 _JOBCOMMENTS": {"busyMs": null}, "G1 STATUS_X": {"description": ["Status lesen"]}}
    , "[\"E1\", \"G1.grp\"]", 30, 5);

    // The service has been up a long while: the budget counts from the request, not from 0.
    fixed.mono_ms = 1_000_000;
    var audit: Audit = .{};
    const items = [_]request.JobRequest{ .{ .ecu = "E1", .job = "IDENT" }, .{ .ecu = "G1", .job = "STATUS_X" } };
    const got = (try b.service.runJobs(a, .{ .items = &items, .timeout_seconds = null }, &audit)).ok;
    const answered = got.object.get("items").?.array.items;
    try testing.expect(answered[0].object.get("ok").?.bool);
    try testing.expectEqual(3000, answered[0].object.get("result").?.object.get("durationMs").?.integer);
    // The group's resolution got what was left of the 5 s (2 s), not its timeout (the default
    // 30 s, clamped to the 5 s maximum).
    const timeout = try failureOf(answered[1]);
    try testing.expectEqualStrings("job_timeout", timeout.object.get("code").?.string);
    try testing.expectEqualStrings("_JOBCOMMENTS was still running when the request reached its 5 s limit and was stopped.", timeout.object.get("message").?.string);
    try testing.expectEqual(5, timeout.object.get("details").?.object.get("timeoutSeconds").?.integer);
    try testing.expectEqual(5000, got.object.get("durationMs").?.integer);
    try testing.expectEqual(1_005_000, fixed.mono_ms);
    try testing.expectEqual(1, b.scripted.breaks);
    try testing.expectEqual(1, b.scripted.started.items.len);
    try testing.expectEqualStrings("E1 IDENT", b.scripted.started.items[0]);

    // The next request has a budget of its own: the group read gets 5 s again.
    var audit2: Audit = .{};
    const again = (try b.service.runJob(a, .{ .request = .{ .ecu = "G1", .job = "STATUS_X" }, .timeout_seconds = 2 }, &audit2)).failure;
    try testing.expectEqualStrings("_JOBCOMMENTS was still running after 2 s and was stopped.", again.message);
    try testing.expectEqual(1_007_000, fixed.mono_ms);
    try testing.expectEqual(2, b.scripted.breaks);
    try testing.expectEqual(1, b.scripted.started.items.len);
    try testing.expect(!b.service.stuck());
    try testing.expectEqual(2, b.scripted.ended);
}

test "startWithinSeconds: no item starts once the request has run that long; a running job is not cut; absent is no limit" {
    // The Zig engine's own parameter: EdiabasService has no counterpart.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const items = [_]request.JobRequest{ .{ .ecu = "E1", .job = "IDENT" }, .{ .ecu = "E1", .job = "IDENT" }, .{ .ecu = "E1", .job = "IDENT" } };

    // (a) Three 3 s jobs within 5 s: items 1 and 2 start (at 0 and 3 s), item 3 (at 6 s) does not.
    {
        var fixed: clock.Fixed = .{ .gpa = testing.allocator, .local = clock.localAt(0, 0) };
        defer fixed.deinit();
        var b = try bare(a, &fixed, "{\"E1 IDENT\": {\"busyMs\": 3000}}", "[\"E1\"]", 30, 60);
        fixed.mono_ms = 1_000_000;
        var audit: Audit = .{};
        const got = (try b.service.runJobs(a, .{ .items = &items, .timeout_seconds = null, .start_within_seconds = 5 }, &audit)).ok;
        const answered = got.object.get("items").?.array.items;
        try testing.expect(answered[0].object.get("ok").?.bool);
        try testing.expect(answered[1].object.get("ok").?.bool);
        const late = try failureOf(answered[2]);
        try testing.expectEqualStrings("not_run", late.object.get("code").?.string);
        try testing.expectEqualStrings("The request reached its 5 s start limit before this job started.", late.object.get("message").?.string);
        try testing.expect(late.object.get("details").? == .null);
        try testing.expectEqual(2, b.scripted.started.items.len);
        try testing.expectEqual(3, audit.items.len);
        try testing.expectEqual(null, audit.items[0].error_code);
        try testing.expectEqual(api.Code.not_run, audit.items[2].error_code.?);
        try testing.expectEqualStrings("E1", audit.items[2].ecu.?);
        try testing.expectEqualStrings("IDENT", audit.items[2].job.?);
        try testing.expectEqual(1_006_000, fixed.mono_ms);
        try testing.expectEqual(1, b.scripted.ended);
    }

    // (b) One 8 s job under startWithinSeconds 1 and timeoutSeconds 10: it started in time, so
    // it runs to its end.
    {
        var fixed: clock.Fixed = .{ .gpa = testing.allocator, .local = clock.localAt(0, 0) };
        defer fixed.deinit();
        var b = try bare(a, &fixed, "{\"E1 IDENT\": {\"busyMs\": 8000}}", "[\"E1\"]", 30, 60);
        var audit: Audit = .{};
        const got = (try b.service.runJobs(a, .{ .items = items[0..1], .timeout_seconds = 10, .start_within_seconds = 1 }, &audit)).ok;
        const only = got.object.get("items").?.array.items[0];
        try testing.expect(only.object.get("ok").?.bool);
        try testing.expectEqual(8000, only.object.get("result").?.object.get("durationMs").?.integer);
        try testing.expectEqual(0, b.scripted.breaks);
    }

    // (c) No startWithinSeconds: all three 3 s jobs run.
    {
        var fixed: clock.Fixed = .{ .gpa = testing.allocator, .local = clock.localAt(0, 0) };
        defer fixed.deinit();
        var b = try bare(a, &fixed, "{\"E1 IDENT\": {\"busyMs\": 3000}}", "[\"E1\"]", 30, 60);
        var audit: Audit = .{};
        const got = (try b.service.runJobs(a, .{ .items = &items, .timeout_seconds = null }, &audit)).ok;
        for (got.object.get("items").?.array.items) |i| try testing.expect(i.object.get("ok").?.bool);
        try testing.expectEqual(3, b.scripted.started.items.len);
        try testing.expectEqual(9000, got.object.get("durationMs").?.integer);
    }

    // (d) On the boundary: three 5 s jobs within 5 s. Item 2 would start at exactly 5 s, which
    // is the limit reached (>=): it and item 3 are not_run.
    {
        var fixed: clock.Fixed = .{ .gpa = testing.allocator, .local = clock.localAt(0, 0) };
        defer fixed.deinit();
        var b = try bare(a, &fixed, "{\"E1 IDENT\": {\"busyMs\": 5000}}", "[\"E1\"]", 30, 60);
        var audit: Audit = .{};
        const got = (try b.service.runJobs(a, .{ .items = &items, .timeout_seconds = null, .start_within_seconds = 5 }, &audit)).ok;
        const answered = got.object.get("items").?.array.items;
        try testing.expect(answered[0].object.get("ok").?.bool);
        for (answered[1..]) |late_item| {
            const late = try failureOf(late_item);
            try testing.expectEqualStrings("not_run", late.object.get("code").?.string);
            try testing.expectEqualStrings("The request reached its 5 s start limit before this job started.", late.object.get("message").?.string);
            try testing.expect(late.object.get("details").? == .null);
        }
        try testing.expectEqual(1, b.scripted.started.items.len);
        try testing.expectEqual(5000, fixed.mono_ms);
    }
}

test "once stuck, a further runJob or runJobs asks the runner for nothing" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var c = try Case.init(a, try caseNamed(a, "stuck: a job that does not stop after the break: 10 s later the request is answered, nothing is ended, and the service is stuck"));
    defer c.fixed.deinit();
    const first = try runRequest(&c, a, try string(try field(c.given, "method")), try field(c.given, "request"));
    try expectSameExpect(c.name, c.expect, first.expect);
    try testing.expect(c.service.stuck());
    const calls = c.scripted.calls;
    const elapsed = c.fixed.mono_ms;

    // As EdiabasService answers with _stuck set: the policy and the Ecu folder still answer
    // first; the first item that would begin is ediabas_unavailable, for the whole request.
    var audit: Audit = .{};
    const job = (try c.service.runJob(a, .{ .request = .{ .ecu = "e1", .job = "ident" }, .timeout_seconds = null }, &audit)).failure;
    try testing.expectEqual(api.Code.ediabas_unavailable, job.code);
    // The words themselves (README D79), written out: the mapping `d79` takes them from the
    // constants, so nothing else would see one change. The Mac server cuts the reason at 200.
    try testing.expectEqualStrings("The engine (ediabasd) starts no more jobs: an earlier job did not stop after its break. Restart Claude; the bridge is latched until the owner runs \"ediabasd unlatch\" in a terminal. Do not run it yourself.", job.message);
    const reason = job.details.object.get("reason").?.string;
    try testing.expectEqualStrings("an earlier job did not stop after its break; restart Claude; the bridge is latched until the owner runs \"ediabasd unlatch\" in a terminal; do not run it yourself", reason);
    try testing.expect(reason.len < 200);
    try testing.expectEqualStrings("An earlier job did not stop after its break; no further jobs are started.", earlier_job_message);
    try testing.expectEqualStrings("E1", audit.ecu.?);
    try testing.expectEqualStrings("IDENT", audit.job.?);
    try testing.expectEqual(null, audit.rule);

    var batch_audit: Audit = .{};
    const items = [_]request.JobRequest{ .{ .ecu = "E1", .job = "FS_LOESCHEN" }, .{ .ecu = "NOPE", .job = "IDENT" }, .{ .ecu = "E1", .job = "IDENT" }, .{ .ecu = "E1", .job = "FS_LESEN" } };
    const batch = (try c.service.runJobs(a, .{ .items = &items, .timeout_seconds = null }, &batch_audit)).failure;
    try testing.expectEqual(api.Code.ediabas_unavailable, batch.code);
    try testing.expectEqual(3, batch_audit.items.len);
    try testing.expectEqual(api.Code.job_not_allowed, batch_audit.items[0].error_code.?);
    try testing.expectEqual(api.Code.ecu_not_found, batch_audit.items[1].error_code.?);
    try testing.expectEqual(api.Code.ediabas_unavailable, batch_audit.items[2].error_code.?);

    try testing.expectEqual(calls, c.scripted.calls);
    try testing.expectEqual(elapsed, c.fixed.mono_ms);
    try testing.expect(c.service.stuck());
}

test "a cable latched at the request's end fails the whole request as frame_refused, unless it already does (README D69)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const refused: error_map.EngineError = .{ .code = 9005, .text = "(libkline: gate_refused)" };
    // A job answered ok: frame_refused, with 9005's details; end was called once.
    {
        var c = try Case.init(a, try caseNamed(a, "screen: passes"));
        defer c.fixed.deinit();
        c.scripted.end_refusal = refused;
        const got = try runRequest(&c, a, try string(try field(c.given, "method")), try field(c.given, "request"));
        const err = got.expect.object.get("response").?.object.get("error").?.object;
        try testing.expectEqualStrings("frame_refused", err.get("code").?.string);
        try testing.expectEqual(403, err.get("status").?.integer);
        try testing.expectEqual(9005, err.get("details").?.object.get("errorCode").?.integer);
        try testing.expectEqualStrings("(libkline: gate_refused)", err.get("details").?.object.get("errorText").?.string);
        try testing.expectEqual(1, got.expect.object.get("ends").?.integer);
    }
    // A batch: the whole request fails; each item keeps its own code in the audit.
    {
        var c = try Case.init(a, try caseNamed(a, "batch: per-item verdicts in order, one begin and one end"));
        defer c.fixed.deinit();
        c.scripted.end_refusal = refused;
        const got = try runRequest(&c, a, try string(try field(c.given, "method")), try field(c.given, "request"));
        try testing.expectEqualStrings("frame_refused", got.expect.object.get("response").?.object.get("error").?.object.get("code").?.string);
        const want_items = (try field(try field(c.expect, "audit"), "items")).array.items;
        const got_items = got.expect.object.get("audit").?.object.get("items").?.array.items;
        try testing.expectEqual(want_items.len, got_items.len);
        for (want_items, got_items) |w, g| try shaping.expectSameJson(w.object.get("errorCode").?, g.object.get("errorCode").?);
    }
    // Already frame_refused (the job's own 9005), and never begun (refused by name): each is the
    // case's answer, unchanged.
    for ([_][]const u8{ "error: code 9005 fails a single job as frame_refused", "refusal: by name" }) |name| {
        var c = try Case.init(a, try caseNamed(a, name));
        defer c.fixed.deinit();
        c.scripted.end_refusal = refused;
        const got = try runRequest(&c, a, try string(try field(c.given, "method")), try field(c.given, "request"));
        try expectSameExpect(c.name, c.expect, got.expect);
    }
}

test "D70: a job the runner refused for its group's variant is job_not_allowed with the variant's sentence; a batch goes on" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var fixed: clock.Fixed = .{ .gpa = testing.allocator, .local = clock.localAt(0, 0) };
    defer fixed.deinit();
    var b = try bare(a, &fixed, "{\"E2 IDENT\": {}}", "[\"E1\", \"E2\"]", 30, 60);
    try b.scripted.refuse("E1 IDENT", .{ .rule = "deny.ecuJob", .ecu = "t" });

    var audit: Audit = .{};
    const f = (try b.service.runJob(a, .{ .request = .{ .ecu = "e1", .job = "ident" }, .timeout_seconds = null }, &audit)).failure;
    try testing.expectEqual(api.Code.job_not_allowed, f.code);
    try testing.expectEqualStrings("The job policy refuses this job (rule deny.ecuJob). (E1 is t on this car.)", f.message);
    try testing.expectEqualStrings("t", f.details.object.get("ecu").?.string);
    try testing.expectEqualStrings("IDENT", f.details.object.get("job").?.string);
    try testing.expectEqualStrings("deny.ecuJob", f.details.object.get("rule").?.string);
    try testing.expectEqualStrings("deny.ecuJob", audit.rule.?);
    try testing.expectEqualStrings("E1", audit.ecu.?);

    var batch_audit: Audit = .{};
    const items = [_]request.JobRequest{ .{ .ecu = "E1", .job = "IDENT" }, .{ .ecu = "E2", .job = "IDENT" } };
    const batch = (try b.service.runJobs(a, .{ .items = &items, .timeout_seconds = null }, &batch_audit)).ok;
    const got = (try field(batch, "items")).array.items;
    try testing.expectEqual(2, got.len);
    try testing.expectEqualStrings("job_not_allowed", try string(try field(try failureOf(got[0]), "code")));
    try testing.expectEqual(null, optField(got[1], "error"));
    try testing.expectEqualStrings("deny.ecuJob", batch_audit.items[0].rule.?);
    try testing.expectEqual(null, batch_audit.items[1].rule);
    try testing.expectEqual(null, batch_audit.items[1].error_code);
    try testing.expectEqualStrings("E2 IDENT", b.scripted.started.items[b.scripted.started.items.len - 1]);
}

test "a response's JSON has the reference's key order and null fields" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const c = try caseNamed(a, "batch: per-item verdicts in order, one begin and one end");
    const given = try field(c, "given");
    const want = try field(try field(c, "expect"), "response");

    // The script read from a buffer its strings point into (an error text, a result's text),
    // overwritten once the request has ended: the answer holds none of the runner's memory.
    const script_text = try a.dupe(u8, try std.json.Stringify.valueAlloc(a, try field(given, "script"), .{}));
    var script_arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer script_arena.deinit();
    const script = try std.json.parseFromSliceLeaky(Value, script_arena.allocator(), script_text, .{ .parse_numbers = false, .allocate = .alloc_if_needed });
    var fixed: clock.Fixed = .{ .gpa = testing.allocator, .local = clock.localAt(0, 0) };
    defer fixed.deinit();
    var scripted = try Scripted.init(script_arena.allocator(), script, try field(given, "ecus"), &fixed);
    const p = try policy.embedded(a);
    const none = try screen.ApprovalList.init(a, &.{});
    var svc: Service = .init(.{ .policy = &p, .approvals = &none, .sources = scripted.sources(), .runner = scripted.runner(), .clock = fixed.clock(), .job_timeout_seconds = 30, .max_job_timeout_seconds = 60 });

    var request_arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer request_arena.deinit();
    const ra = request_arena.allocator();
    const raw = try list(try field(try field(given, "request"), "items"));
    const items = try ra.alloc(request.JobRequest, raw.len);
    for (raw, items) |r, *i| i.* = try jobRequest(r);
    var audit: Audit = .{};
    const got = try responseValue(ra, try svc.runJobs(ra, .{ .items = items, .timeout_seconds = null }, &audit));
    @memset(script_text, 'X');
    _ = script_arena.reset(.free_all);

    const want_text = try std.json.Stringify.valueAlloc(a, want, .{});
    const got_text = try std.json.Stringify.valueAlloc(a, got, .{});
    try testing.expectEqualStrings(want_text, got_text);
    // It holds a null jobStatus, a null result and a null error, and both kinds of item.
    try testing.expect(std.mem.indexOf(u8, got_text, "\"jobStatus\":null") != null);
    try testing.expect(std.mem.indexOf(u8, got_text, "\"result\":null") != null);
    try testing.expect(std.mem.indexOf(u8, got_text, "\"error\":null") != null);
    try testing.expect(std.mem.indexOf(u8, got_text, "IFH-0009: NO RESPONSE FROM CONTROLUNIT") != null);
}

test "two requests on one service each screen the SGBD as it is on disk at that request (P5-R16)" {
    var setup = std.heap.ArenaAllocator.init(testing.allocator);
    defer setup.deinit();
    const sa = setup.allocator();
    var tmp = testing.tmpDir(.{ .iterate = true });
    defer tmp.cleanup();
    const path = try tmp.dir.realPathFileAlloc(testing.io, ".", sa);
    var b1: SgbdBuilder = .init(sa);
    try tmp.dir.writeFile(testing.io, .{ .sub_path = "E1.prg", .data = b1.info("ECU:E1\n").job("STATUS_X", "JOBCOMMENT:Status lesen\n", null).build() });

    var fixed: clock.Fixed = .{ .gpa = testing.allocator, .local = clock.localAt(0, 0) };
    defer fixed.deinit();
    var scripted = try Scripted.init(sa, try std.json.parseFromSliceLeaky(Value, sa, "{\"E1 STATUS_X\": {\"busyMs\": 50}}", .{ .parse_numbers = false }), try std.json.parseFromSliceLeaky(Value, sa, "[\"E1\"]", .{}), &fixed);
    var maker: job_screen.Files.Maker = .{ .io = testing.io, .ecu_path = path };
    const p = try policy.embedded(sa);
    const none = try screen.ApprovalList.init(sa, &.{});
    var svc: Service = .init(.{ .policy = &p, .approvals = &none, .sources = maker.sources(), .runner = scripted.runner(), .clock = fixed.clock(), .job_timeout_seconds = 30, .max_job_timeout_seconds = 60 });

    // One arena for both requests, reset between them, under the testing allocator: a read of
    // the first request's memory in the second would be a read of freed memory.
    var request_arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer request_arena.deinit();
    {
        var audit: Audit = .{};
        const ok = (try svc.runJob(request_arena.allocator(), .{ .request = .{ .ecu = "E1", .job = "STATUS_X" }, .timeout_seconds = null }, &audit)).ok;
        try testing.expectEqualStrings("STATUS_X", ok.object.get("job").?.string);
        try testing.expectEqual(1, scripted.started.items.len);
    }
    _ = request_arena.reset(.free_all);

    // The owner replaces the SGBD between the requests: the second reads it anew and refuses.
    var b2: SgbdBuilder = .init(sa);
    try tmp.dir.writeFile(testing.io, .{ .sub_path = "E1.prg", .data = b2.info("ECU:E1\n").job("STATUS_X", "JOBCOMMENT:Wert schreiben\n", null).build() });
    {
        var audit: Audit = .{};
        const refused = (try svc.runJob(request_arena.allocator(), .{ .request = .{ .ecu = "E1", .job = "STATUS_X" }, .timeout_seconds = null }, &audit)).failure;
        try testing.expectEqual(api.Code.job_needs_review, refused.code);
        try testing.expectEqualStrings("The description of STATUS_X mentions: schreib. The user can approve it in the agent config.", refused.message);
        try testing.expectEqualStrings(job_screen.screen_rule, audit.rule.?);
        try testing.expectEqual(1, scripted.started.items.len);
    }
    // And back: the third request passes again, and runs.
    _ = request_arena.reset(.free_all);
    var b3: SgbdBuilder = .init(sa);
    try tmp.dir.writeFile(testing.io, .{ .sub_path = "E1.prg", .data = b3.info("ECU:E1\n").job("STATUS_X", "JOBCOMMENT:Status lesen\n", null).build() });
    var audit: Audit = .{};
    _ = (try svc.runJob(request_arena.allocator(), .{ .request = .{ .ecu = "E1", .job = "STATUS_X" }, .timeout_seconds = null }, &audit)).ok;
    try testing.expectEqual(2, scripted.started.items.len);
    try testing.expectEqual(3, scripted.begun);
    try testing.expectEqual(3, scripted.ended);
}

test "an allocation that fails while a job or a group's resolution runs never leaves it busy under an end" {
    // At every allocation index of a request that starts a job (or resolves a group at the car)
    // and breaks it off at its limit: the runner sees no start, or the start then its cancel
    // and a settled state before the end. An end on a job still busy would be ENDE and the
    // cable's close under a running job.
    const Run = struct { script: []const u8, ecus: []const u8, ecu: []const u8, job: []const u8 };
    const runs = [_]Run{
        .{ .script = "{\"E1 IDENT\": {\"busyMs\": null, \"stopsAfterBreakMs\": 100}}", .ecus = "[\"E1\"]", .ecu = "E1", .job = "IDENT" },
        .{ .script = "{\"G1 _JOBCOMMENTS\": {\"busyMs\": null, \"stopsAfterBreakMs\": 100}, \"G1 STATUS_X\": {\"description\": [\"Status lesen\"]}}", .ecus = "[\"G1.grp\"]", .ecu = "G1", .job = "STATUS_X" },
    };
    for (runs) |r| {
        var index: usize = 0;
        while (true) : (index += 1) {
            var setup = std.heap.ArenaAllocator.init(testing.allocator);
            defer setup.deinit();
            var fixed: clock.Fixed = .{ .gpa = testing.allocator, .local = clock.localAt(0, 0) };
            defer fixed.deinit();
            var b = try bare(setup.allocator(), &fixed, r.script, r.ecus, 30, 60);
            var request_arena = std.heap.ArenaAllocator.init(testing.allocator);
            defer request_arena.deinit();
            var failing = std.testing.FailingAllocator.init(request_arena.allocator(), .{ .fail_index = index });
            var audit: Audit = .{};
            const got = b.service.runJob(failing.allocator(), .{ .request = .{ .ecu = r.ecu, .job = r.job }, .timeout_seconds = 1 }, &audit);
            testing.expectEqual(0, b.scripted.ended_busy) catch |e| {
                std.debug.print("{s} {s}: allocation {d}: ended while busy\n", .{ r.ecu, r.job, index });
                return e;
            };
            try testing.expect(!b.service.stuck());
            try testing.expect(b.scripted.ended <= b.scripted.begun);
            if (got) |outcome| {
                try testing.expect(!failing.has_induced_failure);
                try testing.expectEqual(api.Code.job_timeout, outcome.failure.code);
                try testing.expectEqual(1, b.scripted.breaks);
                try testing.expectEqual(1, b.scripted.ended);
                break;
            } else |e| try testing.expectEqual(error.OutOfMemory, e);
        }
        // Every allocation of the request was made to fail once, the timeout's among them.
        try testing.expect(index > 5);
    }
}

test "a group still at the car after its resolution is screened as the group's own file, which fails closed" {
    var setup = std.heap.ArenaAllocator.init(testing.allocator);
    defer setup.deinit();
    const sa = setup.allocator();
    var tmp = testing.tmpDir(.{ .iterate = true });
    defer tmp.cleanup();
    const path = try tmp.dir.realPathFileAlloc(testing.io, ".", sa);
    try tmp.dir.writeFile(testing.io, .{ .sub_path = "G1.grp", .data = "a group" });

    var fixed: clock.Fixed = .{ .gpa = testing.allocator, .local = clock.localAt(0, 0) };
    defer fixed.deinit();
    var scripted = try Scripted.init(sa, try std.json.parseFromSliceLeaky(Value, sa, "{\"G1 STATUS_X\": {\"description\": [\"Status lesen\"]}}", .{ .parse_numbers = false }), try std.json.parseFromSliceLeaky(Value, sa, "[\"G1.grp\"]", .{}), &fixed);
    // The resolution ends ready but stores no variant: `file` still answers at_car.
    scripted.stores_variant = false;
    var maker: job_screen.Files.Maker = .{ .io = testing.io, .ecu_path = path };
    const p = try policy.embedded(sa);
    const none = try screen.ApprovalList.init(sa, &.{});
    var svc: Service = .init(.{ .policy = &p, .approvals = &none, .sources = maker.sources(), .runner = scripted.runner(), .clock = fixed.clock(), .job_timeout_seconds = 30, .max_job_timeout_seconds = 60 });

    var audit: Audit = .{};
    const f = (try svc.runJob(sa, .{ .request = .{ .ecu = "G1", .job = "STATUS_X" }, .timeout_seconds = null }, &audit)).failure;
    try testing.expectEqual(api.Code.sgbd_unreadable, f.code);
    try testing.expectEqualStrings("G1's SGBD file could not be read as one (a group file is not an SGBD; the screen reads its variant). Nothing was sent.", f.message);
    try testing.expectEqual(null, audit.rule);
    try testing.expectEqual(0, scripted.started.items.len);
    try testing.expectEqual(1, scripted.begun);
    try testing.expectEqual(1, scripted.ended);
    try testing.expectEqual(0, scripted.ended_busy);
}

test "sent: a request poisoned by a job that did not stop answers not complete, whatever the runner's record says" {
    // Task C2 review fix round 1: the runner's record is taken only at `end`, which a poisoned
    // request never calls; a worker that publishes after the service's last busy read leaves
    // the runner answering its `begin` record (nothing sent). The scripted runner is made to
    // answer that, so only the poison can make the record.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var fixed: clock.Fixed = .{ .gpa = testing.allocator, .local = clock.localAt(0, 0) };
    defer fixed.deinit();
    var b = try bare(a, &fixed, "{\"E1 IDENT\": {\"busyMs\": null, \"stopsAfterBreakMs\": null}}", "[\"E1\"]", 1, 60);
    b.scripted.sent_override = .none;
    var audit: Audit = .{};
    _ = try b.service.runJob(a, .{ .request = .{ .ecu = "E1", .job = "IDENT" }, .timeout_seconds = 1 }, &audit);
    try testing.expect(b.service.stuck());
    try testing.expectEqual(0, b.scripted.ended);
    try testing.expectEqual(runner.SentRecord.stuck, b.service.last_sent);

    var c = try bare(a, &fixed, "{\"E1 IDENT\": {\"busyMs\": null, \"stopsAfterBreakMs\": null}}", "[\"E1\"]", 1, 60);
    c.scripted.sent_override = .none;
    var batch_audit: Audit = .{};
    const items = [_]request.JobRequest{.{ .ecu = "E1", .job = "IDENT" }};
    _ = try c.service.runJobs(a, .{ .items = &items, .timeout_seconds = 1 }, &batch_audit);
    try testing.expect(c.service.stuck());
    try testing.expectEqual(runner.SentRecord.stuck, c.service.last_sent);
}
