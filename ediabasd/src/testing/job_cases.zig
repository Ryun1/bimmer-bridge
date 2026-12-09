//! dev/golden/job-cases.json through the Zig front: every case's requests sent to a fresh
//! `front.Front` given a cable over the case's recordings (one per Live, in order, then no
//! device), as dev/coverage.Tests/JobCasesTests.cs sends them to the .NET front; the answers,
//! the audit lines, the latch file, the variant cache and the count of Lives are held to the
//! case's `expect`. A test root of its own, built with `zig build fixtures`' folder (the fixture
//! SGBDs the reference ran), as testing/fixtures.zig is.
//!
//! Time: the service's clock never runs on its own. A poll waits for the job's outcome to be
//! published (an event, not a deadline), so a job is never timed out by machine load; only the
//! timeout case lets the service's time pass while its job runs, a poll at a time, until the
//! service has broken the job off. The engine's clock is a counter that sleeps no real time.
//! A job that would run for ever fails by the engine's step limit, never by a hang.

const std = @import("std");
const ediabasd = @import("ediabasd");
const options = @import("job_cases_options");
const front_mod = ediabasd.front;
const config = ediabasd.config;
const stdio = ediabasd.stdio;
const cable_mod = ediabasd.service.cable;
const engine_runner = ediabasd.service.engine_runner;
const clock = ediabasd.service.service.clock;
const replay = ediabasd.testing.replay;
const link_cases = ediabasd.testing.link_cases;
const live = ediabasd.link.live;
const Allocator = std.mem.Allocator;
const Value = std.json.Value;
const testing = std.testing;

const golden = @embedFile("job_cases");

/// JobCasesTests.Names: the cases, by name, in file order.
const names = [_][]const u8{
    "results: every type",
    "results: two sets, the status from the second",
    "results: a results filter",
    "results: a name given twice",
    "results: a name given twice in another case",
    "results: _JOBS as a job",
    "jobs: _JOBCOMMENTS of a job written in lower case",
    "args: plain",
    "args: refused by shape",
    "screen: a term in the description",
    "screen: no description",
    "screen: a term in an argument's comment",
    "screen: arguments that are not described",
    "screen: a pin that matches",
    "screen: a pin for another text",
    "screen: a job the file does not hold",
    "screen: an exact name is not screened",
    "screen: a description written in lower case",
    "screen: a job from a used file",
    "screen: a used file's description is not read, not even its term (no description)",
    "screen: shape: a lower-case jobname: line before the job's own block",
    "screen: shape: a lower-case arg: line as the first argument",
    "screen: shape: an ARGCOMMENT after a RESULT line",
    "screen: shape: two blocks whose names differ only in case",
    "screen: shape: a JOBNAME line ending in CR",
    "screen: shape: a JOBNAME line ending in NUL",
    "screen: shape: a JOBNAME line ending in a space",
    "screen: shape: a JOBNAME line with a leading space, then the name's own block",
    "screen: shape: a line past 1,097 bytes",
    "screen: shape: a pinned description whose line ends in CR",
    "screen: shape: a lower-case jobcomment: line is read by neither",
    "screen: shape: a lower-case argcomment: line is read by neither",
    "screen: shape: an info section that ends without a newline",
    "error: the SGBD raises",
    "error: a job the file does not hold, by exact name",
    "error: no such file",
    "results: _ARGUMENTS with no job named",
    "results: _ARGUMENTS of STATUS_ARGS",
    "cable: none",
    "cable: held by another process",
    "cable: the holder check fails",
    "cable: a recording that ends before the send (replay only: IFH-0003)",
    "cable: answered",
    "refused: a frame the gate refuses fails the job and latches",
    "refused: in a batch, the whole request fails and nothing more starts",
    "refused: during ENDE",
    "latched: every job is refused, before its params are read",
    "latched: an unreadable latch file",
    "latched: describe and health still answer",
    "group: no cached variant, resolved at the car and stored",
    "group: a cached variant that the car confirms",
    "group: a cached variant answers describe without the car",
    "group: no cached variant, describe needs the car",
    "group: variant_changed, and the same call again",
    "group: a stale .grp hash is a miss",
    "group: IDENTIFIKATION gives no variant",
    "group: an exact name on a group",
    "group: a cached variant that exists only as a .grp, a screened job",
    "group: a cached variant that exists only as a .grp, describe",
    "group: a cached variant with no file, describe",
    "group: no cached variant, IDENTIFIKATION names a .grp-only variant",
    "batch: three items, one refused by name, one open and one ENDE",
    "batch: 20 items",
    "timeout: STATUS_ENDLOS with timeoutSeconds 1",
};

/// How far a named case may differ (ruling P5-R14 c; anti-goal 3: never a job the reference
/// refused).
const Allowed = enum {
    /// Both refuse every request, with the same code, ECU, job, audit, latch, variants and opens;
    /// only each error's message, and the description and matches it reports, differ
    /// (P5-R14 b: the two screens read the description differently).
    message_only,
    /// D29: the reference answers `_ARGUMENTS` with rows, this engine fails it SYS-0008 before
    /// any SGBD code runs. Each answer here is that failure; the latch, the variants and the
    /// opens are the reference's.
    d29,
    /// D69: the reference answers the request whose ENDE the gate refused as its job ended, and
    /// latches; this engine answers that request frame_refused (errorCode 9005). The first
    /// answer is that failure and the first audit line says so; every later answer and audit
    /// line, the latch, the variants and the opens are the reference's.
    ende_refused,
};

