//! The front: dispatches the methods `ecus`, `describe`, `describeFile`, `job`, `jobs` and
//! `health` as engine/ediabasd-net/Front.cs `Handle` and `Dispatch` do, with their parameter
//! checks, in their order and with their texts. `reviewedJobs` is re-read from the config
//! before every request (EdiabasdHost.RefreshApprovals), and every request writes one audit
//! line; a `jobs` request one more per item (Front.cs:77-80).
//!
//! `job` and `jobs` run on the job service (service/service.zig) over the runner the front is
//! given, or the engine runner on the cable it is given. A front given neither (the installed
//! binary: main.zig passes no cable) answers them `ediabas_unavailable` with `details.reason`
//! `no_interpreter`, without reading their params, and nothing opens a cable. With one, in
//! Front.cs's order (:156-176): the latch, before the params are looked at; the frame gate's
//! identity (`telegram_check_unavailable`, `gate_mismatch`); the parser, on the params' own
//! text (absent params are `{}`); the service. The front's log lines, the latch's, the
//! service's and the engine runner's go through one locked writer (shared_log.zig, P5-R20 c).

const std = @import("std");
const audit = @import("audit.zig");
const config = @import("config.zig");
const describe = @import("describe.zig");
const health = @import("health.zig");
const latch = @import("latch.zig");
const policy = @import("policy.zig");
const screen = @import("screen.zig");
const shared_log = @import("shared_log.zig");
const service = @import("service/service.zig");
const cable_mod = @import("service/cable.zig");
const runner_mod = @import("service/runner.zig");
const job_screen = @import("service/job_screen.zig");
const request = @import("service/request.zig");
const engine_runner = @import("service/engine_runner.zig");
const clock = service.clock;
const builtin = @import("builtin");
const Allocator = std.mem.Allocator;
const Value = std.json.Value;

/// One request's answer: a result body (as docs/api.md gives it for the method) or an error.
pub const Body = union(enum) { ok: Value, failure: describe.Failure };

/// One request's answer, and for `job` and `jobs` (every answer, the front's own refusals
/// included) what the request sent (S5, README D73): `{live, complete, frames}`. Null for every
/// other method.
pub const Response = struct { body: Body, sent: ?Value = null };

/// RequestParsing.MaxFilterLength.
pub const max_filter_len = 64;

const no_keys = [_][]const u8{};
const ecus_keys = [_][]const u8{"filter"};
const describe_keys = [_][]const u8{ "ecu", "job", "filter", "comments" };
const describe_file_keys = [_][]const u8{ "ecu", "job", "table", "filter", "code", "detail" };

const no_job_message = "This engine (ediabasd-zig) describes SGBD files and runs no job; jobs go to the .NET engine. Nothing was sent.";

/// What the front runs `job` and `jobs` with. All null (main.zig's): no job runs.
pub const Options = struct {
    /// The cable the engine runner opens its sessions on; it must outlive the Front.
    cable: ?cable_mod.Cable = null,
    /// A runner in place of the engine runner (the stuck test's scripted one); with it, `cable`
    /// is not used. Tests only: outside a test build this field is `void` (P5-F3).
    runner: TestOnly(runner_mod.Runner) = unset(runner_mod.Runner),
    /// What the screen reads; null: the Ecu folder's files (P5-R16: a maker, one per request).
    /// Tests only.
    source: TestOnly(job_screen.Sources) = unset(job_screen.Sources),
    /// The service's clock; null: the system's. Tests only.
    clock: TestOnly(clock.Clock) = unset(clock.Clock),
    /// The frame gate's identity; null: the built engine's (health.gate). Tests only: an
    /// installed binary has no way to override the gate (P5-F3).
    gate: TestOnly(health.Gate) = unset(health.Gate),
    /// The interpreter's clock in place of the system's, and no real-time bound on ENDE
    /// (ruling P5-R28: no test's outcome hangs on real time). Tests only.
    engine_clock: TestOnly(clock.Clock) = unset(clock.Clock),
};

/// An option only a test build has: `?T` there, `void` in every other build, so the installed
/// binary has no such field to set (as engine_runner.zig's `box_probe`).
fn TestOnly(comptime T: type) type {
    return if (builtin.is_test) ?T else void;
}

fn unset(comptime T: type) TestOnly(T) {
    return if (builtin.is_test) null else {};
}

/// A test-only option's value; null outside a test build.
fn given(comptime T: type, v: TestOnly(T)) ?T {
    return if (builtin.is_test) v else null;
}

/// What `job` and `jobs` need, at a fixed address (the Front is returned by value; the
/// service, the latch and the engine runner hold pointers into this).
const Jobs = struct {
    log: shared_log.SharedLog,
    stderr_buffer: [1024]u8 = undefined,
    stderr: std.Io.File.Writer = undefined,
    front_buffer: [1024]u8 = undefined,
    front_view: shared_log.View = undefined,
    latch_buffer: [1024]u8 = undefined,
    latch_view: shared_log.View = undefined,
    service_buffer: [1024]u8 = undefined,
    service_view: shared_log.View = undefined,
    runner_buffer: [1024]u8 = undefined,
    runner_view: shared_log.View = undefined,
    latch: latch.Latch = undefined,
    system: clock.System = undefined,
    files: job_screen.Files.Maker = undefined,
    engine: ?engine_runner.EngineRunner = null,
    service: ?service.Service = null,
};

