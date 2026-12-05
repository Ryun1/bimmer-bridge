//! ediabasd-run: the Zig interpreter's developer runner. Never installed by `zig build`'s default
//! step; `zig build runner` installs zig-out/dev/ediabasd-run.
//!
//!     ediabasd-run listing FILE                    BESTDIS's listing of one SGBD to stdout
//!     ediabasd-run listing-hashes DIR --out FILE   one line per .prg/.grp of DIR, as
//!                                                  `census listing-hashes` writes them
//!     ediabasd-run follow STEPS.gz --ecu DIR [--trace DIR]
//!                                                  the interpreter core held to a steps file
//!                                                  (dev/golden/trace-*.txt.gz), step by step
//!
//! Exit 0 ok (for follow: no mismatch), 1 an error (for follow: a mismatch), 2 usage. Nothing
//! here opens a port or talks to a car.

const std = @import("std");
const ediabasd = @import("ediabasd");
const listing = ediabasd.dev.listing;
const trace_follow = ediabasd.testing.trace_follow;
const container = ediabasd.interp.container;
const Allocator = std.mem.Allocator;

const exit_ok = 0;
const exit_error = 1;
const exit_usage = 2;

/// The largest file read, as the SGBD reader's limit.
const max_file_bytes = ediabasd.sgbd.max_file_bytes;

