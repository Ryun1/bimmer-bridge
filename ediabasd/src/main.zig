//! The `ediabasd` command line, as engine/ediabasd-net/Cli.cs:
//!
//!     ediabasd serve                                   JSON lines on stdin/stdout
//!     ediabasd ecus [FILTER]
//!     ediabasd describe ECU [JOB] [--filter X] [--no-comments]
//!     ediabasd describe-file ECU [JOB] [--table T] [--filter X] [--code]
//!     ediabasd health
//!     ediabasd unlatch                                 clears a frame-gate refusal
//!       --config PATH on any command (default $XDG_CONFIG_HOME/bimmer-bridge/config.json)
//!
//! Prints the response JSON indented. Exit 0 ok, 1 error response, 2 usage, 78 config error.
//! D1: `job` is a usage error naming the .NET engine; this engine runs no job.

const std = @import("std");
const ediabasd = @import("ediabasd");
const config = ediabasd.config;
const latch = ediabasd.latch;
const Front = ediabasd.front.Front;
const Allocator = std.mem.Allocator;
const Value = std.json.Value;

const exit_ok = 0;
const exit_error_response = 1;
const exit_usage = 2;
const exit_config_error = 78;

const usage_text =
    "usage: ediabasd serve | ecus [FILTER] | describe ECU [JOB] [--filter X] [--no-comments] |\n" ++
    "       describe-file ECU [JOB] [--table T] [--filter X] [--code] | health | unlatch   [--config PATH]";

pub fn main(init: std.process.Init) !u8 {
    const io = init.io;
    const arena = init.arena.allocator();
    const argv = try init.minimal.args.toSlice(arena);
    const env: config.Env = .{
        .home = init.environ_map.get("HOME"),
        .xdg_config_home = init.environ_map.get("XDG_CONFIG_HOME"),
        .xdg_state_home = init.environ_map.get("XDG_STATE_HOME"),
    };
    var out_buf: [4096]u8 = undefined;
    var stdout = std.Io.File.stdout().writerStreaming(io, &out_buf);
    var err_buf: [1024]u8 = undefined;
    var stderr = std.Io.File.stderr().writerStreaming(io, &err_buf);
    var in_buf: [4096]u8 = undefined;
    var stdin = std.Io.File.stdin().readerStreaming(io, &in_buf);
    defer stdout.interface.flush() catch {};
    defer stderr.interface.flush() catch {};
    return run(io, init.gpa, arena, if (argv.len > 0) argv[1..] else argv, env, &stdin.interface, &stdout.interface, &stderr.interface);
}

const Flags = struct {
    config: ?[]const u8 = null,
    filter: ?[]const u8 = null,
    table: ?[]const u8 = null,
    no_comments: bool = false,
    code: bool = false,
};

