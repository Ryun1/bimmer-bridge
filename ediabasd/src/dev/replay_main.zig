//! ediabasd-replay: the Zig engine's command line (src/cli.zig) on a recording in place of the
//! cable, for golden files and engine comparisons, as reference/harness/ediabasd-replay is the .NET engine's.
//! Never installed by `zig build`'s default step; `zig build replay` installs
//! zig-out/dev/ediabasd-replay once every test passes.
//!
//! Its setup: the config keys `replay` and `replayStrict`, the cable src/dev/replay_cable.zig
//! makes from them, and audit origins `replay-zig-stdio` and `replay-zig-cli`. Right after the
//! config loads, before any command (`unlatch` included) touches a file, it refuses (exit 78) a
//! state folder that is not its own, from `stateDir` as from `XDG_STATE_HOME` (rulings P5-F1,
//! P5-R10: replay_cable.zig's head). Everything else (commands, options, exit
//! codes) is the installed binary's.

const std = @import("std");
const ediabasd = @import("ediabasd");
const replay_cable = @import("replay_cable.zig");
const config = ediabasd.config;

/// `noinline`: the canary of this file's symbol check on ediabasd-replay, found by name,
/// ReleaseSafe included.
pub noinline fn main(init: std.process.Init) !u8 {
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
    return ediabasd.cli.run(io, init.gpa, arena, if (argv.len > 0) argv[1..] else argv, env, &stdin.interface, &stdout.interface, &stderr.interface, .{
        .dev_keys = &replay_cable.keys,
        .cable = replay_cable.fromConfig,
        .origin_prefix = "replay-",
        .state_check = replay_cable.stateRefusal,
    });
}

// ---- tests: the built ediabasd-replay, run as a child process -------------------------------

const testing = std.testing;
const Value = std.json.Value;
const link_cases = ediabasd.testing.link_cases;
const opts = @import("cli_options");

/// The names the installed executable's symbol check (src/main.zig) looks for of this build and
/// of what it links to play a recording (the recording opener under testing/, libkline's
/// recording open and loader): each must be in this build's own binary, so that each needle is
/// shown to match what the compiler keeps of it. A test in src/structure_test.zig holds each to be one of
/// main.zig's needles, and each of main.zig's that names this build or the opener to be one of
/// these. libkline's recording writer is not among them since plan 5, task 15: the installed
/// binary links it too, for the device open's `recordDir`.
const dev_build_needles = [_][]const u8{
    "re" ++ "play_cable",
    "Re" ++ "playCable",
    "re" ++ "play_main",
    "from" ++ "Config",
    "re" ++ "play.Re" ++ "play",
    "Re" ++ "play.openSession",
    "open" ++ "Re" ++ "play",
    "recording" ++ ".load",
};

/// policy/cases/golden/job-cases.json, whose fixtures (the SGBDs `zig build fixtures` writes, and the
/// recordings its cases give) these tests run on.
const job_cases = @embedFile("job_cases");

/// The first recording `name`'s case gives, as JSON text; and the first answer it expects.
fn caseRecording(a: std.mem.Allocator, name: []const u8) ![]const u8 {
    return std.json.Stringify.valueAlloc(a, (try caseGiven(a, name)).object.get("recordings").?.array.items[0], .{});
}

fn caseGiven(a: std.mem.Allocator, name: []const u8) !Value {
    return (try caseOf(a, name)).object.get("given").?;
}

fn caseExpect(a: std.mem.Allocator, name: []const u8) !Value {
    return (try caseOf(a, name)).object.get("expect").?.object.get("responses").?.array.items[0];
}

fn caseOf(a: std.mem.Allocator, name: []const u8) !Value {
    const root = try std.json.parseFromSliceLeaky(Value, a, job_cases, .{});
    for (root.object.get("cases").?.array.items) |c| {
        if (std.mem.eql(u8, c.object.get("name").?.string, name)) return c;
    }
    return error.NoSuchCase;
}