/// The cases whose answer here differs from the reference's, each with its reason and how far
/// it may differ (`Allowed`, which `differenceAllowed` checks).
const differs = [_]struct { name: []const u8, reason: []const u8, allowed: Allowed = .message_only }{
    // P5-R14 b, P5-R41: the Zig screen refuses each flagged job with a message of its own (no
    // approval can let it run); the reference refuses it with another message, as
    // testing/fixtures.zig's refused_with_another_message lists with the same reasons.
    .{ .name = "screen: shape: a lower-case jobname: line before the job's own block", .reason = "P5-R14 b: the reference reads the first block's term (schreib)" },
    .{ .name = "screen: shape: a lower-case arg: line as the first argument", .reason = "P5-R14 b: the reference reads the argument comment of the row the lower-case arg: starts (setz)" },
    .{ .name = "screen: shape: an ARGCOMMENT after a RESULT line", .reason = "P5-R14 b: the reference adds the comment to the last ARG row (setz)" },
    .{ .name = "screen: shape: two blocks whose names differ only in case", .reason = "P5-R14 b: the reference reads the upper-case block's term (schreib)" },
    .{ .name = "screen: shape: a JOBNAME line ending in CR", .reason = "P5-R41: the reference refuses it as having no description; here no approval can let it run, and the message says so" },
    .{ .name = "screen: shape: a JOBNAME line ending in NUL", .reason = "P5-R41: the reference refuses it as having no description; here no approval can let it run, and the message says so" },
    .{ .name = "screen: shape: a JOBNAME line ending in a space", .reason = "P5-R41: the reference refuses it as having no description; here no approval can let it run, and the message says so" },
    .{ .name = "screen: shape: a JOBNAME line with a leading space, then the name's own block", .reason = "P5-R14 b: the reference reads only the second block (schreib)" },
    .{ .name = "screen: shape: a line past 1,097 bytes", .reason = "P5-R14 b: the reference reads the line's rest as a JOBCOMMENT (schreib)" },
    .{ .name = "screen: shape: a pinned description whose line ends in CR", .reason = "P5-R14 b: the reference's text keeps the CR, so its hash is not the pin's" },
    .{ .name = "screen: shape: an info section that ends without a newline", .reason = "P5-R14 b: the reference never reads the last line, so the job has no argument rows" },
    // D29 (ediabasd/README.md): the interpreter does not port EdiabasLib's virtual _ARGUMENTS
    // job, so it answers SYS-0008 as for any job the SGBD lacks; the reference answers rows.
    .{ .name = "results: _ARGUMENTS with no job named", .reason = "D29: _ARGUMENTS is not a virtual job here (SYS-0008)", .allowed = .d29 },
    .{ .name = "results: _ARGUMENTS of STATUS_ARGS", .reason = "D29: _ARGUMENTS is not a virtual job here (SYS-0008)", .allowed = .d29 },
    // D69 (ediabasd/README.md): a frame-gate refusal in ENDE fails the request it ends.
    .{ .name = "refused: during ENDE", .reason = "D69: the request whose ENDE the gate refused is answered frame_refused", .allowed = .ende_refused },
};

/// JobCasesTests.GroupHashToken and LatchTime.
const group_hash_token = "sha256(fix_group.grp)";
const latch_time = "(the latch's time)";
const varies = "(varies)";
/// JobCasesTests.ReplayOnlyCase: the one case whose recording ends before the job's send.
const replay_only_case = "cable: a recording that ends before the send (replay only: IFH-0003)";
/// The one case whose job runs until it is broken off.
const timeout_case = "timeout: STATUS_ENDLOS with timeoutSeconds 1";
/// The engine's step limit in every other case: a job that would run for ever ends by count.
const max_steps = 50_000_000;

const SessionPtr = @typeInfo(@typeInfo(@FieldType(live.Opener, "closeFn")).pointer.child).@"fn".params[1].type.?;

/// The case's cable: a Live per call of `next` (the reference's cable factory), its sessions
/// from the recording of that Live's number, past the list no device; the holder lookup the
/// case gives; health's own description (JobCasesTests.OwnCable).
const CaseCable = struct {
    replays: []replay.Replay,
    /// Lives made (JobCasesTests' `opens`).
    lives: u32 = 0,
    holders: Value,
    holder_checks: u32 = 0,

    fn cable(self: *CaseCable) cable_mod.Cable {
        return .{
            .ctx = self,
            .opener = .{ .ctx = self, .openFn = openFn, .closeFn = closeFn },
            .holdersFn = holdersFn,
            .healthFn = healthFn,
            .nextFn = nextFn,
        };
    }

    fn of(ctx: *anyopaque) *CaseCable {
        return @ptrCast(@alignCast(ctx));
    }

    fn current(self: *CaseCable) ?*replay.Replay {
        if (self.lives == 0 or self.lives > self.replays.len) return null;
        return &self.replays[self.lives - 1];
    }

    fn openFn(ctx: *anyopaque) live.OpenResult {
        const r = of(ctx).current() orelse return .{ .failed = .no_device };
        return r.openSession();
    }

    fn closeFn(ctx: *anyopaque, session: SessionPtr) void {
        if (of(ctx).current()) |r| r.close(session);
    }

    fn nextFn(ctx: *anyopaque) void {
        of(ctx).lives += 1;
    }

    /// EdiabasdHost.CableBusy (:185-207) over the case's holders.
    fn holdersFn(ctx: *anyopaque, arena: Allocator) Allocator.Error!cable_mod.Holders {
        const self = of(ctx);
        self.holder_checks += 1;
        switch (self.holders) {
            .array => |list| {
                if (list.items.len == 0) return .none;
                var text: std.ArrayList(u8) = .empty;
                for (list.items, 0..) |h, i| {
                    if (i > 0) try text.appendSlice(arena, ", ");
                    try text.print(arena, "{s} (pid {d})", .{ h.object.get("name").?.string, h.object.get("pid").?.integer });
                }
                const tail = if (list.items.len == 1) " has the cable open; close it first." else " have the cable open; close them first.";
                try text.appendSlice(arena, tail);
                return .{ .busy = text.items };
            },
            .string => |message| return .{ .busy = try std.fmt.allocPrint(arena, "Could not check which processes have the cable open ({s}); nothing was opened.", .{message}) },
            else => return .none,
        }
    }

    fn healthFn(ctx: *anyopaque, arena: Allocator) Allocator.Error!Value {
        _ = ctx;
        return std.json.parseFromSliceLeaky(Value, arena, "{\"state\":\"replay\",\"port\":\"recordings\",\"latency\":null,\"holders\":[]}", .{}) catch |e| switch (e) {
            error.OutOfMemory => return error.OutOfMemory,
            else => return .null,
        };
    }
};

/// The service's clock: a poll waits for the job's outcome (the runner's event), and time
/// passes only in the timeout case, a poll at a time, until the service has broken the job off.
const ServiceClock = struct {
    runner: ?*engine_runner.EngineRunner = null,
    advance: bool,
    mono_ms: u64 = 0,

    fn clk(self: *ServiceClock) clock.Clock {
        return .{ .ctx = self, .nowFn = now, .sleepFn = sleep, .monotonicMsFn = mono };
    }

    fn of(ctx: *anyopaque) *ServiceClock {
        return @ptrCast(@alignCast(ctx));
    }

    fn now(ctx: *anyopaque) clock.Local {
        return clock.localAt(std.math.cast(i64, of(ctx).mono_ms) orelse std.math.maxInt(i64), 0);
    }

    fn mono(ctx: *anyopaque) u64 {
        return of(ctx).mono_ms;
    }

    fn sleep(ctx: *anyopaque, ms: u64) void {
        const self = of(ctx);
        const r = self.runner orelse {
            self.mono_ms += ms;
            return;
        };
        if (self.advance and !r.abort.load(.acquire)) {
            self.mono_ms += ms;
            return;
        }
        while (!r.published.load(.acquire)) r.done.waitUncancelable(testing.io);
    }
};