pub const Front = struct {
    io: std.Io,
    gpa: Allocator,
    /// The config as loaded at start; its memory is the caller's and must outlive the Front.
    cfg: config.Config,
    env: config.Env,
    /// The audit line's origin: "zig-stdio" or "zig-cli" (the .NET engine writes "stdio" or "cli").
    origin: []const u8,
    /// The policy, built in and loaded once, and the paths: allocated in `state`.
    state: std.heap.ArenaAllocator,
    policy: policy.Policy,
    audit_path: []const u8,
    variants_path: []const u8,
    /// The `reviewedJobs` list in force, allocated in `approvals_arena`.
    approvals_arena: std.heap.ArenaAllocator,
    approvals: screen.ApprovalList,
    /// Why the last re-read of the config failed, or null (allocated with `gpa`).
    approvals_problem: ?[]u8 = null,
    holders_warned: bool = false,
    /// EdiabasdHost.GateProblem: the frame gate's identity, read once at start.
    gate: health.Gate,
    /// The cable health describes, when it describes itself.
    cable: ?cable_mod.Cable,
    jobs: *Jobs,
    /// Tests only: how many times `latchIfRefused` ran (the stuck exit's backstop).
    latch_backstops: TestOnly(u32) = unset(u32),

    /// Loads the built-in policy, saying on stderr once when it did not load (every verdict is
    /// then `policy_unavailable`), and builds the job service when `options` gives a runner or
    /// a cable.
    pub fn init(io: std.Io, gpa: Allocator, cfg: config.Config, env: config.Env, origin: []const u8, options: Options) !Front {
        var state = std.heap.ArenaAllocator.init(gpa);
        errdefer state.deinit();
        const sa = state.allocator();
        var approvals_arena = std.heap.ArenaAllocator.init(gpa);
        errdefer approvals_arena.deinit();
        const jobs = try gpa.create(Jobs);
        errdefer gpa.destroy(jobs);
        jobs.* = .{ .log = undefined };
        jobs.stderr = std.Io.File.stderr().writerStreaming(io, &jobs.stderr_buffer);
        jobs.log = .init(io, gpa, &jobs.stderr.interface);
        jobs.front_view = jobs.log.view(&jobs.front_buffer);
        jobs.latch_view = jobs.log.view(&jobs.latch_buffer);
        jobs.service_view = jobs.log.view(&jobs.service_buffer);
        jobs.runner_view = jobs.log.view(&jobs.runner_buffer);
        jobs.latch = .init(io, gpa, try cfg.latchPath(sa), &jobs.latch_view.writer);
        jobs.system = .{ .io = io };
        jobs.files = .{ .io = io, .ecu_path = cfg.ecu_path };
        var self: Front = .{
            .io = io,
            .gpa = gpa,
            .cfg = cfg,
            .env = env,
            .origin = origin,
            .state = undefined,
            .policy = try policy.embedded(sa),
            .audit_path = try cfg.auditPath(sa),
            .variants_path = try cfg.variantsPath(sa),
            .approvals_arena = undefined,
            .approvals = try screen.ApprovalList.init(approvals_arena.allocator(), cfg.reviewed_jobs),
            .gate = given(health.Gate, options.gate) orelse try health.gate(sa),
            .cable = options.cable,
            .jobs = jobs,
        };
        const engine_clock = given(clock.Clock, options.engine_clock);
        const run: ?runner_mod.Runner = given(runner_mod.Runner, options.runner) orelse if (options.cable) |c| blk: {
            jobs.engine = .init(.{
                .io = io,
                .gpa = gpa,
                .ecu_path = cfg.ecu_path,
                .cable = c,
                .latch = &jobs.latch,
                // Set again before each request, as the service's: the Front is moved once
                // init returns.
                .policy = &self.policy,
                .variants_path = self.variants_path,
                .trace_dir = cfg.trace_dir,
                .clock = engine_clock orelse jobs.system.clock(),
                .log = &jobs.runner_view.writer,
                .ende_grace_ms = if (engine_clock != null) null else 10_000,
            });
            break :blk jobs.engine.?.runner();
        } else null;
        if (run) |r| jobs.service = .init(.{
            // Set again before each request: the Front is moved once init returns.
            .policy = &self.policy,
            .approvals = &self.approvals,
            .sources = given(job_screen.Sources, options.source) orelse jobs.files.sources(),
            .runner = r,
            .clock = given(clock.Clock, options.clock) orelse jobs.system.clock(),
            .job_timeout_seconds = std.math.cast(i32, cfg.job_timeout_seconds) orelse std.math.maxInt(i32),
            .max_job_timeout_seconds = std.math.cast(i32, cfg.max_job_timeout_seconds) orelse std.math.maxInt(i32),
            .log = &jobs.service_view.writer,
        });
        self.state = state;
        self.approvals_arena = approvals_arena;
        if (self.policy.load_error) |e| self.warn("the job policy did not load: {s}", .{e});
        return self;
    }

    /// A job did not stop after its cancel and the grace: the process must answer and exit
    /// (StdioServer: exit 3), freeing nothing.
    pub fn stuck(self: *const Front) bool {
        if (self.jobs.service) |*s| if (s.stuck()) return true;
        if (self.jobs.engine) |*e| if (e.stuck()) return true;
        return false;
    }

    /// NativeEdiabasApi.LatchIfRefused, before a stuck exit.
    pub fn latchIfRefused(self: *Front) void {
        if (builtin.is_test) self.latch_backstops = (self.latch_backstops orelse 0) + 1;
        if (self.jobs.engine) |*e| e.latchIfRefused();
    }

    /// Where the log goes from now on, in place of stderr (tests).
    pub fn logTo(self: *Front, w: *std.Io.Writer) void {
        self.jobs.log.sink = w;
    }

    /// Frees everything, unless a job is stuck: then nothing the worker can reach is freed and
    /// the process is to exit with what it holds (preflight P5-F4).
    pub fn deinit(self: *Front) void {
        const jobs = self.jobs;
        if (jobs.engine) |*e| e.deinit();
        self.flushLogs();
        if (self.stuck()) return;
        jobs.latch.deinit();
        jobs.front_view.deinit();
        jobs.latch_view.deinit();
        jobs.service_view.deinit();
        jobs.runner_view.deinit();
        self.gpa.destroy(jobs);
        if (self.approvals_problem) |p| self.gpa.free(p);
        self.approvals_arena.deinit();
        self.state.deinit();
    }

    /// The service's and the latch's lines; the runner's too once no worker can write them
    /// (a stuck request's worker may still be running).
    fn flushLogs(self: *Front) void {
        const jobs = self.jobs;
        jobs.service_view.writer.flush() catch {};
        if (!self.stuck()) jobs.runner_view.writer.flush() catch {};
    }

    /// Re-reads reviewedJobs, dispatches, appends the audit line (and a `jobs` request's item
    /// lines). Everything the answer holds is allocated in `arena`. `raw_params` is the params'
    /// own text as the request line holds it, which `job` and `jobs` parse (null: none, or not
    /// at hand). A failure inside is said on stderr and answered `internal_error`, as the
    /// reference's catch does, and the server carries on. An error is returned only when the
    /// audit line itself cannot be allocated.
    pub fn handle(self: *Front, arena: Allocator, method: ?[]const u8, params: ?Value, raw_params: ?[]const u8) Allocator.Error!Response {
        const start = std.Io.Timestamp.now(self.io, .awake);
        var a: describe.Audit = .{};
        var items: []const service.ItemAudit = &.{};
        // Every job and jobs answer says what it sent: nothing, unless the request reaches the
        // service (runJobs says what then).
        const sends = if (method) |m| std.mem.eql(u8, m, "job") or std.mem.eql(u8, m, "jobs") else false;
        var sent: runner_mod.SentRecord = .none;
        const r: Body = blk: {
            self.refreshApprovals(arena) catch |e| break :blk self.internalError(method, e);
            break :blk self.dispatch(arena, method, params, raw_params, &a, &items, &sent) catch |e| self.internalError(method, e);
        };
        self.flushLogs();

        const code: ?[]const u8 = switch (r) {
            .ok => null,
            .failure => |f| f.code,
        };
        const status: u16 = if (code) |c| audit.status(c) else 200;
        const name = if (method) |m| (if (m.len == 0) "-" else m) else "-";
        const ns = start.untilNow(self.io, .awake).nanoseconds;
        const ms = std.math.cast(u64, @divTrunc(@max(ns, 0), std.time.ns_per_ms)) orelse std.math.maxInt(u64);
        const now_ms = std.math.cast(i64, @divFloor(std.Io.Timestamp.now(self.io, .real).nanoseconds, std.time.ns_per_ms)) orelse 0;
        const line = try audit.formatLine(arena, now_ms, self.origin, name, status, code, ms, a.ecu, a.job, a.rule);
        audit.append(self.io, self.audit_path, line);
        for (items) |item| {
            const item_name = try std.fmt.allocPrint(arena, "{s}[{d}]", .{ name, item.index });
            const item_line = try audit.formatLine(arena, now_ms, self.origin, item_name, status, item.error_code, item.duration_ms, item.ecu, item.job, item.rule);
            audit.append(self.io, self.audit_path, item_line);
        }
        return .{ .body = r, .sent = if (sends) try sentValue(arena, sent) else null };
    }

    fn internalError(self: *Front, method: ?[]const u8, e: anyerror) Body {
        self.warn("{s}: {s}", .{ method orelse "", @errorName(e) });
        return .{ .failure = request.thrown };
    }

    /// `job` and `jobs` (Front.cs:156-176).
    fn runJobs(self: *Front, arena: Allocator, method: []const u8, p: ?Value, raw: ?[]const u8, a: *describe.Audit, items: *[]const service.ItemAudit, sent: *runner_mod.SentRecord) !Body {
        const jobs = self.jobs;
        if (jobs.service == null) {
            return .{ .failure = .{ .code = "ediabas_unavailable", .message = no_job_message, .details = try object(arena, &.{.{ "reason", .{ .string = "no_interpreter" } }}) } };
        }
        const svc = &jobs.service.?;
        // Front.Latched (:256), before the params are looked at.
        if (try jobs.latch.current(arena)) |held| return .{ .failure = try latch.failure(arena, held) };
        // Front.GateMismatch (:260-266).
        if (!self.gate.matches) {
            const message = try std.fmt.allocPrint(arena, "The engine's frame gate is not this engine's own ({s}), so nothing is sent. Rebuild ediabasd from one checkout.", .{self.gate.problem orelse ""});
            return .{ .failure = .{ .code = "telegram_check_unavailable", .message = message, .details = try object(arena, &.{.{ "reason", .{ .string = "gate_mismatch" } }}) } };
        }
        // Front.Body (:274): the params' own text; absent params are {}.
        const body: []const u8 = raw orelse if (p) |v| try std.json.Stringify.valueAlloc(arena, v, .{}) else "{}";
        svc.options.policy = &self.policy;
        if (jobs.engine) |*e| e.options.policy = &self.policy;
        svc.options.approvals = &self.approvals;
        var sa: service.Audit = .{};
        // Once the service is called it may reach the cable: until it says what was sent, the
        // record is not complete (an error out of the service is answered internal_error).
        const incomplete: runner_mod.SentRecord = .{ .live = true, .complete = false };
        const outcome = if (std.mem.eql(u8, method, "job")) switch (try request.parseJob(arena, body)) {
            .bad => |f| return self.parseRefusal(method, f),
            .ok => |b| blk: {
                sent.* = incomplete;
                break :blk try svc.runJob(arena, b, &sa);
            },
        } else switch (try request.parseJobs(arena, body)) {
            .bad => |f| return self.parseRefusal(method, f),
            .ok => |b| blk: {
                sent.* = incomplete;
                break :blk try svc.runJobs(arena, b, &sa);
            },
        };
        sent.* = svc.last_sent;
        a.ecu = sa.ecu;
        a.job = sa.job;
        a.rule = sa.rule;
        items.* = sa.items;
        return answer(outcome);
    }

    /// The parser's refusal; for `request.thrown` (a property name holding a lone surrogate,
    /// where the reference's parser throws) the front says so on stderr, as Front.Handle's
    /// catch does (ruling P5-R7).
    fn parseRefusal(self: *Front, method: []const u8, f: describe.Failure) Body {
        if (std.mem.eql(u8, f.code, request.thrown.code)) self.warn("{s}: a property name in params is not valid UTF-16 (a lone surrogate escape)", .{method});
        return .{ .failure = f };
    }

    fn dispatch(self: *Front, arena: Allocator, method: ?[]const u8, p: ?Value, raw: ?[]const u8, a: *describe.Audit, items: *[]const service.ItemAudit, sent: *runner_mod.SentRecord) !Body {
        const files: describe.Service = .{
            .io = self.io,
            .policy = &self.policy,
            .approvals = &self.approvals,
            .ecu_path = self.cfg.ecu_path,
            .variants_path = self.variants_path,
        };
        const m = method orelse "";
        if (std.mem.eql(u8, m, "ecus")) {
            const o = switch (try checkParams(arena, p, &ecus_keys)) {
                .ok => |o| o,
                .bad => |b| return b,
            };
            const filter = switch (try checkString(arena, o, "filter")) {
                .ok => |s| s,
                .bad => |b| return b,
            };
            if (try checkFilter(arena, filter)) |bad| return bad;
            return answer(try files.ecus(arena, filter));
        }
        if (std.mem.eql(u8, m, "describe")) {
            const o = switch (try checkParams(arena, p, &describe_keys)) {
                .ok => |o| o,
                .bad => |b| return b,
            };
            var s: [3]?[]const u8 = undefined;
            for ([_][]const u8{ "ecu", "job", "filter" }, &s) |name, *slot| slot.* = switch (try checkString(arena, o, name)) {
                .ok => |v| v,
                .bad => |b| return b,
            };
            const ecu, const job, const filter = s;
            a.ecu = ecu;
            a.job = job;
            if (ecu == null) return badRequest(arena, "ecu", "ecu is required.");
            if (try checkFilter(arena, filter)) |b| return b;
            const comments = switch (try checkBool(arena, o, "comments", "comments must be true or false.")) {
                .ok => |v| v orelse true,
                .bad => |b| return b,
            };
            return answer(try files.describe(arena, ecu, job, filter, comments, a));
        }
        if (std.mem.eql(u8, m, "describeFile")) {
            const o = switch (try checkParams(arena, p, &describe_file_keys)) {
                .ok => |o| o,
                .bad => |b| return b,
            };
            var s: [4]?[]const u8 = undefined;
            for ([_][]const u8{ "ecu", "job", "table", "filter" }, &s) |name, *slot| slot.* = switch (try checkString(arena, o, name)) {
                .ok => |v| v,
                .bad => |b| return b,
            };
            const ecu, const job, const table, const filter = s;
            a.ecu = ecu;
            a.job = job;
            if (ecu == null) return badRequest(arena, "ecu", "ecu is required.");
            if (job != null and table != null) return badRequest(arena, "table", "Give job or table, not both.");
            if (table) |t| if (!isTableName(t)) return badRequest(arena, "table", "table must be a table name: letters, digits and _, 1 to 64 characters.");
            if (try checkFilter(arena, filter)) |b| return b;
            const code = switch (try checkBool(arena, o, "code", "code must be true or false.")) {
                .ok => |v| v orelse false,
                .bad => |b| return b,
            };
            if (code and table != null) return badRequest(arena, "code", "code applies to the job list or one job, not a table.");
            const detail = switch (try checkBool(arena, o, "detail", "detail must be true or false.")) {
                .ok => |v| v orelse false,
                .bad => |b| return b,
            };
            // Only true is misuse: detail: false with a job or a table is accepted, as the reference does.
            if (detail and (job != null or table != null)) return badRequest(arena, "detail", "detail applies to the job list, not one job or a table.");
            return answer(try files.describeFile(arena, ecu, job, table, filter, code, detail, a));
        }
        if (std.mem.eql(u8, m, "job") or std.mem.eql(u8, m, "jobs")) {
            return self.runJobs(arena, m, p, raw, a, items, sent);
        }
        if (std.mem.eql(u8, m, "health")) {
            switch (try checkParams(arena, p, &no_keys)) {
                .ok => {},
                .bad => |b| return b,
            }
            var holders_failed: ?[]const u8 = null;
            const own: ?Value = if (self.cable) |c| (if (c.healthFn) |f| try f(c.ctx, arena) else null) else null;
            const latency: ?[]const u8 = if (self.jobs.engine) |*e| e.latency() else null;
            // Front.cs:224: the latch jobs are refused by; out of memory is internal_error (P5-R34).
            const held = try self.jobs.latch.current(arena);
            const h = try health.health(self.io, arena, &self.cfg, &self.policy, &self.approvals, self.approvals_problem, &holders_failed, own, latency, held);
            if (holders_failed) |port| {
                // Health is polled: said the first time only.
                if (!self.holders_warned) self.warn("could not check which processes have {s} open", .{port});
                self.holders_warned = true;
            }
            return .{ .ok = h };
        }
        return badRequest(arena, "method", try std.fmt.allocPrint(arena, "unknown method \"{s}\"; use ecus, describe, describeFile, job, jobs or health.", .{try audit.neutralise(arena, m)}));
    }

    /// EdiabasdHost.RefreshApprovals: re-reads the config and takes `reviewedJobs` only. A file
    /// that does not load keeps the previous list and sets the problem, warning once per
    /// distinct problem.
    fn refreshApprovals(self: *Front, arena: Allocator) Allocator.Error!void {
        if (self.cfg.config_path.len == 0) return;
        switch (try config.loadWith(self.io, arena, self.cfg.config_path, self.env, self.cfg.dev_keys)) {
            .errors => |errors| {
                const detail = try std.mem.join(arena, "; ", errors);
                const problem = try std.fmt.allocPrint(arena, "{s}: {s}", .{ self.cfg.config_path, detail });
                if (self.approvals_problem) |old| if (std.mem.eql(u8, old, problem)) return;
                const kept = try self.gpa.dupe(u8, problem);
                if (self.approvals_problem) |old| self.gpa.free(old);
                self.approvals_problem = kept;
                self.warn("{s} cannot be re-read ({s}); reviewedJobs keeps its previous list", .{ self.cfg.config_path, detail });
            },
            .ok => |loaded| {
                if (self.approvals_problem) |old| self.gpa.free(old);
                self.approvals_problem = null;
                const next = try screen.ApprovalList.init(arena, loaded.reviewed_jobs);
                if (next.sameAs(&self.approvals)) return;
                var fresh = std.heap.ArenaAllocator.init(self.gpa);
                errdefer fresh.deinit();
                const fa = fresh.allocator();
                const jobs = try fa.alloc([]const u8, loaded.reviewed_jobs.len);
                for (loaded.reviewed_jobs, jobs) |j, *d| d.* = try fa.dupe(u8, j);
                const list = try screen.ApprovalList.init(fa, jobs);
                self.approvals_arena.deinit();
                self.approvals_arena = fresh;
                self.approvals = list;
                self.info("reviewedJobs re-read: {d} pinned, {d} ignored", .{ list.pinned_count, list.ignored_count });
            },
        }
    }

    /// `ediabasd: warning: ...` on the log.
    pub fn warn(self: *Front, comptime fmt: []const u8, args: anytype) void {
        self.print("warning: " ++ fmt, args);
    }

    fn info(self: *Front, comptime fmt: []const u8, args: anytype) void {
        self.print(fmt, args);
    }

    /// On the shared log (stderr, streaming: with stderr a regular file, each message lands at
    /// its end), one whole line under its lock.
    fn print(self: *Front, comptime fmt: []const u8, args: anytype) void {
        const w = &self.jobs.front_view.writer;
        w.print("ediabasd: " ++ fmt ++ "\n", args) catch {};
        w.flush() catch {};
    }
};

