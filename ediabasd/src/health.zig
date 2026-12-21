//! `health`: what docs/api.md gives for the native engine's health, with `engine`
//! `"ediabasd-zig"`, found as reference/engine/ediabasd-net/Front.cs `Health` finds it. Never opens the
//! cable: a cable the front was given that describes itself is reported as it says; otherwise
//! the cable's USB identity, a try-lock of its lock file and the processes that have its device
//! open only (kline's cable_state, identity and holders). `gate` is EdiabasdHost.CheckGate:
//! whether the linked libkline's frame gate is this engine's own.

const std = @import("std");
const builtin = @import("builtin");
const kline = @import("kline");
const config = @import("config.zig");
const latch = @import("latch.zig");
const policy = @import("policy.zig");
const screen = @import("screen.zig");
const Allocator = std.mem.Allocator;
const Value = std.json.Value;

pub const engine = "ediabasd-zig";

/// The release, from the repository's VERSION file.
pub const version = std.mem.trim(u8, @embedFile("version"), " \t\r\n");

/// The health answer, allocated in `arena`. `approvals_problem` is why the last re-read of the
/// config failed, or null. `holders_failed` is set to the port whose holders could not be
/// listed (the list is then empty, and `cable.holdersFailed` is true), so the caller can say so once.
pub fn health(
    io: std.Io,
    arena: Allocator,
    cfg: *const config.Config,
    p: *const policy.Policy,
    approvals: *const screen.ApprovalList,
    approvals_problem: ?[]const u8,
    holders_failed: *?[]const u8,
    /// The front's cable's own description (Cable.healthFn); null: libkline is asked.
    cable: ?Value,
    /// KlineTransport.LastOpenLatency: the last live session's open, or null.
    latency: ?[]const u8,
    /// The latch as the front's jobs see it (Latch.current: the file, else a refusal this
    /// process could not write), as Front.cs:224 gives `host.Latch.Current`.
    held: ?latch.Info,
) !Value {
    const latch_path = try cfg.latchPath(arena);
    const latch_value: Value = if (held) |l| try latchValue(arena, l) else .null;
    const loaded = p.loaded();
    return object(arena, &.{
        .{ "engine", str(engine) },
        .{ "version", str(version) },
        .{ "kline", str(kline.version) },
        .{ "ecuPath", str(cfg.ecu_path) },
        .{ "cable", cable orelse try cableValue(io, arena, cfg.port, latency, holders_failed) },
        .{ "policyVersion", if (loaded and p.version != null) .{ .integer = p.version.? } else .null },
        .{ "policySha256", if (loaded and p.sha256 != null) str(try arena.dupe(u8, &p.sha256.?)) else .null },
        .{ "latch", latch_value },
        .{ "gate", try gateValue(arena) },
        .{ "approvals", try approvalsValue(arena, approvals) },
        .{ "approvalsProblem", if (approvals_problem) |s| str(s) else .null },
        .{ "latchPath", str(latch_path) },
        // The state folder latch_path is in, as the config holds it (the .NET engine gives the
        // same string), and whether the config's stateDir or the environment gave it; the trace and record folders as written, whether or not they exist
        // (the Mac checks).
        .{ "stateDir", str(cfg.state_dir) },
        .{ "stateDirFrom", str(@tagName(cfg.state_dir_from)) },
        .{ "traceDir", optStr(cfg.trace_dir) },
        .{ "recordDir", optStr(cfg.record_dir) },
        // S5: every job and jobs answer carries `sent`, what the request sent (README D73).
        .{ "sentLog", .{ .integer = 1 } },
    });
}