/// The engine's clock: a counter, safe from the worker; its sleeps take no real time.
const EngineClock = struct {
    mono_ms: std.atomic.Value(u64) = .init(0),

    fn clk(self: *EngineClock) clock.Clock {
        return .{ .ctx = self, .nowFn = now, .sleepFn = sleep, .monotonicMsFn = mono };
    }

    fn of(ctx: *anyopaque) *EngineClock {
        return @ptrCast(@alignCast(ctx));
    }

    fn now(ctx: *anyopaque) clock.Local {
        return clock.localAt(std.math.cast(i64, of(ctx).mono_ms.load(.acquire)) orelse std.math.maxInt(i64), 0);
    }

    fn mono(ctx: *anyopaque) u64 {
        return of(ctx).mono_ms.load(.acquire);
    }

    fn sleep(ctx: *anyopaque, ms: u64) void {
        _ = of(ctx).mono_ms.fetchAdd(ms, .acq_rel);
    }
};

const Case = struct { name: []const u8, given: Value, expect: Value };

fn parseCases(a: Allocator) ![]const Case {
    const root = try std.json.parseFromSliceLeaky(Value, a, golden, .{});
    const list = root.object.get("cases") orelse return error.NoCases;
    var cases: std.ArrayList(Case) = .empty;
    for (list.array.items) |c| {
        try cases.append(a, .{
            .name = (c.object.get("name") orelse return error.NoName).string,
            .given = c.object.get("given") orelse return error.NoGiven,
            .expect = c.object.get("expect") orelse return error.NoExpect,
        });
    }
    return cases.items;
}

/// What one case gave, as `expect` is written, and the state folder's entries after it.
const Outcome = struct {
    expect: Value,
    state_files: []const []const u8,
    /// Each state file's mode is 0600.
    modes_private: bool,
    replay_errors: []const u8,
    stuck: bool,
};

fn render(a: Allocator, v: Value) ![]const u8 {
    return std.json.Stringify.valueAlloc(a, v, .{ .whitespace = .indent_2 });
}

/// Removes every durationMs (JobCasesTests.WithoutDurations).
fn withoutDurations(v: *Value) void {
    switch (v.*) {
        .object => |*o| {
            _ = o.orderedRemove("durationMs");
            for (o.values()) |*x| withoutDurations(x);
        },
        .array => |*l| for (l.items) |*x| withoutDurations(x),
        else => {},
    }
}

/// JobCasesTests.Redact; and the engine's name, which is each engine's own (docs/api.md:
/// "ediabasd-zig" here), written as the reference's.
fn redact(h: *std.json.ObjectMap) void {
    // C2's temporary exception (removed by C3, which regenerates job-cases.json with the .NET
    // engine's health): `sentLog` (S5) is left out of the comparison.
    if (h.get("sentLog")) |v| if (v == .integer and v.integer == 1) {
        _ = h.orderedRemove("sentLog");
    };
    if (h.getPtr("engine")) |e| if (e.* == .string and std.mem.eql(u8, e.string, "ediabasd-zig")) {
        e.* = .{ .string = "ediabasd-net" };
    };
    for ([_][]const u8{ "version", "kline", "ecuPath", "policySha256", "latchPath", "stateDir" }) |key| {
        if (h.getPtr(key)) |p| {
            if (p.* != .null) p.* = .{ .string = varies };
        }
    }
    if (h.getPtr("gate")) |g| if (g.* == .object) if (g.object.getPtr("list")) |l| {
        if (l.* != .null) l.* = .{ .string = varies };
    };
    if (h.getPtr("latch")) |l| if (l.* == .object) {
        _ = l.object.orderedRemove("at");
    };
}

fn sha256Hex(a: Allocator, data: []const u8) ![]const u8 {
    var digest: [32]u8 = undefined;
    std.crypto.hash.sha2.Sha256.hash(data, &digest, .{});
    return a.dupe(u8, &std.fmt.bytesToHex(digest, .lower));
}

/// The given state files are written as the engine writes its own: 0600, so the folder check
/// below sees the engine's modes, not the test's.
const private: std.Io.File.CreateFlags = .{ .permissions = .fromMode(0o600) };