/// S5's `sent`: `{live, complete, frames: [{concept, hex, status}]}`, the hex spaced upper-case.
pub fn sentValue(arena: Allocator, r: runner_mod.SentRecord) Allocator.Error!Value {
    var frames = try std.json.Array.initCapacity(arena, r.frames.len);
    for (r.frames) |f| {
        const hex = try arena.alloc(u8, if (f.bytes.len == 0) 0 else f.bytes.len * 3 - 1);
        for (f.bytes, 0..) |b, i| {
            const pair = std.fmt.bytesToHex([1]u8{b}, .upper);
            hex[i * 3] = pair[0];
            hex[i * 3 + 1] = pair[1];
            if (i + 1 < f.bytes.len) hex[i * 3 + 2] = ' ';
        }
        frames.appendAssumeCapacity(try object(arena, &.{
            .{ "concept", if (f.concept) |c| Value{ .integer = c } else .null },
            .{ "hex", .{ .string = hex } },
            .{ "status", .{ .string = @tagName(f.status) } },
        }));
    }
    return object(arena, &.{
        .{ "live", .{ .bool = r.live } },
        .{ "complete", .{ .bool = r.complete } },
        .{ "frames", .{ .array = frames } },
    });
}

fn answer(o: describe.Outcome(Value)) Body {
    return switch (o) {
        .ok => |v| .{ .ok = v },
        .failure => |f| .{ .failure = f },
    };
}