/// A temp folder with a config naming the fixtures' Ecu folder and a port that names no device
/// (preflight P5-F2), and an environment whose every folder is in it: HOME, XDG_CONFIG_HOME
/// (holding no config) and XDG_STATE_HOME (`state`, absent until the build makes it).
const Rig = struct {
    tmp: testing.TmpDir,
    arena: std.heap.ArenaAllocator,
    root: []const u8,
    ecu: []const u8,
    config_path: []const u8,
    state_dir: []const u8,
    env: std.process.Environ.Map,

    fn init() !*Rig {
        const r = try testing.allocator.create(Rig);
        errdefer testing.allocator.destroy(r);
        r.tmp = testing.tmpDir(.{});
        r.arena = std.heap.ArenaAllocator.init(testing.allocator);
        const a = r.arena.allocator();
        r.root = try r.tmp.dir.realPathFileAlloc(testing.io, ".", a);
        r.ecu = try std.Io.Dir.cwd().realPathFileAlloc(testing.io, opts.fixtures_ecu, a);
        r.config_path = try std.fs.path.join(a, &.{ r.root, "config.json" });
        r.state_dir = try std.fs.path.join(a, &.{ r.root, "state", "bimmer-bridge" });
        r.env = .init(a);
        try r.env.put("HOME", r.root);
        try r.env.put("XDG_STATE_HOME", try std.fs.path.join(a, &.{ r.root, "state" }));
        try r.env.put("XDG_CONFIG_HOME", try std.fs.path.join(a, &.{ r.root, "no-config-here" }));
        try r.env.put("XDG_DATA_HOME", try std.fs.path.join(a, &.{ r.root, "data" }));
        try r.env.put("XDG_CACHE_HOME", try std.fs.path.join(a, &.{ r.root, "cache" }));
        return r;
    }

    fn deinit(r: *Rig) void {
        r.tmp.cleanup();
        r.arena.deinit();
        testing.allocator.destroy(r);
    }

    /// Writes the config: the Ecu folder, the port, then `extra` (`, "key": value` pairs).
    fn config(r: *Rig, extra: []const u8) !void {
        const a = r.arena.allocator();
        const text = try std.fmt.allocPrint(a, "{{\"ecuPath\": {f}, \"port\": \"/dev/does-not-exist-ediabasd\"{s}}}", .{ std.json.fmt(r.ecu, .{}), extra });
        try std.Io.Dir.cwd().writeFile(testing.io, .{ .sub_path = r.config_path, .data = text });
    }

    /// The config with `"replay"` naming `source` (and `extra`).
    fn replayConfig(r: *Rig, source: []const u8, extra: []const u8) !void {
        const a = r.arena.allocator();
        try r.config(try std.fmt.allocPrint(a, ", \"re" ++ "play\": {f}{s}", .{ std.json.fmt(source, .{}), extra }));
    }

    /// Writes a recording (a JSON array of events) as `sub` under the temp folder; its path.
    fn recording(r: *Rig, sub: []const u8, json: []const u8) ![]const u8 {
        const a = r.arena.allocator();
        if (std.fs.path.dirname(sub)) |d| try r.tmp.dir.createDirPath(testing.io, d);
        var dir = try r.tmp.dir.openDir(testing.io, std.fs.path.dirname(sub) orelse ".", .{});
        defer dir.close(testing.io);
        return link_cases.writeRecording(a, testing.io, dir, std.fs.path.basename(sub), try link_cases.parseEvents(a, json));
    }

    fn path(r: *Rig, sub: []const u8) ![]const u8 {
        return std.fs.path.join(r.arena.allocator(), &.{ r.root, sub });
    }

    const Result = struct { code: u8, stdout: []const u8, stderr: []const u8 };

    fn run(r: *Rig, args: []const []const u8) !Result {
        const a = r.arena.allocator();
        const exe = try std.Io.Dir.cwd().realPathFileAlloc(testing.io, opts.exe_path, a);
        const argv = try std.mem.concat(a, []const u8, &.{ &.{ exe, "--config", r.config_path }, args });
        const res = try std.process.run(a, testing.io, .{ .argv = argv, .environ_map = &r.env, .cwd = .{ .path = r.root } });
        const code = switch (res.term) {
            .exited => |n| n,
            else => return error.NotExited,
        };
        return .{ .code = code, .stdout = res.stdout, .stderr = res.stderr };
    }

    /// `serve` with `input` on stdin; its answer lines parsed. Waits on the process's own output
    /// and exit, never on a time bound.
    fn serve(r: *Rig, input: []const u8) !struct { code: u8, lines: []const Value, stderr: []const u8 } {
        const a = r.arena.allocator();
        const exe = try std.Io.Dir.cwd().realPathFileAlloc(testing.io, opts.exe_path, a);
        var err_file = try r.tmp.dir.createFile(testing.io, "serve-stderr.txt", .{});
        defer err_file.close(testing.io);
        var child = try std.process.spawn(testing.io, .{
            .argv = &.{ exe, "serve", "--config", r.config_path },
            .environ_map = &r.env,
            .cwd = .{ .path = r.root },
            .stdin = .pipe,
            .stdout = .pipe,
            .stderr = .{ .file = err_file },
        });
        defer child.kill(testing.io);
        // A build that refuses to start reads nothing: what it did not read is not an error.
        child.stdin.?.writeStreamingAll(testing.io, input) catch {};
        child.stdin.?.close(testing.io);
        child.stdin = null;
        var buf: [4096]u8 = undefined;
        var reader = child.stdout.?.readerStreaming(testing.io, &buf);
        const out = try reader.interface.allocRemaining(a, .unlimited);
        const code = switch (try child.wait(testing.io)) {
            .exited => |n| n,
            else => return error.NotExited,
        };
        var lines: std.ArrayList(Value) = .empty;
        var it = std.mem.splitScalar(u8, out, '\n');
        while (it.next()) |line| if (line.len > 0) try lines.append(a, try std.json.parseFromSliceLeaky(Value, a, line, .{}));
        return .{ .code = code, .lines = lines.items, .stderr = try r.tmp.dir.readFileAlloc(testing.io, "serve-stderr.txt", a, .unlimited) };
    }

    /// The names in the state folder, sorted.
    fn stateNames(r: *Rig) ![]const []const u8 {
        const a = r.arena.allocator();
        var names: std.ArrayList([]const u8) = .empty;
        var dir = std.Io.Dir.cwd().openDir(testing.io, r.state_dir, .{ .iterate = true }) catch |e| switch (e) {
            error.FileNotFound => return names.items,
            else => return e,
        };
        defer dir.close(testing.io);
        var it = dir.iterate();
        while (try it.next(testing.io)) |entry| try names.append(a, try a.dupe(u8, entry.name));
        std.mem.sort([]const u8, names.items, {}, struct {
            fn lt(_: void, x: []const u8, y: []const u8) bool {
                return std.mem.lessThan(u8, x, y);
            }
        }.lt);
        return names.items;
    }
};

fn get(v: Value, key: []const u8) !Value {
    if (v != .object) return error.NotAnObject;
    return v.object.get(key) orelse error.MissingKey;
}

fn expectJsonEqual(want: Value, got: Value) !void {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    try testing.expectEqualStrings(try std.json.Stringify.valueAlloc(a, want, .{}), try std.json.Stringify.valueAlloc(a, got, .{}));
}

/// A job's printed result without its `durationMs` (an integer the cases do not hold), once its
/// `sent` (S5), printed last, is the job-cases.json response's `want`.
fn jobResult(a: std.mem.Allocator, stdout: []const u8, want: Value) !Value {
    var v = try std.json.parseFromSliceLeaky(Value, a, stdout, .{});
    if (v != .object) return error.NotAnObject;
    try testing.expectEqualStrings("sent", v.object.keys()[v.object.count() - 1]);
    const sent = v.object.fetchOrderedRemove("sent") orelse return error.NoSent;
    try expectJsonEqual(try get(want, "sent"), sent.value);
    const d = v.object.fetchOrderedRemove("durationMs") orelse return error.NoDuration;
    if (d.value != .integer) return error.NoDuration;
    return v;
}

/// The error code of an answer line (or of a command's printed body).
fn errorCode(v: Value) ![]const u8 {
    return (try get(try get(v, "error"), "code")).string;
}