/// Cli.Run: parses `args` (without the program name), runs the command, returns the exit code.
pub fn run(io: std.Io, gpa: Allocator, arena: Allocator, args: []const []const u8, env: config.Env, in: *std.Io.Reader, out: *std.Io.Writer, err: *std.Io.Writer) !u8 {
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
            if (i + 1 >= args.len) return usage(err, "{s} needs a value", .{a});
            i += 1;
            const v = args[i];
            if (std.mem.eql(u8, a, "--config")) flags.config = v;
            if (std.mem.eql(u8, a, "--filter")) flags.filter = v;
            if (std.mem.eql(u8, a, "--table")) flags.table = v;
            // --args, --results and --timeout belong to `job`, refused below.
        } else if (std.mem.startsWith(u8, a, "--")) {
            return usage(err, "unknown option {s}", .{a});
        } else {
            try positional.append(arena, a);
        }
    }
    if (positional.items.len == 0) return usage(err, "no command", .{});

    const command = positional.items[0];
    const rest = positional.items[1..];
    var method: []const u8 = undefined;
    var p: std.json.ObjectMap = .empty;
    if (std.mem.eql(u8, command, "serve")) {
        if (rest.len != 0) return usage(err, "serve takes no arguments", .{});
        method = "serve";
    } else if (std.mem.eql(u8, command, "ecus")) {
        if (rest.len > 1) return usage(err, "ecus takes at most a filter", .{});
        method = "ecus";
        if (rest.len == 1) try p.put(arena, "filter", .{ .string = rest[0] });
    } else if (std.mem.eql(u8, command, "describe")) {
        if (rest.len < 1 or rest.len > 2) return usage(err, "describe needs ECU and optionally JOB", .{});
        method = "describe";
        try p.put(arena, "ecu", .{ .string = rest[0] });
        if (rest.len == 2) try p.put(arena, "job", .{ .string = rest[1] });
        if (flags.filter) |f| try p.put(arena, "filter", .{ .string = f });
        if (flags.no_comments) try p.put(arena, "comments", .{ .bool = false });
    } else if (std.mem.eql(u8, command, "describe-file")) {
        if (rest.len < 1 or rest.len > 2) return usage(err, "describe-file needs ECU and optionally JOB", .{});
        method = "describeFile";
        try p.put(arena, "ecu", .{ .string = rest[0] });
        if (rest.len == 2) try p.put(arena, "job", .{ .string = rest[1] });
        if (flags.table) |t| try p.put(arena, "table", .{ .string = t });
        if (flags.filter) |f| try p.put(arena, "filter", .{ .string = f });
        if (flags.code) try p.put(arena, "code", .{ .bool = true });
    } else if (std.mem.eql(u8, command, "job")) {
        return usage(err, "this engine (ediabasd-zig) runs no job; use the .NET engine's ediabasd for job", .{});
    } else if (std.mem.eql(u8, command, "health") or std.mem.eql(u8, command, "unlatch")) {
        if (rest.len != 0) return usage(err, "{s} takes no arguments", .{command});
        method = command;
    } else {
        return usage(err, "unknown command {s}", .{command});
    }

    const cfg = switch (try config.load(io, arena, flags.config, env)) {
        .ok => |c| c,
        .errors => |errors| {
            for (errors) |e| try err.print("ediabasd: {s}\n", .{e});
            try err.flush();
            return exit_config_error;
        },
    };

    if (std.mem.eql(u8, method, "unlatch")) return unlatch(io, arena, try cfg.latchPath(arena), out, err);

    if (std.mem.eql(u8, method, "serve")) {
        // No cable: the installed binary runs no job (D1).
        var front = try Front.init(io, gpa, cfg, env, "zig-stdio", .{});
        errdefer front.deinit();
        const code = try ediabasd.stdio.run(gpa, &front, in, out);
        if (code == ediabasd.stdio.exit_stuck) {
            // Ruling P5-F4: a stuck job's worker may still run; nothing it can reach is freed.
            out.flush() catch {};
            err.flush() catch {};
            std.process.exit(code);
        }
        front.deinit();
        return code;
    }

    var front = try Front.init(io, gpa, cfg, env, "zig-cli", .{});
    defer front.deinit();
    const r = try front.handle(arena, method, .{ .object = p }, null);
    const body: Value = switch (r) {
        .ok => |v| v,
        .failure => |f| blk: {
            var o: std.json.ObjectMap = .empty;
            try o.put(arena, "error", try ediabasd.stdio.errorValue(arena, f));
            break :blk .{ .object = o };
        },
    };
    try printIndented(arena, out, body);
    return if (r == .ok) exit_ok else exit_error_response;
}

fn isValueOption(a: []const u8) bool {
    for ([_][]const u8{ "--config", "--filter", "--table", "--args", "--results", "--timeout" }) |o| {
        if (std.mem.eql(u8, a, o)) return true;
    }
    return false;
}