fn Checked(comptime T: type) type {
    return union(enum) { ok: T, bad: Body };
}

/// RequestParsing.Bad: `bad_request` naming the parameter.
fn badRequest(arena: Allocator, parameter: []const u8, message: []const u8) Allocator.Error!Body {
    return .{ .failure = .{ .code = "bad_request", .message = message, .details = try object(arena, &.{.{ "parameter", .{ .string = parameter } }}) } };
}

/// Front.Params: absent or null params are none; otherwise an object whose every key is allowed.
fn checkParams(arena: Allocator, p: ?Value, allowed: []const []const u8) Allocator.Error!Checked(?std.json.ObjectMap) {
    const v = p orelse return .{ .ok = null };
    const o = switch (v) {
        .null => return .{ .ok = null },
        .object => |o| o,
        else => return .{ .bad = try badRequest(arena, "params", "params must be an object.") },
    };
    for (o.keys()) |key| {
        for (allowed) |name| {
            if (std.mem.eql(u8, key, name)) break;
        } else {
            const message = try std.fmt.allocPrint(arena, "unknown parameter \"{s}\".", .{try audit.neutralise(arena, key)});
            return .{ .bad = try badRequest(arena, key, message) };
        }
    }
    return .{ .ok = o };
}

/// Front.Str: absent or null is null; otherwise a JSON string (never an array of byte values).
fn checkString(arena: Allocator, o: ?std.json.ObjectMap, name: []const u8) Allocator.Error!Checked(?[]const u8) {
    const v = (o orelse return .{ .ok = null }).get(name) orelse return .{ .ok = null };
    return switch (v) {
        .null => .{ .ok = null },
        .string => |s| .{ .ok = s },
        else => .{ .bad = try badRequest(arena, name, try std.fmt.allocPrint(arena, "{s} must be a string.", .{name})) },
    };
}

/// A JSON true or false when present (null is not one); absent is null.
fn checkBool(arena: Allocator, o: ?std.json.ObjectMap, name: []const u8, message: []const u8) Allocator.Error!Checked(?bool) {
    const v = (o orelse return .{ .ok = null }).get(name) orelse return .{ .ok = null };
    return switch (v) {
        .bool => |b| .{ .ok = b },
        else => .{ .bad = try badRequest(arena, name, message) },
    };
}

/// RequestParsing.CheckFilter: at most 64 printable ASCII characters.
fn checkFilter(arena: Allocator, filter: ?[]const u8) Allocator.Error!?Body {
    const f = filter orelse return null;
    const fine = f.len <= max_filter_len and for (f) |c| {
        if (c < ' ' or c > '~') break false;
    } else true;
    if (fine) return null;
    return try badRequest(arena, "filter", std.fmt.comptimePrint("filter must be at most {d} printable ASCII characters.", .{max_filter_len}));
}

/// 1 to 64 ASCII letters, digits and `_`.
fn isTableName(t: []const u8) bool {
    if (t.len < 1 or t.len > 64) return false;
    for (t) |c| if (!std.ascii.isAlphanumeric(c) and c != '_') return false;
    return true;
}

fn object(arena: Allocator, fields: []const struct { []const u8, Value }) Allocator.Error!Value {
    var map: std.json.ObjectMap = .empty;
    try map.ensureTotalCapacity(arena, fields.len);
    for (fields) |f| map.putAssumeCapacity(f[0], f[1]);
    return .{ .object = map };
}

// ---- tests ---------------------------------------------------------------------------------

const testing = std.testing;
const SgbdBuilder = @import("testing/sgbd_builder.zig").SgbdBuilder;
const scripted_runner = @import("testing/scripted_runner.zig");

const status_aktiv_comment = "Aktiviert die Pumpe";

/// A temp folder with `ecu/TESTECU.prg`, `config.json` and a state folder, and a Front over
/// them whose warnings go to `log`.
const Fixture = struct {
    tmp: testing.TmpDir,
    arena: std.heap.ArenaAllocator,
    root: []const u8,
    config_path: []const u8,
    audit_path: []const u8,
    log: std.Io.Writer.Allocating,
    latch_path: []const u8,
    scripted: ?*scripted_runner.Scripted,
    front: Front,

    fn init() !*Fixture {
        return initWith(.{});
    }

    /// What the front runs jobs with: none (the installed binary's), or a scripted runner on
    /// `script` (testing/scripted_runner.zig: "ECU JOB" entries; E1.prg is the one file) and a
    /// fixed clock; and the gate.
    const Setup = struct { script: ?[]const u8 = null, gate: ?health.Gate = null, reviewed: []const []const u8 = &.{"X:Y@111111111111"}, dev_keys: []const []const u8 = &.{} };

    fn initWith(setup: Setup) !*Fixture {
        const f = try testing.allocator.create(Fixture);
        errdefer testing.allocator.destroy(f);
        f.tmp = testing.tmpDir(.{});
        f.arena = std.heap.ArenaAllocator.init(testing.allocator);
        const al = f.arena.allocator();
        f.root = try f.tmp.dir.realPathFileAlloc(testing.io, ".", al);
        try f.tmp.dir.createDirPath(testing.io, "ecu");
        try f.tmp.dir.writeFile(testing.io, .{ .sub_path = "ecu/TESTECU.prg", .data = sample(al) });
        f.config_path = try std.fs.path.join(al, &.{ f.root, "config.json" });
        try f.writeConfig(setup.reviewed);
        const env: config.Env = .{ .home = f.root, .xdg_state_home = try std.fs.path.join(al, &.{ f.root, "state" }) };
        f.audit_path = try std.fs.path.join(al, &.{ f.root, "state", config.app_dir, "audit.log" });
        const cfg = switch (try config.loadWith(testing.io, al, f.config_path, env, setup.dev_keys)) {
            .ok => |c| c,
            .errors => |e| {
                std.debug.print("config: {s}\n", .{e[0]});
                return error.ConfigError;
            },
        };
        f.latch_path = try cfg.latchPath(al);
        f.scripted = null;
        var options: Options = .{ .gate = setup.gate };
        if (setup.script) |script| {
            const fixed = try al.create(clock.Fixed);
            fixed.* = .{ .gpa = al, .local = clock.localAt(0, 0) };
            const sc = try al.create(scripted_runner.Scripted);
            sc.* = try .init(al, try std.json.parseFromSliceLeaky(Value, al, script, .{ .parse_numbers = false }), try std.json.parseFromSliceLeaky(Value, al, "[\"E1\"]", .{}), fixed);
            f.scripted = sc;
            options.runner = sc.runner();
            options.source = sc.sources();
            options.clock = fixed.clock();
        }
        f.front = try Front.init(testing.io, testing.allocator, cfg, env, "zig-stdio", options);
        f.log = .init(testing.allocator);
        f.front.logTo(&f.log.writer);
        return f;
    }

    fn deinit(f: *Fixture) void {
        f.front.deinit();
        f.log.deinit();
        f.tmp.cleanup();
        f.arena.deinit();
        testing.allocator.destroy(f);
    }

    fn a(f: *Fixture) Allocator {
        return f.arena.allocator();
    }

    fn writeConfig(f: *Fixture, reviewed: []const []const u8) !void {
        var text: std.ArrayList(u8) = .empty;
        try text.print(f.a(), "{{\"ecuPath\": \"{s}/ecu\", \"port\": \"/dev/does-not-exist-ediabasd\", \"reviewedJobs\": [", .{f.root});
        for (reviewed, 0..) |r, i| try text.print(f.a(), "{s}\"{s}\"", .{ if (i == 0) "" else ", ", r });
        try text.appendSlice(f.a(), "]}");
        try f.writeFile(f.config_path, text.items);
    }

    fn writeFile(f: *Fixture, path: []const u8, data: []const u8) !void {
        _ = f;
        try std.Io.Dir.cwd().writeFile(testing.io, .{ .sub_path = path, .data = data });
    }

    /// handle() with params given as JSON text (null: none).
    fn call(f: *Fixture, method: ?[]const u8, params: ?[]const u8) !Response {
        const p: ?Value = if (params) |text| try std.json.parseFromSliceLeaky(Value, f.a(), text, .{}) else null;
        return f.front.handle(f.a(), method, p, params);
    }

    fn auditLines(f: *Fixture) ![]const []const u8 {
        const text = try std.Io.Dir.cwd().readFileAlloc(testing.io, f.audit_path, f.a(), .unlimited);
        var lines: std.ArrayList([]const u8) = .empty;
        var it = std.mem.splitScalar(u8, std.mem.trimEnd(u8, text, "\n"), '\n');
        while (it.next()) |l| try lines.append(f.a(), l);
        return lines.items;
    }
};

