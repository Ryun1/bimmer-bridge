//! A scripted engine for the job service's tests: a `runner.Runner` and a `job_screen.Source`
//! that answer a policy/cases/golden/service-cases.json case's `given.script`, on a `clock.Fixed`.
//!
//! It answers what reference/engine/Core.Tests/ServiceCasesTests.cs builds its FakeEdiabasApi
//! from (`Script`, `Run`), as policy/cases/golden/README.md states the rules:
//!
//! - `ECU JOB`: a job the file holds. `busyMs` is how long it is busy on the clock (null: until
//!   it is broken off; absent: 0), `stopsAfterBreakMs` how long after the break it stops (null:
//!   never; absent: 0), `error` the `{code, text}` it ends in, `sets` its result sets (set 0
//!   first); `description` and `arguments` are what the screen's source reads for it.
//! - A job with no entry is one the file does not hold: it ends in error 98, `SYS-0008: JOB NOT
//!   FOUND`, and the source has no description and no argument rows for it.
//! - `G _JOBCOMMENTS`, G a group (`G.grp` in `ecus`): the timing and error of the read that
//!   resolves the group at the car. On the reference that read is the screen's `_JOBCOMMENTS`;
//!   here it is the runner's `Call` with `job` null, which the service makes when `file` answers
//!   `at_car`. As the fake times every `_JOBCOMMENTS` read of a job of G, every screen of a job
//!   of G reads at the car: `file` answers `at_car` for G each time, and once a resolution ends
//!   ready, the next `file` (the service's, right after it) answers the group's name. No variant
//!   is kept for a later item or request (unlike the engine's variant store: the golden file
//!   times each read). `stores_variant` false makes a resolution store nothing, so `file` keeps
//!   answering `at_car` (the service's fail-closed branch).
//! - `G _ARGUMENTS`: the error of the screen's argument read of every job of the group, which
//!   the source answers. It may carry no time (P5-R13 a: on the native engine that read is a
//!   file read, reaching the car only when the variant could not be stored): a `busyMs` or
//!   `stopsAfterBreakMs` other than 0 there is refused as a script this runner cannot answer.
//!
//! A job is busy at a poll while less than `busyMs` has passed since it started, and after a
//! break while less than `stopsAfterBreakMs` has passed since the break: the fake's poll counts,
//! read as time on the clock the service sleeps on (its polls are 50 ms apart). Its `wait` is
//! that clock's sleep: nothing wakes it early, as nothing woke the reference's poll.
//!
//! What it records: `started`, every job started whose name does not start with `_`, as `ECU
//! JOB` (the case's `expect.started`), and `started_with`, the `args` and `results` each was
//! started with; `breaks`, `begun` and `ended`, the cancels, begins and ends; `ended_busy`, the
//! ends while a job was still busy (never right: a job is ended only once it stopped);
//! `calls`, every call of the runner; `makes`, how often its source maker was asked. All of it
//! lives in the arena it is given, which outlives the service's requests.
//!
//! `refuse` scripts a job as one the engine runner refused for its group's variant (README
//! D70): `refused` then answers it.

const std = @import("std");
/// The clock module this runner runs on (its callers build the `clock.Fixed` it is given).
pub const clock = @import("../interp/clock.zig");
const results = @import("../interp/results.zig");
const describe = @import("../describe.zig");
const seam = @import("../service/runner.zig");
const job_screen = @import("../service/job_screen.zig");
const error_map = @import("../service/error_map.zig");
const shaping = @import("../service/shaping.zig");
const Allocator = std.mem.Allocator;
const Value = std.json.Value;

/// A script that is not as policy/cases/golden/README.md says, or that asks what this runner cannot
/// answer (time on an argument read).
pub const Error = error{ OutOfMemory, BadScript };

/// What running a job the file does not hold answers (job-cases.json, "error: a job the file
/// does not hold, by exact name"; ServiceCasesTests.NoSuchJobCode).
const no_such_job: error_map.EngineError = .{ .code = 98, .text = "SYS-0008: JOB NOT FOUND" };

/// ServiceCasesTests.EntryKeys.
const entry_keys = [_][]const u8{ "busyMs", "stopsAfterBreakMs", "error", "sets", "description", "arguments" };