fn runCase(a: Allocator, c: Case) !Outcome {
    const io = testing.io;
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const root = try tmp.dir.realPathFileAlloc(io, ".", a);
    const given = c.given.object;
    const ecu = options.fixtures_ecu;
    const group_hash = try sha256Hex(a, try std.Io.Dir.cwd().readFileAlloc(io, try std.fs.path.join(a, &.{ ecu, "fix_group.grp" }), a, .unlimited));

    // The config: the case's keys, the fixture folder, a state folder of the case's own.
    const cfg_given = given.get("config").?.object;
    var cfg_obj: std.json.ObjectMap = .empty;
    try cfg_obj.put(a, "ecuPath", .{ .string = ecu });
    var it = cfg_given.iterator();
    while (it.next()) |kv| try cfg_obj.put(a, kv.key_ptr.*, kv.value_ptr.*);
    const config_path = try std.fs.path.join(a, &.{ root, "config.json" });
    try std.Io.Dir.cwd().writeFile(io, .{ .sub_path = config_path, .data = try std.json.Stringify.valueAlloc(a, Value{ .object = cfg_obj }, .{}) });
    const env: config.Env = .{ .home = root, .xdg_state_home = try std.fs.path.join(a, &.{ root, "state" }) };
    const cfg = switch (try config.load(io, a, config_path, env)) {
        .ok => |x| x,
        .errors => |e| {
            std.debug.print("{s}: config: {s}\n", .{ c.name, e[0] });
            return error.ConfigError;
        },
    };
    try std.Io.Dir.cwd().createDirPath(io, cfg.state_dir);
    const latch_path = try cfg.latchPath(a);
    const variants_path = try cfg.variantsPath(a);
    const audit_path = try cfg.auditPath(a);

    if (given.get("variants")) |v| if (v == .object) {
        const text = try std.json.Stringify.valueAlloc(a, v, .{});
        try std.Io.Dir.cwd().writeFile(io, .{ .sub_path = variants_path, .data = try std.mem.replaceOwned(u8, a, text, group_hash_token, group_hash), .flags = private });
    };
    const given_latch = given.get("latch") orelse .null;
    switch (given_latch) {
        .string => try std.Io.Dir.cwd().writeFile(io, .{ .sub_path = latch_path, .data = "not a latch", .flags = private }),
        .object => try std.Io.Dir.cwd().writeFile(io, .{ .sub_path = latch_path, .data = try std.json.Stringify.valueAlloc(a, given_latch, .{}), .flags = private }),
        else => {},
    }

    // The recordings, one file per Live.
    const recordings = given.get("recordings").?.array.items;
    const replays = try a.alloc(replay.Replay, recordings.len);
    for (recordings, replays, 0..) |rec, *r, i| {
        const name = try std.fmt.allocPrint(a, "{d:0>2}.jsonl", .{i});
        const path = try link_cases.writeRecording(a, io, tmp.dir, name, rec.array.items);
        r.* = .init(testing.allocator, io, path, .{ .strict = false });
    }
    var cab: CaseCable = .{ .replays = replays, .holders = given.get("holders") orelse .null };
    var service_clock: ServiceClock = .{ .advance = std.mem.eql(u8, c.name, timeout_case) };
    var engine_clock: EngineClock = .{};

    var log: std.Io.Writer.Allocating = .init(testing.allocator);
    defer log.deinit();
    var front = try front_mod.Front.init(io, testing.allocator, cfg, env, "zig-stdio", .{
        .cable = cab.cable(),
        .clock = service_clock.clk(),
        .engine_clock = engine_clock.clk(),
    });
    front.logTo(&log.writer);
    const engine = &front.jobs.engine.?;
    service_clock.runner = engine;
    if (!service_clock.advance) engine.max_steps = max_steps;

    var responses = std.json.Array.init(a);
    for (given.get("requests").?.array.items) |req| {
        const method = req.object.get("method").?.string;
        const params = req.object.get("params");
        const raw: ?[]const u8 = if (params) |p| try std.json.Stringify.valueAlloc(a, p, .{}) else null;
        const r = try front.handle(a, method, params, raw);
        var answer: std.json.ObjectMap = .empty;
        switch (r.body) {
            .ok => |v| {
                try answer.put(a, "ok", .{ .bool = true });
                try answer.put(a, "result", v);
            },
            .failure => |f| {
                try answer.put(a, "ok", .{ .bool = false });
                try answer.put(a, "error", try stdio.errorValue(a, f));
            },
        }
        // C2's temporary exception (removed by C3, which regenerates job-cases.json with the
        // .NET engine's `sent`): the answer as stdio writes it, `sent` included, is compared
        // with the reference's on everything but `sent`. Every job and jobs answer has one.
        if (std.mem.eql(u8, method, "job") or std.mem.eql(u8, method, "jobs")) {
            if (r.sent == null) return error.NoSentRecord;
        } else if (r.sent != null) return error.SentOnAnotherMethod;
        var value: Value = .{ .object = answer };
        // Through text and back: the answer as a client reads it.
        value = try std.json.parseFromSliceLeaky(Value, a, try std.json.Stringify.valueAlloc(a, value, .{}), .{});
        withoutDurations(&value);
        if (std.mem.eql(u8, method, "health") and r.body == .ok) redact(&value.object.getPtr("result").?.object);
        try responses.append(value);
        if (front.stuck()) break;
    }
    const stuck = front.stuck();
    front.deinit();

    var mismatches: std.ArrayList(u8) = .empty;
    if (!stuck) {
        for (replays) |*r| {
            if (r.mismatch()) |m| try mismatches.print(a, "ediabasd: recording: {s}\n", .{m});
            r.deinit();
        }
    }

    var audit = std.json.Array.init(a);
    if (std.Io.Dir.cwd().readFileAlloc(io, audit_path, a, .unlimited)) |text| {
        var lines = std.mem.splitScalar(u8, std.mem.trimEnd(u8, text, "\n"), '\n');
        while (lines.next()) |line| {
            if (line.len == 0) continue;
            var fields: [12][]const u8 = undefined;
            var n: usize = 0;
            var f = std.mem.splitScalar(u8, line, '\t');
            while (f.next()) |x| : (n += 1) {
                if (n < fields.len) fields[n] = x;
            }
            if (n < 10) return error.ShortAuditLine;
            try audit.append(.{ .string = try std.mem.join(a, " ", &.{ fields[2], fields[4], fields[5], fields[7], fields[8], fields[9] }) });
        }
    } else |_| {}

    var latch_after: Value = .null;
    var written_time: ?[]const u8 = null;
    if (std.Io.Dir.cwd().readFileAlloc(io, latch_path, a, .unlimited)) |text| {
        if (std.json.parseFromSliceLeaky(Value, a, text, .{})) |v| {
            var l = v;
            if (l == .object) {
                if (l.object.get("at")) |at| if (at == .string) {
                    written_time = at.string;
                };
                _ = l.object.orderedRemove("at");
            }
            latch_after = l;
        } else |_| latch_after = .{ .string = "unreadable" };
    } else |_| {}

    var response_value: Value = .{ .array = responses };
    const given_time: ?[]const u8 = if (given_latch == .object) (if (given_latch.object.get("at")) |at| at.string else null) else null;
    if (written_time) |t| if (t.len > 0 and !(given_time != null and std.mem.eql(u8, t, given_time.?))) {
        const text = try std.json.Stringify.valueAlloc(a, response_value, .{});
        response_value = try std.json.parseFromSliceLeaky(Value, a, try std.mem.replaceOwned(u8, a, text, t, latch_time), .{});
    };

    const variants_after: Value = if (std.Io.Dir.cwd().readFileAlloc(io, variants_path, a, .unlimited)) |text|
        try std.json.parseFromSliceLeaky(Value, a, try std.mem.replaceOwned(u8, a, text, group_hash, group_hash_token), .{})
    else |_|
        .null;

    var expect: std.json.ObjectMap = .empty;
    try expect.put(a, "responses", response_value);
    try expect.put(a, "audit", .{ .array = audit });
    try expect.put(a, "latch", latch_after);
    try expect.put(a, "variants", variants_after);
    try expect.put(a, "opens", .{ .integer = cab.lives });

    // The state folder's entries and their modes.
    var entries: std.ArrayList([]const u8) = .empty;
    var all_private = true;
    var dir = try std.Io.Dir.cwd().openDir(io, cfg.state_dir, .{ .iterate = true });
    defer dir.close(io);
    var walk = dir.iterate();
    while (try walk.next(io)) |e| {
        try entries.append(a, try a.dupe(u8, e.name));
        const st = try dir.statFile(io, e.name, .{});
        if (st.permissions.toMode() & 0o777 != 0o600) all_private = false;
    }
    return .{ .expect = .{ .object = expect }, .state_files = entries.items, .modes_private = all_private, .replay_errors = mismatches.items, .stuck = stuck };
}

fn named(name: []const u8) ?[]const u8 {
    for (differs) |d| if (std.mem.eql(u8, d.name, name)) return d.reason;
    return null;
}

fn allowedFor(name: []const u8) ?Allowed {
    for (differs) |d| if (std.mem.eql(u8, d.name, name)) return d.allowed;
    return null;
}

/// `expect` with each response's `error.message` removed, and of its details the description
/// the screen read and what in it matched: the reading P5-R14 b names, which the message says;
/// and `screenDiffers` when it is true, the mark of a job sgbd.zig flags, which the reference
/// never sends (P5-R44 widens P5-R36 b by it). Any other value of it stays and is compared.
/// The code, the ECU, the job, the audit line, the latch, the variants and the opens stay.
fn withoutMessages(a: Allocator, expect: Value) !Value {
    const copy = try std.json.parseFromSliceLeaky(Value, a, try std.json.Stringify.valueAlloc(a, expect, .{}), .{});
    const responses = copy.object.get("responses") orelse return error.NoResponses;
    if (responses != .array) return error.NoResponses;
    for (responses.array.items) |*r| {
        if (r.* != .object) continue;
        if (r.object.getPtr("error")) |e| if (e.* == .object) {
            _ = e.object.orderedRemove("message");
            if (e.object.getPtr("details")) |d| if (d.* == .object) {
                _ = d.object.orderedRemove("description");
                _ = d.object.orderedRemove("matched");
                if (d.object.get("screenDiffers")) |f| if (f == .bool and f.bool) {
                    _ = d.object.orderedRemove("screenDiffers");
                };
            };
        };
    }
    return copy;
}

