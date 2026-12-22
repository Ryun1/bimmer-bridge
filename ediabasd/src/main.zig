//! The installed `ediabasd`: the command line of src/cli.zig with the installed binary's setup,
//! whose one field is the cable function: the device (src/service/device.zig), behind the
//! latch, the frame gate's identity and the holder check (plan 5, task 15). No extra config key,
//! the installed audit origins. Nothing here names link, interp, dev or testing, and the only
//! cable made here is the device's (the structure test "main.zig names nothing of link, interp,
//! dev or testing" in src/structure_test.zig, and the symbol check below).
//!
//! The commands, their options and their exit codes are src/cli.zig's.

const std = @import("std");
const ediabasd = @import("ediabasd");
const config = ediabasd.config;
const device = ediabasd.device;

pub fn main(init: std.process.Init) !u8 {
    const io = init.io;
    const arena = init.arena.allocator();
    const argv = try init.minimal.args.toSlice(arena);
    const env: config.Env = .{
        .home = init.environ_map.get("HOME"),
        .xdg_config_home = init.environ_map.get("XDG_CONFIG_HOME"),
        .xdg_state_home = init.environ_map.get("XDG_STATE_HOME"),
    };
    // 64 KiB: a describe answer of 100 KB goes out in two writes, not 26. Every answer line is
    // still flushed at its end (stdio.zig's `write`), so none waits in the buffer.
    var out_buf: [64 * 1024]u8 = undefined;
    var stdout = std.Io.File.stdout().writerStreaming(io, &out_buf);
    var err_buf: [1024]u8 = undefined;
    var stderr = std.Io.File.stderr().writerStreaming(io, &err_buf);
    var in_buf: [4096]u8 = undefined;
    var stdin = std.Io.File.stdin().readerStreaming(io, &in_buf);
    defer stdout.interface.flush() catch {};
    defer stderr.interface.flush() catch {};
    return ediabasd.cli.run(io, init.gpa, arena, if (argv.len > 0) argv[1..] else argv, env, &stdin.interface, &stdout.interface, &stderr.interface, .{ .cable = deviceCable });
}