/// One scripted job, or a group's resolution.
const Job = struct {
    /// Null: busy until broken off.
    busy_ms: ?u64 = 0,
    /// Null: never stops after a break.
    stops_after_break_ms: ?u64 = 0,
    /// The error it ends in.
    err: ?error_map.EngineError = null,
    /// Ends ready, but its result sets cannot be read; the engine's error is then this.
    unreadable: ?error_map.EngineError = null,
    /// Ends failed, not run: the policy refuses it for the group's variant (README D70).
    refused: ?seam.Refused = null,
    sets: []const results.Set = &.{},
};

/// What a started job was given besides its names.
pub const Args = struct { args: []const u8, results: []const u8 };

const Running = struct {
    job: Job,
    started_ms: u64,
    broken_ms: ?u64 = null,
    /// A resolution: the group it stores once it ends ready.
    resolves: ?[]const u8 = null,
};

pub const Scripted = struct {
    arena: Allocator,
    fixed: *clock.Fixed,
    /// The case's script, for the source's texts.
    script: std.json.ObjectMap,
    /// `ECU JOB` entries, as jobs.
    jobs: std.StringHashMapUnmanaged(Job) = .empty,
    /// `G _JOBCOMMENTS` and `G _ARGUMENTS` entries, by key.
    reads: std.StringHashMapUnmanaged(Job) = .empty,
    /// The Ecu folder's names as given (`NAME.grp` for a group).
    ecus: []const []const u8,
    /// The groups, upper case, and those whose resolution just ended ready (for the next
    /// `file` only).
    groups: std.StringHashMapUnmanaged(void) = .empty,
    resolved: std.StringHashMapUnmanaged(void) = .empty,
    /// False: a resolution stores no variant, and `file` keeps answering `at_car`.
    stores_variant: bool = true,
    current: ?Running = null,
    /// For the service's sent tests: what `sent` answers whatever the job's state (null: as
    /// below).
    sent_override: ?seam.SentRecord = null,

    started: std.ArrayList([]const u8) = .empty,
    started_with: std.ArrayList(Args) = .empty,
    breaks: u32 = 0,
    ended_busy: u32 = 0,
    begun: u32 = 0,
    ended: u32 = 0,
    /// `end`'s answer: a test sets it to stand for a cable latched at the request's end.
    end_refusal: ?error_map.EngineError = null,
    calls: u32 = 0,
    makes: u32 = 0,

    /// A case's `given.script` over its `given.ecus`. The script is checked as
    /// ServiceCasesTests.Script checks it.
    pub fn init(arena: Allocator, script: Value, ecus: Value, fixed: *clock.Fixed) Error!Scripted {
        if (script != .object or ecus != .array) return error.BadScript;
        var self: Scripted = .{ .arena = arena, .fixed = fixed, .script = script.object, .ecus = &.{} };
        const names = try arena.alloc([]const u8, ecus.array.items.len);
        for (ecus.array.items, names) |e, *n| {
            n.* = if (e == .string) e.string else return error.BadScript;
            if (std.ascii.endsWithIgnoreCase(n.*, ".grp")) {
                try self.groups.put(arena, try std.ascii.allocUpperString(arena, n.*[0 .. n.*.len - 4]), {});
            }
        }
        self.ecus = names;

        var it = script.object.iterator();
        while (it.next()) |kv| {
            const key = kv.key_ptr.*;
            const entry = kv.value_ptr.*;
            if (entry != .object) return error.BadScript;
            for (entry.object.keys()) |k| {
                for (entry_keys) |allowed| {
                    if (std.mem.eql(u8, k, allowed)) break;
                } else return error.BadScript;
            }
            const space = std.mem.indexOfScalar(u8, key, ' ') orelse return error.BadScript;
            const ecu = key[0..space];
            const name = key[space + 1 ..];
            if (ecu.len == 0 or name.len == 0 or std.mem.indexOfScalar(u8, name, ' ') != null) return error.BadScript;
            for (key) |c| if (std.ascii.isLower(c)) return error.BadScript;
            const job = try jobOf(arena, entry);
            if (name[0] != '_') {
                try self.jobs.put(arena, key, job);
                continue;
            }
            // A screen read's own timing and error, only for a group's (P5-R13 a).
            const is_comments = std.mem.eql(u8, name, "_JOBCOMMENTS");
            if (!is_comments and !std.mem.eql(u8, name, "_ARGUMENTS")) return error.BadScript;
            if (!self.groups.contains(ecu)) return error.BadScript;
            for ([_][]const u8{ "sets", "description", "arguments" }) |k| if (entry.object.get(k) != null) return error.BadScript;
            if (!is_comments and (job.busy_ms != @as(?u64, 0) or job.stops_after_break_ms != @as(?u64, 0))) return error.BadScript;
            try self.reads.put(arena, key, job);
        }
        return self;
    }

    /// A shaping case (`given.sets`, or `given.unreadable`) as the job `E1 IDENT` of a folder
    /// holding E1, as ServiceCasesTests.ShapingExpect runs it.
    pub fn initShaping(arena: Allocator, given: Value, fixed: *clock.Fixed) Error!Scripted {
        if (given != .object) return error.BadScript;
        var self: Scripted = .{ .arena = arena, .fixed = fixed, .script = .empty, .ecus = &.{"E1"} };
        var job: Job = .{};
        if (given.object.get("unreadable")) |u| {
            job.unreadable = try engineError(u);
        } else {
            job.sets = shaping.setsOf(arena, given) catch |e| return if (e == error.OutOfMemory) error.OutOfMemory else error.BadScript;
        }
        try self.jobs.put(arena, "E1 IDENT", job);
        return self;
    }

    pub fn runner(self: *Scripted) seam.Runner {
        return .{ .ctx = self, .vtable = &vtable };
    }

    pub fn source(self: *Scripted) job_screen.Source {
        return .{ .ctx = self, .existsFn = exists, .descriptionFn = description, .argumentsFn = arguments };
    }

    /// A maker that answers this runner's one source, counting in `makes`.
    pub fn sources(self: *Scripted) job_screen.Sources {
        return .{ .ctx = self, .makeFn = make };
    }

    const vtable: seam.Runner.VTable = .{
        .begin = begin,
        .file = file,
        .start = start,
        .state = state,
        .wait = wait,
        .cancel = cancel,
        .failure = failure,
        .sets = sets,
        .refused = refused,
        .end = end,
        .sent = sent,
    };

    fn of(ctx: *anyopaque) *Scripted {
        return @ptrCast(@alignCast(ctx));
    }

    fn begin(ctx: *anyopaque) void {
        const self = of(ctx);
        self.calls += 1;
        self.begun += 1;
    }

    fn end(ctx: *anyopaque) ?error_map.EngineError {
        const self = of(ctx);
        self.calls += 1;
        self.ended += 1;
        if (self.current) |r| {
            if (stateAt(r, self.fixed.mono_ms) == .busy) self.ended_busy += 1;
        }
        return self.end_refusal;
    }

    /// No cable: nothing is sent, unless a job is still busy (a stuck request), whose record
    /// cannot be read. Not counted in `calls`: it is a read of the answer, not an EDIABAS call.
    fn sent(ctx: *anyopaque) seam.SentRecord {
        const self = of(ctx);
        if (self.sent_override) |r| return r;
        if (self.current) |r| if (stateAt(r, self.fixed.mono_ms) == .busy) return .stuck;
        return .none;
    }

    /// A group not resolved yet is at the car; anything else is screened against its own name.
    fn file(ctx: *anyopaque, arena: Allocator, ecu: []const u8) Allocator.Error!seam.File {
        const self = of(ctx);
        self.calls += 1;
        const upper = try std.ascii.allocUpperString(arena, ecu);
        if (self.groups.contains(upper) and !self.resolved.remove(upper)) return .at_car;
        return .{ .file = upper };
    }

    fn start(ctx: *anyopaque, call: seam.Call) void {
        const self = of(ctx);
        self.calls += 1;
        const now = self.fixed.mono_ms;
        const name = call.job orelse {
            // The group's resolution: the `G _JOBCOMMENTS` entry's timing and error.
            const key = self.keyOf(call.ecu, "_JOBCOMMENTS");
            self.current = .{ .job = self.reads.get(key) orelse .{}, .started_ms = now, .resolves = self.arena.dupe(u8, call.ecu) catch @panic("scripted runner: out of memory") };
            return;
        };
        const key = self.keyOf(call.ecu, name);
        if (name.len == 0 or name[0] != '_') {
            self.started.append(self.arena, key) catch @panic("scripted runner: out of memory");
            const with: Args = .{
                .args = self.arena.dupe(u8, call.args) catch @panic("scripted runner: out of memory"),
                .results = self.arena.dupe(u8, call.results) catch @panic("scripted runner: out of memory"),
            };
            self.started_with.append(self.arena, with) catch @panic("scripted runner: out of memory");
        }
        self.current = .{ .job = self.jobs.get(key) orelse .{ .err = no_such_job }, .started_ms = now };
    }

    fn keyOf(self: *Scripted, ecu: []const u8, job: []const u8) []const u8 {
        return std.fmt.allocPrint(self.arena, "{s} {s}", .{ ecu, job }) catch @panic("scripted runner: out of memory");
    }

    fn state(ctx: *anyopaque) seam.State {
        const self = of(ctx);
        self.calls += 1;
        const r = self.current orelse return .failed;
        const st = stateAt(r, self.fixed.mono_ms);
        if (st == .ready and self.stores_variant) {
            if (r.resolves) |g| self.resolved.put(self.arena, g, {}) catch @panic("scripted runner: out of memory");
        }
        return st;
    }

    /// The service's poll as the reference's: the clock's sleep, so the golden cases see the
    /// sleeps they always did. Not counted in `calls`: it is the service's sleep, not an
    /// EDIABAS call.
    fn wait(_: *anyopaque, clk: clock.Clock, ms: u64) void {
        clk.sleep(ms);
    }

    fn stateAt(r: Running, now: u64) seam.State {
        if (r.broken_ms) |b| {
            const stops = r.job.stops_after_break_ms orelse return .busy;
            return if (now - b < stops) .busy else .failed;
        }
        const busy = r.job.busy_ms orelse return .busy;
        if (now - r.started_ms < busy) return .busy;
        return if (r.job.err != null) .failed else .ready;
    }

    fn cancel(ctx: *anyopaque) void {
        const self = of(ctx);
        self.calls += 1;
        self.breaks += 1;
        if (self.current) |*r| r.broken_ms = self.fixed.mono_ms;
    }

    fn failure(ctx: *anyopaque) error_map.EngineError {
        const self = of(ctx);
        self.calls += 1;
        const r = self.current orelse return .{ .code = 0, .text = "" };
        return r.job.err orelse r.job.unreadable orelse .{ .code = 0, .text = "" };
    }

    fn sets(ctx: *anyopaque) ?[]const results.Set {
        const self = of(ctx);
        self.calls += 1;
        const r = self.current orelse return null;
        if (r.job.unreadable != null) return null;
        return r.job.sets;
    }

    fn refused(ctx: *anyopaque) ?seam.Refused {
        const self = of(ctx);
        self.calls += 1;
        const r = self.current orelse return null;
        return r.job.refused;
    }

    /// Scripts `key` (`ECU JOB`) as a job the engine runner refused for its group's variant:
    /// it ends failed at once, with no error code (as the engine runner answers it), and
    /// `refused` answers `r`. Not a script key: the golden file's scripts are the reference's.
    pub fn refuse(self: *Scripted, key: []const u8, r: seam.Refused) Allocator.Error!void {
        try self.jobs.put(self.arena, key, .{ .err = .{ .code = 0, .text = "" }, .refused = r });
    }

    fn make(ctx: *anyopaque, _: Allocator) Allocator.Error!job_screen.Source {
        const self = of(ctx);
        self.makes += 1;
        return self.source();
    }

    // ---- the source --------------------------------------------------------------------------

    fn exists(ctx: *anyopaque, ecu: []const u8) bool {
        const self = of(ctx);
        for (self.ecus) |name| {
            const base = if (std.ascii.endsWithIgnoreCase(name, ".grp")) name[0 .. name.len - 4] else name;
            if (std.ascii.eqlIgnoreCase(base, ecu)) return true;
        }
        return false;
    }

    /// The entry's `description` lines; none for null, or a job with no entry. (A group's
    /// `_JOBCOMMENTS` error is its resolution's, answered by the runner.)
    fn description(ctx: *anyopaque, arena: Allocator, f: []const u8, job: []const u8) Allocator.Error!job_screen.Text {
        const self = of(ctx);
        const lines = (try self.entryField(arena, f, job, "description")) orelse return .absent;
        if (lines != .array) return .absent;
        const out = try arena.alloc([]const u8, lines.array.items.len);
        for (lines.array.items, out) |l, *o| {
            // A line that is not text: no description (fails closed).
            o.* = if (l == .string) l.string else return .absent;
        }
        return .{ .lines = out };
    }

    /// The entry's `arguments` rows; none for null, or a job with no entry; the group's
    /// `_ARGUMENTS` error first.
    fn arguments(ctx: *anyopaque, arena: Allocator, f: []const u8, job: []const u8) Allocator.Error!job_screen.Arguments {
        const self = of(ctx);
        if (self.reads.get(try std.fmt.allocPrint(arena, "{s} _ARGUMENTS", .{f}))) |read| {
            if (read.err) |e| return .{ .failed = try error_map.failure(arena, e) };
        }
        const rows = (try self.entryField(arena, f, job, "arguments")) orelse return .{ .rows = &.{} };
        if (rows != .array) return .{ .rows = &.{} };
        const out = try arena.alloc(job_screen.Argument, rows.array.items.len);
        for (rows.array.items, out) |r, *o| {
            if (r != .object) return .{ .rows = &.{} };
            const name = r.object.get("name") orelse Value.null;
            const comment = r.object.get("comment") orelse Value.null;
            o.* = .{
                .name = if (name == .string) name.string else null,
                .comment = if (comment == .string) comment.string else null,
            };
        }
        return .{ .rows = out };
    }

    fn entryField(self: *Scripted, arena: Allocator, f: []const u8, job: []const u8, field: []const u8) Allocator.Error!?Value {
        const entry = self.script.get(try std.fmt.allocPrint(arena, "{s} {s}", .{ f, job })) orelse return null;
        if (entry != .object) return null;
        const v = entry.object.get(field) orelse return null;
        return if (v == .null) null else v;
    }
};