fn usage(err: *std.Io.Writer, comptime fmt: []const u8, args: anytype) !u8 {
    try err.print("ediabasd: " ++ fmt ++ "\n" ++ usage_text ++ "\n", args);
    try err.flush();
    return exit_usage;
}

fn printIndented(arena: Allocator, out: *std.Io.Writer, v: Value) !void {
    try ediabasd.stdio.writeJson(arena, v, .{ .whitespace = .indent_2 }, out);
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
    try printIndented(arena, out, try ediabasd.health.latchValue(arena, info));
    _ = latch.clear(io, path) catch |e| {
        try err.print("ediabasd: cannot remove {s}: {s}\n", .{ path, @errorName(e) });
        try err.flush();
        return exit_error_response;
    };
    try out.print("ediabasd: removed {s}\n", .{path});
    try out.flush();
    return exit_ok;
}

// ---- tests: the built executable, run as a child process ------------------------------------

const testing = std.testing;

const Cli = struct {
    tmp: testing.TmpDir,
    arena: std.heap.ArenaAllocator,
    root: []const u8,
    config_path: []const u8,
    latch_path: []const u8,
    env: std.process.Environ.Map,

    fn init() !*Cli {
        const c = try testing.allocator.create(Cli);
        errdefer testing.allocator.destroy(c);
        c.tmp = testing.tmpDir(.{});
        c.arena = std.heap.ArenaAllocator.init(testing.allocator);
        const a = c.arena.allocator();
        c.root = try c.tmp.dir.realPathFileAlloc(testing.io, ".", a);
        try c.tmp.dir.createDirPath(testing.io, "ecu");
        try c.tmp.dir.createDirPath(testing.io, "state/bimmer-bridge");
        c.config_path = try std.fs.path.join(a, &.{ c.root, "config.json" });
        c.latch_path = try std.fs.path.join(a, &.{ c.root, "state", "bimmer-bridge", "latch.json" });
        const text = try std.fmt.allocPrint(a, "{{\"ecuPath\": \"{s}/ecu\", \"port\": \"/dev/does-not-exist-ediabasd\"}}", .{c.root});
        try std.Io.Dir.cwd().writeFile(testing.io, .{ .sub_path = c.config_path, .data = text });
        c.env = .init(a);
        try c.env.put("HOME", c.root);
        try c.env.put("XDG_STATE_HOME", try std.fs.path.join(a, &.{ c.root, "state" }));
        try c.env.put("XDG_CONFIG_HOME", try std.fs.path.join(a, &.{ c.root, "no-config-here" }));
        return c;
    }

    fn deinit(c: *Cli) void {
        c.tmp.cleanup();
        c.arena.deinit();
        testing.allocator.destroy(c);
    }

    const Result = struct { code: u8, stdout: []const u8, stderr: []const u8 };

    fn run(c: *Cli, args: []const []const u8) !Result {
        const a = c.arena.allocator();
        // Run in the temp folder, so a relative path the engine is given stays inside it; the
        // executable's path is made absolute first.
        const exe = try std.Io.Dir.cwd().realPathFileAlloc(testing.io, @import("cli_options").exe_path, a);
        const argv = try std.mem.concat(a, []const u8, &.{ &.{exe}, args });
        const r = try std.process.run(a, testing.io, .{ .argv = argv, .environ_map = &c.env, .cwd = .{ .path = c.root } });
        const code = switch (r.term) {
            .exited => |n| n,
            else => return error.NotExited,
        };
        return .{ .code = code, .stdout = r.stdout, .stderr = r.stderr };
    }
};

test "health prints this engine's health as indented JSON and exits 0" {
    const c = try Cli.init();
    defer c.deinit();
    const r = try c.run(&.{ "health", "--config", c.config_path });
    try testing.expectEqual(@as(u8, 0), r.code);
    try testing.expect(std.mem.startsWith(u8, r.stdout, "{\n  \"engine\": \"ediabasd-zig\",\n"));
    const v = try std.json.parseFromSliceLeaky(std.json.Value, c.arena.allocator(), r.stdout, .{});
    try testing.expectEqualStrings("absent", v.object.get("cable").?.object.get("state").?.string);
    try testing.expectEqualStrings("", r.stderr);
}