/// The configured port, else the single FTDI cable, else absent or several. `holdersFailed`
/// (true) only when the holder lookup for the port failed; absent when it answered or was not
/// made, as Front.cs's CableHealth gives it.
fn cableValue(io: std.Io, arena: Allocator, configured: ?[]const u8, latency: ?[]const u8, holders_failed: *?[]const u8) !Value {
    var state: []const u8 = undefined;
    var port: ?[]const u8 = null;
    var holders: Value = .{ .array = std.json.Array.init(arena) };
    var failed: ?[]const u8 = null;
    if (configured) |c| {
        state = stateName(kline.cable_state.cableState(c, null));
        port = c;
        holders = try holdersOf(io, arena, c, &failed);
    } else {
        const buf = try arena.alloc(u8, std.fs.max_path_bytes);
        const found = kline.identity.findCable(buf);
        switch (found.count) {
            0 => state = "absent",
            1 => if (found.path) |path| {
                state = stateName(kline.cable_state.cableState(path, null));
                port = path;
                holders = try holdersOf(io, arena, path, &failed);
            } else {
                state = "absent";
            },
            else => state = "several",
        }
    }
    var value = try object(arena, &.{
        .{ "state", str(state) },
        .{ "port", if (port) |s| str(s) else .null },
        // What the last live session's open applied (Front.cs:196).
        .{ "latency", optStr(latency) },
        .{ "holders", holders },
    });
    if (failed) |p| {
        holders_failed.* = p;
        // The empty list then says nothing about who has the cable open.
        try value.object.put(arena, "holdersFailed", .{ .bool = true });
    }
    return value;
}

/// KlineLibrary.CableState's names.
fn stateName(s: kline.cable_state.CableState) []const u8 {
    return switch (s) {
        .absent => "absent",
        .free => "free",
        .locked => "locked",
        .not_ftdi => "unsupported",
        .io => "unknown",
    };
}

/// One process that has the cable's device open (EdiabasdHost's CableHolder).
pub const Holder = struct { pid: i32, name: []const u8 };

/// This user's other processes that have the device at `port` open, each with its name
/// (EdiabasdHost.CableHolders): health's list, and the sentence service/device.zig's holder
/// check makes of it. `error.Io` when the lookup fails, so a failure is never read as none.
/// Opens nothing. Allocated in `arena`.
pub fn cableHolders(io: std.Io, arena: Allocator, port: []const u8) error{ OutOfMemory, Io }![]const Holder {
    var cap: usize = 16;
    const pids = while (true) {
        const buf = try arena.alloc(i32, cap);
        const n = try kline.holders.list(port, buf);
        if (n <= cap) break buf[0..n];
        cap = n;
    };
    const out = try arena.alloc(Holder, pids.len);
    for (pids, out) |pid, *h| h.* = .{ .pid = pid, .name = try processName(io, arena, pid) };
    return out;
}

/// This user's other processes that have the device at `port` open, each `{ pid, name }`;
/// empty, with `failed` set to the port, when the lookup fails.
fn holdersOf(io: std.Io, arena: Allocator, port: []const u8, failed: *?[]const u8) !Value {
    var list = std.json.Array.init(arena);
    const holders = cableHolders(io, arena, port) catch |e| switch (e) {
        error.OutOfMemory => return error.OutOfMemory,
        error.Io => {
            failed.* = port;
            return .{ .array = list };
        },
    };
    for (holders) |h| {
        try list.append(try object(arena, &.{
            .{ "pid", .{ .integer = h.pid } },
            .{ "name", str(h.name) },
        }));
    }
    return .{ .array = list };
}

extern "c" fn proc_name(pid: c_int, buffer: [*]u8, buffersize: u32) c_int;

/// The process's name (libproc's proc_name on macOS, /proc/<pid>/comm on Linux), or "?" when
/// it cannot be read (the process may have exited).
fn processName(io: std.Io, arena: Allocator, pid: i32) ![]const u8 {
    switch (builtin.os.tag) {
        .macos => {
            var buf: [256]u8 = undefined;
            const n = proc_name(pid, &buf, buf.len);
            if (n <= 0) return "?";
            const len: usize = @min(@as(usize, @intCast(n)), buf.len);
            return arena.dupe(u8, buf[0..len]);
        },
        .linux => {
            // Read as a stream: a /proc file reports size 0, so readFileAlloc reads nothing.
            const path = try std.fmt.allocPrint(arena, "/proc/{d}/comm", .{pid});
            const file = std.Io.Dir.cwd().openFile(io, path, .{}) catch return "?";
            defer file.close(io);
            var buf: [64]u8 = undefined;
            var reader = file.readerStreaming(io, &buf);
            const text = reader.interface.allocRemaining(arena, .limited(4096)) catch |e| switch (e) {
                error.OutOfMemory => return error.OutOfMemory,
                else => return "?",
            };
            const name = std.mem.trimEnd(u8, text, "\n");
            return if (name.len == 0) "?" else name;
        },
        else => @compileError("ediabasd supports macOS and Linux only"),
    }
}