/// Whether every response of `expect` is a refusal (`ok: false`).
fn allRefused(expect: Value) bool {
    const responses = expect.object.get("responses") orelse return false;
    if (responses != .array or responses.array.items.len == 0) return false;
    for (responses.array.items) |r| {
        if (r != .object) return false;
        const ok = r.object.get("ok") orelse return false;
        if (ok != .bool or ok.bool) return false;
    }
    return true;
}

/// Whether `got` differs from `want` no further than `allowed` lets it; the reason if not.
fn differenceAllowed(a: Allocator, allowed: Allowed, want: Value, got: Value) !?[]const u8 {
    for ([_][]const u8{ "latch", "variants", "opens" }) |key| {
        const w = try render(a, want.object.get(key) orelse .null);
        const g = try render(a, got.object.get(key) orelse .null);
        if (!std.mem.eql(u8, w, g)) return try std.fmt.allocPrint(a, "its {s} differs", .{key});
    }
    if (!allRefused(got)) return "this engine answers ok where only a refusal is allowed";
    switch (allowed) {
        .message_only => {
            if (!allRefused(want)) return "the reference does not refuse it";
            const w = try render(a, try withoutMessages(a, want));
            const g = try render(a, try withoutMessages(a, got));
            if (!std.mem.eql(u8, w, g)) return "it differs in more than the messages";
        },
        .d29 => {
            for (got.object.get("responses").?.array.items) |r| {
                const text = try std.json.Stringify.valueAlloc(a, r, .{});
                if (std.mem.indexOf(u8, text, "SYS-0008") == null) return "an answer is not D29's SYS-0008";
            }
        },
        .ende_refused => {
            const w = want.object.get("responses").?.array.items;
            const g = got.object.get("responses").?.array.items;
            if (w.len != g.len or g.len == 0) return "its answers differ in number";
            const first = try std.json.Stringify.valueAlloc(a, g[0], .{});
            if (std.mem.indexOf(u8, first, "\"code\":\"frame_refused\"") == null or std.mem.indexOf(u8, first, "\"errorCode\":9005") == null) return "its first answer is not D69's frame_refused";
            for (w[1..], g[1..]) |x, y| if (!std.mem.eql(u8, try render(a, x), try render(a, y))) return "an answer after the first differs";
            const wa = want.object.get("audit").?.array.items;
            const ga = got.object.get("audit").?.array.items;
            if (wa.len != ga.len or ga.len == 0 or std.mem.indexOf(u8, ga[0].string, " 403 frame_refused ") == null) return "its audit differs";
            for (wa[1..], ga[1..]) |x, y| if (!std.mem.eql(u8, x.string, y.string)) return "its audit differs";
        },
    }
    return null;
}

/// Each case's own answer and the reference's, rendered alike; the names of those that differ.
fn differing(a: Allocator, report: bool) ![]const []const u8 {
    var out: std.ArrayList([]const u8) = .empty;
    for (try parseCases(a)) |c| {
        const got = try runCase(a, c);
        if (got.stuck) return error.CaseWentStuck;
        const want_text = try render(a, c.expect);
        const got_text = try render(a, got.expect);
        if (!std.mem.eql(u8, want_text, got_text)) {
            try out.append(a, c.name);
            // A named case is held to what its name allows.
            if (allowedFor(c.name)) |allowed| if (try differenceAllowed(a, allowed, c.expect, got.expect)) |why| {
                if (report) std.debug.print("case \"{s}\" is named, but {s}:\n--- reference\n{s}\n--- zig\n{s}\n", .{ c.name, why, try std.json.Stringify.valueAlloc(a, c.expect, .{}), try std.json.Stringify.valueAlloc(a, got.expect, .{}) });
                return error.NamedCaseDiffersTooFar;
            };
            if (report and named(c.name) == null) std.debug.print("case \"{s}\" differs:\n--- reference\n{s}\n--- zig\n{s}\n", .{ c.name, try std.json.Stringify.valueAlloc(a, c.expect, .{}), try std.json.Stringify.valueAlloc(a, got.expect, .{}) });
        }
    }
    return out.items;
}

test "job-cases.json reads: the cases JobCasesTests names" {
    var arena: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena.deinit();
    const cases = try parseCases(arena.allocator());
    try testing.expectEqual(names.len, cases.len);
    for (names, cases) |n, c| {
        try testing.expectEqualStrings(n, c.name);
        for ([_][]const u8{ "config", "variants", "latch", "holders", "recordings", "requests" }) |key| try testing.expect(c.given.object.get(key) != null);
        for ([_][]const u8{ "responses", "audit", "latch", "variants", "opens" }) |key| try testing.expect(c.expect.object.get(key) != null);
    }
}

test "every case of job-cases.json through the front: the responses, the audit lines, the latch, the variants and the opens" {
    var arena: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var bad: usize = 0;
    for (try differing(a, true)) |name| {
        if (named(name) == null) bad += 1;
    }
    try testing.expectEqual(0, bad);
    // JobCasesTests.Only_the_replay_only_case_mismatches_its_recording.
    for (try parseCases(a)) |c| {
        const got = try runCase(a, c);
        if (std.mem.eql(u8, c.name, replay_only_case)) {
            try testing.expect(std.mem.indexOf(u8, got.replay_errors, "ediabasd: recording: ") != null);
        } else {
            if (got.replay_errors.len != 0) std.debug.print("{s}: {s}\n", .{ c.name, got.replay_errors });
            try testing.expectEqual(0, got.replay_errors.len);
        }
    }
}