const usage_text =
    \\usage: ediabasd-run listing FILE
    \\       ediabasd-run listing-hashes DIR --out FILE
    \\       ediabasd-run follow STEPS.gz --ecu DIR [--jobs FILE] [--interface offline|capture] [--trace DIR]
    \\
    \\listing: upstream BESTDIS's listing of one SGBD to stdout, its bytes as BESTDIS writes them (Windows-1252).
    \\listing-hashes: one line per .prg/.grp of DIR (extension in any case), written to FILE,
    \\  "<sha256 of the listing, lower-case hex>  <file name>\n" or "error  <file name>\n" for a file
    \\  whose layout is refused or that BESTDIS throws on (the reason goes to stderr as
    \\  "<file name>: <reason>", never into FILE). Lines are sorted by the file name as on disk, by byte.
    \\  FILE must not be inside DIR.
    \\follow: runs the jobs of a steps file (dev/coverage/TraceSteps.cs, as dev/golden/trace-offline.txt.gz)
    \\  on the Zig interpreter over the SGBDs of --ecu DIR (its EcuPath, and the folder fopen reads),
    \\  every trace line held to the file's with the folder as <ECU>, and fix_files' FILE_OUTSIDE to
    \\  what this engine does (decision C, README D22). Prints a line per run ("NAME: N steps", or
    \\  "NAME: the trace ends inside a job, after N steps"), then the totals; at a mismatch, both
    \\  lines, and exit 1.
    \\  --jobs FILE: the job list the steps file was traced from (dev/coverage/*.json). The engine
    \\  runs each run's jobs from it, with its config and results requests, and decides itself
    \\  which jobs run (INITIALISIERUNG, ENDE, IDENTIFIKATION, the virtual jobs); the file's job
    \\  and end lines are compared too, and their counts printed before the totals. Without it,
    \\  each job the steps file names runs on the job host, with no results request.
    \\  --interface: the interface each run gets, fresh, as the trace's (default offline).
    \\  --trace DIR: each run's lines as the Zig engine wrote them, to DIR/<run>.trc, for
    \\  `node dev/trace-diff.ts` against the .NET engine's (dev/coverage run --trace).
    \\
;

pub fn main(init: std.process.Init) !u8 {
    const io = init.io;
    const arena = init.arena.allocator();
    const argv = try init.minimal.args.toSlice(arena);
    var out_buf: [64 * 1024]u8 = undefined;
    var stdout = std.Io.File.stdout().writerStreaming(io, &out_buf);
    var err_buf: [1024]u8 = undefined;
    var stderr = std.Io.File.stderr().writerStreaming(io, &err_buf);
    defer stdout.interface.flush() catch {};
    defer stderr.interface.flush() catch {};
    return run(io, init.gpa, if (argv.len > 0) argv[1..] else argv, &stdout.interface, &stderr.interface);
}

/// Parses `args` (without the program name), runs the command, returns the exit code.
pub fn run(io: std.Io, gpa: Allocator, args: []const []const u8, out: *std.Io.Writer, err: *std.Io.Writer) !u8 {
    if (args.len == 0) return usage(err, "no command", .{});
    const command = args[0];
    if (std.mem.eql(u8, command, "listing")) {
        if (args.len != 2) return usage(err, "listing needs FILE", .{});
        return listingCommand(io, gpa, args[1], out, err);
    }
    if (std.mem.eql(u8, command, "listing-hashes")) {
        var dir: ?[]const u8 = null;
        var out_file: ?[]const u8 = null;
        var i: usize = 1;
        while (i < args.len) : (i += 1) {
            if (std.mem.eql(u8, args[i], "--out")) {
                if (i + 1 >= args.len or out_file != null) return usage(err, "--out needs one FILE", .{});
                i += 1;
                out_file = args[i];
            } else if (dir == null) {
                dir = args[i];
            } else return usage(err, "listing-hashes takes one DIR", .{});
        }
        if (dir == null or out_file == null) return usage(err, "listing-hashes needs DIR and --out FILE", .{});
        return listingHashes(io, gpa, dir.?, out_file.?, out, err);
    }
    if (std.mem.eql(u8, command, "follow")) {
        var steps: ?[]const u8 = null;
        var ecu: ?[]const u8 = null;
        var trace: ?[]const u8 = null;
        var jobs: ?[]const u8 = null;
        var interface: ?[]const u8 = null;
        var i: usize = 1;
        while (i < args.len) : (i += 1) {
            const slot: ?*?[]const u8 = if (std.mem.eql(u8, args[i], "--ecu"))
                &ecu
            else if (std.mem.eql(u8, args[i], "--trace"))
                &trace
            else if (std.mem.eql(u8, args[i], "--jobs"))
                &jobs
            else if (std.mem.eql(u8, args[i], "--interface"))
                &interface
            else
                null;
            if (slot) |s| {
                if (i + 1 >= args.len or s.* != null) return usage(err, "{s} needs one value", .{args[i]});
                i += 1;
                s.* = args[i];
            } else if (steps == null) {
                steps = args[i];
            } else return usage(err, "follow takes one STEPS.gz", .{});
        }
        if (steps == null or ecu == null) return usage(err, "follow needs STEPS.gz and --ecu DIR", .{});
        const kind: trace_follow.Interface = if (interface) |name|
            std.meta.stringToEnum(trace_follow.Interface, name) orelse return usage(err, "--interface is offline or capture, not {s}", .{name})
        else
            .offline;
        return followCommand(io, gpa, .{ .steps = steps.?, .ecu = ecu.?, .trace = trace, .jobs = jobs, .interface = kind }, trace_follow.max_steps_text, out, err);
    }
    return usage(err, "unknown command {s}", .{command});
}

fn usage(err: *std.Io.Writer, comptime fmt: []const u8, args: anytype) !u8 {
    try err.print("ediabasd-run: " ++ fmt ++ "\n" ++ usage_text, args);
    try err.flush();
    return exit_usage;
}

fn listingCommand(io: std.Io, gpa: Allocator, path: []const u8, out: *std.Io.Writer, err: *std.Io.Writer) !u8 {
    var arena_state = std.heap.ArenaAllocator.init(gpa);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    const name = std.fs.path.basename(path);
    const data = std.Io.Dir.cwd().readFileAlloc(io, path, arena, .limited(max_file_bytes + 1)) catch |e| {
        try err.print("ediabasd-run: cannot read {s}: {s}\n", .{ path, @errorName(e) });
        try err.flush();
        return exit_error;
    };
    // Whole before any of it is written: a refused file writes nothing to stdout.
    var text: std.Io.Writer.Allocating = .init(arena);
    var diag: listing.Diagnostic = .{};
    listOne(&text.writer, arena, data, &diag) catch |e| {
        try err.print("ediabasd-run: {s}: {s}\n", .{ name, reason(e, &diag) });
        try err.flush();
        return exit_error;
    };
    try out.writeAll(text.written());
    try out.flush();
    return exit_ok;
}

/// listing.write, and NotSgbd for a file larger than max_file_bytes.
fn listOne(w: *std.Io.Writer, arena: Allocator, data: []const u8, diag: *listing.Diagnostic) listing.Error!void {
    if (data.len > max_file_bytes) {
        diag.message = try std.fmt.allocPrint(arena, "the file is larger than {d} bytes", .{max_file_bytes});
        return error.NotSgbd;
    }
    return listing.writeDiagnosed(w, arena, data, diag);
}

fn reason(e: anyerror, diag: *const listing.Diagnostic) []const u8 {
    return if (e == error.NotSgbd) diag.message else @errorName(e);
}

/// SgbdFiles.Find (dev/census/ConceptCensus.cs): the regular files at DIR's top level whose
/// extension is .prg or .grp in any case (Path.GetExtension, from the last dot).
fn isSgbdName(name: []const u8) bool {
    const dot = std.mem.lastIndexOfScalar(u8, name, '.') orelse return false;
    const ext = name[dot..];
    return std.ascii.eqlIgnoreCase(ext, ".prg") or std.ascii.eqlIgnoreCase(ext, ".grp");
}

fn byName(_: void, a: []const u8, b: []const u8) bool {
    return std.mem.order(u8, a, b) == .lt;
}

fn listingHashes(io: std.Io, gpa: Allocator, dir_arg: []const u8, out_arg: []const u8, out: *std.Io.Writer, err: *std.Io.Writer) !u8 {
    var arena_state = std.heap.ArenaAllocator.init(gpa);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    const cwd = std.Io.Dir.cwd();

    var dir = cwd.openDir(io, dir_arg, .{ .iterate = true }) catch {
        try err.print("ediabasd-run: no such folder: {s}\n", .{dir_arg});
        try err.flush();
        return exit_error;
    };
    defer dir.close(io);
    const dir_path = try dir.realPathFileAlloc(io, ".", arena);
    // --out as an absolute path: its folder resolved, its name kept.
    const out_dir_path = cwd.realPathFileAlloc(io, std.fs.path.dirname(out_arg) orelse ".", arena) catch {
        try err.print("ediabasd-run: no folder for --out: {s}\n", .{out_arg});
        try err.flush();
        return exit_error;
    };
    const out_path = try std.fs.path.join(arena, &.{ out_dir_path, std.fs.path.basename(out_arg) });
    if (isInside(dir_path, out_dir_path)) {
        try err.print("ediabasd-run: --out must not be inside the folder it reads: {s}\n", .{out_path});
        try err.flush();
        return exit_usage;
    }

    var names: std.ArrayList([]const u8) = .empty;
    var it = dir.iterate();
    while (try it.next(io)) |entry| {
        if (!isSgbdName(entry.name)) continue;
        const regular = switch (entry.kind) {
            .file => true,
            .sym_link, .unknown => (dir.statFile(io, entry.name, .{}) catch continue).kind == .file,
            else => false,
        };
        if (regular) try names.append(arena, try arena.dupe(u8, entry.name));
    }
    // Path.GetFileName with StringComparer.Ordinal: UTF-16 code units, the same order as UTF-8
    // bytes for names without characters beyond U+FFFF.
    std.mem.sort([]const u8, names.items, {}, byName);

    var text: std.ArrayList(u8) = .empty;
    var errors: usize = 0;
    for (names.items) |name| {
        var file_arena = std.heap.ArenaAllocator.init(gpa);
        defer file_arena.deinit();
        const fa = file_arena.allocator();
        var diag: listing.Diagnostic = .{};
        const hash = hashOne(io, fa, dir, name, &diag) catch |e| {
            errors += 1;
            try text.print(arena, "error  {s}\n", .{name});
            try err.print("{s}: {s}\n", .{ name, reason(e, &diag) });
            continue;
        };
        try text.print(arena, "{s}  {s}\n", .{ &hash, name });
    }
    try err.flush();
    cwd.writeFile(io, .{ .sub_path = out_path, .data = text.items }) catch |e| {
        try err.print("ediabasd-run: cannot write {s}: {s}\n", .{ out_path, @errorName(e) });
        try err.flush();
        return exit_error;
    };
    try out.print("{d} files, {d} errors: {s}\n", .{ names.items.len, errors, out_path });
    try out.flush();
    return exit_ok;
}

/// Whether the resolved absolute path `path` is the folder `dir` or inside it. `dir` ends in a
/// separator only when it is the root, which holds every path.
fn isInside(dir: []const u8, path: []const u8) bool {
    if (!std.mem.startsWith(u8, path, dir)) return false;
    if (path.len == dir.len) return true;
    if (dir.len > 0 and dir[dir.len - 1] == '/') return true;
    return path[dir.len] == '/';
}

/// The sha256 of one file's listing, streamed (a listing is never held whole).
fn hashOne(io: std.Io, arena: Allocator, dir: std.Io.Dir, name: []const u8, diag: *listing.Diagnostic) ![64]u8 {
    const data = dir.readFileAlloc(io, name, arena, .limited(max_file_bytes + 1)) catch |e| switch (e) {
        error.StreamTooLong => {
            diag.message = try std.fmt.allocPrint(arena, "the file is larger than {d} bytes", .{max_file_bytes});
            return error.NotSgbd;
        },
        else => return e,
    };
    var buf: [64 * 1024]u8 = undefined;
    var hashing: std.Io.Writer.Hashing(std.crypto.hash.sha2.Sha256) = .init(&buf);
    try listOne(&hashing.writer, arena, data, diag);
    try hashing.writer.flush();
    return std.fmt.bytesToHex(hashing.hasher.finalResult(), .lower);
}

/// The largest steps file read (gzipped).
const max_steps_bytes = 256 << 20;

/// follow's arguments: the paths as given, and the interface.
const FollowArgs = struct {
    steps: []const u8,
    ecu: []const u8,
    trace: ?[]const u8 = null,
    jobs: ?[]const u8 = null,
    interface: trace_follow.Interface = .offline,
};

/// `max_text`: the most bytes the steps file may gunzip to (trace_follow.max_steps_text; a test
/// passes a small one).
fn followCommand(io: std.Io, gpa: Allocator, args: FollowArgs, max_text: usize, out: *std.Io.Writer, err: *std.Io.Writer) !u8 {
    const steps_path = args.steps;
    const ecu_path = args.ecu;
    const trace_path = args.trace;
    var arena_state = std.heap.ArenaAllocator.init(gpa);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    const cwd = std.Io.Dir.cwd();

    const gz = cwd.readFileAlloc(io, steps_path, arena, .limited(max_steps_bytes)) catch |e| {
        try err.print("ediabasd-run: cannot read {s}: {s}\n", .{ steps_path, @errorName(e) });
        try err.flush();
        return exit_error;
    };
    const text = trace_follow.gunzipMax(arena, gz, max_text) catch |e| {
        if (e == error.StepsTooLarge)
            try err.print("ediabasd-run: {s}: the steps file expands to more than {d} bytes\n", .{ steps_path, max_text })
        else
            try err.print("ediabasd-run: {s}: {s}\n", .{ steps_path, @errorName(e) });
        try err.flush();
        return exit_error;
    };
    var ecu = cwd.openDir(io, ecu_path, .{ .iterate = true }) catch {
        try err.print("ediabasd-run: no such folder: {s}\n", .{ecu_path});
        try err.flush();
        return exit_error;
    };
    defer ecu.close(io);
    var traces: ?TraceFiles = null;
    if (trace_path) |p| {
        traces = .{ .io = io, .dir = cwd.createDirPathOpen(io, p, .{}) catch |e| {
            try err.print("ediabasd-run: cannot make the folder {s}: {s}\n", .{ p, @errorName(e) });
            try err.flush();
            return exit_error;
        } };
    }
    defer if (traces) |*t| t.dir.close(io);
    // A run still open when following ends in an error keeps the lines written so far. The follower
    // ends each run itself otherwise, a mismatch included, and a second end does nothing.
    defer if (traces) |*t| TraceFiles.end(t) catch {};

    var loader: container.DirLoader = .{ .io = io, .dir = ecu };
    const sink: ?trace_follow.TraceSink = if (traces) |*t| t.sink() else null;
    // The folder's real path is the EcuPath: the steps file's <ECU> stands for it, and fopen
    // opens files under it (decision C).
    const real = ecu.realPathFileAlloc(io, ".", arena) catch |e| {
        try err.print("ediabasd-run: {s}: {s}\n", .{ ecu_path, @errorName(e) });
        try err.flush();
        return exit_error;
    };
    var list: ?[]const ediabasd.testing.coverage_model.CoverageRun = null;
    if (args.jobs) |p| {
        const json = cwd.readFileAlloc(io, p, arena, .limited(max_file_bytes)) catch |e| {
            try err.print("ediabasd-run: cannot read {s}: {s}\n", .{ p, @errorName(e) });
            try err.flush();
            return exit_error;
        };
        list = ediabasd.testing.coverage_model.readJobList(arena, json) catch |e| {
            try err.print("ediabasd-run: {s}: not a job list: {s}\n", .{ p, @errorName(e) });
            try err.flush();
            return exit_error;
        };
    }
    const setup: trace_follow.Setup = .{ .ecu_path = real, .interface = args.interface, .files_dir = ecu, .io = io };
    // With a job list the engine decides which jobs run (followJobs); without one, each job the
    // steps file names runs on the job host (followText).
    const followed = if (list) |l|
        trace_follow.followJobsTextTo(arena, .dir(&loader), text, l, setup, sink)
    else
        trace_follow.followTextTo(arena, .dir(&loader), text, setup, sink);
    const f = followed catch |e| {
        const what = switch (e) {
            error.InvalidSteps => "not a steps file",
            error.InvalidRequests => "the job list's results requests do not fit the steps file (--jobs)",
            error.BadRunName => "a run name that is not a file name",
            else => @errorName(e),
        };
        try err.print("ediabasd-run: {s}: {s}\n", .{ steps_path, what });
        try err.flush();
        return exit_error;
    };

    for (f.per_run) |r| {
        if (r.stopped_at) |at| {
            if (std.mem.eql(u8, at, "end of the trace"))
                try out.print("{s}: the trace ends inside a job, after {d} steps\n", .{ r.name, r.steps })
            else
                try out.print("{s}: stopped at {s} after {d} steps\n", .{ r.name, at, r.steps });
        } else try out.print("{s}: {d} steps\n", .{ r.name, r.steps });
    }
    if (f.mismatch) |mm| {
        try out.print("{s}: mismatch in job {s}, at line {d} of the steps file\n  expected: {s}\n  got:      {s}\n", .{ mm.run, mm.job, mm.line, mm.expected, mm.got });
        try out.flush();
        return exit_error;
    }
    if (list != null) {
        const j = f.job_lines;
        try out.print("{d} job lines ({d} own, {d} init, {d} exit, {d} ident), {d} end lines\n", .{ j[0] + j[1] + j[2] + j[3], j[0], j[1], j[2], j[3], f.end_lines });
    }
    try out.print("{d} of {d} runs followed to their end, {d} steps compared\n", .{ f.runs_complete, f.runs, f.steps });
    try out.flush();
    return exit_ok;
}

/// follow --trace: one file per run, DIR/<run>.trc, holding the lines the Zig run loop wrote.
const TraceFiles = struct {
    io: std.Io,
    dir: std.Io.Dir,
    file: ?std.Io.File = null,
    writer: std.Io.File.Writer = undefined,
    buf: [64 * 1024]u8 = undefined,

    fn sink(t: *TraceFiles) trace_follow.TraceSink {
        return .{ .ctx = t, .beginFn = begin, .endFn = end };
    }

    fn begin(ctx: *anyopaque, run_name: []const u8) anyerror!?*std.Io.Writer {
        const t: *TraceFiles = @ptrCast(@alignCast(ctx));
        // The name comes from the steps file: a plain file name, never a path.
        if (run_name.len == 0 or run_name.len > 200 or std.mem.eql(u8, run_name, ".") or std.mem.eql(u8, run_name, "..") or
            std.mem.indexOfAny(u8, run_name, "/\\\x00") != null) return error.BadRunName;
        var name_buf: [256]u8 = undefined;
        const name = try std.fmt.bufPrint(&name_buf, "{s}.trc", .{run_name});
        t.file = try t.dir.createFile(t.io, name, .{});
        t.writer = t.file.?.writerStreaming(t.io, &t.buf);
        return &t.writer.interface;
    }

    fn end(ctx: *anyopaque) anyerror!void {
        const t: *TraceFiles = @ptrCast(@alignCast(ctx));
        const file = t.file orelse return;
        t.file = null;
        defer file.close(t.io);
        try t.writer.interface.flush();
    }
};

// ---- tests: the built executable, run as a child process ------------------------------------

const testing = std.testing;

/// Upstream's five test SGBDs, the files dev/golden/bestdis-listings.json holds.
const upstream_five = [_][]const u8{ "base1.prg", "base2.prg", "cmd_ident.grp", "cmd_test1.prg", "cmd_test2.prg" };

const Cli = struct {
    tmp: testing.TmpDir,
    arena: std.heap.ArenaAllocator,
    root: []const u8,

    fn init() !*Cli {
        const c = try testing.allocator.create(Cli);
        errdefer testing.allocator.destroy(c);
        c.tmp = testing.tmpDir(.{});
        c.arena = std.heap.ArenaAllocator.init(testing.allocator);
        c.root = try c.tmp.dir.realPathFileAlloc(testing.io, ".", c.arena.allocator());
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
        const exe = try std.Io.Dir.cwd().realPathFileAlloc(testing.io, @import("cli_options").exe_path, a);
        const argv = try std.mem.concat(a, []const u8, &.{ &.{exe}, args });
        const r = try std.process.run(a, testing.io, .{ .argv = argv, .cwd = .{ .path = c.root } });
        const code = switch (r.term) {
            .exited => |n| n,
            else => return error.NotExited,
        };
        return .{ .code = code, .stdout = r.stdout, .stderr = r.stderr };
    }

    /// Copies upstream's five test SGBDs into `sub` (created) under the temp folder.
    fn copyUpstreamFive(c: *Cli, sub: []const u8) !void {
        var src = try ediabasd.testing.ecu.openTestEcu(testing.io);
        defer src.close(testing.io);
        try c.tmp.dir.createDirPath(testing.io, sub);
        var dst = try c.tmp.dir.openDir(testing.io, sub, .{});
        defer dst.close(testing.io);
        for (upstream_five) |name| try src.copyFile(name, dst, name, testing.io, .{});
    }
};

test "ediabasd-run listing-hashes on upstream's folder writes the golden hashes, sorted" {
    const c = try Cli.init();
    defer c.deinit();
    const a = c.arena.allocator();
    try c.copyUpstreamFive("ecu");
    // Not an SGBD by its extension: left out.
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "ecu/notes.txt", .data = "x" });

    const entries = try ediabasd.dev.listing.golden(a);
    var expected: std.ArrayList(u8) = .empty;
    for (entries, 0..) |e, i| {
        if (i > 0) try testing.expect(std.mem.order(u8, entries[i - 1].file, e.file) == .lt);
        try expected.print(a, "{s}  {s}\n", .{ e.sha256, e.file });
    }

    const r = try c.run(&.{ "listing-hashes", "ecu", "--out", "hashes.txt" });
    try testing.expectEqual(@as(u8, 0), r.code);
    try testing.expectEqualStrings("", r.stderr);
    const out_path = try std.fs.path.join(a, &.{ c.root, "hashes.txt" });
    try testing.expectEqualStrings(try std.fmt.allocPrint(a, "5 files, 0 errors: {s}\n", .{out_path}), r.stdout);
    const text = try c.tmp.dir.readFileAlloc(testing.io, "hashes.txt", a, .unlimited);
    try testing.expectEqualStrings(expected.items, text);
}

test "ediabasd-run listing-hashes gives a refused file an error line, its reason on stderr" {
    const c = try Cli.init();
    defer c.deinit();
    const a = c.arena.allocator();
    try c.copyUpstreamFive("ecu");
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "ecu/B_SHORT.PRG", .data = "too short" });
    const r = try c.run(&.{ "listing-hashes", "ecu", "--out", "hashes.txt" });
    try testing.expectEqual(@as(u8, 0), r.code);
    try testing.expect(std.mem.startsWith(u8, r.stderr, "B_SHORT.PRG: "));
    const text = try c.tmp.dir.readFileAlloc(testing.io, "hashes.txt", a, .unlimited);
    // Ordinal: upper case before lower case.
    try testing.expect(std.mem.startsWith(u8, text, "error  B_SHORT.PRG\n"));
    try testing.expectEqual(6, std.mem.count(u8, text, "\n"));
}

test "ediabasd-run listing writes one listing to stdout, and a refused file is exit 1 with nothing on stdout" {
    const c = try Cli.init();
    defer c.deinit();
    const a = c.arena.allocator();
    try c.copyUpstreamFive("ecu");
    const entries = try ediabasd.dev.listing.golden(a);
    const r = try c.run(&.{ "listing", "ecu/cmd_test1.prg" });
    try testing.expectEqual(@as(u8, 0), r.code);
    for (entries) |e| {
        if (std.mem.eql(u8, e.file, "cmd_test1.prg")) {
            try testing.expectEqual(e.bytes, r.stdout.len);
            try testing.expectEqualStrings(e.sha256, &ediabasd.dev.listing.sha256Hex(r.stdout));
        }
    }
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "short.prg", .data = "too short" });
    const bad = try c.run(&.{ "listing", "short.prg" });
    try testing.expectEqual(@as(u8, 1), bad.code);
    try testing.expectEqualStrings("", bad.stdout);
    try testing.expect(std.mem.startsWith(u8, bad.stderr, "ediabasd-run: short.prg: "));
    const missing = try c.run(&.{ "listing", "nope.prg" });
    try testing.expectEqual(@as(u8, 1), missing.code);
}

test "ediabasd-run with no command, or an unknown one, is exit 2 with usage on stderr" {
    const c = try Cli.init();
    defer c.deinit();
    for ([_][]const []const u8{
        &.{},
        &.{"frobnicate"},
        &.{"listing"},
        &.{ "listing", "a", "b" },
        &.{ "listing-hashes", "dir" },
        &.{ "listing-hashes", "--out", "x" },
        &.{ "listing-hashes", "dir", "--out" },
        &.{ "listing-hashes", "dir", "other", "--out", "x" },
    }) |args| {
        const r = try c.run(args);
        try testing.expectEqual(@as(u8, 2), r.code);
        try testing.expectEqualStrings("", r.stdout);
        try testing.expect(std.mem.indexOf(u8, r.stderr, "usage: ediabasd-run listing FILE") != null);
    }
}

test "ediabasd-run listing-hashes refuses an --out inside the folder it reads" {
    const c = try Cli.init();
    defer c.deinit();
    try c.tmp.dir.createDirPath(testing.io, "ecu");
    const r = try c.run(&.{ "listing-hashes", "ecu", "--out", "ecu/hashes.txt" });
    try testing.expectEqual(@as(u8, 2), r.code);
    try testing.expect(std.mem.indexOf(u8, r.stderr, "--out must not be inside the folder it reads") != null);
    try testing.expectError(error.FileNotFound, c.tmp.dir.access(testing.io, "ecu/hashes.txt", .{}));
}

/// Corpus a's steps file (dev/golden/trace-offline.txt.gz), by its absolute path.
const offline_gz: []const u8 = @import("cli_options").trace_offline_gz;

/// `text` as a gzip file, for a steps file a test alters.
fn gzip(a: Allocator, text: []const u8) ![]const u8 {
    const flate = std.compress.flate;
    var out: std.Io.Writer.Allocating = try .initCapacity(a, 1 << 20);
    const window = try a.alloc(u8, flate.max_window_len);
    const c = try a.create(flate.Compress);
    c.* = try .init(&out.writer, window, .gzip, .fastest);
    try c.writer.writeAll(text);
    try c.finish();
    return out.written();
}

test "ediabasd-run follow on corpus a's steps and upstream's folder: a line per run, then the totals" {
    const c = try Cli.init();
    defer c.deinit();
    try c.copyUpstreamFive("ecu");
    const r = try c.run(&.{ "follow", offline_gz, "--ecu", "ecu" });
    try testing.expectEqualStrings("", r.stderr);
    try testing.expectEqual(@as(u8, 0), r.code);
    // 125 runs, then the totals.
    try testing.expectEqual(126, std.mem.count(u8, r.stdout, "\n"));
    try testing.expect(std.mem.endsWith(u8, r.stdout, "\n125 of 125 runs followed to their end, 58920 steps compared\n"));
    try testing.expect(std.mem.startsWith(u8, r.stdout, "results10: "));
    try testing.expect(std.mem.indexOf(u8, r.stdout, "stopped at") == null);
    // TEST_CFG_FLAGS's cfgis "IfhTrace" closed results11's .NET trace.
    try testing.expect(std.mem.indexOf(u8, r.stdout, "\nresults11: the trace ends inside a job, after ") != null);
    // results30 runs no instruction.
    try testing.expect(std.mem.indexOf(u8, r.stdout, "\nresults30: 0 steps\n") != null);
}

test "ediabasd-run follow on every committed golden trace, with its job list, interface and folder: exit 0, each pin" {
    // What dev/README.md's recipes run. With --jobs the engine decides which jobs run
    // (followJobs), and the job and end lines it wrote are counted: corpus a's 424 job lines
    // are the plan's (128 init, 176 own, 119 exit, 1 ident); its 423 end lines are one fewer,
    // results11's last job (the trace closes inside it). The fixtures' folder is `zig build fixtures`' output
    // (here the build's own copy of it), the others upstream's test SGBDs. Every run is followed
    // to its end but results11 (TEST_CFG_FLAGS closed its .NET trace); the fixtures' FILE_OUTSIDE
    // is held to this engine's lines (decision C), so their steps are 3 short of the file's.
    const c = try Cli.init();
    defer c.deinit();
    const o = @import("cli_options");
    var upstream = try ediabasd.testing.ecu.openTestEcu(testing.io);
    defer upstream.close(testing.io);
    const upstream_path = try upstream.realPathFileAlloc(testing.io, ".", c.arena.allocator());
    // A build output's path is relative to the build's folder, the test's own; the runner runs
    // in a temp folder.
    const fixtures_ecu = try std.Io.Dir.cwd().realPathFileAlloc(testing.io, o.fixtures_ecu, c.arena.allocator());
    const Case = struct { steps: []const u8, ecu: []const u8, jobs: []const u8, interface: []const u8, totals: []const u8, job_lines: []const u8 };
    const tail_lines = "\n37 job lines (24 own, 8 init, 4 exit, 1 ident), 37 end lines\n";
    const fixture_lines = "\n54 job lines (50 own, 4 init, 0 exit, 0 ident), 54 end lines\n";
    for ([_]Case{
        .{ .steps = o.trace_offline_gz, .ecu = upstream_path, .jobs = o.coverage_jobs, .interface = "offline", .totals = "\n125 of 125 runs followed to their end, 58920 steps compared\n", .job_lines = "\n424 job lines (176 own, 128 init, 119 exit, 1 ident), 423 end lines\n" },
        .{ .steps = o.trace_tail_offline_gz, .ecu = upstream_path, .jobs = o.tail_jobs, .interface = "offline", .totals = "\n2 of 2 runs followed to their end, 10991 steps compared\n", .job_lines = tail_lines },
        .{ .steps = o.trace_tail_capture_gz, .ecu = upstream_path, .jobs = o.tail_jobs, .interface = "capture", .totals = "\n2 of 2 runs followed to their end, 20390 steps compared\n", .job_lines = tail_lines },
        .{ .steps = o.trace_fixtures_gz, .ecu = fixtures_ecu, .jobs = o.fixture_jobs, .interface = "offline", .totals = "\n4 of 4 runs followed to their end, 1827 steps compared\n", .job_lines = fixture_lines },
        .{ .steps = o.trace_fixtures_capture_gz, .ecu = fixtures_ecu, .jobs = o.fixture_jobs, .interface = "capture", .totals = "\n4 of 4 runs followed to their end, 1840 steps compared\n", .job_lines = fixture_lines },
    }) |k| {
        const r = try c.run(&.{ "follow", k.steps, "--ecu", k.ecu, "--jobs", k.jobs, "--interface", k.interface });
        if (r.code != 0) std.debug.print("{s}:\n{s}{s}\n", .{ k.steps, r.stdout, r.stderr });
        try testing.expectEqualStrings("", r.stderr);
        try testing.expectEqual(@as(u8, 0), r.code);
        try testing.expect(std.mem.endsWith(u8, r.stdout, k.totals));
        try testing.expect(std.mem.indexOf(u8, r.stdout, k.job_lines) != null);
    }
}

test "ediabasd-run follow --trace writes a file per run, holding the lines the Zig engine wrote" {
    const c = try Cli.init();
    defer c.deinit();
    const a = c.arena.allocator();
    try c.copyUpstreamFive("ecu");
    const r = try c.run(&.{ "follow", offline_gz, "--ecu", "ecu", "--trace", "trc" });
    try testing.expectEqual(@as(u8, 0), r.code);
    var dir = try c.tmp.dir.openDir(testing.io, "trc", .{ .iterate = true });
    defer dir.close(testing.io);
    var files: usize = 0;
    var it = dir.iterate();
    while (try it.next(testing.io)) |e| {
        try testing.expect(std.mem.endsWith(u8, e.name, ".trc"));
        files += 1;
    }
    try testing.expectEqual(125, files);

    // results12 is followed to its end: its file holds the steps file's lines for the run, but
    // the job and end lines.
    const gz = try std.Io.Dir.cwd().readFileAlloc(testing.io, offline_gz, a, .unlimited);
    const text = try ediabasd.testing.trace_follow.gunzip(a, gz);
    const start = (std.mem.indexOf(u8, text, "run results12\n") orelse return error.TestUnexpectedResult) + "run results12\n".len;
    const end = std.mem.indexOfPos(u8, text, start, "\nrun ") orelse return error.TestUnexpectedResult;
    var expected: std.ArrayList(u8) = .empty;
    var lines = std.mem.splitScalar(u8, text[start .. end + 1], '\n');
    while (lines.next()) |l| {
        if (l.len == 0 or std.mem.startsWith(u8, l, "job ") or std.mem.startsWith(u8, l, "end ")) continue;
        try expected.print(a, "{s}\n", .{l});
    }
    try testing.expect(expected.items.len > 0);
    const got = try dir.readFileAlloc(testing.io, "results12.trc", a, .unlimited);
    try testing.expectEqualStrings(expected.items, got);
    // results11's trace ends inside TEST_CFG_FLAGS: its file holds the run's lines, then the one
    // line the engine wrote past them (the step after the cfgis that closed the .NET trace).
    const s11 = (std.mem.indexOf(u8, text, "run results11\n") orelse return error.TestUnexpectedResult) + "run results11\n".len;
    const e11 = std.mem.indexOfPos(u8, text, s11, "\nrun ") orelse return error.TestUnexpectedResult;
    var lines11: std.ArrayList(u8) = .empty;
    var it11 = std.mem.splitScalar(u8, text[s11 .. e11 + 1], '\n');
    while (it11.next()) |l| {
        if (l.len == 0 or std.mem.startsWith(u8, l, "job ") or std.mem.startsWith(u8, l, "end ")) continue;
        try lines11.print(a, "{s}\n", .{l});
    }
    const r11 = try dir.readFileAlloc(testing.io, "results11.trc", a, .unlimited);
    try testing.expect(std.mem.startsWith(u8, r11, lines11.items));
    try testing.expectEqual(1, std.mem.count(u8, r11[lines11.items.len..], "\n"));
}

test "ediabasd-run follow: a steps file with one line altered is exit 1, both lines printed" {
    const c = try Cli.init();
    defer c.deinit();
    const a = c.arena.allocator();
    try c.copyUpstreamFive("ecu");
    const gz = try std.Io.Dir.cwd().readFileAlloc(testing.io, offline_gz, a, .unlimited);
    const text = try ediabasd.testing.trace_follow.gunzip(a, gz);
    // The first "<" line of the file, its last character changed.
    const at = (std.mem.indexOf(u8, text, "\n<") orelse return error.TestUnexpectedResult) + 1;
    const eol = std.mem.indexOfScalarPos(u8, text, at, '\n') orelse return error.TestUnexpectedResult;
    const original = text[at..eol];
    const altered = try std.mem.concat(a, u8, &.{ original[0 .. original.len - 1], if (original[original.len - 1] == 'X') "Y" else "X" });
    const changed = try std.mem.concat(a, u8, &.{ text[0..at], altered, text[eol..] });
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "altered.txt.gz", .data = try gzip(a, changed) });

    const r = try c.run(&.{ "follow", "altered.txt.gz", "--ecu", "ecu" });
    try testing.expectEqual(@as(u8, 1), r.code);
    try testing.expect(std.mem.indexOf(u8, r.stdout, try std.fmt.allocPrint(a, "expected: {s}\n", .{altered})) != null);
    try testing.expect(std.mem.indexOf(u8, r.stdout, try std.fmt.allocPrint(a, "got:      {s}\n", .{original})) != null);
    try testing.expect(std.mem.indexOf(u8, r.stdout, "runs followed to their end") == null);
}

test "ediabasd-run follow without --ecu, or with a missing value, is exit 2 with usage" {
    const c = try Cli.init();
    defer c.deinit();
    for ([_][]const []const u8{
        &.{"follow"},
        &.{ "follow", "steps.gz" },
        &.{ "follow", "steps.gz", "--ecu" },
        &.{ "follow", "--ecu", "ecu" },
        &.{ "follow", "steps.gz", "--ecu", "ecu", "--trace" },
        &.{ "follow", "steps.gz", "other.gz", "--ecu", "ecu" },
        &.{ "follow", "steps.gz", "--ecu", "a", "--ecu", "b" },
        &.{ "follow", "steps.gz", "--ecu", "a", "--jobs" },
        &.{ "follow", "steps.gz", "--ecu", "a", "--interface", "cable" },
    }) |args| {
        const r = try c.run(args);
        try testing.expectEqual(@as(u8, 2), r.code);
        try testing.expectEqualStrings("", r.stdout);
        try testing.expect(std.mem.indexOf(u8, r.stderr, "ediabasd-run follow STEPS.gz --ecu DIR [--jobs FILE] [--interface offline|capture] [--trace DIR]") != null);
    }
}

test "isInside: the root holds every path, and a folder whose name only starts the same is outside" {
    try testing.expect(isInside("/", "/"));
    try testing.expect(isInside("/", "/tmp"));
    try testing.expect(isInside("/", "/tmp/a"));
    try testing.expect(isInside("/a", "/a"));
    try testing.expect(isInside("/a", "/a/b"));
    try testing.expect(!isInside("/a", "/ab"));
    try testing.expect(!isInside("/a", "/"));
    try testing.expect(!isInside("/a/b", "/a"));
}

test "ediabasd-run follow --trace keeps a run's lines when the steps file turns invalid inside it" {
    const c = try Cli.init();
    defer c.deinit();
    const a = c.arena.allocator();
    try c.copyUpstreamFive("ecu");
    const gz = try std.Io.Dir.cwd().readFileAlloc(testing.io, offline_gz, a, .unlimited);
    const text = try ediabasd.testing.trace_follow.gunzip(a, gz);
    // results12 whole, then a line that is neither a job nor a run: InvalidSteps while the run is
    // still open.
    const start = std.mem.indexOf(u8, text, "run results12\n") orelse return error.TestUnexpectedResult;
    const end = (std.mem.indexOfPos(u8, text, start, "\nrun ") orelse return error.TestUnexpectedResult) + 1;
    const steps = try std.mem.concat(a, u8, &.{ text[start..end], "not a job\n" });
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "invalid.txt.gz", .data = try gzip(a, steps) });

    const r = try c.run(&.{ "follow", "invalid.txt.gz", "--ecu", "ecu", "--trace", "trc" });
    try testing.expectEqual(@as(u8, 1), r.code);
    try testing.expectEqualStrings("ediabasd-run: invalid.txt.gz: not a steps file\n", r.stderr);

    var expected: std.ArrayList(u8) = .empty;
    var lines = std.mem.splitScalar(u8, text[start + "run results12\n".len .. end], '\n');
    while (lines.next()) |l| {
        if (l.len == 0 or std.mem.startsWith(u8, l, "job ") or std.mem.startsWith(u8, l, "end ")) continue;
        try expected.print(a, "{s}\n", .{l});
    }
    try testing.expect(expected.items.len > 0);
    const got = try c.tmp.dir.readFileAlloc(testing.io, "trc/results12.trc", a, .unlimited);
    try testing.expectEqualStrings(expected.items, got);
}

test "gunzipMax: a text of exactly the cap is read, one byte more is StepsTooLarge" {
    var arena_state = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena_state.deinit();
    const a = arena_state.allocator();
    const text = "run x\n" ** 100;
    const gz = try gzip(a, text);
    const tf = ediabasd.testing.trace_follow;
    try testing.expectEqualStrings(text, try tf.gunzipMax(a, gz, text.len));
    try testing.expectError(error.StepsTooLarge, tf.gunzipMax(a, gz, text.len - 1));
    try testing.expectEqualStrings(text, try tf.gunzip(a, gz));
}

test "ediabasd-run follow refuses a steps file that expands past its cap, exit 1 with the reason" {
    const c = try Cli.init();
    defer c.deinit();
    const a = c.arena.allocator();
    try c.tmp.dir.createDirPath(testing.io, "ecu");
    // 600 bytes of text in a gzip of a few dozen.
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "big.txt.gz", .data = try gzip(a, "run x\n" ** 100) });
    const steps_path = try std.fs.path.join(a, &.{ c.root, "big.txt.gz" });
    const ecu_path = try std.fs.path.join(a, &.{ c.root, "ecu" });
    var out: std.Io.Writer.Allocating = .init(a);
    var err: std.Io.Writer.Allocating = .init(a);
    const code = try followCommand(testing.io, testing.allocator, .{ .steps = steps_path, .ecu = ecu_path }, 599, &out.writer, &err.writer);
    try testing.expectEqual(@as(u8, 1), code);
    try testing.expectEqualStrings("", out.written());
    try testing.expectEqualStrings(try std.fmt.allocPrint(a, "ediabasd-run: {s}: the steps file expands to more than 599 bytes\n", .{steps_path}), err.written());
}