/// EdiabasdHost.CheckGate's answer: the linked libkline's rule version and list, whether both
/// are this engine's own, and if not, why.
pub const Gate = struct { rule_version: ?i64, list: ?[]const u8, matches: bool, problem: ?[]const u8 };

/// The built engine's gate: the rule version and allow-list hash the linked kline's frame gate
/// was built with, against this engine's own (its embedded policy/telegrams.json).
pub fn gate(arena: Allocator) Allocator.Error!Gate {
    const own = @embedFile("telegrams_json");
    var digest: [std.crypto.hash.sha2.Sha256.digest_length]u8 = undefined;
    std.crypto.hash.sha2.Sha256.hash(own, &digest, .{});
    const own_list = std.fmt.bytesToHex(digest, .lower);
    return gateOf(arena, kline.gate.rule_version, kline.gate.list_sha256_12, ownRuleVersion(arena, own), try arena.dupe(u8, own_list[0..12]));
}

/// EdiabasdHost.CheckGate (:212-244), from libkline's identity and this engine's own (null: it
/// did not load). Its sentences are the reference's.
pub fn gateOf(arena: Allocator, kline_version: i64, list: []const u8, own_version: ?i64, own_list: ?[]const u8) Allocator.Error!Gate {
    const ov = own_version orelse return .{
        .rule_version = kline_version,
        .list = list,
        .matches = false,
        // EdiabasdHost.cs:228 gives TelegramRule's LoadError here; the embedded file's version
        // is what this engine could not read.
        .problem = "this engine's own telegram rule did not load: its version could not be read",
    };
    const ol = own_list orelse return .{ .rule_version = kline_version, .list = list, .matches = false, .problem = "this engine's own telegram rule did not load: it has no hash" };
    var differs: std.ArrayList([]const u8) = .empty;
    // EdiabasdHost.cs:234 and :239.
    if (kline_version != ov) try differs.append(arena, try std.fmt.allocPrint(arena, "libkline enforces rule v{d} where this engine has rule v{d}", .{ kline_version, ov }));
    if (!std.mem.eql(u8, list, ol)) try differs.append(arena, try std.fmt.allocPrint(arena, "libkline's allow-list is list {s} where this engine's is list {s}", .{ list, ol }));
    const problem: ?[]const u8 = if (differs.items.len == 0) null else try std.mem.join(arena, "; ", differs.items);
    return .{ .rule_version = kline_version, .list = list, .matches = problem == null, .problem = problem };
}

fn gateValue(arena: Allocator) !Value {
    const g = try gate(arena);
    return object(arena, &.{
        .{ "ruleVersion", if (g.rule_version) |v| .{ .integer = v } else .null },
        .{ "list", optStr(g.list) },
        .{ "matches", .{ .bool = g.matches } },
    });
}

/// telegrams.json's `version`, or null when it cannot be read.
fn ownRuleVersion(arena: Allocator, json: []const u8) ?i64 {
    const v = std.json.parseFromSliceLeaky(Value, arena, json, .{}) catch return null;
    if (v != .object) return null;
    const n = v.object.get("version") orelse return null;
    return if (n == .integer) n.integer else null;
}

/// LatchInfo's fields, in its order: `latch` in health, and what `unlatch` prints.
pub fn latchValue(arena: Allocator, l: latch.Info) !Value {
    return object(arena, &.{
        .{ "at", str(l.at) },
        .{ "ecu", optStr(l.ecu) },
        .{ "job", optStr(l.job) },
        .{ "what", str(l.what) },
        .{ "reason", str(l.reason) },
        .{ "concept", optStr(l.concept) },
        .{ "frame", str(l.frame) },
        .{ "frameLength", .{ .integer = l.frameLength } },
    });
}

