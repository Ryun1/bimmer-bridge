//! The front: dispatches the methods `ecus`, `describe`, `describeFile`, `job`, `jobs` and
//! `health` as engine/ediabasd-net/Front.cs `Handle` and `Dispatch` do, with their parameter
//! checks, in their order and with their texts. `reviewedJobs` is re-read from the config
//! before every request (EdiabasdHost.RefreshApprovals), and every request writes one audit line.
//!
//! D1: this engine runs no job. `job` and `jobs` answer `ediabas_unavailable` with
//! `details.reason` `no_interpreter`, without reading their params; nothing opens the cable.

const std = @import("std");
const audit = @import("audit.zig");
const config = @import("config.zig");
const describe = @import("describe.zig");
const health = @import("health.zig");
const policy = @import("policy.zig");
const screen = @import("screen.zig");
const Allocator = std.mem.Allocator;
const Value = std.json.Value;

/// One request's answer: a result body (as docs/api.md gives it for the method) or an error.
pub const Response = union(enum) { ok: Value, failure: describe.Failure };

/// RequestParsing.MaxFilterLength.
pub const max_filter_len = 64;

const no_keys = [_][]const u8{};
const ecus_keys = [_][]const u8{"filter"};
const describe_keys = [_][]const u8{ "ecu", "job", "filter", "comments" };
const describe_file_keys = [_][]const u8{ "ecu", "job", "table", "filter", "code", "detail" };