fn sample(a: Allocator) []u8 {
    var b: SgbdBuilder = .init(a);
    return b.info("ECU:Test ECU \nREVISION:1.0\n")
        .job("INFO", "JOBCOMMENT:Information SGBD\n", &.{ 1, 2, 3 })
        .job("STATUS_LESEN", "JOBCOMMENT:Status lesen\n", null)
        .job("STATUS_AKTIV", "JOBCOMMENT:" ++ status_aktiv_comment ++ "\n", null)
        .bareJob("STEUERN_X")
        .table("TEXTE", &.{ &.{ "NR", "TEXT" }, &.{ "1", "Eins" }, &.{ "2", "Zwei" } })
        .build();
}

fn ok(r: Response) !Value {
    return switch (r.body) {
        .ok => |v| v,
        .failure => |f| {
            std.debug.print("unexpected failure {s}: {s}\n", .{ f.code, f.message });
            return error.UnexpectedFailure;
        },
    };
}

fn failed(r: Response) !describe.Failure {
    return switch (r.body) {
        .ok => error.UnexpectedSuccess,
        .failure => |f| f,
    };
}

fn get(v: Value, key: []const u8) !Value {
    if (v != .object) return error.NotAnObject;
    return v.object.get(key) orelse error.MissingKey;
}

fn expectBad(parameter: []const u8, message: []const u8, r: Response) !void {
    const f = try failed(r);
    try testing.expectEqualStrings("bad_request", f.code);
    try testing.expectEqualStrings(message, f.message);
    try testing.expectEqualStrings(parameter, (try get(f.details, "parameter")).string);
}

fn reviewOf(r: Response) ![]const u8 {
    return (try get(try get(try ok(r), "verdict"), "review")).string;
}

test "ecus, describe, describeFile and health answer" {
    const f = try Fixture.init();
    defer f.deinit();
    const ecus = try ok(try f.call("ecus", null));
    try testing.expectEqual(@as(i64, 1), (try get(ecus, "count")).integer);
    try testing.expectEqual(@as(i64, 1), (try get(try ok(try f.call("ecus", "{\"filter\": \"test\"}")), "count")).integer);

    const list = try ok(try f.call("describe", "{\"ecu\": \"testecu\"}"));
    try testing.expectEqual(@as(i64, 4), (try get(list, "jobCount")).integer);
    const one = try ok(try f.call("describe", "{\"ecu\": \"testecu\", \"job\": \"status_lesen\", \"filter\": null}"));
    try testing.expectEqualStrings("STATUS_LESEN", (try get(one, "job")).string);
    const bare = try ok(try f.call("describe", "{\"ecu\": \"TESTECU\", \"comments\": false}"));
    try testing.expect((try get((try get(bare, "jobs")).array.items[0], "comment")) == .null);

    const file = try ok(try f.call("describeFile", "{\"ecu\": \"TESTECU\", \"code\": true}"));
    try testing.expectEqualStrings("file", (try get(file, "source")).string);
    try testing.expect((try get((try get(file, "jobs")).array.items[0], "code")) == .string);
    const table = try ok(try f.call("describeFile", "{\"ecu\": \"TESTECU\", \"table\": \"TEXTE\", \"filter\": \"zwei\"}"));
    try testing.expectEqual(1, (try get(table, "rows")).array.items.len);
    const file_job = try ok(try f.call("describeFile", "{\"ecu\": \"TESTECU\", \"job\": \"INFO\"}"));
    try testing.expectEqualStrings("INFO", (try get(file_job, "job")).string);
    // detail: false is no misuse with a job or a table; only true is.
    const file_job_plain = try ok(try f.call("describeFile", "{\"ecu\": \"TESTECU\", \"job\": \"INFO\", \"detail\": false}"));
    try testing.expectEqualStrings("INFO", (try get(file_job_plain, "job")).string);
    const table_plain = try ok(try f.call("describeFile", "{\"ecu\": \"TESTECU\", \"table\": \"TEXTE\", \"detail\": false}"));
    try testing.expectEqual(2, (try get(table_plain, "rows")).array.items.len);
    const detailed = try ok(try f.call("describeFile", "{\"ecu\": \"TESTECU\", \"detail\": true}"));
    const first = (try get(detailed, "jobs")).array.items[0];
    try testing.expectEqual(6, first.object.count());
    try testing.expect((try get(first, "arguments")) == .array);
    try testing.expect((try get(first, "results")) == .array);
    const listed = try ok(try f.call("describeFile", "{\"ecu\": \"TESTECU\", \"detail\": false}"));
    try testing.expectEqual(4, (try get(listed, "jobs")).array.items[0].object.count());

    const h = try ok(try f.call("health", null));
    try testing.expectEqualStrings("ediabasd-zig", (try get(h, "engine")).string);
    _ = try ok(try f.call("health", "{}"));
    _ = try ok(try f.call("health", "null"));
}

test "job and jobs with no cable answer no_interpreter" {
    const f = try Fixture.init();
    defer f.deinit();
    for ([_][]const u8{ "job", "jobs" }) |method| {
        for ([_]?[]const u8{ null, "{\"ecu\": \"TESTECU\", \"job\": \"INFO\"}", "[1]" }) |params| {
            const refusal = try failed(try f.call(method, params));
            try testing.expectEqualStrings("ediabas_unavailable", refusal.code);
            try testing.expectEqualStrings("This engine (ediabasd-zig) describes SGBD files and runs no job; jobs go to the .NET engine. Nothing was sent.", refusal.message);
            try testing.expectEqualStrings("no_interpreter", (try get(refusal.details, "reason")).string);
        }
    }
}

/// A latch file as the reference writes one (job-cases.json's "latched:" cases).
const latch_json = "{\"at\":\"2026-12-01T12:00:00Z\",\"ecu\":\"FIX_JOB\",\"job\":\"STATUS_VERBOTEN\",\"what\":\"send\",\"reason\":\"service\",\"concept\":\"010F\",\"frame\":\"83 12 F1 14 FF FF 98\",\"frameLength\":7}";
const latched_message = "The bridge stopped using the cable at 2026-12-01T12:00:00Z: the frame gate refused a send (service) during FIX_JOB STATUS_VERBOTEN. Every job is refused until the owner runs \"ediabasd unlatch\" in a terminal.";