test "an error response exits 1 and prints the error body" {
    const c = try Cli.init();
    defer c.deinit();
    const r = try c.run(&.{ "describe", "NOPE", "--config", c.config_path });
    try testing.expectEqual(@as(u8, 1), r.code);
    const v = try std.json.parseFromSliceLeaky(std.json.Value, c.arena.allocator(), r.stdout, .{});
    try testing.expectEqualStrings("ecu_not_found", v.object.get("error").?.object.get("code").?.string);
}

test "the other commands reach their methods" {
    const c = try Cli.init();
    defer c.deinit();
    try testing.expectEqual(@as(u8, 0), (try c.run(&.{ "ecus", "X", "--config", c.config_path })).code);
    try testing.expectEqual(@as(u8, 1), (try c.run(&.{ "describe-file", "NOPE", "--table", "T", "--config", c.config_path })).code);
    try testing.expectEqual(@as(u8, 1), (try c.run(&.{ "describe", "NOPE", "JOB", "--filter", "x", "--no-comments", "--config", c.config_path })).code);
    const bad = try c.run(&.{ "describe-file", "NOPE", "--table", "T", "--code", "--config", c.config_path });
    try testing.expectEqual(@as(u8, 1), bad.code);
    try testing.expect(std.mem.indexOf(u8, bad.stdout, "code applies to the job list or one job, not a table.") != null);
}

test "usage errors exit 2" {
    const c = try Cli.init();
    defer c.deinit();
    const unknown = try c.run(&.{"frobnicate"});
    try testing.expectEqual(@as(u8, 2), unknown.code);
    try testing.expect(std.mem.startsWith(u8, unknown.stderr, "ediabasd: unknown command frobnicate\nusage: ediabasd serve"));
    try testing.expectEqualStrings("", unknown.stdout);
    try testing.expectEqual(@as(u8, 2), (try c.run(&.{})).code);
    try testing.expectEqual(@as(u8, 2), (try c.run(&.{"--bogus"})).code);
    try testing.expectEqual(@as(u8, 2), (try c.run(&.{ "health", "--config" })).code);
    try testing.expectEqual(@as(u8, 2), (try c.run(&.{ "health", "x" })).code);
    try testing.expectEqual(@as(u8, 2), (try c.run(&.{"describe"})).code);
}

test "job is a usage error naming the .NET engine" {
    const c = try Cli.init();
    defer c.deinit();
    const r = try c.run(&.{ "job", "X", "Y", "--config", c.config_path });
    try testing.expectEqual(@as(u8, 2), r.code);
    try testing.expect(std.mem.startsWith(u8, r.stderr, "ediabasd: this engine (ediabasd-zig) runs no job; use the .NET engine's ediabasd for job\n"));
    try testing.expectEqualStrings("", r.stdout);
}

test "a config that does not exist exits 78 with the error on stderr" {
    const c = try Cli.init();
    defer c.deinit();
    const missing = try std.fs.path.join(c.arena.allocator(), &.{ c.root, "missing.json" });
    const r = try c.run(&.{ "health", "--config", missing });
    try testing.expectEqual(@as(u8, 78), r.code);
    try testing.expect(std.mem.startsWith(u8, r.stderr, "ediabasd: config: cannot read "));
    try testing.expectEqual(@as(u8, 78), (try c.run(&.{"health"})).code);
    try testing.expectEqual(@as(u8, 78), (try c.run(&.{ "unlatch", "--config", missing })).code);
}