/// A script entry as a job: absent keys are 0, 0, no error, no results.
fn jobOf(arena: Allocator, entry: Value) Error!Job {
    var job: Job = .{};
    if (entry.object.get("busyMs")) |v| job.busy_ms = try milliseconds(v);
    if (entry.object.get("stopsAfterBreakMs")) |v| job.stops_after_break_ms = try milliseconds(v);
    if (entry.object.get("error")) |v| {
        if (v != .null) job.err = try engineError(v);
    }
    if (entry.object.get("sets")) |v| {
        if (v != .null) job.sets = shaping.setsOf(arena, entry) catch |e| return if (e == error.OutOfMemory) error.OutOfMemory else error.BadScript;
    }
    return job;
}

/// A time of the script: null, or a multiple of the 50 ms poll that is not negative.
fn milliseconds(v: Value) Error!?u64 {
    if (v == .null) return null;
    const ms = try unsigned(v);
    if (ms % 50 != 0) return error.BadScript;
    return ms;
}

fn unsigned(v: Value) Error!u64 {
    return switch (v) {
        .integer => |n| std.math.cast(u64, n) orelse error.BadScript,
        .number_string => |s| std.fmt.parseInt(u64, s, 10) catch error.BadScript,
        else => error.BadScript,
    };
}

/// `{code, text}`.
fn engineError(v: Value) Error!error_map.EngineError {
    if (v != .object) return error.BadScript;
    const code = std.math.cast(u32, try unsigned(v.object.get("code") orelse return error.BadScript)) orelse return error.BadScript;
    const text = v.object.get("text") orelse return error.BadScript;
    if (text != .string) return error.BadScript;
    return .{ .code = code, .text = text.string };
}