test "ediabasd-replay: a config without replay is a config error" {
    // Review Focus 4: a replay build started with no recording does not start.
    const r = try Rig.init();
    defer r.deinit();
    try r.config("");
    for ([_][]const []const u8{ &.{"health"}, &.{ "job", "FIX_JOB", "STATUS_TYPEN" }, &.{"ecus"} }) |args| {
        const got = try r.run(args);
        try testing.expectEqual(@as(u8, 78), got.code);
        try testing.expectEqualStrings("ediabasd: " ++ replay_cable.replay_required ++ "\n", got.stderr);
        try testing.expectEqualStrings("", got.stdout);
    }
    // Not a string, empty, or a replayStrict that is not a boolean.
    for ([_][]const u8{ ", \"re" ++ "play\": 1", ", \"re" ++ "play\": \"\"", ", \"re" ++ "play\": null" }) |extra| {
        try r.config(extra);
        const got = try r.run(&.{"health"});
        try testing.expectEqual(@as(u8, 78), got.code);
        try testing.expectEqualStrings("ediabasd: " ++ replay_cable.replay_required ++ "\n", got.stderr);
    }
    const empty = try r.recording("empty.jsonl", "[]");
    try r.replayConfig(empty, ", \"re" ++ "playStrict\": \"yes\"");
    const strict = try r.run(&.{"health"});
    try testing.expectEqual(@as(u8, 78), strict.code);
    try testing.expectEqualStrings("ediabasd: " ++ replay_cable.strict_not_boolean ++ "\n", strict.stderr);
    // Any other key is still unknown, with the installed engine's list.
    try r.replayConfig(empty, ", \"other\": 1");
    const other = try r.run(&.{"health"});
    try testing.expectEqual(@as(u8, 78), other.code);
    try testing.expect(std.mem.startsWith(u8, other.stderr, "ediabasd: config: unknown key \"other\" (keys: ecuPath, port, jobTimeoutSeconds, maxJobTimeoutSeconds, reviewedJobs, traceDir, recordDir, latencyMs, stateDir)\n"));
}

test "ediabasd-replay health: engine ediabasd-zig, cable.state replay, port the source, no holders" {
    // And what the tools on main read from it (tools/car-compare.ts --rehearsal, tools/mcp-call.ts,
    // server/src/format.ts, which keys its warning on cable.state): latch null when nothing
    // was refused, and gate.matches true when the telegram rule loaded.
    const r = try Rig.init();
    defer r.deinit();
    const empty = try r.recording("empty.jsonl", "[]");
    try r.replayConfig(empty, "");
    const got = try r.run(&.{"health"});
    try testing.expectEqual(@as(u8, 0), got.code);
    try testing.expectEqualStrings("", got.stderr);
    const a = r.arena.allocator();
    const h = try std.json.parseFromSliceLeaky(Value, a, got.stdout, .{});
    try testing.expectEqualStrings("ediabasd-zig", (try get(h, "engine")).string);
    const c = try get(h, "cable");
    try testing.expectEqual(4, c.object.count());
    try testing.expectEqualStrings("re" ++ "play", (try get(c, "state")).string);
    try testing.expectEqualStrings(empty, (try get(c, "port")).string);
    try testing.expect((try get(c, "latency")) == .null);
    try testing.expectEqual(0, (try get(c, "holders")).array.items.len);
    try testing.expect((try get(h, "latch")) == .null);
    try testing.expectEqual(true, (try get(try get(h, "gate"), "matches")).bool);
    // Its state folder is its own: the marker, and the audit line under this build's origin.
    try testing.expectEqualStrings(r.state_dir, (try get(h, "stateDir")).string);
    const audit = try std.Io.Dir.cwd().readFileAlloc(testing.io, try std.fs.path.join(a, &.{ r.state_dir, "audit.log" }), a, .unlimited);
    try testing.expect(std.mem.indexOf(u8, audit, "\tre" ++ "play-zig-cli\t") != null);
}

test "ediabasd-replay job FIX_JOB STATUS_TYPEN: exit 0 and the sets job-cases.json holds for 'results: every type'" {
    // On a recording of no bytes: the empty replay, on which every open succeeds and nothing
    // answers (STATUS_TYPEN sends nothing).
    const r = try Rig.init();
    defer r.deinit();
    const a = r.arena.allocator();
    try r.tmp.dir.writeFile(testing.io, .{ .sub_path = "none.jsonl", .data = "" });
    try r.replayConfig(try r.path("none.jsonl"), "");
    const got = try r.run(&.{ "job", "FIX_JOB", "STATUS_TYPEN" });
    try testing.expectEqualStrings("", got.stderr);
    try testing.expectEqual(@as(u8, 0), got.code);
    try testing.expect(std.mem.startsWith(u8, got.stdout, "{\n  \"ecu\": \"FIX_JOB\",\n"));
    const want = try caseExpect(a, "results: every type");
    const v = try jobResult(a, got.stdout, want);
    try expectJsonEqual(try get(try get(want, "result"), "sets"), try get(v, "sets"));
    try expectJsonEqual(try get(want, "result"), v);
}

test "ediabasd-replay job: an error response is exit 1; job with one name is usage; --timeout x is usage" {
    const r = try Rig.init();
    defer r.deinit();
    const a = r.arena.allocator();
    try r.tmp.dir.writeFile(testing.io, .{ .sub_path = "none.jsonl", .data = "" });
    try r.replayConfig(try r.path("none.jsonl"), "");
    const raised = try r.run(&.{ "job", "FIX_JOB", "STATUS_FEHLER" });
    try testing.expectEqual(@as(u8, 1), raised.code);
    const v = try std.json.parseFromSliceLeaky(Value, a, raised.stdout, .{});
    try expectJsonEqual(try get(try caseExpect(a, "error: the SGBD raises"), "error"), try get(v, "error"));
    // S5: the error answer says what was sent too, after `error`, as the reference does.
    try testing.expectEqual(2, v.object.count());
    try testing.expectEqualStrings("sent", v.object.keys()[1]);
    try expectJsonEqual(try get(try caseExpect(a, "error: the SGBD raises"), "sent"), try get(v, "sent"));
    for ([_]struct { args: []const []const u8, says: []const u8 }{
        .{ .args = &.{ "job", "FIX_JOB" }, .says = "ediabasd: job needs ECU and JOB\n" },
        .{ .args = &.{ "job", "FIX_JOB", "STATUS_TYPEN", "X" }, .says = "ediabasd: job needs ECU and JOB\n" },
        .{ .args = &.{ "job", "FIX_JOB", "STATUS_TYPEN", "--timeout", "x" }, .says = "ediabasd: --timeout needs a whole number of seconds\n" },
        .{ .args = &.{ "job", "FIX_JOB", "STATUS_TYPEN", "--timeout", "1.5" }, .says = "ediabasd: --timeout needs a whole number of seconds\n" },
        .{ .args = &.{ "job", "FIX_JOB", "STATUS_TYPEN", "--timeout" }, .says = "ediabasd: --timeout needs a value\n" },
    }) |c| {
        const got = try r.run(c.args);
        try testing.expectEqual(@as(u8, 2), got.code);
        try testing.expect(std.mem.startsWith(u8, got.stderr, c.says));
        // This build runs jobs, so its usage names job (Cli.UsageText).
        try testing.expect(std.mem.indexOf(u8, got.stderr, "\n       job ECU JOB [--args A] [--results R] [--timeout N] | health | unlatch   [--config PATH]\n") != null);
        try testing.expectEqualStrings("", got.stdout);
    }
    // A timeout is taken: the request's timeout reaches the service (a job that runs well
    // within it answers as before).
    const timed = try r.run(&.{ "job", "FIX_JOB", "STATUS_TYPEN", "--timeout", " 5 " });
    try testing.expectEqual(@as(u8, 0), timed.code);
}