const no_job_message = "This engine (ediabasd-zig) describes SGBD files and runs no job; jobs go to the .NET engine. Nothing was sent.";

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
    /// Where warnings go; null is stderr.
    log: ?*std.Io.Writer = null,

    /// Loads the built-in policy, saying on stderr once when it did not load (every verdict is
    /// then `policy_unavailable`).
    pub fn init(io: std.Io, gpa: Allocator, cfg: config.Config, env: config.Env, origin: []const u8) !Front {
        var state = std.heap.ArenaAllocator.init(gpa);
        errdefer state.deinit();
        const sa = state.allocator();
        var approvals_arena = std.heap.ArenaAllocator.init(gpa);
        errdefer approvals_arena.deinit();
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
        };
        self.state = state;
        self.approvals_arena = approvals_arena;
        if (self.policy.load_error) |e| self.warn("the job policy did not load: {s}", .{e});
        return self;
    }

    pub fn deinit(self: *Front) void {
        if (self.approvals_problem) |p| self.gpa.free(p);
        self.approvals_arena.deinit();
        self.state.deinit();
    }

    /// Re-reads reviewedJobs, dispatches, appends the audit line. Everything the answer holds
    /// is allocated in `arena`. A failure inside is said on stderr and answered
    /// `internal_error`, as the reference's catch does, and the server carries on; today the
    /// only one there can be is running out of memory. An error is returned only when the
    /// audit line itself cannot be allocated.
    pub fn handle(self: *Front, arena: Allocator, method: ?[]const u8, params: ?Value) Allocator.Error!Response {
        const start = std.Io.Timestamp.now(self.io, .awake);
        var a: describe.Audit = .{};
        const r: Response = blk: {
            self.refreshApprovals(arena) catch |e| break :blk self.internalError(method, e);
            break :blk self.dispatch(arena, method, params, &a) catch |e| self.internalError(method, e);
        };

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
        return r;
    }

    fn internalError(self: *Front, method: ?[]const u8, e: anyerror) Response {
        self.warn("{s}: {s}", .{ method orelse "", @errorName(e) });
        return .{ .failure = .{ .code = "internal_error", .message = "ediabasd failed while handling the request; see its stderr.", .details = .null } };
    }

    fn dispatch(self: *Front, arena: Allocator, method: ?[]const u8, p: ?Value, a: *describe.Audit) !Response {
        const service: describe.Service = .{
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
            return answer(try service.ecus(arena, filter));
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
            return answer(try service.describe(arena, ecu, job, filter, comments, a));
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
            return answer(try service.describeFile(arena, ecu, job, table, filter, code, detail, a));
        }
        if (std.mem.eql(u8, m, "job") or std.mem.eql(u8, m, "jobs")) {
            return .{ .failure = .{ .code = "ediabas_unavailable", .message = no_job_message, .details = try object(arena, &.{.{ "reason", .{ .string = "no_interpreter" } }}) } };
        }
        if (std.mem.eql(u8, m, "health")) {
            switch (try checkParams(arena, p, &no_keys)) {
                .ok => {},
                .bad => |b| return b,
            }
            var holders_failed: ?[]const u8 = null;
            const h = try health.health(self.io, arena, &self.cfg, &self.policy, &self.approvals, self.approvals_problem, &holders_failed);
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
        switch (try config.load(self.io, arena, self.cfg.config_path, self.env)) {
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
    fn warn(self: *Front, comptime fmt: []const u8, args: anytype) void {
        self.print("warning: " ++ fmt, args);
    }

    fn info(self: *Front, comptime fmt: []const u8, args: anytype) void {
        self.print(fmt, args);
    }

    fn print(self: *Front, comptime fmt: []const u8, args: anytype) void {
        var buffer: [1024]u8 = undefined;
        // Streaming, not positional: with stderr a regular file, each message lands at its end.
        var stderr = std.Io.File.stderr().writerStreaming(self.io, &buffer);
        const w = self.log orelse &stderr.interface;
        w.print("ediabasd: " ++ fmt ++ "\n", args) catch {};
        w.flush() catch {};
    }
};

fn answer(o: describe.Outcome(Value)) Response {
    return switch (o) {
        .ok => |v| .{ .ok = v },
        .failure => |f| .{ .failure = f },
    };
}

fn Checked(comptime T: type) type {
    return union(enum) { ok: T, bad: Response };
}

/// RequestParsing.Bad: `bad_request` naming the parameter.
fn badRequest(arena: Allocator, parameter: []const u8, message: []const u8) Allocator.Error!Response {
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
fn checkFilter(arena: Allocator, filter: ?[]const u8) Allocator.Error!?Response {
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
    front: Front,

    fn init() !*Fixture {
        const f = try testing.allocator.create(Fixture);
        errdefer testing.allocator.destroy(f);
        f.tmp = testing.tmpDir(.{});
        f.arena = std.heap.ArenaAllocator.init(testing.allocator);
        const al = f.arena.allocator();
        f.root = try f.tmp.dir.realPathFileAlloc(testing.io, ".", al);
        try f.tmp.dir.createDirPath(testing.io, "ecu");
        try f.tmp.dir.writeFile(testing.io, .{ .sub_path = "ecu/TESTECU.prg", .data = sample(al) });
        f.config_path = try std.fs.path.join(al, &.{ f.root, "config.json" });
        try f.writeConfig(&.{"X:Y@111111111111"});
        const env: config.Env = .{ .home = f.root, .xdg_state_home = try std.fs.path.join(al, &.{ f.root, "state" }) };
        f.audit_path = try std.fs.path.join(al, &.{ f.root, "state", config.app_dir, "audit.log" });
        const cfg = switch (try config.load(testing.io, al, f.config_path, env)) {
            .ok => |c| c,
            .errors => |e| {
                std.debug.print("config: {s}\n", .{e[0]});
                return error.ConfigError;
            },
        };
        f.front = try Front.init(testing.io, testing.allocator, cfg, env, "zig-stdio");
        f.log = .init(testing.allocator);
        f.front.log = &f.log.writer;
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
        return f.front.handle(f.a(), method, p);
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
    return switch (r) {
        .ok => |v| v,
        .failure => |f| {
            std.debug.print("unexpected failure {s}: {s}\n", .{ f.code, f.message });
            return error.UnexpectedFailure;
        },
    };
}

fn failed(r: Response) !describe.Failure {
    return switch (r) {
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

test "job and jobs: this engine runs no job (D1)" {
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