// ---- tests -----------------------------------------------------------------------------------

const testing = std.testing;

fn parse(a: Allocator, json: []const u8) !Value {
    return std.json.parseFromSliceLeaky(Value, a, json, .{ .parse_numbers = false });
}

test "Scripted: a script that is not as the README says is refused" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var fixed: clock.Fixed = .{ .gpa = testing.allocator, .local = clock.localAt(0, 0) };
    defer fixed.deinit();
    const ecus = try parse(a, "[\"E1\", \"G1.grp\"]");
    _ = try Scripted.init(a, try parse(a, "{\"G1 _JOBCOMMENTS\": {\"busyMs\": 4000}, \"G1 _ARGUMENTS\": {\"error\": {\"code\": 19, \"text\": \"x\"}}, \"E1 IDENT\": {}}"), ecus, &fixed);
    const bad = [_][]const u8{
        "{\"G1 _JOBCOMMENT\": {}}", // a typo of a screen read
        "{\"E1 _JOBCOMMENTS\": {}}", // a plain file's read cannot be slow or fail
        "{\"G1 _ARGUMENTS\": {\"busyMs\": 50}}", // an argument read takes no time here
        "{\"G1 _JOBCOMMENTS\": {\"description\": [\"x\"]}}",
        "{\"E1 IDENT\": {\"busy\": 50}}", // an unknown key
        "{\"E1 IDENT\": {\"busyMs\": 40}}", // not a multiple of the poll
        "{\"e1 IDENT\": {}}", // not upper case
        "{\"E1IDENT\": {}}",
    };
    for (bad) |s| try testing.expectError(error.BadScript, Scripted.init(a, try parse(a, s), ecus, &fixed));
}