test "ediabasd-replay job: --args and --results reach the job" {
    // STATUS_ARGS with 1;2 (job-cases.json's "args: plain"), and a results filter ("results: a
    // results filter").
    const r = try Rig.init();
    defer r.deinit();
    const a = r.arena.allocator();
    try r.tmp.dir.writeFile(testing.io, .{ .sub_path = "none.jsonl", .data = "" });
    try r.replayConfig(try r.path("none.jsonl"), "");
    const args = try r.run(&.{ "job", "FIX_JOB", "STATUS_ARGS", "--args", "1;2" });
    try testing.expectEqual(@as(u8, 0), args.code);
    try expectJsonEqual(try get(try caseExpect(a, "args: plain"), "result"), try jobResult(a, args.stdout, try caseExpect(a, "args: plain")));
    const filtered = try r.run(&.{ "job", "FIX_JOB", "STATUS_TYPEN", "--results", "JOB_STATUS" });
    try testing.expectEqual(@as(u8, 0), filtered.code);
    try expectJsonEqual(try get(try caseExpect(a, "results: a results filter"), "result"), try jobResult(a, filtered.stdout, try caseExpect(a, "results: a results filter")));
}

const lesen = "{\"method\": \"job\", \"params\": {\"ecu\": \"FIX_JOB\", \"job\": \"STATUS_LESEN_TEL\"}}";

/// "cable: answered"'s recording with its answer's last two bytes replaced by `tail` (the
/// response's last data byte and its checksum).
fn answeredWith(a: std.mem.Allocator, tail: []const u8) ![]const u8 {
    const rec = try caseRecording(a, "cable: answered");
    return std.mem.replaceOwned(u8, a, rec, "82F1125A805F", try std.mem.concat(a, u8, &.{ "82F1125A", tail }));
}

/// The ANTWORT of an answer line's first set.
fn antwort(v: Value) ![]const u8 {
    return (try get((try get(try get(v, "result"), "sets")).array.items[0], "ANTWORT")).string;
}

test "ediabasd-replay serve: a folder gives one recording per open, in name order, then cable_not_found" {
    // Hidden files and files not named *.jsonl are skipped; a folder named *.jsonl too.
    const r = try Rig.init();
    defer r.deinit();
    const a = r.arena.allocator();
    _ = try r.recording("src/b.jsonl", try answeredWith(a, "8160"));
    _ = try r.recording("src/a.jsonl", try caseRecording(a, "cable: answered"));
    _ = try r.recording("src/.0.jsonl", try answeredWith(a, "8261"));
    _ = try r.recording("src/0.txt", try answeredWith(a, "8362"));
    try r.tmp.dir.createDirPath(testing.io, "src/00.jsonl");
    try r.replayConfig(try r.path("src"), "");
    const got = try r.serve(lesen ++ "\n" ++ lesen ++ "\n" ++ lesen ++ "\n");
    try testing.expectEqual(@as(u8, 0), got.code);
    try testing.expectEqual(3, got.lines.len);
    try testing.expectEqualStrings("82F1125A805F", try antwort(got.lines[0]));
    try testing.expectEqualStrings("82F1125A8160", try antwort(got.lines[1]));
    try testing.expectEqualStrings("cable_not_found", try errorCode(got.lines[2]));
    // Each recording went as recorded: nothing is said of one.
    try testing.expect(std.mem.indexOf(u8, got.stderr, "ediabasd: recording:") == null);
}

test "ediabasd-replay serve: an empty folder answers every open with cable_not_found" {
    const r = try Rig.init();
    defer r.deinit();
    const a = r.arena.allocator();
    try r.tmp.dir.createDirPath(testing.io, "src");
    try r.replayConfig(try r.path("src"), "");
    const got = try r.serve(lesen ++ "\n" ++ lesen ++ "\n");
    try testing.expectEqual(@as(u8, 0), got.code);
    try testing.expectEqual(2, got.lines.len);
    for (got.lines) |l| {
        try expectJsonEqual(try get(try caseExpect(a, "cable: none"), "error"), try get(l, "error"));
        try expectJsonEqual(try get(try caseExpect(a, "cable: none"), "sent"), try get(l, "sent"));
    }
}

test "ediabasd-replay serve: a folder recording libkline refuses at open fails its own open only; the next request takes the next file" {
    // As the .NET build, whose every Live gets a cable of its own (Program.cs, ReplaySource.Next).
    const r = try Rig.init();
    defer r.deinit();
    const a = r.arena.allocator();
    try r.tmp.dir.createDirPath(testing.io, "src");
    try r.tmp.dir.writeFile(testing.io, .{ .sub_path = "src/a.jsonl", .data = "not a recording\n" });
    _ = try r.recording("src/b.jsonl", try caseRecording(a, "cable: answered"));
    try r.replayConfig(try r.path("src"), "");
    const got = try r.serve(lesen ++ "\n" ++ lesen ++ "\n" ++ lesen ++ "\n");
    try testing.expectEqual(@as(u8, 0), got.code);
    try testing.expectEqual(3, got.lines.len);
    try testing.expect(got.lines[0].object.get("error") != null);
    try testing.expectEqualStrings("82F1125A805F", try antwort(got.lines[1]));
    try testing.expectEqualStrings("cable_not_found", try errorCode(got.lines[2]));
}