/// ApprovalList.Counts: pinned, ignored, the entries and their hash.
fn approvalsValue(arena: Allocator, approvals: *const screen.ApprovalList) !Value {
    var entries = std.json.Array.init(arena);
    for (approvals.entries) |e| try entries.append(str(e));
    const hash = approvals.entriesHash();
    return object(arena, &.{
        .{ "pinned", count(approvals.pinned_count) },
        .{ "ignored", count(approvals.ignored_count) },
        .{ "entries", .{ .array = entries } },
        .{ "hash", str(try arena.dupe(u8, &hash)) },
    });
}

const Field = struct { []const u8, Value };

fn object(arena: Allocator, fields: []const Field) Allocator.Error!Value {
    var map: std.json.ObjectMap = .empty;
    try map.ensureTotalCapacity(arena, fields.len);
    for (fields) |f| map.putAssumeCapacity(f[0], f[1]);
    return .{ .object = map };
}

fn str(s: []const u8) Value {
    return .{ .string = s };
}

fn optStr(s: ?[]const u8) Value {
    return if (s) |x| .{ .string = x } else .null;
}

fn count(n: usize) Value {
    return .{ .integer = std.math.cast(i64, n) orelse std.math.maxInt(i64) };
}

// ---- tests ---------------------------------------------------------------------------------

const testing = std.testing;

const Fixture = struct {
    tmp: testing.TmpDir,
    arena: std.heap.ArenaAllocator,
    state_dir: []const u8,
    cfg: config.Config,
    policy: policy.Policy,
    approvals: screen.ApprovalList,
    /// What the front's cable says of itself (none: libkline is asked) and the last latency.
    cable: ?Value = null,
    latency: ?[]const u8 = null,

    fn init() !*Fixture {
        const f = try testing.allocator.create(Fixture);
        errdefer testing.allocator.destroy(f);
        f.tmp = testing.tmpDir(.{});
        f.arena = std.heap.ArenaAllocator.init(testing.allocator);
        const a = f.arena.allocator();
        const root = try f.tmp.dir.realPathFileAlloc(testing.io, ".", a);
        try f.tmp.dir.createDirPath(testing.io, "state");
        f.state_dir = try std.fs.path.join(a, &.{ root, "state" });
        const reviewed: []const []const u8 = &.{ "X:Y@111111111111", "A:B@222222222222", "x:y", "X:Y@111111111111" };
        f.cfg = .{
            .ecu_path = root,
            .port = "/dev/does-not-exist-ediabasd",
            .job_timeout_seconds = 30,
            .max_job_timeout_seconds = 60,
            .reviewed_jobs = reviewed,
            .trace_dir = null,
            .record_dir = null,
            .latency_ms = 1,
            .config_path = try std.fs.path.join(a, &.{ root, "config.json" }),
            .state_dir = f.state_dir,
        };
        f.policy = try policy.embedded(a);
        f.approvals = try screen.ApprovalList.init(a, reviewed);
        f.cable = null;
        f.latency = null;
        return f;
    }

    fn deinit(f: *Fixture) void {
        f.tmp.cleanup();
        f.arena.deinit();
        testing.allocator.destroy(f);
    }

    fn report(f: *Fixture, problem: ?[]const u8) !Value {
        var holders_failed: ?[]const u8 = null;
        const a = f.arena.allocator();
        const held = try latch.read(testing.io, a, try f.cfg.latchPath(a));
        const h = try health(testing.io, a, &f.cfg, &f.policy, &f.approvals, problem, &holders_failed, f.cable, f.latency, held);
        try testing.expectEqual(null, holders_failed);
        return h;
    }
};

fn get(v: Value, key: []const u8) !Value {
    if (v != .object) return error.NotAnObject;
    return v.object.get(key) orelse error.MissingKey;
}