test "a named case may differ only as its name allows: a job run, an open or a code is never named away" {
    // The comparer itself (fix round 1, B2), on a P5-R14 b case and a D29 case of the file,
    // each answered as the reference does with only the message changed, then as a run job,
    // then with an open, then with another code; then on the D69 case.
    var arena: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const cases = try parseCases(a);
    const shape = for (cases) |c| {
        if (std.mem.eql(u8, c.name, differs[0].name)) break c;
    } else return error.NoSuchCase;
    const reworded = try std.json.parseFromSliceLeaky(Value, a, try std.mem.replaceOwned(u8, a, try std.json.Stringify.valueAlloc(a, shape.expect, .{}), "\"message\":\"", "\"message\":\"reworded: "), .{});
    try testing.expectEqual(null, try differenceAllowed(a, .message_only, shape.expect, reworded));
    // Answered ok: a job the reference refused.
    const ran = try std.json.parseFromSliceLeaky(Value, a, try std.json.Stringify.valueAlloc(a, reworded, .{}), .{});
    try ran.object.get("responses").?.array.items[0].object.put(a, "ok", .{ .bool = true });
    try testing.expectEqualStrings("this engine answers ok where only a refusal is allowed", (try differenceAllowed(a, .message_only, shape.expect, ran)).?);
    // An open the reference did not make.
    var opened = try std.json.parseFromSliceLeaky(Value, a, try std.json.Stringify.valueAlloc(a, reworded, .{}), .{});
    try opened.object.put(a, "opens", .{ .integer = 1 });
    try testing.expectEqualStrings("its opens differs", (try differenceAllowed(a, .message_only, shape.expect, opened)).?);
    // Another code.
    const recoded = try std.json.parseFromSliceLeaky(Value, a, try std.mem.replaceOwned(u8, a, try std.json.Stringify.valueAlloc(a, reworded, .{}), "\"code\":\"", "\"code\":\"other_"), .{});
    try testing.expectEqualStrings("it differs in more than the messages", (try differenceAllowed(a, .message_only, shape.expect, recoded)).?);
    // D29: this engine's own answer passes; an ok answer or an open does not.
    const d29 = for (cases) |c| {
        if (std.mem.eql(u8, c.name, "results: _ARGUMENTS of STATUS_ARGS")) break c;
    } else return error.NoSuchCase;
    const own = try runCase(a, d29);
    try testing.expectEqual(null, try differenceAllowed(a, .d29, d29.expect, own.expect));
    try testing.expectEqualStrings("this engine answers ok where only a refusal is allowed", (try differenceAllowed(a, .d29, d29.expect, d29.expect)).?);
    var d29_opened = try std.json.parseFromSliceLeaky(Value, a, try std.json.Stringify.valueAlloc(a, own.expect, .{}), .{});
    try d29_opened.object.put(a, "opens", .{ .integer = 1 });
    try testing.expectEqualStrings("its opens differs", (try differenceAllowed(a, .d29, d29.expect, d29_opened)).?);
    // D69: this engine's own answer passes; the reference's ok, or another first code, does not.
    const ende = for (cases) |c| {
        if (std.mem.eql(u8, c.name, "refused: during ENDE")) break c;
    } else return error.NoSuchCase;
    const ende_own = try runCase(a, ende);
    try testing.expectEqual(null, try differenceAllowed(a, .ende_refused, ende.expect, ende_own.expect));
    try testing.expectEqualStrings("this engine answers ok where only a refusal is allowed", (try differenceAllowed(a, .ende_refused, ende.expect, ende.expect)).?);
    const ende_recoded = try std.json.parseFromSliceLeaky(Value, a, try std.mem.replaceOwned(u8, a, try std.json.Stringify.valueAlloc(a, ende_own.expect, .{}), "\"errorCode\":9005", "\"errorCode\":9006"), .{});
    try testing.expectEqualStrings("its first answer is not D69's frame_refused", (try differenceAllowed(a, .ende_refused, ende.expect, ende_recoded)).?);
}

test "the cases that differ from the reference are exactly the named ones" {
    var arena: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const got = try differing(a, false);
    try testing.expectEqual(differs.len, got.len);
    for (differs, got) |d, g| {
        try testing.expectEqualStrings(d.name, g);
        try testing.expect(d.reason.len > 0);
    }
}

test "after every case the state folder holds only audit.log, latch.json and variants.json, each 0600" {
    var arena: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    for (try parseCases(a)) |c| {
        const got = try runCase(a, c);
        for (got.state_files) |f| {
            const allowed = std.mem.eql(u8, f, "audit.log") or std.mem.eql(u8, f, "latch.json") or std.mem.eql(u8, f, "variants.json");
            if (!allowed) std.debug.print("{s}: {s} in the state folder\n", .{ c.name, f });
            try testing.expect(allowed);
        }
        if (!got.modes_private) std.debug.print("{s}: a state file is not 0600\n", .{c.name});
        try testing.expect(got.modes_private);
    }
}

// ---- the stuck exit on a cable that refused a frame (task 10, fix round 1, B3) ----

const best_asm = ediabasd.testing.best_asm;
const SgbdBuilder = ediabasd.testing.sgbd_builder.SgbdBuilder;
const latch_mod = ediabasd.latch;

/// The stuck job's wait.
const hold_ms = 60_000;

/// The engine's clock: the first slice of a job's wait (the engine runner sleeps a wait in
/// slices of `sleep_slice_ms`; the link's own sleeps are shorter) blocks for ever (the job does
/// not stop after its break), and says so first; other sleeps take no real time.
const HoldingClock = struct {
    mono_ms: std.atomic.Value(u64) = .init(0),
    holding: std.atomic.Value(bool) = .init(false),
    never: std.Io.Event = .unset,

    fn clk(self: *HoldingClock) clock.Clock {
        return .{ .ctx = self, .nowFn = now, .sleepFn = sleep, .monotonicMsFn = mono };
    }

    fn of(ctx: *anyopaque) *HoldingClock {
        return @ptrCast(@alignCast(ctx));
    }

    fn now(ctx: *anyopaque) clock.Local {
        return clock.localAt(std.math.cast(i64, of(ctx).mono_ms.load(.acquire)) orelse std.math.maxInt(i64), 0);
    }

    fn mono(ctx: *anyopaque) u64 {
        return of(ctx).mono_ms.load(.acquire);
    }

    fn sleep(ctx: *anyopaque, ms: u64) void {
        const self = of(ctx);
        if (ms == engine_runner.sleep_slice_ms) {
            self.holding.store(true, .release);
            self.never.waitUncancelable(testing.io);
        }
        _ = self.mono_ms.fetchAdd(ms, .acq_rel);
    }
};

/// The service's clock: its first poll waits until the job holds (its refused send is behind
/// it, and the refusal wrote the latch), then removes the latch file, as if that write had
/// failed, so only the stuck exit's backstop can write it again; then time passes a poll at a
/// time, through the timeout and the grace.
const BackstopClock = struct {
    engine: *HoldingClock,
    runner: ?*engine_runner.EngineRunner = null,
    latch_path: []const u8,
    removed: ?bool = null,
    mono_ms: u64 = 0,

    fn clk(self: *BackstopClock) clock.Clock {
        return .{ .ctx = self, .nowFn = now, .sleepFn = sleep, .monotonicMsFn = mono };
    }

    fn of(ctx: *anyopaque) *BackstopClock {
        return @ptrCast(@alignCast(ctx));
    }

    fn now(ctx: *anyopaque) clock.Local {
        return clock.localAt(std.math.cast(i64, of(ctx).mono_ms) orelse std.math.maxInt(i64), 0);
    }

    fn mono(ctx: *anyopaque) u64 {
        return of(ctx).mono_ms;
    }

    fn sleep(ctx: *anyopaque, ms: u64) void {
        const self = of(ctx);
        if (self.removed == null) {
            // Until the job holds, or (a failure of this test) its outcome is published.
            const r = self.runner orelse @panic("no runner");
            while (!self.engine.holding.load(.acquire) and !r.published.load(.acquire)) std.Thread.yield() catch {};
            self.removed = if (std.Io.Dir.cwd().deleteFile(testing.io, self.latch_path)) |_| true else |_| false;
        }
        self.mono_ms += ms;
    }
};