test "ediabasd-replay: one replay per Live: its sessions say nothing when they close, and the Live says it once when it ends" {
    // P5-R37: the .NET build writes its lines in ReplayCable.Dispose, once per Live
    // (Program.cs), however often a job hangs up and connects again inside it. Two Lives of two
    // sessions each, strict, each session mismatching at its first call: per Live, when it
    // ends, the first mismatch and the events left, once.
    const r = try Rig.init();
    defer r.deinit();
    const path = try r.recording("lines.jsonl",
        \\[{"op": "purge"}, {"op": "dtr", "on": true}]
    );
    var log: std.Io.Writer.Allocating = .init(r.arena.allocator());
    var rc = try replay_cable.ReplayCable.init(testing.io, testing.allocator, path, true, null, &log.writer);
    defer rc.deinit();
    const c = rc.cable();
    for (0..2) |live_n| {
        c.next();
        for (0..2) |_| {
            const got = c.opener.openFn(c.opener.ctx);
            try testing.expect(got == .session);
            _ = got.session.setDtr(false);
            c.opener.closeFn(c.opener.ctx, got.session);
            try testing.expectEqual(2 * live_n, std.mem.count(u8, log.written(), "\n"));
        }
        c.end();
        try testing.expectEqual(2 * (live_n + 1), std.mem.count(u8, log.written(), "ediabasd: recording: "));
        try testing.expect(std.mem.endsWith(u8, log.written(), "ediabasd: recording: 2 events left in lines.jsonl\n"));
    }
}

test "ediabasd-replay: on the empty replay a job that sends opens, and fails for want of an answer, not for want of a cable" {
    const r = try Rig.init();
    defer r.deinit();
    const a = r.arena.allocator();
    try r.tmp.dir.writeFile(testing.io, .{ .sub_path = "none.jsonl", .data = "" });
    try r.replayConfig(try r.path("none.jsonl"), "");
    const got = try r.run(&.{ "job", "FIX_JOB", "STATUS_LESEN_TEL" });
    try testing.expectEqual(@as(u8, 1), got.code);
    const code = try errorCode(try std.json.parseFromSliceLeaky(Value, a, got.stdout, .{}));
    try testing.expect(!std.mem.eql(u8, code, "cable_not_found"));
}

test "ediabasd-replay: a mismatch is said on stderr when the session closes; replayStrict says what was left" {
    const r = try Rig.init();
    defer r.deinit();
    const a = r.arena.allocator();
    // The recording's send is another telegram: a lenient replay mismatches at the send.
    const other = try std.mem.replaceOwned(u8, a, try caseRecording(a, "cable: answered"), "\"8212F11A801F\"}", "\"8212F11A811E\"}");
    const mism = try r.recording("mismatch.jsonl", other);
    try r.replayConfig(mism, "");
    const lenient = try r.run(&.{ "job", "FIX_JOB", "STATUS_LESEN_TEL" });
    try testing.expectEqual(1, std.mem.count(u8, lenient.stderr, "ediabasd: recording: "));
    try testing.expect(std.mem.startsWith(u8, lenient.stderr, "ediabasd: recording: "));
    try testing.expect(std.mem.endsWith(u8, lenient.stderr, "\n"));
    // Lenient and recorded: the recording written lacks that send, and says so (LacksSends).
    try r.tmp.dir.createDirPath(testing.io, "rec-mismatch");
    try r.replayConfig(mism, try std.fmt.allocPrint(a, ", \"recordDir\": {f}", .{std.json.fmt(try r.path("rec-mismatch"), .{})}));
    const recorded_mismatch = try r.run(&.{ "job", "FIX_JOB", "STATUS_LESEN_TEL" });
    try testing.expectEqual(2, std.mem.count(u8, recorded_mismatch.stderr, "ediabasd: recording: "));
    // The mismatch line as before, then this one, then the job's own error line as before.
    const first_end = std.mem.indexOfScalar(u8, lenient.stderr, '\n').? + 1;
    try testing.expectEqualStrings(try std.mem.concat(a, u8, &.{ lenient.stderr[0..first_end], "ediabasd: recording: " ++ replay_cable.lacks_sends ++ "\n", lenient.stderr[first_end..] }), recorded_mismatch.stderr);
    // A whole session, recorded first: a lenient replay with recordDir writes every call, so a
    // strict replay of what it wrote goes as recorded, and says nothing.
    try r.tmp.dir.createDirPath(testing.io, "rec");
    try r.replayConfig(try r.recording("answered.jsonl", try caseRecording(a, "cable: answered")), try std.fmt.allocPrint(a, ", \"recordDir\": {f}", .{std.json.fmt(try r.path("rec"), .{})}));
    try testing.expectEqual(@as(u8, 0), (try r.run(&.{ "job", "FIX_JOB", "STATUS_LESEN_TEL" })).code);
    const recorded = blk: {
        var dir = try r.tmp.dir.openDir(testing.io, "rec", .{ .iterate = true });
        defer dir.close(testing.io);
        var it = dir.iterate();
        const entry = (try it.next(testing.io)) orelse return error.NothingRecorded;
        break :blk try dir.readFileAlloc(testing.io, entry.name, a, .unlimited);
    };
    try r.tmp.dir.writeFile(testing.io, .{ .sub_path = "whole.jsonl", .data = recorded });
    try r.replayConfig(try r.path("whole.jsonl"), ", \"re" ++ "playStrict\": true");
    const whole = try r.run(&.{ "job", "FIX_JOB", "STATUS_LESEN_TEL" });
    try testing.expectEqualStrings("", whole.stderr);
    try testing.expectEqual(@as(u8, 0), whole.code);
    // The same with one event more than the job uses: strict says what was left.
    try r.tmp.dir.writeFile(testing.io, .{ .sub_path = "left.jsonl", .data = try std.mem.concat(a, u8, &.{ recorded, "{\"t_us\":0,\"op\":\"purge\"}\n" }) });
    try r.replayConfig(try r.path("left.jsonl"), ", \"re" ++ "playStrict\": true");
    const strict = try r.run(&.{ "job", "FIX_JOB", "STATUS_LESEN_TEL" });
    try testing.expectEqualStrings("ediabasd: recording: 1 events left in left.jsonl\n", strict.stderr);
    try testing.expectEqual(@as(u8, 0), strict.code);
}