test "unlatch prints the latch, removes it and exits 0; then there is none" {
    const c = try Cli.init();
    defer c.deinit();
    try std.Io.Dir.cwd().writeFile(testing.io, .{ .sub_path = c.latch_path, .data = "not json" });
    const r = try c.run(&.{ "unlatch", "--config", c.config_path });
    try testing.expectEqual(@as(u8, 0), r.code);
    const removed = try std.fmt.allocPrint(c.arena.allocator(), "ediabasd: removed {s}\n", .{c.latch_path});
    try testing.expect(std.mem.endsWith(u8, r.stdout, removed));
    try testing.expect(std.mem.indexOf(u8, r.stdout, "\"reason\": \"latch_file_unreadable\"") != null);
    try testing.expectError(error.FileNotFound, std.Io.Dir.cwd().access(testing.io, c.latch_path, .{}));

    const again = try c.run(&.{ "unlatch", "--config", c.config_path });
    try testing.expectEqual(@as(u8, 0), again.code);
    try testing.expectEqualStrings(try std.fmt.allocPrint(c.arena.allocator(), "ediabasd: not latched ({s})\n", .{c.latch_path}), again.stdout);
}

/// The origin field (the second) of each audit line the engine wrote.
fn auditOrigins(c: *Cli) ![]const []const u8 {
    const a = c.arena.allocator();
    const path = try std.fs.path.join(a, &.{ c.root, "state", "bimmer-bridge", "audit.log" });
    const text = try std.Io.Dir.cwd().readFileAlloc(testing.io, path, a, .unlimited);
    var origins: std.ArrayList([]const u8) = .empty;
    var lines = std.mem.splitScalar(u8, std.mem.trimEnd(u8, text, "\n"), '\n');
    while (lines.next()) |line| {
        var fields = std.mem.splitScalar(u8, line, '\t');
        _ = fields.next();
        try origins.append(a, fields.next() orelse return error.ShortLine);
    }
    return origins.items;
}

test "the audit log tells this engine from the .NET one: zig-cli and zig-stdio" {
    const c = try Cli.init();
    defer c.deinit();
    _ = try c.run(&.{ "ecus", "--config", c.config_path });
    var child = try std.process.spawn(testing.io, .{
        .argv = &.{ @import("cli_options").exe_path, "serve", "--config", c.config_path },
        .environ_map = &c.env,
        .stdin = .pipe,
        .stdout = .ignore,
        .stderr = .ignore,
    });
    defer child.kill(testing.io);
    try child.stdin.?.writeStreamingAll(testing.io, "{\"id\": 1, \"method\": \"ecus\"}\n");
    child.stdin.?.close(testing.io);
    child.stdin = null;
    try testing.expectEqual(std.process.Child.Term{ .exited = 0 }, try child.wait(testing.io));
    const origins = try auditOrigins(c);
    try testing.expectEqual(2, origins.len);
    try testing.expectEqualStrings("zig-cli", origins[0]);
    try testing.expectEqualStrings("zig-stdio", origins[1]);
}

