//! The `ediabasd` command line, as reference/engine/ediabasd-net/Cli.cs:
//!
//!     ediabasd serve                                   JSON lines on stdin/stdout
//!     ediabasd ecus [FILTER]
//!     ediabasd describe ECU [JOB] [--filter X] [--no-comments]
//!     ediabasd describe-file ECU [JOB] [--table T] [--filter X] [--code]
//!     ediabasd job ECU JOB [--args A] [--results R] [--timeout N]
//!     ediabasd health
//!     ediabasd unlatch                                 clears a frame-gate refusal
//!       --config PATH on any command (default $XDG_CONFIG_HOME/bimmer-bridge/config.json)
//!
//! Prints the response JSON indented. Exit 0 ok, 1 error response, 2 usage, 3 the request left
//! a job that does not stop, 78 config error.
//!
//! What a binary runs here is its `Setup`: the function that makes its cable from the config
//! (the installed `ediabasd`'s, src/main.zig, makes the device, service/device.zig), and for a
//! dev build the extra config keys it reads and its audit origins. This file makes no cable
//! itself and names nothing of how one is made (the structure tests in src/structure_test.zig hold that).

const std = @import("std");
const api = @import("api.zig");
const config = @import("config.zig");
const front_mod = @import("front.zig");
const health = @import("health.zig");
const latch = @import("latch.zig");
const stdio = @import("stdio.zig");
const cable_mod = @import("service/cable.zig");
const Front = front_mod.Front;
const Allocator = std.mem.Allocator;
const Value = std.json.Value;

pub const exit_ok = 0;
pub const exit_error_response = 1;
pub const exit_usage = 2;
pub const exit_config_error = 78;

/// Cli.UsageText.
const usage_text =
    "usage: ediabasd serve | ecus [FILTER] | describe ECU [JOB] [--filter X] [--no-comments] |\n" ++
    "       describe-file ECU [JOB] [--table T] [--filter X] [--code] |\n" ++
    "       job ECU JOB [--args A] [--results R] [--timeout N] | health | unlatch   [--config PATH]";

/// Makes the cable `job` and `jobs` run on, from the loaded config; a null result is a config
/// error it has already written to `err` (exit 78). Called once per command but `unlatch`, as
/// Cli.Run calls its host factory.
pub const CableFn = *const fn (io: std.Io, gpa: Allocator, arena: Allocator, cfg: config.Config, err: *std.Io.Writer) anyerror!?cable_mod.Cable;

/// Judges the loaded config's state folder for a dev build, before `unlatch` or anything else
/// touches it: the message to refuse with (a config error, exit 78), or null.
pub const StateCheckFn = *const fn (io: std.Io, arena: Allocator, cfg: config.Config, env: config.Env) anyerror!?[]const u8;

/// What a binary's command line runs with (Cli.Run's devKeys, makeHost and auditOriginPrefix).
/// The installed binary gives its cable function only: no extra config key, its own audit
/// origins.
pub const Setup = struct {
    /// Config keys only this build reads (config.loadWith); any other is an unknown key.
    dev_keys: []const []const u8 = &.{},
    /// Makes the cable job and jobs run on; a null result is a config error it has already printed.
    cable: CableFn,
    /// Put before each audit line's origin (`zig-stdio`, `zig-cli`), so that a dev build's lines
    /// cannot be read as the installed engine's (preflight P5-F1).
    origin_prefix: []const u8 = "",
    /// Looks at the state folder the config resolved to, right after the config loads and before
    /// any command (`unlatch` included) touches it. null: no look (the installed binary).
    state_check: ?StateCheckFn = null,
};

const Flags = struct {
    config: ?[]const u8 = null,
    filter: ?[]const u8 = null,
    table: ?[]const u8 = null,
    args: ?[]const u8 = null,
    results: ?[]const u8 = null,
    timeout: ?[]const u8 = null,
    no_comments: bool = false,
    code: bool = false,
};