/// A script with one job that runs and ends ready.
const ident_script = "{\"E1 IDENT\": {}}";

fn writeLatch(f: *Fixture) !void {
    try std.Io.Dir.cwd().createDirPath(testing.io, std.fs.path.dirname(f.latch_path).?);
    try f.writeFile(f.latch_path, latch_json);
}

/// handle() with params text that is not JSON: what only the parser reads.
fn callRaw(f: *Fixture, method: []const u8, raw: []const u8) !Response {
    return f.front.handle(f.a(), method, null, raw);
}

/// An allocator that fails its `fail_index`-th allocation only, so a step that runs out of
/// memory and is not answered at once is seen by what runs after it.
const FailOnce = struct {
    backing: Allocator,
    fail_index: usize,
    count: usize = 0,
    failed: bool = false,

    fn allocator(self: *FailOnce) Allocator {
        return .{ .ptr = self, .vtable = &.{ .alloc = alloc, .resize = resize, .remap = remap, .free = free } };
    }

    fn alloc(ctx: *anyopaque, len: usize, alignment: std.mem.Alignment, ra: usize) ?[*]u8 {
        const self: *FailOnce = @ptrCast(@alignCast(ctx));
        defer self.count += 1;
        if (self.count == self.fail_index) {
            self.failed = true;
            return null;
        }
        return self.backing.rawAlloc(len, alignment, ra);
    }

    fn resize(ctx: *anyopaque, memory: []u8, alignment: std.mem.Alignment, new_len: usize, ra: usize) bool {
        const self: *FailOnce = @ptrCast(@alignCast(ctx));
        return self.backing.rawResize(memory, alignment, new_len, ra);
    }

    fn remap(ctx: *anyopaque, memory: []u8, alignment: std.mem.Alignment, new_len: usize, ra: usize) ?[*]u8 {
        const self: *FailOnce = @ptrCast(@alignCast(ctx));
        return self.backing.rawRemap(memory, alignment, new_len, ra);
    }

    fn free(ctx: *anyopaque, memory: []u8, alignment: std.mem.Alignment, ra: usize) void {
        const self: *FailOnce = @ptrCast(@alignCast(ctx));
        self.backing.rawFree(memory, alignment, ra);
    }
};

test "latched: an allocation failing at any step of a job request runs no job (ruled P5-R34)" {
    // Reading the latch (Latch.current) can run out of memory; the front then answers
    // internal_error, as the reference's catch does, and no job runs. Each allocation of the
    // request is failed in turn, alone (the ones after it succeed, so a failure taken as "no
    // latch" would let the job run), that one among them.
    const f = try Fixture.initWith(.{ .script = ident_script });
    defer f.deinit();
    try writeLatch(f);
    const body = "{\"ecu\": \"E1\", \"job\": \"IDENT\"}";
    var index: usize = 0;
    var internal: usize = 0;
    const last = while (index < 1000) : (index += 1) {
        var backing = std.heap.ArenaAllocator.init(testing.allocator);
        defer backing.deinit();
        var once: FailOnce = .{ .backing = backing.allocator(), .fail_index = index };
        const r = f.front.handle(once.allocator(), "job", null, body) catch |e| switch (e) {
            error.OutOfMemory => {
                try testing.expectEqual(0, f.scripted.?.begun);
                continue;
            },
        };
        try testing.expectEqual(0, f.scripted.?.begun);
        if (!once.failed) break r;
        const code = r.body.failure.code;
        if (std.mem.eql(u8, code, "internal_error")) internal += 1 else try testing.expectEqualStrings("frame_refused", code);
    } else return error.TestUnexpectedResult;
    try testing.expectEqualStrings("frame_refused", last.body.failure.code);
    try testing.expect(internal > 0);
    try testing.expectEqual(0, f.scripted.?.begun);
}

test "latched: job and jobs are frame_refused before their params are read; ecus, describe and health still answer" {
    const f = try Fixture.initWith(.{ .script = ident_script });
    defer f.deinit();
    try writeLatch(f);
    for ([_][]const u8{ "job", "jobs" }) |method| {
        for ([_][]const u8{ "{\"ecu\": \"E1\", \"job\": \"IDENT\"}", "not json", "[]" }) |raw| {
            const refusal = try failed(try callRaw(f, method, raw));
            try testing.expectEqualStrings("frame_refused", refusal.code);
            try testing.expectEqualStrings(latched_message, refusal.message);
            try testing.expect((try get(refusal.details, "latched")).bool);
        }
        const absent = try failed(try f.call(method, null));
        try testing.expectEqualStrings("frame_refused", absent.code);
    }
    try testing.expectEqual(0, f.scripted.?.begun);
    _ = try ok(try f.call("ecus", null));
    _ = try ok(try f.call("describe", "{\"ecu\": \"TESTECU\"}"));
    const h = try ok(try f.call("health", null));
    try testing.expectEqualStrings("STATUS_VERBOTEN", (try get(try get(h, "latch"), "job")).string);
}

test "health shows a latch this process could not write, as jobs are refused by it (Front.cs:224, Latch.Current)" {
    const f = try Fixture.initWith(.{ .script = ident_script });
    defer f.deinit();
    // A regular file where the state folder should be: the write fails and the refusal is kept
    // in memory. With the file gone, only the kept refusal says the process is latched.
    const state_dir = std.fs.path.dirname(f.latch_path).?;
    try std.Io.Dir.cwd().createDirPath(testing.io, std.fs.path.dirname(state_dir).?);
    try f.writeFile(state_dir, "");
    f.front.jobs.latch.set(.{ .at = "2026-12-06T00:00:00Z", .ecu = "E1", .job = "STATUS_VERBOTEN", .what = "send", .reason = "service", .frame = "" });
    try std.Io.Dir.cwd().deleteFile(testing.io, state_dir);
    const refusal = try failed(try f.call("job", "{\"ecu\": \"E1\", \"job\": \"IDENT\"}"));
    try testing.expectEqualStrings("frame_refused", refusal.code);
    try testing.expectEqual(0, f.scripted.?.begun);
    const h = try ok(try f.call("health", null));
    try testing.expectEqualStrings("STATUS_VERBOTEN", (try get(try get(h, "latch"), "job")).string);
}

test "a gate that is not this engine's own: telegram_check_unavailable with gate_mismatch and each of the reference's two problem sentences" {
    var arena: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const Want = struct { gate: health.Gate, problem: []const u8 };
    for ([_]Want{
        .{ .gate = try health.gateOf(a, 3, "aaaaaaaaaaaa", 2, "aaaaaaaaaaaa"), .problem = "libkline enforces rule v3 where this engine has rule v2" },
        .{ .gate = try health.gateOf(a, 2, "bbbbbbbbbbbb", 2, "aaaaaaaaaaaa"), .problem = "libkline's allow-list is list bbbbbbbbbbbb where this engine's is list aaaaaaaaaaaa" },
        .{ .gate = try health.gateOf(a, 3, "bbbbbbbbbbbb", 2, "aaaaaaaaaaaa"), .problem = "libkline enforces rule v3 where this engine has rule v2; libkline's allow-list is list bbbbbbbbbbbb where this engine's is list aaaaaaaaaaaa" },
    }) |w| {
        try testing.expect(!w.gate.matches);
        const f = try Fixture.initWith(.{ .script = ident_script, .gate = w.gate });
        defer f.deinit();
        for ([_][]const u8{ "job", "jobs" }) |method| {
            const refusal = try failed(try f.call(method, "{\"ecu\": \"E1\", \"job\": \"IDENT\"}"));
            try testing.expectEqualStrings("telegram_check_unavailable", refusal.code);
            const want = try std.fmt.allocPrint(a, "The engine's frame gate is not this engine's own ({s}), so nothing is sent. Rebuild ediabasd from one checkout.", .{w.problem});
            try testing.expectEqualStrings(want, refusal.message);
            try testing.expectEqualStrings("gate_mismatch", (try get(refusal.details, "reason")).string);
        }
        try testing.expectEqual(0, f.scripted.?.begun);
    }
    // The built engine's own gate matches: the same request runs.
    const f = try Fixture.initWith(.{ .script = ident_script });
    defer f.deinit();
    _ = try ok(try f.call("job", "{\"ecu\": \"E1\", \"job\": \"IDENT\"}"));
}