fn expectKeys(want: []const []const u8, v: Value) !void {
    if (v != .object) return error.NotAnObject;
    const keys = v.object.keys();
    try testing.expectEqual(want.len, keys.len);
    for (want, keys) |w, k| try testing.expectEqualStrings(w, k);
}

test "health has docs/api.md's shape and names this engine" {
    const f = try Fixture.init();
    defer f.deinit();
    const h = try f.report(null);
    try expectKeys(&.{ "engine", "version", "kline", "ecuPath", "cable", "policyVersion", "policySha256", "latch", "gate", "approvals", "approvalsProblem", "latchPath", "stateDir", "stateDirFrom", "traceDir", "recordDir", "sentLog" }, h);
    try testing.expectEqualStrings("ediabasd-zig", (try get(h, "engine")).string);
    // S5: every job and jobs answer carries what the request sent (README D73).
    try testing.expectEqual(@as(i64, 1), (try get(h, "sentLog")).integer);
    try testing.expectEqualStrings(std.mem.trim(u8, @embedFile("version"), " \t\r\n"), (try get(h, "version")).string);
    try testing.expectEqualStrings(kline.version, (try get(h, "kline")).string);
    try testing.expectEqualStrings(f.cfg.ecu_path, (try get(h, "ecuPath")).string);
    try testing.expect((try get(h, "approvalsProblem")) == .null);
    const latch_path = try std.fs.path.join(f.arena.allocator(), &.{ f.state_dir, "latch.json" });
    try testing.expectEqualStrings(latch_path, (try get(h, "latchPath")).string);
}

test "health: the state folder, and the trace and record folders or null" {
    const f = try Fixture.init();
    defer f.deinit();
    f.cfg.trace_dir = null;
    f.cfg.record_dir = "/tmp/rec";
    const h = try f.report(null);
    try testing.expectEqualStrings(f.state_dir, (try get(h, "stateDir")).string);
    try testing.expectEqualStrings(std.fs.path.dirname((try get(h, "latchPath")).string).?, (try get(h, "stateDir")).string);
    try testing.expect((try get(h, "traceDir")) == .null);
    try testing.expectEqualStrings("/tmp/rec", (try get(h, "recordDir")).string);
    try testing.expectEqualStrings("environment", (try get(h, "stateDirFrom")).string);
    f.cfg.state_dir_from = .config;
    try testing.expectEqualStrings("config", (try get(try f.report(null), "stateDirFrom")).string);
}

/// One case of policy/cases/golden/health-folders.json, with `$ROOT` not yet replaced.
const FolderCase = struct {
    name: []const u8,
    env: struct { HOME: ?[]const u8 = null, XDG_STATE_HOME: ?[]const u8 = null },
    config: Value,
    expect: struct { latchPath: Value, stateDir: Value, stateDirFrom: Value, traceDir: Value, recordDir: Value },
};

test "health: the shared folder cases" {
    // policy/cases/golden/health-folders.json, which reference/engine/ediabasd-net.Tests/FrontTests.cs's
    // Health_FolderCases reads too: the same config and environment give both engines the same
    // keys, in the same order, and the same folders.
    const f = try Fixture.init();
    defer f.deinit();
    const a = f.arena.allocator();
    const file = try std.json.parseFromSliceLeaky(struct { comment: []const u8, keys: []const []const u8, cases: []const FolderCase }, a, @embedFile("health_folders"), .{});
    for (file.cases, 0..) |c, i| {
        errdefer std.debug.print("case: {s}\n", .{c.name});
        const dir = try std.fmt.allocPrint(a, "case{d}", .{i});
        try f.tmp.dir.createDirPath(testing.io, dir);
        const root = try f.tmp.dir.realPathFileAlloc(testing.io, dir, a);
        const config_text = try std.mem.replaceOwned(u8, a, try std.json.Stringify.valueAlloc(a, c.config, .{}), "$ROOT", root);
        const config_path = try std.fs.path.join(a, &.{ root, "config.json" });
        try std.Io.Dir.cwd().writeFile(testing.io, .{ .sub_path = config_path, .data = config_text });
        const env: config.Env = .{
            .home = if (c.env.HOME) |s| try std.mem.replaceOwned(u8, a, s, "$ROOT", root) else null,
            .xdg_state_home = if (c.env.XDG_STATE_HOME) |s| try std.mem.replaceOwned(u8, a, s, "$ROOT", root) else null,
        };
        f.cfg = switch (try config.load(testing.io, a, config_path, env)) {
            .ok => |cfg| cfg,
            .errors => |errors| {
                for (errors) |e| std.debug.print("{s}\n", .{e});
                return error.ConfigRefused;
            },
        };
        const h = try f.report(null);
        try expectKeys(file.keys, h);
        inline for (.{ "latchPath", "stateDir", "stateDirFrom", "traceDir", "recordDir" }) |key| {
            const want = @field(c.expect, key);
            const got = try get(h, key);
            switch (want) {
                .null => try testing.expect(got == .null),
                .string => |s| try testing.expectEqualStrings(try std.mem.replaceOwned(u8, a, s, "$ROOT", root), got.string),
                else => return error.BadCase,
            }
        }
    }
    try testing.expectEqual(10, file.cases.len);
}