/// Cli.Run: parses `args` (without the program name), runs the command, returns the exit code.
/// A request that leaves a job that does not stop ends the process here with exit 3, freeing
/// nothing (preflight P5-F4).
pub fn run(io: std.Io, gpa: Allocator, arena: Allocator, args: []const []const u8, env: config.Env, in: *std.Io.Reader, out: *std.Io.Writer, err: *std.Io.Writer, setup: Setup) !u8 {
    var positional: std.ArrayList([]const u8) = .empty;
    var flags: Flags = .{};
    var i: usize = 0;
    while (i < args.len) : (i += 1) {
        const a = args[i];
        if (std.mem.eql(u8, a, "--no-comments")) {
            flags.no_comments = true;
        } else if (std.mem.eql(u8, a, "--code")) {
            flags.code = true;
        } else if (isValueOption(a)) {
            if (i + 1 >= args.len) return usage(err, usage_text, "{s} needs a value", .{a});
            i += 1;
            const v = args[i];
            if (std.mem.eql(u8, a, "--config")) flags.config = v;
            if (std.mem.eql(u8, a, "--filter")) flags.filter = v;
            if (std.mem.eql(u8, a, "--table")) flags.table = v;
            if (std.mem.eql(u8, a, "--args")) flags.args = v;
            if (std.mem.eql(u8, a, "--results")) flags.results = v;
            if (std.mem.eql(u8, a, "--timeout")) flags.timeout = v;
        } else if (std.mem.startsWith(u8, a, "--")) {
            return usage(err, usage_text, "unknown option {s}", .{a});
        } else {
            try positional.append(arena, a);
        }
    }
    if (positional.items.len == 0) return usage(err, usage_text, "no command", .{});

    const command = positional.items[0];
    const rest = positional.items[1..];
    var method: []const u8 = undefined;
    var p: std.json.ObjectMap = .empty;
    if (std.mem.eql(u8, command, "serve")) {
        if (rest.len != 0) return usage(err, usage_text, "serve takes no arguments", .{});
        method = "serve";
    } else if (std.mem.eql(u8, command, "ecus")) {
        if (rest.len > 1) return usage(err, usage_text, "ecus takes at most a filter", .{});
        method = "ecus";
        if (rest.len == 1) try p.put(arena, "filter", .{ .string = rest[0] });
    } else if (std.mem.eql(u8, command, "describe")) {
        if (rest.len < 1 or rest.len > 2) return usage(err, usage_text, "describe needs ECU and optionally JOB", .{});
        method = "describe";
        try p.put(arena, "ecu", .{ .string = rest[0] });
        if (rest.len == 2) try p.put(arena, "job", .{ .string = rest[1] });
        if (flags.filter) |f| try p.put(arena, "filter", .{ .string = f });
        if (flags.no_comments) try p.put(arena, "comments", .{ .bool = false });
    } else if (std.mem.eql(u8, command, "describe-file")) {
        if (rest.len < 1 or rest.len > 2) return usage(err, usage_text, "describe-file needs ECU and optionally JOB", .{});
        method = "describeFile";
        try p.put(arena, "ecu", .{ .string = rest[0] });
        if (rest.len == 2) try p.put(arena, "job", .{ .string = rest[1] });
        if (flags.table) |t| try p.put(arena, "table", .{ .string = t });
        if (flags.filter) |f| try p.put(arena, "filter", .{ .string = f });
        if (flags.code) try p.put(arena, "code", .{ .bool = true });
    } else if (std.mem.eql(u8, command, "job")) {
        // Cli.cs:108-121, in its order.
        if (rest.len != 2) return usage(err, usage_text, "job needs ECU and JOB", .{});
        method = "job";
        try p.put(arena, "ecu", .{ .string = rest[0] });
        try p.put(arena, "job", .{ .string = rest[1] });
        if (flags.args) |v| try p.put(arena, "args", .{ .string = v });
        if (flags.results) |v| try p.put(arena, "results", .{ .string = v });
        if (flags.timeout) |t| {
            const seconds = wholeSeconds(t) orelse return usage(err, usage_text, "--timeout needs a whole number of seconds", .{});
            try p.put(arena, "timeoutSeconds", .{ .integer = seconds });
        }
    } else if (std.mem.eql(u8, command, "health") or std.mem.eql(u8, command, "unlatch")) {
        if (rest.len != 0) return usage(err, usage_text, "{s} takes no arguments", .{command});
        method = command;
    } else {
        return usage(err, usage_text, "unknown command {s}", .{command});
    }

    const cfg = switch (try config.loadWith(io, arena, flags.config, env, setup.dev_keys)) {
        .ok => |c| c,
        .errors => |errors| {
            for (errors) |e| try err.print("ediabasd: {s}\n", .{e});
            try err.flush();
            return exit_config_error;
        },
    };

    // A dev build's look at the state folder, before `unlatch` or the cable touches anything.
    if (setup.state_check) |check| if (try check(io, arena, cfg, env)) |message| {
        try err.print("ediabasd: {s}\n", .{message});
        try err.flush();
        return exit_config_error;
    };

    if (std.mem.eql(u8, method, "unlatch")) return unlatch(io, arena, try cfg.latchPath(arena), out, err);

    // The binary's cable, made from the config (Cli.Run's makeHost).
    const cable = (try setup.cable(io, gpa, arena, cfg, err)) orelse return exit_config_error;

    if (std.mem.eql(u8, method, "serve")) {
        var front = try Front.init(io, gpa, cfg, env, try origin(arena, setup, "stdio"), .{ .cable = cable });
        errdefer front.deinit();
        const code = try stdio.run(gpa, &front, in, out);
        if (code == stdio.exit_stuck) exitStuck(out, err);
        front.deinit();
        return code;
    }

    var front = try Front.init(io, gpa, cfg, env, try origin(arena, setup, "cli"), .{ .cable = cable });
    errdefer front.deinit();
    const code = try answer(arena, &front, method, p, out);
    if (code == stdio.exit_stuck) exitStuck(out, err);
    front.deinit();
    return code;
}