test "the latch is checked before the gate, and the gate before the parser" {
    var arena: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena.deinit();
    const mismatch = try health.gateOf(arena.allocator(), 3, "aaaaaaaaaaaa", 2, "aaaaaaaaaaaa");
    {
        const f = try Fixture.initWith(.{ .script = ident_script, .gate = mismatch });
        defer f.deinit();
        try writeLatch(f);
        try testing.expectEqualStrings("frame_refused", (try failed(try callRaw(f, "job", "not json"))).code);
    }
    {
        const f = try Fixture.initWith(.{ .script = ident_script, .gate = mismatch });
        defer f.deinit();
        try testing.expectEqualStrings("telegram_check_unavailable", (try failed(try callRaw(f, "job", "not json"))).code);
    }
    {
        const f = try Fixture.initWith(.{ .script = ident_script });
        defer f.deinit();
        const refusal = try failed(try callRaw(f, "job", "not json"));
        try testing.expectEqualStrings("bad_request", refusal.code);
        try testing.expectEqualStrings((try request.parseJob(f.a(), "not json")).bad.message, refusal.message);
    }
}

test "job: the parser is given the params' own text: a key given twice is refused, absent params are {}" {
    const f = try Fixture.initWith(.{ .script = ident_script });
    defer f.deinit();
    // As a parsed Value the second ecu would win; the parser sees both.
    const twice = "{\"ecu\": \"NOPE\", \"ecu\": \"E1\", \"job\": \"IDENT\"}";
    const refusal = try failed(try callRaw(f, "job", twice));
    try testing.expectEqualStrings("bad_request", refusal.code);
    try testing.expectEqualStrings((try request.parseJob(f.a(), twice)).bad.message, refusal.message);
    try testing.expectEqual(0, f.scripted.?.begun);
    // No params: the parser is given {}.
    const none = try failed(try f.front.handle(f.a(), "job", null, null));
    try testing.expectEqualStrings((try request.parseJob(f.a(), "{}")).bad.message, none.message);
    const none_jobs = try failed(try f.front.handle(f.a(), "jobs", null, null));
    try testing.expectEqualStrings((try request.parseJobs(f.a(), "{}")).bad.message, none_jobs.message);
    // A property name holding a lone surrogate: the reference's parser throws; internal_error,
    // said on stderr (ruling P5-R7).
    const thrown = try failed(try callRaw(f, "job", "{\"ecu\": \"E1\", \"job\": \"IDENT\", \"\\ud800\": 1}"));
    try testing.expectEqualStrings("internal_error", thrown.code);
    try testing.expect(std.mem.indexOf(u8, f.log.written(), "ediabasd: warning: job: a property name in params is not valid UTF-16") != null);
    // Params given as a value only (no text at hand) are written out for the parser.
    const v = try std.json.parseFromSliceLeaky(Value, f.a(), "{\"ecu\": \"E1\", \"job\": \"IDENT\"}", .{});
    _ = try ok(try f.front.handle(f.a(), "job", v, null));
}

test "audit: one line for a job; for jobs one line and one per item named jobs[i], each with the request's status" {
    const f = try Fixture.initWith(.{ .script = ident_script });
    defer f.deinit();
    _ = try ok(try f.call("job", "{\"ecu\": \"E1\", \"job\": \"IDENT\"}"));
    _ = try ok(try f.call("jobs", "{\"items\": [{\"ecu\": \"E1\", \"job\": \"IDENT\"}, {\"ecu\": \"E1\", \"job\": \"STEUERN_X\"}]}"));
    const lines = try f.auditLines();
    try testing.expectEqual(4, lines.len);
    // time remote method path status errorCode durationMs ecu job rule target telegrams
    const Want = struct { method: []const u8, status: []const u8, code: []const u8, ecu: []const u8, job: []const u8 };
    for ([_]Want{
        .{ .method = "job", .status = "200", .code = "-", .ecu = "E1", .job = "IDENT" },
        .{ .method = "jobs", .status = "200", .code = "-", .ecu = "-", .job = "-" },
        .{ .method = "jobs[0]", .status = "200", .code = "-", .ecu = "E1", .job = "IDENT" },
        .{ .method = "jobs[1]", .status = "200", .code = "job_not_allowed", .ecu = "E1", .job = "STEUERN_X" },
    }, lines) |w, line| {
        var fields: std.ArrayList([]const u8) = .empty;
        var it = std.mem.splitScalar(u8, line, '\t');
        while (it.next()) |x| try fields.append(f.a(), x);
        try testing.expectEqual(12, fields.items.len);
        try testing.expectEqualStrings(w.method, fields.items[2]);
        try testing.expectEqualStrings(w.status, fields.items[4]);
        try testing.expectEqualStrings(w.code, fields.items[5]);
        try testing.expectEqualStrings(w.ecu, fields.items[7]);
        try testing.expectEqualStrings(w.job, fields.items[8]);
    }
    // A refused request: its items carry its status.
    try writeLatch(f);
    _ = try failed(try f.call("jobs", "{\"items\": [{\"ecu\": \"E1\", \"job\": \"IDENT\"}]}"));
    const after = try f.auditLines();
    try testing.expectEqual(5, after.len);
    try testing.expect(std.mem.indexOf(u8, after[4], "\tjobs\tjobs\t403\tframe_refused\t") != null);
    // Every request that began was ended before handle flushed the runner's lines (the
    // service's Session.dispose, a defer of runJob and runJobs; fix round 1, B5 a).
    const sc = f.scripted.?;
    try testing.expect(sc.begun > 0);
    try testing.expectEqual(sc.begun, sc.ended);
    try testing.expectEqual(0, sc.ended_busy);
}

test "reviewedJobs are re-read before a job: an approval removed since the last request is not applied" {
    const description = "Wert schreiben";
    var pin_buf: [64]u8 = undefined;
    const pin = try std.fmt.bufPrint(&pin_buf, "E1:STATUS_X@{s}", .{&screen.descriptionHash(description)});
    const f = try Fixture.initWith(.{ .script = "{\"E1 STATUS_X\": {\"description\": [\"" ++ description ++ "\"]}}", .reviewed = &.{pin} });
    defer f.deinit();
    const body = "{\"ecu\": \"E1\", \"job\": \"STATUS_X\"}";
    _ = try ok(try f.call("job", body));
    try f.writeConfig(&.{});
    const refusal = try failed(try f.call("job", body));
    try testing.expectEqualStrings("job_needs_review", refusal.code);
    // And given back, it is applied again.
    try f.writeConfig(&.{pin});
    _ = try ok(try f.call("job", body));
}