fn longBlock(a: Allocator, values: []const u32) best_asm.Arg {
    const bytes = a.alloc(u8, values.len * 4) catch @panic("out of memory");
    for (values, 0..) |v, i| std.mem.writeInt(u32, bytes[i * 4 ..][0..4], v, .little);
    return .{ .imm_str = bytes };
}

/// fix_stuck.prg: STATUS_HAENGT sets BMW-FAST, traps every error, sends a frame the gate
/// refuses, then waits `hold_ms` (for ever, on HoldingClock).
fn fixStuck(a: Allocator) []const u8 {
    const reg = best_asm.reg;
    var init: best_asm.Asm = .init(a);
    _ = init.op("ergi", .{ .imm_str = "DONE\x00" }, .{ .imm16 = 1 }).op("eoj", .none, .none).op("eoj", .none, .none);
    var nothing: best_asm.Asm = .init(a);
    _ = nothing.op("eoj", .none, .none).op("eoj", .none, .none);
    var job: best_asm.Asm = .init(a);
    _ = job.op("xconnect", .none, .none)
        .op("xsetpar", longBlock(a, &.{ 0x010F, 115200, 1200, 20, 10, 2, 5000 }), .none)
        .op("settmr", .{ .imm32 = @bitCast(@as(i32, -1)) }, .none)
        .op("xsend", .{ .reg_s = reg.S2 }, .{ .imm_str = "\x83\x12\xF1\x14\xFF\xFF" })
        .op("waitex", .{ .imm32 = hold_ms }, .none)
        .op("eoj", .none, .none)
        .op("eoj", .none, .none);
    var b: SgbdBuilder = .init(a);
    return b.info("ECU:FIX_STUCK\n")
        .job("INITIALISIERUNG", "JOBCOMMENT:Sets DONE\n", init.bytes())
        .job("ENDE", "JOBCOMMENT:Does nothing\n", nothing.bytes())
        .job("STATUS_HAENGT", "JOBCOMMENT:Status lesen\n", job.bytes())
        .build();
}

test "stdio: a stuck job whose cable refused a write frame leaves the latch set when run returns 3, and a fresh front answers frame_refused" {
    // The front, its engine runner and the job's worker are left as they are: the worker never
    // returns (P5-F4, ruling P5-R28 c), so their memory is an arena never freed.
    const io = testing.io;
    var leaked: std.heap.ArenaAllocator = .init(std.heap.page_allocator);
    const a = leaked.allocator();
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const root = try tmp.dir.realPathFileAlloc(io, ".", a);
    try tmp.dir.createDirPath(io, "ecu");
    try tmp.dir.writeFile(io, .{ .sub_path = "ecu/fix_stuck.prg", .data = fixStuck(a) });
    const config_path = try std.fs.path.join(a, &.{ root, "config.json" });
    try tmp.dir.writeFile(io, .{ .sub_path = "config.json", .data = try std.fmt.allocPrint(a, "{{\"ecuPath\": \"{s}/ecu\", \"port\": \"/dev/does-not-exist-ediabasd\", \"reviewedJobs\": [], \"jobTimeoutSeconds\": 30, \"maxJobTimeoutSeconds\": 60}}", .{root}) });
    const env: config.Env = .{ .home = root, .xdg_state_home = try std.fs.path.join(a, &.{ root, "state" }) };
    const cfg = switch (try config.load(io, a, config_path, env)) {
        .ok => |x| x,
        .errors => return error.ConfigError,
    };
    try std.Io.Dir.cwd().createDirPath(io, cfg.state_dir);
    const latch_path = try cfg.latchPath(a);

    const open_only = try std.json.parseFromSliceLeaky(Value, a, "[{\"op\": \"open\", \"v\": 2}]", .{});
    const replays = try a.alloc(replay.Replay, 1);
    replays[0] = .init(a, io, try link_cases.writeRecording(a, io, tmp.dir, "00.jsonl", open_only.array.items), .{ .strict = false });
    var cab: CaseCable = .{ .replays = replays, .holders = .null };
    const engine_clock = try a.create(HoldingClock);
    engine_clock.* = .{};
    const service_clock = try a.create(BackstopClock);
    service_clock.* = .{ .engine = engine_clock, .latch_path = latch_path };
    var log: std.Io.Writer.Allocating = .init(a);
    const front = try a.create(front_mod.Front);
    front.* = try front_mod.Front.init(io, a, cfg, env, "zig-stdio", .{ .cable = cab.cable(), .clock = service_clock.clk(), .engine_clock = engine_clock.clk() });
    front.logTo(&log.writer);
    service_clock.runner = &front.jobs.engine.?;

    var in: std.Io.Reader = .fixed("{\"id\": 1, \"method\": \"job\", \"params\": {\"ecu\": \"FIX_STUCK\", \"job\": \"STATUS_HAENGT\", \"timeoutSeconds\": 1}}\n");
    var out: std.Io.Writer.Allocating = .init(a);
    const code = try stdio.run(a, front, &in, &out.writer);
    if (code != stdio.exit_stuck) std.debug.print("answer: {s}\nlog: {s}\n", .{ out.written(), log.written() });
    try testing.expectEqual(stdio.exit_stuck, code);
    // The refusal wrote the latch while the job ran; the test removed it; the backstop wrote it
    // again before run returned.
    try testing.expectEqual(@as(?bool, true), service_clock.removed);
    try testing.expectEqual(@as(?u32, 1), front.latch_backstops);
    const held = (try latch_mod.read(io, a, latch_path)) orelse return error.NotLatched;
    try testing.expectEqualStrings("FIX_STUCK", held.ecu.?);
    try testing.expectEqualStrings("STATUS_HAENGT", held.job.?);
    try testing.expect(std.mem.indexOf(u8, log.written(), "ediabasd: warning: a job did not stop after Break; exiting so a fresh ediabasd is started\n") != null);
    try testing.expectEqual(1, std.mem.count(u8, out.written(), "\n"));
    try testing.expect(front.stuck());
    front.deinit();

    // A fresh ediabasd on the same state folder refuses the next job at the latch.
    var fresh_cab: CaseCable = .{ .replays = &.{}, .holders = .null };
    var fresh_clock: EngineClock = .{};
    var fresh_log: std.Io.Writer.Allocating = .init(testing.allocator);
    defer fresh_log.deinit();
    var fresh = try front_mod.Front.init(io, testing.allocator, cfg, env, "zig-stdio", .{ .cable = fresh_cab.cable(), .engine_clock = fresh_clock.clk() });
    defer fresh.deinit();
    fresh.logTo(&fresh_log.writer);
    var ra: std.heap.ArenaAllocator = .init(testing.allocator);
    defer ra.deinit();
    const r = try fresh.handle(ra.allocator(), "job", null, "{\"ecu\": \"FIX_STUCK\", \"job\": \"STATUS_HAENGT\"}");
    try testing.expectEqualStrings("frame_refused", r.body.failure.code);
    try testing.expectEqual(0, fresh_cab.lives);
}