test "with stderr a regular file, each message lands after the one before" {
    const c = try Cli.init();
    defer c.deinit();
    const a = c.arena.allocator();
    // A regular file where the state folder should be: every audit append fails and says so.
    try c.env.put("XDG_STATE_HOME", try std.fs.path.join(a, &.{ c.root, "state-is-a-file" }));
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "state-is-a-file", .data = "" });
    var err_file = try c.tmp.dir.createFile(testing.io, "stderr.txt", .{});
    defer err_file.close(testing.io);
    var child = try std.process.spawn(testing.io, .{
        .argv = &.{ @import("cli_options").exe_path, "serve", "--config", c.config_path },
        .environ_map = &c.env,
        .stdin = .pipe,
        .stdout = .pipe,
        .stderr = .{ .file = err_file },
    });
    defer child.kill(testing.io);
    var buf: [4096]u8 = undefined;
    var reader = child.stdout.?.readerStreaming(testing.io, &buf);
    try child.stdin.?.writeStreamingAll(testing.io, "{\"id\": 1, \"method\": \"ecus\"}\n");
    _ = try reader.interface.takeDelimiterExclusive('\n');
    // A config that no longer parses: a warning from the front, then the audit message again.
    try std.Io.Dir.cwd().writeFile(testing.io, .{ .sub_path = c.config_path, .data = "{ not json" });
    try child.stdin.?.writeStreamingAll(testing.io, "{\"id\": 2, \"method\": \"ecus\"}\n");
    child.stdin.?.close(testing.io);
    child.stdin = null;
    _ = try reader.interface.allocRemaining(a, .unlimited);
    try testing.expectEqual(std.process.Child.Term{ .exited = 0 }, try child.wait(testing.io));

    const text = try c.tmp.dir.readFileAlloc(testing.io, "stderr.txt", a, .unlimited);
    var lines: std.ArrayList([]const u8) = .empty;
    var it = std.mem.splitScalar(u8, std.mem.trimEnd(u8, text, "\n"), '\n');
    while (it.next()) |l| try lines.append(a, l);
    try testing.expectEqual(3, lines.items.len);
    try testing.expect(std.mem.startsWith(u8, lines.items[0], "ediabasd: cannot write the audit log "));
    try testing.expect(std.mem.startsWith(u8, lines.items[1], "ediabasd: warning: "));
    try testing.expect(std.mem.indexOf(u8, lines.items[1], "cannot be re-read") != null);
    try testing.expect(std.mem.startsWith(u8, lines.items[2], "ediabasd: cannot write the audit log "));
}

test "serve answers JSON lines on stdin" {
    const c = try Cli.init();
    defer c.deinit();
    const a = c.arena.allocator();
    var child = try std.process.spawn(testing.io, .{
        .argv = &.{ @import("cli_options").exe_path, "serve", "--config", c.config_path },
        .environ_map = &c.env,
        .stdin = .pipe,
        .stdout = .pipe,
        .stderr = .ignore,
    });
    defer child.kill(testing.io);
    try child.stdin.?.writeStreamingAll(testing.io, "{\"id\": 7, \"method\": \"health\"}\n");
    child.stdin.?.close(testing.io);
    child.stdin = null;
    var buf: [4096]u8 = undefined;
    var reader = child.stdout.?.readerStreaming(testing.io, &buf);
    const out = try reader.interface.allocRemaining(a, .unlimited);
    const term = try child.wait(testing.io);
    try testing.expectEqual(std.process.Child.Term{ .exited = 0 }, term);
    try testing.expect(std.mem.startsWith(u8, out, "{\"id\":7,\"ok\":true,\"result\":{\"engine\":\"ediabasd-zig\","));
    try testing.expectEqual(1, std.mem.count(u8, out, "\n"));
}