test "ediabasd-replay: recordDir records the replayed session" {
    const r = try Rig.init();
    defer r.deinit();
    const a = r.arena.allocator();
    try r.tmp.dir.createDirPath(testing.io, "rec");
    const src = try r.recording("answered.jsonl", try caseRecording(a, "cable: answered"));
    try r.replayConfig(src, try std.fmt.allocPrint(a, ", \"recordDir\": {f}", .{std.json.fmt(try r.path("rec"), .{})}));
    const got = try r.run(&.{ "job", "FIX_JOB", "STATUS_LESEN_TEL" });
    try testing.expectEqual(@as(u8, 0), got.code);
    var dir = try r.tmp.dir.openDir(testing.io, "rec", .{ .iterate = true });
    defer dir.close(testing.io);
    var it = dir.iterate();
    var n: usize = 0;
    while (try it.next(testing.io)) |entry| {
        n += 1;
        try testing.expect(std.mem.startsWith(u8, entry.name, "kline-") and std.mem.endsWith(u8, entry.name, ".jsonl"));
        const text = try dir.readFileAlloc(testing.io, entry.name, a, .unlimited);
        // The request as sent, and what was received (a strict replay of what was written
        // goes as recorded: the mismatch test).
        try testing.expect(std.mem.indexOf(u8, text, "8212F11A801F") != null);
        try testing.expect(std.mem.indexOf(u8, text, "\"op\":\"recv\"") != null);
    }
    try testing.expectEqual(1, n);
}

test "ediabasd-replay: recordDir inside the Ecu folder or the recording folder is a config error, and nothing is written" {
    const r = try Rig.init();
    defer r.deinit();
    const a = r.arena.allocator();
    // An Ecu folder of this test's own (FIX_JOB's file copied in), so that a refusal that
    // regressed would write here, not into the fixtures every other test reads.
    try r.tmp.dir.createDirPath(testing.io, "ecu");
    const fix_job = try std.Io.Dir.cwd().readFileAlloc(testing.io, try std.fs.path.join(a, &.{ r.ecu, "fix_job.prg" }), a, .unlimited);
    try r.tmp.dir.writeFile(testing.io, .{ .sub_path = "ecu/fix_job.prg", .data = fix_job });
    r.ecu = try r.path("ecu");
    try r.tmp.dir.symLink(testing.io, r.ecu, "ecu-link", .{});
    _ = try r.recording("src/a.jsonl", try caseRecording(a, "cable: answered"));
    for ([_][]const u8{
        try std.fs.path.join(a, &.{ r.ecu, "rec" }),
        r.ecu,
        try r.path("src"),
        try r.path("src/rec"),
        // A link into the Ecu folder is judged by where it leads.
        try r.path("ecu-link"),
    }) |rec| {
        try r.replayConfig(try r.path("src"), try std.fmt.allocPrint(a, ", \"recordDir\": {f}", .{std.json.fmt(rec, .{})}));
        const got = try r.run(&.{ "job", "FIX_JOB", "STATUS_LESEN_TEL" });
        try testing.expectEqual(@as(u8, 78), got.code);
        try testing.expectEqualStrings("ediabasd: " ++ replay_cable.record_inside ++ "\n", got.stderr);
    }
    try testing.expectError(error.FileNotFound, std.Io.Dir.cwd().access(testing.io, try std.fs.path.join(a, &.{ r.ecu, "rec" }), .{}));
    try testing.expectError(error.FileNotFound, r.tmp.dir.access(testing.io, "src/rec", .{}));
    // A recordDir beside the recording file is not inside a recording folder.
    try r.tmp.dir.createDirPath(testing.io, "rec");
    try r.replayConfig(try r.path("src/a.jsonl"), try std.fmt.allocPrint(a, ", \"recordDir\": {f}", .{std.json.fmt(try r.path("rec"), .{})}));
    try testing.expectEqual(@as(u8, 0), (try r.run(&.{ "job", "FIX_JOB", "STATUS_LESEN_TEL" })).code);
}

test "ediabasd-replay serve: a refused frame latches in the state folder and the next line is frame_refused" {
    const r = try Rig.init();
    defer r.deinit();
    const a = r.arena.allocator();
    const given = try caseGiven(a, "refused: a frame the gate refuses fails the job and latches");
    const src = try r.recording("open.jsonl", try std.json.Stringify.valueAlloc(a, given.object.get("recordings").?.array.items[0], .{}));
    try r.replayConfig(src, "");
    const want = (try caseOf(a, "refused: a frame the gate refuses fails the job and latches")).object.get("expect").?;
    const got = try r.serve(
        \\{"id": 1, "method": "job", "params": {"ecu": "FIX_JOB", "job": "STATUS_VERBOTEN"}}
        \\{"id": 2, "method": "job", "params": {"ecu": "FIX_JOB", "job": "STATUS_TYPEN"}}
        \\
    );
    try testing.expectEqual(@as(u8, 0), got.code);
    try testing.expectEqual(2, got.lines.len);
    try expectJsonEqual(try get(want.object.get("responses").?.array.items[0], "error"), try get(got.lines[0], "error"));
    try testing.expectEqualStrings("frame_refused", try errorCode(got.lines[1]));
    try testing.expectEqual(true, (try get(try get(try get(got.lines[1], "error"), "details"), "latched")).bool);
    // The latch is in this build's own state folder, as the reference's case holds it.
    const latch_text = try std.Io.Dir.cwd().readFileAlloc(testing.io, try std.fs.path.join(a, &.{ r.state_dir, "latch.json" }), a, .unlimited);
    const l = try std.json.parseFromSliceLeaky(Value, a, latch_text, .{});
    const wl = want.object.get("latch").?;
    for ([_][]const u8{ "ecu", "job", "what", "reason", "concept", "frame", "frameLength" }) |k| {
        try expectJsonEqual(try get(wl, k), try get(l, k));
    }
}

test "ediabasd-replay: a source that is not a regular file or a folder is refused before anything opens it" {
    // A link (to a good recording), a link to a folder, a device node, a FIFO, a missing path,
    // and in a folder a *.jsonl that is a link: each a config error, nothing opened.
    const r = try Rig.init();
    defer r.deinit();
    const a = r.arena.allocator();
    const good = try r.recording("good.jsonl", try caseRecording(a, "cable: answered"));
    try r.tmp.dir.createDirPath(testing.io, "folder");
    try r.tmp.dir.symLink(testing.io, good, "link.jsonl", .{});
    try r.tmp.dir.symLink(testing.io, try r.path("folder"), "folder-link", .{});
    try r.tmp.dir.createDirPath(testing.io, "linked");
    try r.tmp.dir.symLink(testing.io, good, "linked/a.jsonl", .{});
    const fifo = try std.process.run(a, testing.io, .{ .argv = &.{ "mkfifo", try r.path("fifo.jsonl") } });
    try testing.expectEqual(std.process.Child.Term{ .exited = 0 }, fifo.term);
    // A link written with a trailing slash too (POSIX would follow it).
    for ([_][]const u8{ try r.path("link.jsonl"), try r.path("folder-link"), try r.path("folder-link/"), try r.path("folder-link//"), "/dev/null", try r.path("fifo.jsonl"), try r.path("missing.jsonl"), try r.path("linked") }) |source| {
        try r.replayConfig(source, "");
        const got = try r.run(&.{ "job", "FIX_JOB", "STATUS_LESEN_TEL" });
        try testing.expectEqual(@as(u8, 78), got.code);
        try testing.expectEqualStrings("ediabasd: " ++ replay_cable.replay_required ++ "\n", got.stderr);
        try testing.expectEqualStrings("", got.stdout);
    }
}