/// The audit origin: `zig-stdio` or `zig-cli`, after the setup's prefix.
fn origin(arena: Allocator, setup: Setup, front_kind: []const u8) ![]const u8 {
    return std.fmt.allocPrint(arena, "{s}zig-{s}", .{ setup.origin_prefix, front_kind });
}

/// One command's request, answered and printed as indented JSON (Cli.cs:170-185): 0 ok, 1 an
/// error response, or `stdio.exit_stuck` when the request left a job that does not stop, after
/// the refusal latch is written from the cable once more (NativeEdiabasApi.LatchIfRefused). A
/// `job` request reaches the parser as the text of the params object built here, as
/// `JsonDocument.Parse(p.ToJsonString())` hands the reference's front its params.
pub fn answer(arena: Allocator, front: *Front, method: []const u8, p: std.json.ObjectMap, out: *std.Io.Writer) !u8 {
    // An answer that cannot be made (no memory) or printed still leaves the backstop and exit 3
    // to a stuck request.
    const code = printAnswer(arena, front, method, p, out);
    if (front.stuck()) {
        front.latchIfRefused();
        return stdio.exit_stuck;
    }
    return code;
}

/// answer's request and its printing: 0 ok, 1 an error response.
fn printAnswer(arena: Allocator, front: *Front, method: []const u8, p: std.json.ObjectMap, out: *std.Io.Writer) !u8 {
    const params: Value = .{ .object = p };
    const raw: ?[]const u8 = if (std.mem.eql(u8, method, "job")) blk: {
        var text: std.Io.Writer.Allocating = .init(arena);
        try stdio.writeJson(arena, params, .{}, &text.writer);
        break :blk text.written();
    } else null;
    const r = try front.handle(arena, method, params, raw);
    var body: Value = switch (r.body) {
        .ok => |v| v,
        .failure => |f| blk: {
            var o: std.json.ObjectMap = .empty;
            try o.put(arena, "error", try api.errorValue(arena, f));
            break :blk .{ .object = o };
        },
    };
    // A job's answer says what it sent (S5): `sent` after the result's keys or `error`.
    if (r.sent) |sent| switch (body) {
        .object => |*o| try o.put(arena, "sent", sent),
        // Every job answer is an object; one that is not would hide `sent`.
        else => return error.AnswerNotAnObject,
    };
    try printIndented(arena, out, body);
    return if (r.body == .ok) exit_ok else exit_error_response;
}

/// Preflight P5-F4: a job that does not stop may still run on its worker; nothing it can reach
/// is freed. The answer is out; the process ends with exit 3.
fn exitStuck(out: *std.Io.Writer, err: *std.Io.Writer) noreturn {
    out.flush() catch {};
    err.flush() catch {};
    std.process.exit(stdio.exit_stuck);
}

/// int.TryParse with NumberStyles.Integer: white space (U+0009 to U+000D, U+0020) around, a
/// leading sign, then digits only, within an Int32.
fn wholeSeconds(text: []const u8) ?i64 {
    const t = std.mem.trim(u8, text, " \t\n\x0B\x0C\r");
    const digits = if (t.len > 0 and (t[0] == '+' or t[0] == '-')) t[1..] else t;
    if (digits.len == 0) return null;
    for (digits) |c| if (!std.ascii.isDigit(c)) return null;
    return std.fmt.parseInt(i32, t, 10) catch null;
}