test "health: the policy's version and the SHA-256 of policy/policy.json" {
    const f = try Fixture.init();
    defer f.deinit();
    const h = try f.report(null);
    try testing.expectEqual(@as(i64, 8), (try get(h, "policyVersion")).integer);
    var digest: [32]u8 = undefined;
    std.crypto.hash.sha2.Sha256.hash(@embedFile("policy_json"), &digest, .{});
    const want = std.fmt.bytesToHex(digest, .lower);
    try testing.expectEqualStrings(&want, (try get(h, "policySha256")).string);

    f.policy = try policy.parse(f.arena.allocator(), "{}");
    try testing.expect(!f.policy.loaded());
    const unloaded = try f.report(null);
    try testing.expect((try get(unloaded, "policyVersion")) == .null);
    try testing.expect((try get(unloaded, "policySha256")) == .null);
}

test "health: the gate is the linked kline's and matches the embedded telegrams.json" {
    const f = try Fixture.init();
    defer f.deinit();
    const g = try get(try f.report(null), "gate");
    try expectKeys(&.{ "ruleVersion", "list", "matches" }, g);
    try testing.expectEqual(@as(i64, kline.gate.rule_version), (try get(g, "ruleVersion")).integer);
    const list = (try get(g, "list")).string;
    try testing.expectEqual(12, list.len);
    for (list) |c| try testing.expect(std.ascii.isDigit(c) or (c >= 'a' and c <= 'f'));
    try testing.expect((try get(g, "matches")).bool);
}

test "health: the latch, null until latch.json exists, then unreadable for a file that is not a latch" {
    const f = try Fixture.init();
    defer f.deinit();
    try testing.expect((try get(try f.report(null), "latch")) == .null);
    try f.tmp.dir.writeFile(testing.io, .{ .sub_path = "state/latch.json", .data = "not json" });
    const l = try get(try f.report(null), "latch");
    try expectKeys(&.{ "at", "ecu", "job", "what", "reason", "concept", "frame", "frameLength" }, l);
    try testing.expectEqualStrings("latch_file_unreadable", (try get(l, "reason")).string);
    try testing.expectEqualStrings("latch", (try get(l, "what")).string);
    try testing.expect((try get(l, "ecu")) == .null);
    try testing.expectEqual(@as(i64, 0), (try get(l, "frameLength")).integer);
}

test "health: a configured port that does not exist is absent, with no holders" {
    const f = try Fixture.init();
    defer f.deinit();
    const cable = try get(try f.report(null), "cable");
    try expectKeys(&.{ "state", "port", "latency", "holders" }, cable);
    try testing.expectEqualStrings("absent", (try get(cable, "state")).string);
    try testing.expectEqualStrings("/dev/does-not-exist-ediabasd", (try get(cable, "port")).string);
    try testing.expect((try get(cable, "latency")) == .null);
    try testing.expectEqual(0, (try get(cable, "holders")).array.items.len);
}