test "serve: job and jobs answer no_interpreter, and nothing is left in the state folder" {
    // The compiled installed binary, black-box (fix round 1, S2): whatever main.zig's source
    // says, its front is given no cable, so job and jobs answer no_interpreter, and no latch or
    // variant file is written. Every folder the engine is given is under the test's temp folder,
    // which deinit removes. Waits on the process's own output and exit, never on a time bound.
    const c = try Cli.init();
    defer c.deinit();
    const a = c.arena.allocator();
    try c.env.put("XDG_DATA_HOME", try std.fs.path.join(a, &.{ c.root, "data" }));
    try c.env.put("XDG_CACHE_HOME", try std.fs.path.join(a, &.{ c.root, "cache" }));
    var child = try std.process.spawn(testing.io, .{
        .argv = &.{ @import("cli_options").exe_path, "serve", "--config", c.config_path },
        .environ_map = &c.env,
        .stdin = .pipe,
        .stdout = .pipe,
        .stderr = .ignore,
    });
    defer child.kill(testing.io);
    try child.stdin.?.writeStreamingAll(testing.io,
        \\{"id": 1, "method": "job", "params": {"ecu": "TESTECU", "job": "INFO"}}
        \\{"id": 2, "method": "jobs", "params": {"items": [{"ecu": "TESTECU", "job": "INFO"}]}}
        \\{"id": 3, "method": "job"}
        \\{"id": 4, "method": "jobs"}
        \\
    );
    child.stdin.?.close(testing.io);
    child.stdin = null;
    var buf: [4096]u8 = undefined;
    var reader = child.stdout.?.readerStreaming(testing.io, &buf);
    const out = try reader.interface.allocRemaining(a, .unlimited);
    try testing.expectEqual(std.process.Child.Term{ .exited = 0 }, try child.wait(testing.io));
    var lines = std.mem.splitScalar(u8, std.mem.trimEnd(u8, out, "\n"), '\n');
    var n: usize = 0;
    while (lines.next()) |line| : (n += 1) {
        const v = try std.json.parseFromSliceLeaky(std.json.Value, a, line, .{});
        try testing.expectEqual(@as(i64, @intCast(n + 1)), v.object.get("id").?.integer);
        try testing.expectEqual(false, v.object.get("ok").?.bool);
        const e = v.object.get("error").?.object;
        try testing.expectEqualStrings("ediabas_unavailable", e.get("code").?.string);
        try testing.expectEqualStrings("no_interpreter", e.get("details").?.object.get("reason").?.string);
    }
    try testing.expectEqual(4, n);
    // Nothing but the audit log in the state folder: no latch, no variant cache.
    var dir = try c.tmp.dir.openDir(testing.io, "state/bimmer-bridge", .{ .iterate = true });
    defer dir.close(testing.io);
    var it = dir.iterate();
    while (try it.next(testing.io)) |entry| try testing.expectEqualStrings("audit.log", entry.name);
    for ([_][]const u8{ "data", "cache" }) |sub| {
        if (c.tmp.dir.access(testing.io, sub, .{})) |_| {
            std.debug.print("serve made {s}/\n", .{sub});
            return error.TestUnexpectedResult;
        } else |_| {}
    }
}

test "an argument that is not UTF-8 comes back as a string with U+FFFD" {
    const c = try Cli.init();
    defer c.deinit();
    const r = try c.run(&.{ "describe", "A\xFFB", "--config", c.config_path });
    try testing.expectEqual(@as(u8, 1), r.code);
    try testing.expect(std.mem.indexOf(u8, r.stdout, "\"A\u{FFFD}B\"") != null);
    try testing.expect(std.mem.indexOf(u8, r.stdout, "255") == null);
    _ = try std.json.parseFromSliceLeaky(std.json.Value, c.arena.allocator(), r.stdout, .{});
}

test "a HOME that is not an absolute path is a config error, not a state folder" {
    const c = try Cli.init();
    defer c.deinit();
    try c.env.put("HOME", "rel");
    _ = c.env.swapRemove("XDG_STATE_HOME");
    const r = try c.run(&.{ "health", "--config", c.config_path });
    try testing.expectEqual(@as(u8, 78), r.code);
    try testing.expectEqualStrings("ediabasd: config: no state folder: HOME is not set or not an absolute path, and XDG_STATE_HOME is not an absolute path\n", r.stderr);
    try testing.expectEqualStrings("", r.stdout);
}