/// The installed binary's cable (cli.CableFn): the device, given libkline's device open, the
/// holder check, a latch over the state folder's latch.json and the built engine's gate
/// identity. Made once per command (not for `unlatch`), as Cli.Run calls its host factory; it
/// lives as long as the process (`arena`). The latch is read here, never written: the front's
/// own latch writes it. This latch is the device's own, over latch.json: it reads the file, so
/// a refusal the front's latch holds only in memory (its write failed) is not seen here. The
/// front's latch check and the engine runner's `latchedText` are the first lock, over the
/// front's latch, memory included; this one is the second, at the open. ResolvePort's warning
/// goes to stderr (`err`).
fn deviceCable(io: std.Io, gpa: std.mem.Allocator, arena: std.mem.Allocator, cfg: config.Config, err: *std.Io.Writer) anyerror!?device.Cable {
    const l = try arena.create(ediabasd.latch.Latch);
    l.* = .init(io, gpa, try cfg.latchPath(arena), null);
    const d = try arena.create(device.Device);
    d.* = .init(io, gpa, cfg, l, try ediabasd.health.gate(arena), err, device.holders, device.open_device);
    return d.cable();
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

    // `noinline`: the runner's symbol check finds it by name in this test binary, ReleaseSafe
    // included (src/dev/run_main.zig).
    noinline fn init() !*Cli {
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

/// Every file the state folder holds, by name.
fn stateFiles(c: *Cli) ![]const []const u8 {
    var names: std.ArrayList([]const u8) = .empty;
    var dir = try c.tmp.dir.openDir(testing.io, "state/bimmer-bridge", .{ .iterate = true });
    defer dir.close(testing.io);
    var it = dir.iterate();
    while (try it.next(testing.io)) |entry| try names.append(c.arena.allocator(), try c.arena.allocator().dupe(u8, entry.name));
    return names.items;
}

// The job tests below run the compiled installed binary, which can open the device. Each
// request is refused before any open (P5-F2): the config pins `port` to a path that names no
// device, so the configured port is the one that would be opened and no cable lookup is made,
// and the Ecu folder is the test's own empty one. Each test's refusal comes before the service
// would ask for the cable: the usage error before the config is read, the latch before the
// params are looked at, the policy's verdict and the missing file before a job is started.

test "ediabasd job NO_FILE IDENT: ecu_not_found, exit 1" {
    const c = try Cli.init();
    defer c.deinit();
    const r = try c.run(&.{ "job", "NO_FILE", "IDENT", "--config", c.config_path });
    try testing.expectEqual(@as(u8, 1), r.code);
    const v = try std.json.parseFromSliceLeaky(std.json.Value, c.arena.allocator(), r.stdout, .{});
    try testing.expectEqualStrings("ecu_not_found", v.object.get("error").?.object.get("code").?.string);
}

test "ediabasd job with a job the policy refuses: job_not_allowed, exit 1, and nothing in the state folder but audit.log" {
    const c = try Cli.init();
    defer c.deinit();
    const r = try c.run(&.{ "job", "NO_FILE", "FS_LOESCHEN", "--config", c.config_path });
    try testing.expectEqual(@as(u8, 1), r.code);
    const v = try std.json.parseFromSliceLeaky(std.json.Value, c.arena.allocator(), r.stdout, .{});
    try testing.expectEqualStrings("job_not_allowed", v.object.get("error").?.object.get("code").?.string);
    const names = try stateFiles(c);
    try testing.expectEqual(1, names.len);
    try testing.expectEqualStrings("audit.log", names[0]);
}

test "ediabasd job, latched: frame_refused, exit 1" {
    const c = try Cli.init();
    defer c.deinit();
    try std.Io.Dir.cwd().writeFile(testing.io, .{ .sub_path = c.latch_path, .data = "{\"at\":\"2026-12-01T12:00:00Z\",\"ecu\":\"FIX_JOB\",\"job\":\"STATUS_VERBOTEN\",\"what\":\"send\",\"reason\":\"service\",\"concept\":\"010F\",\"frame\":\"83 12 F1 14 FF FF 98\",\"frameLength\":7}" });
    // An allowed job on a file that is not there: the latch answers first, before the params.
    const r = try c.run(&.{ "job", "NO_FILE", "IDENT", "--config", c.config_path });
    try testing.expectEqual(@as(u8, 1), r.code);
    const v = try std.json.parseFromSliceLeaky(std.json.Value, c.arena.allocator(), r.stdout, .{});
    try testing.expectEqualStrings("frame_refused", v.object.get("error").?.object.get("code").?.string);
    // The latch is the one written, untouched.
    try testing.expect(std.mem.indexOf(u8, try std.Io.Dir.cwd().readFileAlloc(testing.io, c.latch_path, c.arena.allocator(), .unlimited), "STATUS_VERBOTEN") != null);
}

test "ediabasd job, latched in the config's stateDir: frame_refused, though the environment's state folder holds no latch" {
    // PR #94's stateDir on the binary that opens the device: the latch the front and the device
    // read is the config's (cfg.latchPath, as deviceCable makes the device's latch), not the
    // environment's, which here is empty.
    const c = try Cli.init();
    defer c.deinit();
    const a = c.arena.allocator();
    try c.tmp.dir.createDirPath(testing.io, "own-state");
    const own = try std.fs.path.join(a, &.{ c.root, "own-state" });
    const own_latch = try std.fs.path.join(a, &.{ own, "latch.json" });
    try std.Io.Dir.cwd().writeFile(testing.io, .{ .sub_path = own_latch, .data = "{\"at\":\"2026-12-01T12:00:00Z\",\"ecu\":\"FIX_JOB\",\"job\":\"STATUS_VERBOTEN\",\"what\":\"send\",\"reason\":\"service\",\"concept\":\"010F\",\"frame\":\"83 12 F1 14 FF FF 98\",\"frameLength\":7}" });
    const text = try std.fmt.allocPrint(a, "{{\"ecuPath\": \"{s}/ecu\", \"port\": \"/dev/does-not-exist-ediabasd\", \"stateDir\": \"{s}\"}}", .{ c.root, own });
    try std.Io.Dir.cwd().writeFile(testing.io, .{ .sub_path = c.config_path, .data = text });
    const h = try c.run(&.{ "health", "--config", c.config_path });
    const hv = try std.json.parseFromSliceLeaky(std.json.Value, a, h.stdout, .{});
    try testing.expectEqualStrings(own_latch, hv.object.get("latchPath").?.string);
    try testing.expectError(error.FileNotFound, std.Io.Dir.cwd().access(testing.io, c.latch_path, .{}));
    const r = try c.run(&.{ "job", "NO_FILE", "IDENT", "--config", c.config_path });
    try testing.expectEqual(@as(u8, 1), r.code);
    const v = try std.json.parseFromSliceLeaky(std.json.Value, a, r.stdout, .{});
    try testing.expectEqualStrings("frame_refused", v.object.get("error").?.object.get("code").?.string);
}

test "ediabasd job with one name is usage, exit 2" {
    // Cli.cs:108-121: before the config is read, so nothing is written.
    const c = try Cli.init();
    defer c.deinit();
    for ([_][]const []const u8{
        &.{ "job", "TESTECU", "--config", c.config_path },
        &.{ "job", "--config", c.config_path },
        &.{ "job", "A", "B", "C", "--config", c.config_path },
        &.{ "job", "TESTECU", "INFO", "--timeout", "x", "--config", c.config_path },
    }) |args| {
        const r = try c.run(args);
        try testing.expectEqual(@as(u8, 2), r.code);
        try testing.expect(std.mem.endsWith(u8, r.stderr, "       job ECU JOB [--args A] [--results R] [--timeout N] | health | unlatch   [--config PATH]\n"));
        try testing.expectEqualStrings("", r.stdout);
    }
    try testing.expectEqual(0, (try stateFiles(c)).len);
}

test "ediabasd: a config that names a recording is still a config error" {
    // Anti-goal 2, on the binary that can now open the device: the dev build's two keys are
    // unknown keys to the installed binary, as to the .NET ediabasd, for every command that
    // reads the config, `job` among them. Their names are built from pieces, so that this file
    // does not hold the word.
    const c = try Cli.init();
    defer c.deinit();
    const a = c.arena.allocator();
    const word = "re" ++ "play";
    const keys = "ecuPath, port, jobTimeoutSeconds, maxJobTimeoutSeconds, reviewedJobs, traceDir, recordDir, latencyMs, stateDir";
    for ([_][]const u8{ word, word ++ "Strict" }) |key| {
        const value = if (std.mem.endsWith(u8, key, "Strict")) "true" else "\"/nowhere/r.jsonl\"";
        const text = try std.fmt.allocPrint(a, "{{\"ecuPath\": \"{s}/ecu\", \"port\": \"/dev/does-not-exist-ediabasd\", \"{s}\": {s}}}", .{ c.root, key, value });
        try std.Io.Dir.cwd().writeFile(testing.io, .{ .sub_path = c.config_path, .data = text });
        for ([_][]const []const u8{ &.{ "health", "--config", c.config_path }, &.{ "serve", "--config", c.config_path }, &.{ "job", "TESTECU", "IDENT", "--config", c.config_path } }) |args| {
            const r = try c.run(args);
            try testing.expectEqual(@as(u8, 78), r.code);
            try testing.expectEqualStrings(try std.fmt.allocPrint(a, "ediabasd: config: unknown key \"{s}\" (keys: " ++ keys ++ ")\n", .{key}), r.stderr);
            try testing.expectEqualStrings("", r.stdout);
        }
    }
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

test "the installed executable holds the device opener and no opener of a recording, and no test helper or dev tool" {
    // The compiled ediabasd (the artifact `zig build` installs) is read whole and its symbol table
    // searched: what the compiler kept is what the binary can run, whatever the source looks like
    // (a name built at compile time, an import the structure tests in src/structure_test.zig could not
    // follow, a module build.zig wired in). The words are built from pieces, so that this file
    // does not hold them. The scan first finds symbols every build has: without a symbol table
    // (a stripped build) it fails, as it could see nothing. A release build inlines a function
    // into its caller, and its name is gone: libkline's opens and Service.runJob are `noinline`,
    // so this sees in ReleaseSafe what it sees in Debug (src/testing/symbols.zig).
    //
    // Since plan 5, task 15 the binary opens the device: it holds libkline's session open of a
    // device and the port's open under it, the recording writer that open makes for recordDir,
    // and the device opener (service/device.zig), whose open is the one implementation of an
    // Opener it holds. The needles for those were taken out, each because the binary now links
    // it. What it must still not hold is any way to a recording in place of the cable
    // (libkline's opens of a recording and its recording loader, the recording opener under
    // testing/), libkline's C entry point that opens a device, every other test helper, and
    // the dev tools.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const bin = try std.Io.Dir.cwd().readFileAlloc(testing.io, @import("cli_options").exe_path, a, .unlimited);
    try testing.expect(std.mem.indexOf(u8, bin, "front." ++ "Front.dispatch") != null);
    // The scan sees the job service where it is linked.
    try testing.expect(std.mem.indexOf(u8, bin, "engine_runner." ++ "EngineRunner") != null);
    try testing.expect(std.mem.indexOf(u8, bin, "service." ++ "Service.runJob") != null);
    // And libkline's session in the spelling the device needles below use (fix round 1, S6).
    try testing.expect(std.mem.indexOf(u8, bin, "session." ++ "Session.send") != null);
    // The device opener is linked, and its open is libkline's session open of a device.
    try testing.expect(std.mem.indexOf(u8, bin, "device." ++ "Device.openFn") != null);
    try testing.expect(std.mem.indexOf(u8, bin, try std.mem.concat(a, u8, device_opens[0])) != null);
    // Every implementation of an Opener the binary holds (each names its open `openFn`; the
    // field name alone, in DWARF, has no leading dot) is the device opener's.
    var found: usize = 0;
    const open_symbol = "." ++ "openFn";
    var at: usize = 0;
    while (std.mem.indexOfPos(u8, bin, at, open_symbol)) |i| : (at = i + 1) {
        const owner = "device." ++ "Device";
        if (i >= owner.len and std.mem.eql(u8, bin[i - owner.len .. i], owner)) continue;
        found += 1;
        std.debug.print("the executable holds an opener other than the device's at {d}: {s}\n", .{ i, bin[i -| 40..i] });
    }
    try testing.expectEqual(0, found);
    const needles = [_][]const u8{
        // libkline's opens of a recording and its recording loader (a session plays a recording
        // only through these).
        "open" ++ "Re" ++ "play",
        "recording" ++ ".load",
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
        // The dev build on a recording (src/dev/): its cable, its main, and the cable's maker
        // (task 11). Held to the compiled dev build by its own tests, which find each there.
        "re" ++ "play_cable",
        "Re" ++ "playCable",
        "re" ++ "play_main",
        "from" ++ "Config",
    };
    for (needles) |n| if (std.mem.indexOf(u8, bin, n)) |i| {
        found += 1;
        std.debug.print("the executable holds \"{s}\" at {d}\n", .{ n, i });
    };
    try testing.expectEqual(0, found);
    // libkline's C entry point that opens a device (the last of src/testing/symbols.zig's
    // needles, which this file cannot import: main.zig names nothing of testing/) is not linked:
    // the binary opens the device through the session, as service/device.zig names it.
    const c_open = try std.mem.concat(a, u8, device_opens[2]);
    if (std.mem.indexOf(u8, bin, c_open)) |i| {
        std.debug.print("the executable holds \"{s}\" at {d}\n", .{ c_open, i });
        return error.TestUnexpectedResult;
    }
}

/// libkline's device opens; a test in src/structure_test.zig holds this copy equal to the list in
/// src/testing/symbols.zig, which this file cannot import.
const device_opens = [_][]const []const u8{
    &.{ "session.", "Session.", "open", "Device" },
    &.{ "port.", "Port", ".open" },
    &.{ "kline", "_open" },
};