test "params are checked as the reference checks them, with its texts" {
    const f = try Fixture.init();
    defer f.deinit();
    try expectBad("method", "unknown method \"frob\"; use ecus, describe, describeFile, job, jobs or health.", try f.call("frob", null));
    try expectBad("method", "unknown method \"\"; use ecus, describe, describeFile, job, jobs or health.", try f.call(null, null));
    try expectBad("method", "unknown method \"a_b\"; use ecus, describe, describeFile, job, jobs or health.", try f.call("a\nb", null));
    // A name is quoted as the reference quotes it: printable text outside ASCII is kept.
    try expectBad("method", "unknown method \"caf\u{E9}\"; use ecus, describe, describeFile, job, jobs or health.", try f.call("caf\u{E9}", null));
    try expectBad("caf\u{E9}", "unknown parameter \"caf\u{E9}\".", try f.call("health", "{\"caf\\u00e9\": 1}"));
    try expectBad("params", "params must be an object.", try f.call("ecus", "[]"));
    try expectBad("params", "params must be an object.", try f.call("health", "\"x\""));
    try expectBad("verbose", "unknown parameter \"verbose\".", try f.call("health", "{\"verbose\": true}"));
    try expectBad("table", "unknown parameter \"table\".", try f.call("describe", "{\"ecu\": \"X\", \"table\": \"T\"}"));
    try expectBad("ecu", "ecu is required.", try f.call("describe", "{}"));
    try expectBad("ecu", "ecu is required.", try f.call("describeFile", "{\"ecu\": null}"));
    try expectBad("ecu", "ecu must be a string.", try f.call("describe", "{\"ecu\": 1}"));
    // std.json would read an array of byte values as a string; a request may not.
    try expectBad("ecu", "ecu must be a string.", try f.call("describe", "{\"ecu\": [84, 69]}"));
    try expectBad("filter", "filter must be a string.", try f.call("ecus", "{\"filter\": [65]}"));
    try expectBad("job", "job must be a string.", try f.call("describeFile", "{\"ecu\": \"X\", \"job\": false}"));
    try expectBad("comments", "comments must be true or false.", try f.call("describe", "{\"ecu\": \"X\", \"comments\": \"yes\"}"));
    try expectBad("comments", "comments must be true or false.", try f.call("describe", "{\"ecu\": \"X\", \"comments\": null}"));
    try expectBad("code", "code must be true or false.", try f.call("describeFile", "{\"ecu\": \"X\", \"code\": 1}"));
    const long = "{\"filter\": \"" ++ "a" ** 65 ++ "\"}";
    try expectBad("filter", "filter must be at most 64 printable ASCII characters.", try f.call("ecus", long));
    try expectBad("filter", "filter must be at most 64 printable ASCII characters.", try f.call("describe", "{\"ecu\": \"X\", \"filter\": \"a\\tb\"}"));
    _ = try ok(try f.call("ecus", "{\"filter\": \"" ++ "a" ** 64 ++ "\"}"));
    try expectBad("table", "Give job or table, not both.", try f.call("describeFile", "{\"ecu\": \"X\", \"job\": \"J\", \"table\": \"T\"}"));
    try expectBad("table", "table must be a table name: letters, digits and _, 1 to 64 characters.", try f.call("describeFile", "{\"ecu\": \"X\", \"table\": \"\"}"));
    try expectBad("table", "table must be a table name: letters, digits and _, 1 to 64 characters.", try f.call("describeFile", "{\"ecu\": \"X\", \"table\": \"A-B\"}"));
    try expectBad("table", "table must be a table name: letters, digits and _, 1 to 64 characters.", try f.call("describeFile", "{\"ecu\": \"X\", \"table\": \"" ++ "T" ** 65 ++ "\"}"));
    try expectBad("code", "code applies to the job list or one job, not a table.", try f.call("describeFile", "{\"ecu\": \"X\", \"table\": \"T\", \"code\": true}"));
    try expectBad("detail", "detail must be true or false.", try f.call("describeFile", "{\"ecu\": \"X\", \"detail\": \"yes\"}"));
    try expectBad("detail", "detail must be true or false.", try f.call("describeFile", "{\"ecu\": \"X\", \"detail\": null}"));
    try expectBad("detail", "detail applies to the job list, not one job or a table.", try f.call("describeFile", "{\"ecu\": \"X\", \"job\": \"J\", \"detail\": true}"));
    try expectBad("detail", "detail applies to the job list, not one job or a table.", try f.call("describeFile", "{\"ecu\": \"X\", \"table\": \"T\", \"detail\": true}"));
    // code's checks come first, as in the reference.
    try expectBad("code", "code applies to the job list or one job, not a table.", try f.call("describeFile", "{\"ecu\": \"X\", \"table\": \"T\", \"code\": true, \"detail\": true}"));
    // The checks run in the reference's order: a bad ecu type before a missing one, the
    // filter before comments.
    try expectBad("job", "job must be a string.", try f.call("describe", "{\"job\": 1}"));
    try expectBad("filter", "filter must be at most 64 printable ASCII characters.", try f.call("describe", "{\"ecu\": \"X\", \"filter\": \"\\u00e4\", \"comments\": 1}"));
}

test "one audit line per request, with the rule for a refusal" {
    const f = try Fixture.init();
    defer f.deinit();
    _ = try ok(try f.call("describe", "{\"ecu\": \"testecu\", \"comments\": false}"));
    _ = try failed(try f.call("describe", "{\"ecu\": \"../x\"}"));
    _ = try failed(try f.call("job", null));
    _ = try failed(try f.call(null, null));
    const lines = try f.auditLines();
    try testing.expectEqual(4, lines.len);
    var fields = std.mem.splitScalar(u8, lines[0], '\t');
    _ = fields.next();
    try testing.expectEqualStrings("zig-stdio", fields.next().?);
    try testing.expectEqualStrings("describe", fields.next().?);
    try testing.expect(std.mem.indexOf(u8, lines[0], "\tdescribe\tdescribe\t200\t-\t") != null);
    try testing.expect(std.mem.indexOf(u8, lines[0], "\tTESTECU\t-\t-\t-\t-") != null);
    try testing.expect(std.mem.indexOf(u8, lines[1], "\t403\tjob_not_allowed\t") != null);
    try testing.expect(std.mem.endsWith(u8, lines[1], "\t../x\t-\tshape.ecu\t-\t-"));
    try testing.expect(std.mem.indexOf(u8, lines[2], "\tjob\tjob\t503\tediabas_unavailable\t") != null);
    try testing.expect(std.mem.indexOf(u8, lines[3], "\t-\t-\t400\tbad_request\t") != null);
}

test "reviewedJobs is re-read with the dev keys the config was loaded with: a dev build's key is no problem" {
    // A dev build's config (src/dev/) holds keys the installed engine does not read; the front
    // re-reads the file before each request, and must read it as it was first read.
    const f = try Fixture.initWith(.{ .dev_keys = &.{"devOnly"} });
    defer f.deinit();
    try f.writeFile(f.config_path, try std.fmt.allocPrint(f.a(), "{{\"ecuPath\": \"{s}/ecu\", \"port\": \"/dev/does-not-exist-ediabasd\", \"devOnly\": 1, \"reviewedJobs\": [\"X:Y@111111111111\", \"X:Z@111111111111\"]}}", .{f.root}));
    const h = try ok(try f.call("health", null));
    try testing.expect((try get(h, "approvalsProblem")) == .null);
    try testing.expectEqual(@as(i64, 2), (try get(try get(h, "approvals"), "pinned")).integer);
    try testing.expect(std.mem.indexOf(u8, f.log.written(), "warning") == null);
}

test "reviewedJobs is re-read before every request; an invalid file keeps the list" {
    const f = try Fixture.init();
    defer f.deinit();
    const job = "{\"ecu\": \"TESTECU\", \"job\": \"STATUS_AKTIV\"}";
    try testing.expectEqualStrings("needs_review", try reviewOf(try f.call("describe", job)));

    const hash = screen.descriptionHash(status_aktiv_comment);
    const pin = try std.fmt.allocPrint(f.a(), "TESTECU:STATUS_AKTIV@{s}", .{&hash});
    try f.writeConfig(&.{ "X:Y@111111111111", pin });
    try testing.expectEqualStrings("reviewed", try reviewOf(try f.call("describe", job)));
    try testing.expectEqual(@as(i64, 2), (try get(try get(try ok(try f.call("health", null)), "approvals"), "pinned")).integer);
    try testing.expect(std.mem.indexOf(u8, f.log.written(), "ediabasd: reviewedJobs re-read: 2 pinned, 0 ignored\n") != null);

    try f.writeFile(f.config_path, "{ not json");
    try testing.expectEqualStrings("reviewed", try reviewOf(try f.call("describe", job)));
    const h = try ok(try f.call("health", null));
    try testing.expectEqual(@as(i64, 2), (try get(try get(h, "approvals"), "pinned")).integer);
    const problem = (try get(h, "approvalsProblem")).string;
    try testing.expect(std.mem.startsWith(u8, problem, try std.fmt.allocPrint(f.a(), "{s}: config: invalid JSON", .{f.config_path})));
    // One warning per distinct problem.
    const warning = try std.fmt.allocPrint(f.a(), "ediabasd: warning: {s} cannot be re-read (", .{f.config_path});
    try testing.expectEqual(1, std.mem.count(u8, f.log.written(), warning));

    try f.writeConfig(&.{"X:Y@111111111111"});
    const fixed = try ok(try f.call("health", null));
    try testing.expect((try get(fixed, "approvalsProblem")) == .null);
    try testing.expectEqual(@as(i64, 1), (try get(try get(fixed, "approvals"), "pinned")).integer);
    try testing.expectEqualStrings("needs_review", try reviewOf(try f.call("describe", job)));
}