test "the installed executable holds no opener of the cable or of a recording, and no test helper or dev tool" {
    // The compiled ediabasd (the artifact `zig build` installs) is read whole and its symbol table
    // searched: what the compiler kept is what the binary can run, whatever the source looks like
    // (a name built at compile time, an import the structure tests in src/root.zig could not
    // follow, a module build.zig wired in). The words are built from pieces, so that this file
    // does not hold them. The scan first finds symbols every build has: without a symbol table
    // (a stripped build) it fails, as it could see nothing. A release build that renames or
    // inlines everything would see less; the tests run on the debug build.
    //
    // Since plan 5, task 10 the front builds the job service, so the binary holds the engine
    // runner, the interpreter, the link and libkline's session methods (send, receive, cancel,
    // and the mode that plays a recording back, which Session's methods switch over): the needles for those were
    // taken out, each because the binary now links it, never to widen to "anything under
    // service". What it must still not hold is any way to a cable or a recording: libkline's
    // device and recording opens and its recording loader, the recording opener under testing/
    // and every other test helper, and the dev tools. main.zig gives the front no cable (the
    // main.zig structure test), so nothing can call an opener; this check keeps one from being
    // linked at all.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const bin = try std.Io.Dir.cwd().readFileAlloc(testing.io, @import("cli_options").exe_path, arena.allocator(), .unlimited);
    try testing.expect(std.mem.indexOf(u8, bin, "front." ++ "Front.dispatch") != null);
    // The scan sees the job service where it is linked.
    try testing.expect(std.mem.indexOf(u8, bin, "engine_runner." ++ "EngineRunner") != null);
    try testing.expect(std.mem.indexOf(u8, bin, "service." ++ "Service.runJob") != null);
    // And libkline's session in the spelling the device needles below use (fix round 1, S6).
    try testing.expect(std.mem.indexOf(u8, bin, "session." ++ "Session.send") != null);
    const needles = [_][]const u8{
        // libkline's recording open and loader (a session plays a recording only through these).
        // Not `recording.Recording`: a closed session frees the recording it may hold, so the
        // Linux build keeps `Recording.deinit`, which opens nothing.
        "open" ++ "Re" ++ "play",
        "recording" ++ ".load",
        // Any open of a libkline session or port, not only the three named below (a later
        // `openFd` too), and the recording writer only an open creates; and any implementation
        // of an Opener (each names its open `openFn`; the field name alone, in DWARF, has no
        // leading dot). Fix round 1, S6: in place of the broad `session.Session.` and
        // `port.Port.` the link now needs.
        "session." ++ "Session.open",
        "port.Po" ++ "rt.open",
        "recording" ++ ".Writer.create",
        "." ++ "openFn",
        // The recording opener under testing/ (any spelling of its name) and the cable over it.
        "re" ++ "play.Re" ++ "play",
        "Re" ++ "play.openSession",
        "cable" ++ "_rig",
        // Every other test helper.
        "scripted" ++ "_runner",
        "link" ++ "_cases",
        "best" ++ "_asm",
        "sgbd" ++ "_builder",
        "job" ++ "_cases",
        "trace" ++ "_follow",
        "coverage" ++ "_model",
        "test" ++ "ing.",
        // The dev tools.
        "listing" ++ ".",
        "run" ++ "_jobs",
        "gate" ++ "_screen",
        "init" ++ "_census",
    };
    var found: usize = 0;
    for (needles) |n| if (std.mem.indexOf(u8, bin, n)) |at| {
        found += 1;
        std.debug.print("the executable holds \"{s}\" at {d}\n", .{ n, at });
    };
    try testing.expectEqual(0, found);
    // And libkline's device opens by their own names (its C entry point among them), the
    // needles of src/testing/symbols.zig, which this file cannot import (main.zig names nothing
    // of testing/).
    for (device_opens) |pieces| {
        const n = try std.mem.concat(arena.allocator(), u8, pieces);
        if (std.mem.indexOf(u8, bin, n)) |at| {
            found += 1;
            std.debug.print("the executable holds \"{s}\" at {d}\n", .{ n, at });
        }
    }
    try testing.expectEqual(0, found);
}

/// libkline's device opens; a test in src/root.zig holds this copy equal to the list in
/// src/testing/symbols.zig, which this file cannot import.
const device_opens = [_][]const []const u8{
    &.{ "session.", "Session.", "open", "Device" },
    &.{ "port.", "Port", ".open" },
    &.{ "kline", "_open" },
};