fn isValueOption(a: []const u8) bool {
    for ([_][]const u8{ "--config", "--filter", "--table", "--args", "--results", "--timeout" }) |o| {
        if (std.mem.eql(u8, a, o)) return true;
    }
    return false;
}

fn usage(err: *std.Io.Writer, text: []const u8, comptime fmt: []const u8, args: anytype) !u8 {
    try err.print("ediabasd: " ++ fmt ++ "\n", args);
    try err.print("{s}\n", .{text});
    try err.flush();
    return exit_usage;
}

fn printIndented(arena: Allocator, out: *std.Io.Writer, v: Value) !void {
    try stdio.writeJson(arena, v, .{ .whitespace = .indent_2 }, out);
    try out.writeByte('\n');
    try out.flush();
}

/// Cli.Unlatch: prints the latch and removes it, or says there is none. Needs neither the cable
/// nor kline.
fn unlatch(io: std.Io, arena: Allocator, path: []const u8, out: *std.Io.Writer, err: *std.Io.Writer) !u8 {
    const info = try latch.read(io, arena, path) orelse {
        try out.print("ediabasd: not latched ({s})\n", .{path});
        try out.flush();
        return exit_ok;
    };
    try printIndented(arena, out, try health.latchValue(arena, info));
    _ = latch.clear(io, path) catch |e| {
        try err.print("ediabasd: cannot remove {s}: {s}\n", .{ path, @errorName(e) });
        try err.flush();
        return exit_error_response;
    };
    try out.print("ediabasd: removed {s}\n", .{path});
    try out.flush();
    return exit_ok;
}

// ---- tests ---------------------------------------------------------------------------------

const testing = std.testing;
const dry_once_stuck = @import("testing/dry_once_stuck.zig");
const scripted_runner = @import("testing/scripted_runner.zig");
const cable_rig = @import("testing/cable_rig.zig");

fn noCable(io: std.Io, gpa: Allocator, arena: Allocator, cfg: config.Config, err: *std.Io.Writer) anyerror!?cable_mod.Cable {
    _ = .{ io, gpa, arena, cfg, err };
    return null;
}

test "Setup: given only its cable function, no dev keys and the installed origins" {
    // What src/main.zig passes (`.{ .cable = deviceCable }`; the structure test holds it to that
    // spelling): the cable function has no default, so every binary names its own.
    const s: Setup = .{ .cable = noCable };
    try testing.expectEqual(0, s.dev_keys.len);
    try testing.expectEqualStrings("", s.origin_prefix);
    try testing.expectEqual(null, s.state_check);
    var arena: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena.deinit();
    try testing.expectEqualStrings("zig-cli", try origin(arena.allocator(), s, "cli"));
}

test "wholeSeconds: int.TryParse's integers, and nothing else" {
    for ([_]struct { []const u8, ?i64 }{
        .{ "5", 5 },                   .{ " 5\t", 5 },          .{ "+7", 7 },      .{ "-2", -2 },  .{ "0", 0 },
        .{ "2147483647", 2147483647 }, .{ "2147483648", null }, .{ "x", null },    .{ "", null },  .{ " ", null },
        .{ "1_000", null },            .{ "1.5", null },        .{ "0x10", null }, .{ "+", null }, .{ "1 2", null },
    }) |c| try testing.expectEqual(c[1], wholeSeconds(c[0]));
}