test "ediabasd-replay: a recording larger than the bound is a config error naming no content" {
    // A sparse file one byte over the bound (no 64 MiB written), as a source and in a folder.
    const r = try Rig.init();
    defer r.deinit();
    try r.tmp.dir.createDirPath(testing.io, "big");
    for ([_][]const u8{ "big.jsonl", "big/a.jsonl" }) |sub| {
        var f = try r.tmp.dir.createFile(testing.io, sub, .{});
        try f.setLength(testing.io, replay_cable.max_recording_bytes + 1);
        f.close(testing.io);
    }
    for ([_][]const u8{ "big.jsonl", "big" }) |sub| {
        try r.replayConfig(try r.path(sub), "");
        const got = try r.run(&.{"health"});
        try testing.expectEqual(@as(u8, 78), got.code);
        try testing.expectEqualStrings("ediabasd: config: this is a replay build; a recording is larger than 67108864 bytes\n", got.stderr);
    }
    // At the bound exactly: taken.
    var f = try r.tmp.dir.createFile(testing.io, "edge.jsonl", .{});
    try f.setLength(testing.io, replay_cable.max_recording_bytes);
    f.close(testing.io);
    try r.replayConfig(try r.path("edge.jsonl"), "");
    try testing.expectEqual(@as(u8, 0), (try r.run(&.{"health"})).code);
}

test "ediabasd-replay: an empty or absent state folder is claimed with the marker" {
    const r = try Rig.init();
    defer r.deinit();
    const empty = try r.recording("empty.jsonl", "[]");
    try r.replayConfig(empty, "");
    // Absent: made, with the marker.
    try testing.expectEqual(@as(u8, 0), (try r.run(&.{"health"})).code);
    const names = try r.stateNames();
    try testing.expectEqual(2, names.len);
    try testing.expectEqualStrings("audit.log", names[0]);
    try testing.expectEqualStrings(replay_cable.marker, names[1]);
    // Empty: the marker written.
    try r.env.put("XDG_STATE_HOME", try r.path("state2"));
    try r.tmp.dir.createDirPath(testing.io, "state2/bimmer-bridge");
    try testing.expectEqual(@as(u8, 0), (try r.run(&.{"health"})).code);
    try r.tmp.dir.access(testing.io, "state2/bimmer-bridge/" ++ replay_cable.marker, .{});
}

test "ediabasd-replay: a state folder holding the marker is its own; one holding other things and no marker is refused, nothing written" {
    const r = try Rig.init();
    defer r.deinit();
    const empty = try r.recording("empty.jsonl", "[]");
    try r.replayConfig(empty, "");
    try r.tmp.dir.createDirPath(testing.io, "state/bimmer-bridge");
    // Another engine's: a latch and an audit log, no marker. Refused, with the CLI and serve,
    // and unlatch too (which would clear a real latch); nothing is created or changed.
    try r.tmp.dir.writeFile(testing.io, .{ .sub_path = "state/bimmer-bridge/latch.json", .data = "{}" });
    try r.tmp.dir.writeFile(testing.io, .{ .sub_path = "state/bimmer-bridge/audit.log", .data = "x\n" });
    for ([_][]const []const u8{ &.{"health"}, &.{"unlatch"}, &.{ "job", "FIX_JOB", "STATUS_TYPEN" } }) |args| {
        const got = try r.run(args);
        try testing.expectEqual(@as(u8, 78), got.code);
        try testing.expectEqualStrings("ediabasd: " ++ replay_cable.state_not_own ++ "\n", got.stderr);
        try testing.expectEqualStrings("", got.stdout);
    }
    const served = try r.serve("{\"id\": 1, \"method\": \"health\"}\n");
    try testing.expectEqual(@as(u8, 78), served.code);
    try testing.expectEqual(0, served.lines.len);
    const names = try r.stateNames();
    try testing.expectEqual(2, names.len);
    try testing.expectEqualStrings("audit.log", names[0]);
    try testing.expectEqualStrings("latch.json", names[1]);
    try testing.expectEqualStrings("x\n", try r.tmp.dir.readFileAlloc(testing.io, "state/bimmer-bridge/audit.log", r.arena.allocator(), .unlimited));
    // With the marker, the same folder is its own.
    try r.tmp.dir.writeFile(testing.io, .{ .sub_path = "state/bimmer-bridge/" ++ replay_cable.marker, .data = "" });
    try testing.expectEqual(@as(u8, 0), (try r.run(&.{"health"})).code);
}

test "ediabasd-replay: a marker that is a link, or a folder, is not the build's own" {
    const r = try Rig.init();
    defer r.deinit();
    const empty = try r.recording("empty.jsonl", "[]");
    try r.replayConfig(empty, "");
    try r.tmp.dir.createDirPath(testing.io, "state/bimmer-bridge");
    try r.tmp.dir.writeFile(testing.io, .{ .sub_path = "elsewhere", .data = "" });
    try r.tmp.dir.symLink(testing.io, try r.path("elsewhere"), "state/bimmer-bridge/" ++ replay_cable.marker, .{});
    const linked = try r.run(&.{"health"});
    try testing.expectEqual(@as(u8, 78), linked.code);
    try testing.expectEqualStrings("ediabasd: " ++ replay_cable.state_not_own ++ "\n", linked.stderr);
    try testing.expectEqual(1, (try r.stateNames()).len);
    try r.tmp.dir.deleteFile(testing.io, "state/bimmer-bridge/" ++ replay_cable.marker);
    try r.tmp.dir.createDirPath(testing.io, "state/bimmer-bridge/" ++ replay_cable.marker);
    try testing.expectEqual(@as(u8, 78), (try r.run(&.{"health"})).code);
}