// ---- what a request sent, through stdio (S5, README D73) ----------------------------------

/// The 'cable: answered' case's job sent through `stdio.run`, on a cable over `recording` (in
/// place of the case's own when given): the answer line, parsed.
fn stdioAnswered(a: Allocator, recording_override: ?[]const Value) !struct { line: Value, recording: []const Value } {
    const io = testing.io;
    const c = for (try parseCases(a)) |x| {
        if (std.mem.eql(u8, x.name, "cable: answered")) break x;
    } else return error.NoSuchCase;
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const root = try tmp.dir.realPathFileAlloc(io, ".", a);
    var cfg_obj: std.json.ObjectMap = .empty;
    try cfg_obj.put(a, "ecuPath", .{ .string = options.fixtures_ecu });
    var it = c.given.object.get("config").?.object.iterator();
    while (it.next()) |kv| try cfg_obj.put(a, kv.key_ptr.*, kv.value_ptr.*);
    const config_path = try std.fs.path.join(a, &.{ root, "config.json" });
    try std.Io.Dir.cwd().writeFile(io, .{ .sub_path = config_path, .data = try std.json.Stringify.valueAlloc(a, Value{ .object = cfg_obj }, .{}) });
    const env: config.Env = .{ .home = root, .xdg_state_home = try std.fs.path.join(a, &.{ root, "state" }) };
    const cfg = switch (try config.load(io, a, config_path, env)) {
        .ok => |x| x,
        .errors => return error.ConfigError,
    };
    try std.Io.Dir.cwd().createDirPath(io, cfg.state_dir);
    const recording = recording_override orelse c.given.object.get("recordings").?.array.items[0].array.items;
    const replays = try a.alloc(replay.Replay, 1);
    replays[0] = .init(testing.allocator, io, try link_cases.writeRecording(a, io, tmp.dir, "00.jsonl", recording), .{ .strict = false });
    defer replays[0].deinit();
    var cab: CaseCable = .{ .replays = replays, .holders = .null };
    var engine_clock: EngineClock = .{};
    var log: std.Io.Writer.Allocating = .init(testing.allocator);
    defer log.deinit();
    var front = try front_mod.Front.init(io, testing.allocator, cfg, env, "zig-stdio", .{ .cable = cab.cable(), .engine_clock = engine_clock.clk() });
    defer front.deinit();
    front.logTo(&log.writer);
    front.jobs.engine.?.max_steps = max_steps;

    var in: std.Io.Reader = .fixed("{\"id\": 1, \"method\": \"job\", \"params\": {\"ecu\": \"FIX_JOB\", \"job\": \"STATUS_LESEN_TEL\"}}\n");
    var out: std.Io.Writer.Allocating = .init(a);
    try testing.expectEqual(0, try stdio.run(testing.allocator, &front, &in, &out.writer));
    return .{ .line = try std.json.parseFromSliceLeaky(Value, a, out.written(), .{}), .recording = recording };
}

/// A recording's hex as `sent` writes it: spaced pairs.
fn spacedHex(a: Allocator, hex: []const u8) ![]const u8 {
    var spaced: std.ArrayList(u8) = .empty;
    var i: usize = 0;
    while (i + 1 < hex.len) : (i += 2) {
        if (i > 0) try spaced.append(a, ' ');
        try spaced.appendSlice(a, hex[i .. i + 2]);
    }
    return spaced.items;
}

test "stdio: a job on the replay cable ('cable: answered') answers id, ok, result and sent, with the recording's send" {
    var arena: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const got = try stdioAnswered(a, null);
    const line = got.line;
    try expectKeys(&.{ "id", "ok", "result", "sent" }, line);
    try testing.expect(line.object.get("ok").?.bool);
    const sent = line.object.get("sent").?;
    try expectKeys(&.{ "live", "complete", "frames" }, sent);
    try testing.expect(sent.object.get("live").?.bool);
    try testing.expect(sent.object.get("complete").?.bool);
    const frames = sent.object.get("frames").?.array.items;
    try testing.expect(frames.len >= 1);
    try expectKeys(&.{ "concept", "hex", "status" }, frames[0]);
    // The recording's first send, spaced upper-case.
    var first_send: ?[]const u8 = null;
    for (got.recording) |e| if (std.mem.eql(u8, e.object.get("op").?.string, "send")) {
        first_send = e.object.get("hex").?.string;
        break;
    };
    try testing.expectEqualStrings(try spacedHex(a, first_send orelse return error.NoSend), frames[0].object.get("hex").?.string);
    try testing.expectEqualStrings("sent", frames[0].object.get("status").?.string);
    try testing.expect(frames[0].object.get("concept").? == .integer);
}

test "stdio: a frame libkline logged as failed (the recording mismatches the send) is in sent with status failed" {
    // Task C2 review fix round 1 (the controller's ruling): libkline's own log, not the engine's
    // intended request. The case's recording with its send changed: the job's frame mismatches,
    // libkline logs it as failed, and the job's answer lists it so, with the bytes the job sent.
    var arena: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const asked = try stdioAnswered(a, null);
    const sent_hex = asked.line.object.get("sent").?.object.get("frames").?.array.items[0].object.get("hex").?.string;
    const changed = try std.json.parseFromSliceLeaky(Value, a,
        \\[{"op": "open", "v": 2}, {"op": "send", "hex": "8212F11A8020"}, {"op": "recv", "hex": "8212F11A8020"}, {"op": "recv", "hex": "82F1125A805F"}]
    , .{});
    const got = try stdioAnswered(a, changed.array.items);
    try expectKeys(&.{ "id", "ok", "error", "sent" }, got.line);
    const sent = got.line.object.get("sent").?;
    try testing.expect(sent.object.get("live").?.bool);
    try testing.expect(sent.object.get("complete").?.bool);
    const frames = sent.object.get("frames").?.array.items;
    try testing.expect(frames.len >= 1);
    try testing.expectEqualStrings(sent_hex, frames[0].object.get("hex").?.string);
    try testing.expect(!std.mem.eql(u8, try spacedHex(a, "8212F11A8020"), frames[0].object.get("hex").?.string));
    try testing.expectEqualStrings("failed", frames[0].object.get("status").?.string);
}

fn expectKeys(want: []const []const u8, v: Value) !void {
    const keys = v.object.keys();
    try testing.expectEqual(want.len, keys.len);
    for (want, keys) |w, k| try testing.expectEqualStrings(w, k);
}