/// A front on the scripted runner whose IDENT never stops, on a fixed clock (as stdio.zig's
/// stuck tests): the service judges the request stuck after its timeout and the grace. The
/// front frees nothing once stuck, so everything is in an arena that is never counted.
fn stuckFront(a: Allocator, tmp: *testing.TmpDir) !struct { front: *Front, sc: *scripted_runner.Scripted, p: std.json.ObjectMap } {
    const root = try tmp.dir.realPathFileAlloc(testing.io, ".", a);
    try tmp.dir.createDirPath(testing.io, "ecu");
    const config_path = try std.fs.path.join(a, &.{ root, "config.json" });
    try std.Io.Dir.cwd().writeFile(testing.io, .{ .sub_path = config_path, .data = try std.fmt.allocPrint(a, "{{\"ecuPath\": \"{s}/ecu\", \"port\": \"/dev/does-not-exist-ediabasd\"}}", .{root}) });
    const env: config.Env = .{ .home = root, .xdg_state_home = try std.fs.path.join(a, &.{ root, "state" }) };
    const cfg = switch (try config.load(testing.io, a, config_path, env)) {
        .ok => |c| c,
        .errors => return error.ConfigError,
    };
    const fixed = try a.create(scripted_runner.clock.Fixed);
    fixed.* = .{ .gpa = a, .local = scripted_runner.clock.localAt(0, 0) };
    const sc = try a.create(scripted_runner.Scripted);
    sc.* = try .init(a, try std.json.parseFromSliceLeaky(Value, a, "{\"E1 IDENT\": {\"busyMs\": null, \"stopsAfterBreakMs\": null}}", .{ .parse_numbers = false }), try std.json.parseFromSliceLeaky(Value, a, "[\"E1\"]", .{}), fixed);
    const never = try a.create(cable_rig.NeverCable);
    never.* = .{};
    const front = try a.create(Front);
    front.* = try Front.init(testing.io, a, cfg, env, "zig-cli", .{ .cable = never.cable(), .runner = sc.runner(), .source = sc.sources(), .clock = fixed.clock() });
    const log = try a.create(std.Io.Writer.Allocating);
    log.* = .init(a);
    front.logTo(&log.writer);
    var p: std.json.ObjectMap = .empty;
    try p.put(a, "ecu", .{ .string = "E1" });
    try p.put(a, "job", .{ .string = "IDENT" });
    try p.put(a, "timeoutSeconds", .{ .integer = 1 });
    return .{ .front = front, .sc = sc, .p = p };
}

test "answer: a request that leaves a job that does not stop is printed, the latch is written again, and it gives 3" {
    var arena: std.heap.ArenaAllocator = .init(std.heap.page_allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const t = try stuckFront(a, &tmp);
    const front = t.front;
    const sc = t.sc;
    defer front.deinit();
    var out: std.Io.Writer.Allocating = .init(a);
    try testing.expectEqual(stdio.exit_stuck, try answer(a, front, "job", t.p, &out.writer));
    try testing.expect(front.stuck());
    // The answer was printed, as Cli.cs prints it before it judges the host stuck.
    const v = try std.json.parseFromSliceLeaky(Value, a, out.written(), .{});
    try testing.expect(v.object.get("error") != null);
    // The backstop ran once (Cli.cs:178-182), and the request was never ended.
    try testing.expectEqual(@as(?u32, 1), front.latch_backstops);
    try testing.expectEqual(1, sc.begun);
    try testing.expectEqual(0, sc.ended);
}

test "answer: a stuck request whose answer cannot be written still latches and gives 3 (sweep M14)" {
    var arena: std.heap.ArenaAllocator = .init(std.heap.page_allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const t = try stuckFront(a, &tmp);
    defer t.front.deinit();
    var out: std.Io.Writer = .failing;
    try testing.expectEqual(stdio.exit_stuck, try answer(a, t.front, "job", t.p, &out));
    try testing.expect(t.front.stuck());
    try testing.expectEqual(@as(?u32, 1), t.front.latch_backstops);
}

test "answer: a stuck request that then runs out of memory still latches and gives 3" {
    var arena: std.heap.ArenaAllocator = .init(std.heap.page_allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const t = try stuckFront(a, &tmp);
    defer t.front.deinit();
    var dry: dry_once_stuck.DryOnceStuck = .{ .front = t.front };
    var out: std.Io.Writer.Allocating = .init(a);
    try testing.expectEqual(stdio.exit_stuck, try answer(dry.allocator(), t.front, "job", t.p, &out.writer));
    try testing.expect(dry.refused > 0);
    try testing.expectEqual(@as(?u32, 1), t.front.latch_backstops);
}

test "answer: a request that is not stuck and whose answer cannot be written gives the write's error" {
    var arena: std.heap.ArenaAllocator = .init(std.heap.page_allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const t = try stuckFront(a, &tmp);
    defer t.front.deinit();
    var out: std.Io.Writer = .failing;
    try testing.expectError(error.WriteFailed, answer(a, t.front, "health", .empty, &out));
    try testing.expect(!t.front.stuck());
    try testing.expectEqual(@as(?u32, null), t.front.latch_backstops);
}