test "ediabasd-replay: the default state folder is refused (P5-F1), however XDG_STATE_HOME leads to it, and nothing is made there" {
    const r = try Rig.init();
    defer r.deinit();
    const empty = try r.recording("empty.jsonl", "[]");
    try r.replayConfig(empty, "");
    // XDG_STATE_HOME is HOME/.local/state: the default folder, even when empty or absent.
    try r.env.put("XDG_STATE_HOME", try r.path(".local/state"));
    const default = try r.run(&.{"health"});
    try testing.expectEqual(@as(u8, 78), default.code);
    try testing.expectEqualStrings("ediabasd: " ++ replay_cable.state_required ++ "\n", default.stderr);
    try testing.expectError(error.FileNotFound, r.tmp.dir.access(testing.io, ".local", .{}));
    // The same folder in another letter case, and through a link.
    try r.env.put("XDG_STATE_HOME", try r.path(".LOCAL/State"));
    try testing.expectEqual(@as(u8, 78), (try r.run(&.{"health"})).code);
    try r.tmp.dir.createDirPath(testing.io, ".local/state");
    try r.tmp.dir.symLink(testing.io, try r.path(".local/state"), "via", .{});
    try r.env.put("XDG_STATE_HOME", try r.path("via"));
    try testing.expectEqual(@as(u8, 78), (try r.run(&.{"health"})).code);
    // Unset, empty or relative: HOME's, the default folder.
    _ = r.env.swapRemove("XDG_STATE_HOME");
    try testing.expectEqual(@as(u8, 78), (try r.run(&.{"health"})).code);
    try r.env.put("XDG_STATE_HOME", "");
    try testing.expectEqual(@as(u8, 78), (try r.run(&.{"health"})).code);
    try r.env.put("XDG_STATE_HOME", "state");
    try testing.expectEqual(@as(u8, 78), (try r.run(&.{"health"})).code);
    try testing.expectError(error.FileNotFound, r.tmp.dir.access(testing.io, ".local/state/bimmer-bridge", .{}));
}

test "ediabasd-replay: a stateDir that is the default folder is refused like XDG_STATE_HOME's; its own stateDir needs no XDG_STATE_HOME" {
    const r = try Rig.init();
    defer r.deinit();
    const a = r.arena.allocator();
    const empty = try r.recording("empty.jsonl", "[]");
    // The default folder under HOME, named by stateDir with an XDG_STATE_HOME of its own set.
    const default = try r.path(".local/state/bimmer-bridge");
    try r.replayConfig(empty, try std.fmt.allocPrint(a, ", \"stateDir\": {f}", .{std.json.fmt(default, .{})}));
    const refused = try r.run(&.{"health"});
    try testing.expectEqual(@as(u8, 78), refused.code);
    try testing.expectEqualStrings("ediabasd: " ++ replay_cable.state_required ++ "\n", refused.stderr);
    try testing.expectError(error.FileNotFound, r.tmp.dir.access(testing.io, ".local", .{}));
    // A stateDir of its own, and no XDG_STATE_HOME: it starts, there.
    _ = r.env.swapRemove("XDG_STATE_HOME");
    const own = try r.path("own");
    try r.replayConfig(empty, try std.fmt.allocPrint(a, ", \"stateDir\": {f}", .{std.json.fmt(own, .{})}));
    const got = try r.run(&.{"health"});
    try testing.expectEqualStrings("", got.stderr);
    try testing.expectEqual(@as(u8, 0), got.code);
    const h = try std.json.parseFromSliceLeaky(Value, a, got.stdout, .{});
    try testing.expectEqualStrings(own, (try get(h, "stateDir")).string);
    try testing.expectEqualStrings("config", (try get(h, "stateDirFrom")).string);
    try r.tmp.dir.access(testing.io, "own/" ++ replay_cable.marker, .{});
}

test "ediabasd-replay unlatch: a stateDir that is not its own is refused and its latch.json stays" {
    const r = try Rig.init();
    defer r.deinit();
    const a = r.arena.allocator();
    const empty = try r.recording("empty.jsonl", "[]");
    const latch_text = "{\"what\": \"send\"}";
    // The default folder under HOME, and another engine's folder (no marker), each holding a latch.
    for ([_][]const u8{ ".local/state/bimmer-bridge", "other-engine" }) |sub| {
        try r.tmp.dir.createDirPath(testing.io, sub);
        const latch_sub = try std.fs.path.join(a, &.{ sub, "latch.json" });
        try r.tmp.dir.writeFile(testing.io, .{ .sub_path = latch_sub, .data = latch_text });
        try r.replayConfig(empty, try std.fmt.allocPrint(a, ", \"stateDir\": {f}", .{std.json.fmt(try r.path(sub), .{})}));
        const got = try r.run(&.{"unlatch"});
        try testing.expectEqual(@as(u8, 78), got.code);
        try testing.expectEqualStrings("", got.stdout);
        try testing.expect(std.mem.startsWith(u8, got.stderr, "ediabasd: config: this is a replay build; "));
        try testing.expectEqualStrings(latch_text, try r.tmp.dir.readFileAlloc(testing.io, latch_sub, a, .unlimited));
        try testing.expectError(error.FileNotFound, r.tmp.dir.access(testing.io, try std.fs.path.join(a, &.{ sub, replay_cable.marker }), .{}));
    }
}

test "ediabasd-replay holds no device open, and this test binary neither" {
    const symbols = ediabasd.testing.symbols;
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    try symbols.expectNoDeviceOpen(testing.io, a, opts.exe_path, "re" ++ "play_main.main");
    try symbols.expectNoDeviceOpenInSelf(testing.io, a);
}

test "ediabasd-replay and this test binary call libSystem's memset on macOS" {
    // src/libc_memset.zig's memset in place of compiler_rt's byte loop (src/testing/symbols.zig).
    const symbols = ediabasd.testing.symbols;
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    try symbols.expectLibcMemset(testing.io, a, opts.exe_path);
    try symbols.expectLibcMemset(testing.io, a, try std.process.executablePathAlloc(testing.io, a));
}

test "the installed executable's needles for this build each match this build's binary" {
    // src/main.zig's symbol check refuses these names in the installed ediabasd; here each is
    // found in the binary they name, so a needle that could never match would fail.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const bin = try std.Io.Dir.cwd().readFileAlloc(testing.io, opts.exe_path, arena.allocator(), .unlimited);
    for (dev_build_needles) |n| {
        if (std.mem.indexOf(u8, bin, n) == null) {
            std.debug.print("ediabasd-replay holds no \"{s}\"\n", .{n});
            return error.TestUnexpectedResult;
        }
    }
}