test "Scripted: busy while less than busyMs has passed; after a break, while less than stopsAfterBreakMs has" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var fixed: clock.Fixed = .{ .gpa = testing.allocator, .local = clock.localAt(0, 0) };
    defer fixed.deinit();
    var s = try Scripted.init(a, try parse(a,
        \\{"E1 A": {"busyMs": 100}, "E1 B": {"busyMs": null, "stopsAfterBreakMs": 100}, "E1 C": {"busyMs": null, "stopsAfterBreakMs": null},
        \\ "G1 _JOBCOMMENTS": {"busyMs": 50}}
    ), try parse(a, "[\"E1\", \"G1.grp\"]"), &fixed);
    const r = s.runner();
    r.start(.{ .ecu = "E1", .job = "A" });
    try testing.expectEqual(seam.State.busy, r.state());
    fixed.mono_ms += 50;
    try testing.expectEqual(seam.State.busy, r.state());
    fixed.mono_ms += 50;
    try testing.expectEqual(seam.State.ready, r.state());

    r.start(.{ .ecu = "E1", .job = "B" });
    fixed.mono_ms += 5000;
    try testing.expectEqual(seam.State.busy, r.state());
    r.cancel();
    try testing.expectEqual(seam.State.busy, r.state());
    fixed.mono_ms += 100;
    try testing.expectEqual(seam.State.failed, r.state());

    r.start(.{ .ecu = "E1", .job = "C" });
    r.cancel();
    fixed.mono_ms += 1_000_000;
    try testing.expectEqual(seam.State.busy, r.state());

    // A job the file does not hold; a job whose name starts with _ is not in started.
    r.start(.{ .ecu = "E1", .job = "NONE" });
    try testing.expectEqual(seam.State.failed, r.state());
    try testing.expectEqual(98, r.failure().code);
    try testing.expectEqualStrings("SYS-0008: JOB NOT FOUND", r.failure().text);
    r.start(.{ .ecu = "E1", .job = "_X" });

    // A group is at the car until its resolution ends ready, then screened by its own name.
    try testing.expect(try r.file(a, "g1") == .at_car);
    r.start(.{ .ecu = "G1", .job = null });
    try testing.expectEqual(seam.State.busy, r.state());
    try testing.expect(try r.file(a, "G1") == .at_car);
    fixed.mono_ms += 50;
    try testing.expectEqual(seam.State.ready, r.state());
    try testing.expectEqualStrings("G1", (try r.file(a, "g1")).file);
    // Only once: the next screen of a job of G1 reads at the car again, as the fake times it.
    try testing.expect(try r.file(a, "G1") == .at_car);
    try testing.expectEqualStrings("E1", (try r.file(a, "e1")).file);

    try testing.expectEqual(4, s.started.items.len);
    try testing.expectEqualStrings("E1 NONE", s.started.items[3]);
    try testing.expectEqual(2, s.breaks);
}