test "health: a holder lookup that fails is cable.holdersFailed true, with no holders, and the port is handed back" {
    const f = try Fixture.init();
    defer f.deinit();
    const a = f.arena.allocator();
    // A name longer than any path: libkline's holder lookup fails (error.Io) before it asks the
    // system anything, so no device is looked at, let alone opened.
    const long = try a.alloc(u8, std.fs.max_path_bytes + 1);
    @memset(long, 'x');
    long[0] = '/';
    f.cfg.port = long;
    var holders_failed: ?[]const u8 = null;
    const held = try latch.read(testing.io, a, try f.cfg.latchPath(a));
    const h = try health(testing.io, a, &f.cfg, &f.policy, &f.approvals, null, &holders_failed, null, null, held);
    try testing.expectEqualStrings(long, holders_failed.?);
    const cable = try get(h, "cable");
    try expectKeys(&.{ "state", "port", "latency", "holders", "holdersFailed" }, cable);
    try testing.expect((try get(cable, "holdersFailed")).bool);
    try testing.expectEqual(0, (try get(cable, "holders")).array.items.len);
}

test "health: a cable that describes itself is reported as it says; otherwise libkline is asked, as before" {
    const f = try Fixture.init();
    defer f.deinit();
    const a = f.arena.allocator();
    const own = try std.json.parseFromSliceLeaky(Value, a, "{\"state\":\"given\",\"port\":\"the front's\",\"latency\":null,\"holders\":[]}", .{});
    f.cable = own;
    const said = try get(try f.report(null), "cable");
    var out: std.Io.Writer.Allocating = .init(a);
    try std.json.Stringify.value(said, .{}, &out.writer);
    try testing.expectEqualStrings("{\"state\":\"given\",\"port\":\"the front's\",\"latency\":null,\"holders\":[]}", out.written());
    // None given: libkline is asked about the configured port, which names no device.
    f.cable = null;
    const asked = try get(try f.report(null), "cable");
    try testing.expectEqualStrings("absent", (try get(asked, "state")).string);
    try testing.expectEqualStrings("/dev/does-not-exist-ediabasd", (try get(asked, "port")).string);
}

test "health: cable.latency is the last live session's" {
    const f = try Fixture.init();
    defer f.deinit();
    try testing.expect((try get(try get(try f.report(null), "cable"), "latency")) == .null);
    f.latency = "16ms";
    try testing.expectEqualStrings("16ms", (try get(try get(try f.report(null), "cable"), "latency")).string);
}

test "gate: the built engine's gate matches, with no problem" {
    var arena: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena.deinit();
    const g = try gate(arena.allocator());
    try testing.expect(g.matches);
    try testing.expectEqual(null, g.problem);
    try testing.expectEqual(@as(?i64, kline.gate.rule_version), g.rule_version);
    try testing.expectEqualStrings(kline.gate.list_sha256_12, g.list.?);
}

test "health: approvals count the config's pinned and ignored entries, and the problem is shown" {
    const f = try Fixture.init();
    defer f.deinit();
    const h = try f.report("/x/config.json: config: bad");
    const approvals = try get(h, "approvals");
    try expectKeys(&.{ "pinned", "ignored", "entries", "hash" }, approvals);
    try testing.expectEqual(@as(i64, 2), (try get(approvals, "pinned")).integer);
    try testing.expectEqual(@as(i64, 1), (try get(approvals, "ignored")).integer);
    const entries = (try get(approvals, "entries")).array.items;
    try testing.expectEqual(2, entries.len);
    try testing.expectEqualStrings("A:B@222222222222", entries[0].string);
    const hash = f.approvals.entriesHash();
    try testing.expectEqualStrings(&hash, (try get(approvals, "hash")).string);
    try testing.expectEqualStrings("/x/config.json: config: bad", (try get(h, "approvalsProblem")).string);
}

test "processName of this process is its name, of no process ?" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const name = try processName(testing.io, arena.allocator(), std.c.getpid());
    try testing.expect(name.len > 0 and !std.mem.eql(u8, name, "?"));
    try testing.expectEqualStrings("?", try processName(testing.io, arena.allocator(), std.math.maxInt(i32)));
}
