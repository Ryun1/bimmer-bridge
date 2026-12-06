//! `ediabasd-run run`: a coverage job list (dev/coverage/*.json) through the Zig engine, one
//! JSONL record per job, byte for byte as `coverage run` (dev/coverage/Program.cs) writes them
//! for the .NET engine, so that `coverage compare --exact` can hold one engine to the other.
//!
//! As Program.cs's Run and RunOne: one shared memory for the process (emptied as each run's
//! engine, the last one on it, is disposed, as upstream's Dispose empties SharedDataDict); per
//! run a fresh engine (EdiabasFactory.Create: a fresh interface, EcuPath the Ecu folder), the
//! run's config set, then, with --trace and unless the run says `"trace": false`, TracePath,
//! IfhTraceName `<run>.trc` and IfhTrace 3; each job through `Engine.call` (the per-job sequence written once, ruling F9),
//! its record built at once (the results are valid until the next job begins, ruling
//! R-resultlife); then the engine closed (Dispose: ENDE of the SGBD still open). On capture,
//! `--calls` gets one line per job: what the interface recorded from the end of the job before
//! to the end of this one (a group's IDENTIFIKATION and an ENDE run as the SGBD changes count for
//! the job that caused them; the ENDE run at close counts for none), with the parameter-set
//! count, the last parameter array and the last answer-length array (rulings F1, F1 extended).
//!
//! Upstream's test folder holds BMW-derived SGBDs beside its five own: on that folder only those
//! five may be named (Sgbds.Check). The engine serves one Ecu folder (README D24): a run's config
//! that sets EcuPath to anything but that folder's path, byte for byte, opens nothing, where
//! `coverage run` would open the SGBDs of the folder named.
//!
//! The trace (--trace DIR): DIR/<run>.trc gets the lines the Zig run loop writes, with the Ecu
//! folder as `<ECU>`, as `follow --trace` writes them, for `node dev/trace-diff.ts` against the
//! .NET engine's file of the same run; after a job that changed TracePath, IfhTrace or
//! IfhTraceName (which closes upstream's trace, Net:3697) nothing more is written.

const std = @import("std");
const build_options = @import("build_options");
const engine = @import("../interp/engine.zig");
const errors = @import("../interp/errors.zig");
const results = @import("../interp/results.zig");
const numbers = @import("../interp/numbers.zig");
const machine = @import("../interp/machine.zig");
const container = @import("../interp/container.zig");
const iface = @import("../interp/iface.zig");
const iface_offline = @import("../interp/iface_offline.zig");
const iface_capture = @import("../interp/iface_capture.zig");
const props_mod = @import("../interp/props.zig");
const run = @import("../interp/run.zig");
const coverage_model = @import("../testing/coverage_model.zig");
const EcuForms = @import("../testing/trace_follow.zig").EcuForms;
const win1252 = @import("../win1252.zig");
const Allocator = std.mem.Allocator;

pub const Interface = enum { offline, capture };

/// One invocation: the paths as given.
pub const Setup = struct {
    jobs_path: []const u8 = default_jobs,
    ecu_path: []const u8 = default_ecu,
    out_path: []const u8,
    interface: Interface = .offline,
    /// Capture only.
    calls_path: ?[]const u8 = null,
    trace_dir: ?[]const u8 = null,
};

/// Upstream's test folder (the build's `-Dtest_ecu_dir`, by default the submodule's).
pub const default_ecu: []const u8 = build_options.test_ecu_dir;
/// dev/coverage/jobs.json, corpus a.
pub const default_jobs: []const u8 = build_options.coverage_jobs;

/// Upstream's own test SGBDs (Sgbds.Allowed), the only ones a run on upstream's folder may name.
pub const upstream_sgbds = [_][]const u8{ "cmd_test1", "cmd_test2", "base1", "base2", "cmd_ident" };

/// EDIABAS_SYS_0000: the record's error for a job that failed with no EDIABAS error.
pub const sys_0000: errors.Code = @enumFromInt(90);

/// Stable.VolatileMark.
pub const volatile_mark = "<volatile>";

const exit_ok = 0;
const exit_error = 1;
const exit_usage = 2;

/// The largest job list read.
const max_job_list = 32 << 20;

/// Runs every job of the list and writes the records (and the calls); 0 when every job ran,
/// whatever its outcome, 1 on an I/O or job-list error, with the reason on `err`. A summary line
/// goes to `err` at the end, as `coverage run` writes its own.
pub fn runJobs(io: std.Io, gpa: Allocator, setup: Setup, err: *std.Io.Writer) !u8 {
    var arena_state = std.heap.ArenaAllocator.init(gpa);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    const cwd = std.Io.Dir.cwd();

    if (setup.calls_path != null and setup.interface != .capture) return fail(err, "--calls needs --interface capture", .{});
    var ecu = cwd.openDir(io, setup.ecu_path, .{ .iterate = true }) catch return fail(err, "no such folder: {s}", .{setup.ecu_path});
    defer ecu.close(io);
    // Without a trailing separator, as Program.cs's FullDir: what <ECU> stands for.
    const ecu_real = ecu.realPathFileAlloc(io, ".", arena) catch |e| return fail(err, "{s}: {s}", .{ setup.ecu_path, @errorName(e) });

    const json = cwd.readFileAlloc(io, setup.jobs_path, arena, .limited(max_job_list)) catch |e|
        return fail(err, "cannot read {s}: {s}", .{ setup.jobs_path, @errorName(e) });
    const runs = coverage_model.readJobList(arena, json) catch |e| return fail(err, "{s}: not a job list: {s}", .{ setup.jobs_path, @errorName(e) });
    // Every job string read before anything runs (Program.cs reads each as its job comes).
    const specs = try arena.alloc([]const coverage_model.JobSpec, runs.len);
    for (runs, specs) |r, *s| {
        const list = try arena.alloc(coverage_model.JobSpec, r.jobs.len);
        for (r.jobs, list) |text, *spec| {
            spec.* = coverage_model.parseJobString(arena, text) catch |e| return fail(err, "{s}: {s}: \"{s}\": {s}", .{ setup.jobs_path, r.run, text, @errorName(e) });
        }
        s.* = list;
    }
    if (isUpstreamFolder(io, arena, ecu_real)) {
        for (runs, specs) |r, list| {
            if (!isAllowed(r.sgbd)) return fail(err, "{s}: {s} is not one of upstream's test SGBDs (cmd_test1, cmd_test2, base1, base2, cmd_ident)", .{ r.run, r.sgbd });
            for (r.jobs, list) |text, spec| {
                const name = spec.sgbd orelse continue;
                if (!isAllowed(name)) return fail(err, "{s}: {s} names {s}, which is not one of upstream's test SGBDs", .{ r.run, text, name });
            }
        }
    }

    // The trace's file names, before any file is made.
    if (setup.trace_dir != null) {
        for (runs) |r| {
            if (r.trace and !isFileName(r.run)) return fail(err, "{s}: a run name that is not a file name, for the trace", .{r.run});
        }
    }
    // A run whose config sets EcuPath to anything but the folder's spelling the engine is given
    // (its real path, byte for byte; "" is the default, the folder) would open nothing (README
    // D24): it is refused before anything runs, and the others run.
    const refused = try arena.alloc(bool, runs.len);
    var refused_runs: usize = 0;
    for (runs, refused) |r, *no| {
        no.* = false;
        for (r.config) |c| {
            if (!std.ascii.eqlIgnoreCase(c.name, "EcuPath") or c.value.len == 0 or std.mem.eql(u8, c.value, ecu_real)) continue;
            try err.print("ediabasd-run: {s}: refused, its config sets EcuPath to {s}; this engine serves only {s}, spelled so, byte for byte (README D24)\n", .{ r.run, c.value, ecu_real });
            no.* = true;
        }
        if (no.*) refused_runs += 1;
    }

    // Where each output is: its real path (wouldBe, links resolved), the path the clash check
    // compares and the one the file is opened at (ruling R-outreal: what was checked is what is
    // written). A path whose folder cannot be (a part is not a folder) is opened as given, and
    // fails there. A link to nothing is refused: opening it would make its target, a path never
    // checked.
    const out_at = try outputAt(io, arena, setup.out_path);
    const calls_at = if (setup.calls_path) |cp| try outputAt(io, arena, cp) else null;
    for ([_]?[]const u8{ out_at, calls_at }, [_]?[]const u8{ setup.out_path, setup.calls_path }) |at, given| {
        if (at != null and isLink(io, at.?)) return fail(err, "cannot write {s}: a link to nothing", .{given.?});
    }
    // No output in the Ecu folder (ruling R-outreal, extended): --out, --calls, the trace folder
    // and each run's trace file, by the real path each has or will have, as init-census checks
    // its --out. A mistyped path there would truncate an SGBD.
    const trace_would = if (setup.trace_dir) |p| try wouldBe(io, arena, p) else null;
    for ([_]?[]const u8{ out_at, calls_at, trace_would }, [_][]const u8{ "--out", "--calls", "--trace" }) |at, flag| {
        if (at) |p| if (isInside(ecu_real, p)) return usageError(err, "{s} must be outside the Ecu folder it reads: {s}", .{ flag, p });
    }
    if (trace_would) |tw| for (runs) |r| {
        if (!r.trace) continue;
        const joined = try std.fs.path.join(arena, &.{ tw, try std.fmt.allocPrint(arena, "{s}.trc", .{r.run}) });
        const t = try wouldBe(io, arena, joined) orelse joined;
        if (isInside(ecu_real, t)) return usageError(err, "--trace: the trace file of run {s} must be outside the Ecu folder it reads: {s}", .{ r.run, t });
    };
    // No two outputs on one file: --out, --calls, and the trace files of the runs traced. Checked
    // before the trace folder is made, on the paths each will have, so that a clash leaves no
    // folder behind.
    if (out_at) |o| {
        if (calls_at) |c| if (samePath(o, c)) return usageError(err, "--out and --calls name the same file", .{});
        if (trace_would) |tw| for (runs) |r| {
            if (!r.trace) continue;
            const joined = try std.fs.path.join(arena, &.{ tw, try std.fmt.allocPrint(arena, "{s}.trc", .{r.run}) });
            // The trace file is made by its name in the folder, which follows a link there.
            const t = try wouldBe(io, arena, joined) orelse joined;
            if (isLink(io, t)) return fail(err, "{s}: cannot write its trace {s}: a link to nothing", .{ r.run, joined });
            if (samePath(o, t)) return usageError(err, "--out is the trace file of run {s}", .{r.run});
            if (calls_at) |c| if (samePath(c, t)) return usageError(err, "--calls is the trace file of run {s}", .{r.run});
        };
    }

    var trace_dir: ?std.Io.Dir = null;
    var trace_real: []const u8 = "";
    if (setup.trace_dir) |p| {
        trace_dir = cwd.createDirPathOpen(io, p, .{}) catch |e| return fail(err, "cannot make the folder {s}: {s}", .{ p, @errorName(e) });
        trace_real = trace_dir.?.realPathFileAlloc(io, ".", arena) catch |e| return fail(err, "{s}: {s}", .{ p, @errorName(e) });
    }
    defer if (trace_dir) |*d| d.close(io);

    var out: Output = undefined;
    out.open(io, out_at orelse setup.out_path) catch |e| return fail(err, "cannot write {s}: {s}", .{ setup.out_path, @errorName(e) });
    defer out.close(io);
    var calls: ?*Output = null;
    var calls_out: Output = undefined;
    if (setup.calls_path) |p| {
        calls_out.open(io, calls_at orelse p) catch |e| return fail(err, "cannot write {s}: {s}", .{ p, @errorName(e) });
        calls = &calls_out;
    }
    defer if (calls) |c| c.close(io);

    var shared: machine.SharedMemory = .init(gpa);
    defer shared.deinit();
    var written: usize = 0;
    const ctx: Ctx = .{
        .io = io,
        .gpa = gpa,
        .ecu = ecu,
        .ecu_path = ecu_real,
        .interface = setup.interface,
        .shared = &shared,
        .out = &out.writer.interface,
        .calls = if (calls) |c| &c.writer.interface else null,
        .trace_dir = trace_dir,
        .trace_path = trace_real,
        .written = &written,
    };
    var jobs: usize = 0;
    var done_runs: usize = 0;
    for (runs, specs, refused) |r, list, no| {
        if (no) continue;
        runOne(ctx, r, list) catch |e| {
            // What was written stays, flushed: whole records of the jobs before the failure
            // (coverage run, too, leaves the runs before an exception in its file).
            out.writer.interface.flush() catch {};
            if (calls) |c| c.writer.interface.flush() catch {};
            const why: []const u8 = switch (e) {
                error.OutWriteFailed => "cannot write the records",
                error.CallsWriteFailed => "cannot write the calls",
                error.TraceWriteFailed => "cannot write its trace",
                error.BadRunName => "a run name that is not a file name, for the trace",
                error.ConfigRefused => "its config was refused",
                error.OutOfMemory => "out of memory",
            };
            return fail(err, "{s}: {s}; {s} is INCOMPLETE: it holds {d} records, the jobs before the failure", .{ r.run, why, setup.out_path, written });
        };
        jobs += r.jobs.len;
        done_runs += 1;
    }
    out.writer.interface.flush() catch return fail(err, "cannot write {s}; it is INCOMPLETE", .{setup.out_path});
    if (calls) |c| c.writer.interface.flush() catch return fail(err, "cannot write {s}; it is INCOMPLETE", .{setup.calls_path.?});
    try err.print("ediabasd-run: {d} jobs in {d} runs written to {s}\n", .{ jobs, done_runs, setup.out_path });
    if (refused_runs > 0) return fail(err, "{d} runs refused (above): {s} lacks their jobs", .{ refused_runs, setup.out_path });
    try err.flush();
    return exit_ok;
}

fn usageError(err: *std.Io.Writer, comptime fmt: []const u8, args: anytype) !u8 {
    try err.print("ediabasd-run: " ++ fmt ++ "\n", args);
    try err.flush();
    return exit_usage;
}

/// An output file's real path (wouldBe: links resolved, or the one it will have once made: --out
/// may be in the trace folder, made first); null when a part of its folder is not a folder (then
/// nothing can be opened there either).
fn outputAt(io: std.Io, arena: Allocator, path: []const u8) !?[]const u8 {
    return wouldBe(io, arena, path);
}

/// Whether `path` is itself a symbolic link (not followed). On a path wouldBe gave, one that did
/// not resolve: a link to nothing, or a loop.
pub fn isLink(io: std.Io, path: []const u8) bool {
    const st = std.Io.Dir.cwd().statFile(io, path, .{ .follow_symlinks = false }) catch return false;
    return st.kind == .sym_link;
}

/// The real path `path` has (links resolved), or, when it does not exist, the one it will have
/// once made: the real path its folder has or will have (found the same way), then its name;
/// "." is that folder and ".." its parent, as making the folders resolves them. Null when a part
/// of it is not a folder or cannot be read. A link to nothing is taken as not existing: the
/// path's folder and its name.
pub fn wouldBe(io: std.Io, arena: Allocator, path: []const u8) error{OutOfMemory}!?[]const u8 {
    if (std.Io.Dir.cwd().realPathFileAlloc(io, path, arena)) |resolved| {
        return resolved;
    } else |e| switch (e) {
        error.OutOfMemory => return error.OutOfMemory,
        error.FileNotFound => {},
        else => return null,
    }
    const trimmed = std.mem.trimEnd(u8, path, "/");
    // The root and "" always resolve: not here.
    if (trimmed.len == 0) return null;
    const parent = try wouldBe(io, arena, std.fs.path.dirname(trimmed) orelse ".") orelse return null;
    const base = std.fs.path.basename(trimmed);
    if (std.mem.eql(u8, base, ".")) return parent;
    if (std.mem.eql(u8, base, "..")) return std.fs.path.dirname(parent) orelse parent;
    return try std.fs.path.join(arena, &.{ parent, base });
}

/// Whether the real path `path` is the folder `dir` or inside it, without ASCII case (a Mac's
/// default volume ignores case; on Linux this refuses more, never less). `dir` ends in a
/// separator only when it is the root, which holds every path. The one check of ruling R-outreal
/// for every dev tool that writes beside a folder it reads (`run`, `follow`, `init-census`,
/// `listing-hashes`); `coverage run` and `census` have its C# twin (dev/coverage/RealPaths.cs).
pub fn isInside(dir: []const u8, path: []const u8) bool {
    if (path.len < dir.len or !std.ascii.eqlIgnoreCase(path[0..dir.len], dir)) return false;
    if (path.len == dir.len) return true;
    if (dir.len > 0 and dir[dir.len - 1] == '/') return true;
    return path[dir.len] == '/';
}

/// Two resolved paths that may be one file: equal but for ASCII case (a Mac's default volume
/// ignores case; on Linux this refuses two names that differ only by case, which no one needs).
fn samePath(a: []const u8, b: []const u8) bool {
    return std.ascii.eqlIgnoreCase(a, b);
}

/// A run name that can be a trace file's name (DIR/<run>.trc).
fn isFileName(name: []const u8) bool {
    return name.len > 0 and name.len <= 200 and !std.mem.eql(u8, name, ".") and !std.mem.eql(u8, name, "..") and
        std.mem.indexOfAny(u8, name, "/\\\x00") == null;
}

fn fail(err: *std.Io.Writer, comptime fmt: []const u8, args: anytype) !u8 {
    try err.print("ediabasd-run: " ++ fmt ++ "\n", args);
    try err.flush();
    return exit_error;
}

/// A file the runner writes: created, or truncated when it exists (StreamWriter, append false).
const Output = struct {
    file: std.Io.File,
    writer: std.Io.File.Writer,
    buf: [64 * 1024]u8,

    fn open(self: *Output, io: std.Io, path: []const u8) !void {
        self.file = try std.Io.Dir.cwd().createFile(io, path, .{});
        self.writer = self.file.writerStreaming(io, &self.buf);
    }

    fn close(self: *Output, io: std.Io) void {
        self.file.close(io);
    }
};

/// Whether `ecu_real` is upstream's test folder (Program.cs: the same full path, any case).
fn isUpstreamFolder(io: std.Io, arena: Allocator, ecu_real: []const u8) bool {
    var dir = std.Io.Dir.cwd().openDir(io, default_ecu, .{}) catch return false;
    defer dir.close(io);
    const upstream = dir.realPathFileAlloc(io, ".", arena) catch return false;
    return std.ascii.eqlIgnoreCase(upstream, ecu_real);
}

/// Sgbds.IsAllowed: no folder; a .prg or .grp extension (any case) dropped; then one of
/// upstream_sgbds, any case.
pub fn isAllowed(name: []const u8) bool {
    if (std.mem.indexOfAny(u8, name, "/\\") != null) return false;
    var bare = name;
    if (std.mem.lastIndexOfScalar(u8, name, '.')) |dot| {
        const ext = name[dot..];
        if (std.ascii.eqlIgnoreCase(ext, ".prg") or std.ascii.eqlIgnoreCase(ext, ".grp")) bare = name[0..dot];
    }
    for (upstream_sgbds) |s| {
        if (win1252.eqlIgnoreCase(s, bare)) return true;
    }
    return false;
}

const Ctx = struct {
    io: std.Io,
    gpa: Allocator,
    ecu: std.Io.Dir,
    ecu_path: []const u8,
    interface: Interface,
    shared: *machine.SharedMemory,
    out: *std.Io.Writer,
    calls: ?*std.Io.Writer,
    trace_dir: ?std.Io.Dir,
    /// TracePath as Program.cs sets it: the trace folder's full path.
    trace_path: []const u8,
    /// Records written so far.
    written: *usize,
};

const RunError = error{ OutOfMemory, OutWriteFailed, CallsWriteFailed, TraceWriteFailed, BadRunName, ConfigRefused };

/// RunOne: one run on a fresh engine.
fn runOne(ctx: Ctx, r: coverage_model.CoverageRun, specs: []const coverage_model.JobSpec) RunError!void {
    var run_arena = std.heap.ArenaAllocator.init(ctx.gpa);
    defer run_arena.deinit();
    const ra = run_arena.allocator();

    var capture: ?*iface_capture.Capture = null;
    const interface: iface.Interface = switch (ctx.interface) {
        .offline => offline: {
            const o = try ra.create(iface_offline.Offline);
            o.* = .{};
            break :offline o.interface();
        },
        .capture => cap: {
            const c = try ra.create(iface_capture.Capture);
            c.* = .init(ra);
            capture = c;
            break :cap c.interface();
        },
    };

    var trace: ?*TraceFile = null;
    defer if (trace) |t| t.deinit();
    if (ctx.trace_dir) |dir| if (r.trace) {
        const t = try ra.create(TraceFile);
        try t.init(ctx.io, ctx.gpa, dir, r.run, ctx.ecu_path);
        trace = t;
    };

    // The folder is listed at most once per open (container.DirLoader's cache, ruling F16).
    var cache = std.heap.ArenaAllocator.init(ctx.gpa);
    defer cache.deinit();
    var loader: container.DirLoader = .{ .io = ctx.io, .dir = ctx.ecu, .cache = &cache };
    var e: engine.Engine = try .init(ra, .{
        .gpa = ctx.gpa,
        .loader = .dir(&loader),
        .ecu_path = ctx.ecu_path,
        .files_io = ctx.io,
        .files_dir = ctx.ecu,
        .interface = interface,
        .shared = ctx.shared,
        .sink = if (trace) |t| t.sink() else null,
    });
    defer e.deinit();
    for (r.config) |c| e.props().set(c.name, c.value, false) catch |x| return if (x == error.OutOfMemory) error.OutOfMemory else error.ConfigRefused;
    const trace_name = try std.fmt.allocPrint(ra, "{s}.trc", .{r.run});
    if (trace != null) {
        e.props().set("TracePath", ctx.trace_path, false) catch |x| return if (x == error.OutOfMemory) error.OutOfMemory else error.ConfigRefused;
        e.props().set("IfhTraceName", trace_name, false) catch |x| return if (x == error.OutOfMemory) error.OutOfMemory else error.ConfigRefused;
        e.props().set("IfhTrace", "3", false) catch |x| return if (x == error.OutOfMemory) error.OutOfMemory else error.ConfigRefused;
    }

    var job_arena = std.heap.ArenaAllocator.init(ctx.gpa);
    defer job_arena.deinit();
    for (specs, r.jobs, 0..) |spec, job, i| {
        // A job list of at most max_job_list bytes holds far fewer than 2^32 jobs.
        const index: u32 = @truncate(i);
        const mark = if (capture) |c| c.mark() else null;
        const result = e.call(.of(spec, r.sgbd)) catch |x| return switch (x) {
            error.OutOfMemory => error.OutOfMemory,
            error.WriteFailed => error.TraceWriteFailed,
        };
        // Before the next job: the results are valid until then (R-resultlife).
        _ = job_arena.reset(.retain_capacity);
        const ja = job_arena.allocator();
        const rec = try record(ja, r.run, index, spec.sgbd orelse r.sgbd, job, result, e.errorLast(), r.formats, r.@"volatile", ctx.ecu_path);
        writeLine(ctx.out, rec) catch |x| return if (x == error.OutOfMemory) error.OutOfMemory else error.OutWriteFailed;
        ctx.written.* += 1;
        if (capture) |c| if (ctx.calls) |w| writeCalls(w, r.run, index, job, c, mark.?) catch return error.CallsWriteFailed;
        if (trace) |t| {
            if (t.on and tracingChanged(e.props(), ctx.trace_path, trace_name)) t.on = false;
        }
    }
    // Dispose: ENDE of the SGBD still open; its calls are on no line.
    e.close() catch |x| return switch (x) {
        error.OutOfMemory => error.OutOfMemory,
        error.WriteFailed => error.TraceWriteFailed,
    };
    if (trace) |t| t.finish() catch return error.TraceWriteFailed;
}

fn writeLine(w: *std.Io.Writer, rec: coverage_model.JobRecord) !void {
    try coverage_model.writeRecord(w, rec);
    try w.writeByte('\n');
}

/// Whether a job changed what closes upstream's trace (SetConfigProperty, Net:3697).
fn tracingChanged(p: *const props_mod.Props, trace_path: []const u8, trace_name: []const u8) bool {
    const want = [_]struct { []const u8, []const u8 }{ .{ "TracePath", trace_path }, .{ "IfhTrace", "3" }, .{ "IfhTraceName", trace_name } };
    for (want) |w| {
        if (!std.mem.eql(u8, p.get(w[0], .api) orelse "", w[1])) return true;
    }
    return false;
}

// ---- the record ---------------------------------------------------------------------------

/// The record `coverage run` writes for one job (Program.cs's JobRecord): on success the result
/// sets (set 0 first), each result as Value gives it; on failure no sets and the error: code
/// ErrorCodeLast when one is set, else the raised error's, else EDIABAS_SYS_0000 (Program.cs's
/// order; a failure that is not an EDIABAS error is .NET's other exception), and its text
/// GetErrorDescription's (never null, so the exception's message is never used). `formats` are
/// the run's `NAME=FORMAT` entries, `volatile_names` the results written as "<volatile>",
/// `ecu_path` the folder every text writes as "<ECU>". Everything is allocated in `arena`; the
/// record holds no slice of `result`.
pub fn record(arena: Allocator, run_name: []const u8, index: u32, sgbd: []const u8, job: []const u8, result: engine.JobResult, error_last: errors.Code, formats: []const []const u8, volatile_names: []const []const u8, ecu_path: []const u8) !coverage_model.JobRecord {
    switch (result) {
        .ok => |sets| {
            const out = try arena.alloc([]const coverage_model.ResultValue, sets.len);
            for (sets, out) |set, *o| {
                const values = try arena.alloc(coverage_model.ResultValue, set.entries.len);
                for (set.entries, values) |entry, *v| v.* = try value(arena, entry, formats, volatile_names, ecu_path);
                o.* = values;
            }
            return .{ .run = run_name, .index = index, .sgbd = sgbd, .job = job, .ok = true, .@"error" = null, .sets = out };
        },
        .failure => |f| {
            const code: errors.Code = if (error_last != .none) error_last else switch (f) {
                .raised => |c| c,
                .failed, .cancelled, .step_limit => sys_0000,
            };
            return .{
                .run = run_name,
                .index = index,
                .sgbd = sgbd,
                .job = job,
                .ok = false,
                .@"error" = .{ .code = @intFromEnum(code), .text = try stable(arena, errors.text(code), ecu_path) },
                .sets = &.{},
            };
        },
    }
}

/// Program.cs's Value: the API's type name and value for the result's type, a volatile result
/// "<volatile>" with no formatted texts, and each format asked for its name (any case) with
/// FormatResult's text (null where it gives null). Texts are UTF-8 with the Ecu folder as
/// "<ECU>".
fn value(arena: Allocator, e: results.Entry, formats: []const []const u8, volatile_names: []const []const u8, ecu_path: []const u8) !coverage_model.ResultValue {
    const name = try win1252.decodeAlloc(arena, e.name);
    const typed = try typedValue(arena, e, ecu_path);
    for (volatile_names) |v| {
        if (win1252.eqlIgnoreCase(v, name)) return .{ .name = name, .type = typed.type, .value = .{ .text = volatile_mark }, .formatted = &.{} };
    }
    var formatted: std.ArrayList(coverage_model.Formatted) = .empty;
    for (formats) |entry| {
        // FormatsByName: NAME=FORMAT, the first '=' after at least one character.
        const eq = std.mem.indexOfScalar(u8, entry, '=') orelse continue;
        if (eq == 0 or !win1252.eqlIgnoreCase(entry[0..eq], name)) continue;
        const format = entry[eq + 1 ..];
        const raw = try numbers.formatResult(arena, e.type, e.value, format);
        const text: ?[]const u8 = if (raw) |t| try stable(arena, try win1252.decodeAlloc(arena, t), ecu_path) else null;
        // formatted[f] = …: a format given twice keeps its first place, with the later text.
        for (formatted.items) |*f| {
            if (std.mem.eql(u8, f.format, format)) {
                f.text = text;
                break;
            }
        } else try formatted.append(arena, .{ .format = format, .text = text });
    }
    return .{ .name = name, .type = typed.type, .value = typed.value, .formatted = try formatted.toOwnedSlice(arena) };
}

const Typed = struct { type: []const u8, value: coverage_model.Value };

/// Program.cs's switch on ResType.
fn typedValue(arena: Allocator, e: results.Entry, ecu_path: []const u8) !Typed {
    return switch (e.type) {
        .C => .{ .type = "char", .value = .{ .integer = @as(i8, @truncate(int(e.value))) } },
        .B => .{ .type = "byte", .value = .{ .integer = @as(u8, @truncate(@as(u64, @bitCast(int(e.value))))) } },
        .I => .{ .type = "integer", .value = .{ .integer = @as(i16, @truncate(int(e.value))) } },
        .W => .{ .type = "word", .value = .{ .integer = @as(u16, @truncate(@as(u64, @bitCast(int(e.value))))) } },
        .L => .{ .type = "long", .value = .{ .integer = @as(i32, @truncate(int(e.value))) } },
        .D => .{ .type = "dword", .value = .{ .integer = @as(u32, @truncate(@as(u64, @bitCast(int(e.value))))) } },
        .R => .{ .type = "real", .value = real(switch (e.value) {
            .real => |d| d,
            .integer => |l| @floatFromInt(l),
            .text => |s| numbers.stringToFloat(s).value,
            .binary => null,
        }) },
        .S => .{ .type = "text", .value = text: {
            const t = switch (e.value) {
                .text => |s| s,
                else => try numbers.formatResult(arena, e.type, e.value, "") orelse break :text .none,
            };
            break :text .{ .text = try stable(arena, try win1252.decodeAlloc(arena, t), ecu_path) };
        } },
        .Y => .{ .type = "binary", .value = switch (e.value) {
            .binary => |b| .{ .text = try std.fmt.allocPrint(arena, "{X}", .{b}) },
            else => .none,
        } },
        // ResType.ToString() and Convert.ToString(OpData, InvariantCulture): no opcode stores
        // these two types.
        .Q, .LL => .{ .type = if (e.type == .Q) "TypeQ" else "TypeLL", .value = .{ .text = try stable(arena, switch (e.value) {
            .integer => |n| try std.fmt.allocPrint(arena, "{d}", .{n}),
            .real => |d| real_text: {
                var buf: [32]u8 = undefined;
                break :real_text try arena.dupe(u8, numbers.doubleToString(&buf, d));
            },
            .text => |s| try win1252.decodeAlloc(arena, s),
            .binary => "System.Byte[]",
        }, ecu_path) } },
    };
}

/// Program.cs's Int: a long as it is, a double cast to long, a text through StringToValue, a
/// byte array 0.
fn int(v: numbers.Result) i64 {
    return switch (v) {
        .integer => |n| n,
        .real => |d| numbers.toLong(d),
        .text => |s| numbers.stringToValue(s).value,
        .binary => 0,
    };
}

/// Program.cs's Real: JSON has no NaN or infinity, so those are text.
fn real(d: ?f64) coverage_model.Value {
    const x = d orelse return .none;
    if (std.math.isNan(x)) return .{ .text = "NaN" };
    if (std.math.isInf(x)) return .{ .text = if (x > 0) "Infinity" else "-Infinity" };
    return .{ .real = x };
}

/// Stable.Text: every occurrence of the Ecu folder (without a trailing separator) as "<ECU>".
fn stable(arena: Allocator, text: []const u8, ecu_path: []const u8) ![]const u8 {
    const bare = std.mem.trimEnd(u8, ecu_path, "/\\");
    if (bare.len == 0 or std.mem.indexOf(u8, text, bare) == null) return text;
    return std.mem.replaceOwned(u8, arena, text, bare, "<ECU>");
}

// ---- the calls file -----------------------------------------------------------------------

/// One line of --calls (Program.cs's CallsLine, serialized with camel-case names and the
/// default encoder).
fn writeCalls(w: *std.Io.Writer, run_name: []const u8, index: u32, job: []const u8, c: *const iface_capture.Capture, mark: iface_capture.Capture.Mark) !void {
    try w.writeAll("{\"run\":");
    try writeDefaultString(w, run_name);
    try w.print(",\"index\":{d},\"job\":", .{index});
    try writeDefaultString(w, job);
    try w.writeAll(",\"calls\":[");
    for (c.callsSince(mark), 0..) |name, i| {
        if (i > 0) try w.writeByte(',');
        try writeDefaultString(w, name);
    }
    // ParameterSets - setsBefore, C#'s int.
    try w.print("],\"parameterSets\":{d},\"lastCommParameter\":", .{@as(i32, @bitCast(c.parameterSetsSince(mark)))});
    try writeNumbers(w, u32, c.lastCommParameter());
    try w.writeAll(",\"lastCommAnswerLen\":");
    try writeNumbers(w, i16, c.lastCommAnswerLen());
    try w.writeAll("}\n");
}

fn writeNumbers(w: *std.Io.Writer, comptime T: type, items: ?[]const T) !void {
    const list = items orelse return w.writeAll("null");
    try w.writeByte('[');
    for (list, 0..) |n, i| {
        if (i > 0) try w.writeByte(',');
        try w.print("{d}", .{n});
    }
    try w.writeByte(']');
}

/// A string as the calls file has it: System.Text.Json's default encoder (Program.CallsOptions
/// sets none), held to dev/golden/json-escaping.txt.
fn writeDefaultString(w: *std.Io.Writer, s: []const u8) !void {
    return coverage_model.writeJsonString(w, s, coverage_model.default_encoder);
}

// ---- the trace ----------------------------------------------------------------------------

/// DIR/<run>.trc: the lines the run loop writes, each with the Ecu folder as <ECU>.
const TraceFile = struct {
    gpa: Allocator,
    io: std.Io,
    writer: std.Io.Writer,
    file: std.Io.File,
    file_writer: std.Io.File.Writer,
    buf: [64 * 1024]u8,
    ecu: EcuForms,
    forms: std.heap.ArenaAllocator,
    /// Room the line is gathered in, and the memory its stable form is built in (reset per line).
    line: std.ArrayList(u8) = .empty,
    scratch: std.heap.ArenaAllocator,
    /// False once a job changed the tracing: nothing more is written.
    on: bool = true,

    const vtable: std.Io.Writer.VTable = .{ .drain = drain };

    fn init(t: *TraceFile, io: std.Io, gpa: Allocator, dir: std.Io.Dir, run_name: []const u8, ecu_path: []const u8) error{ OutOfMemory, BadRunName, TraceWriteFailed }!void {
        if (!isFileName(run_name)) return error.BadRunName;
        var name_buf: [256]u8 = undefined;
        const name = std.fmt.bufPrint(&name_buf, "{s}.trc", .{run_name}) catch return error.BadRunName;
        t.* = .{
            .gpa = gpa,
            .io = io,
            .writer = .{ .vtable = &vtable, .buffer = &.{} },
            .file = dir.createFile(io, name, .{}) catch return error.TraceWriteFailed,
            .file_writer = undefined,
            .buf = undefined,
            .ecu = undefined,
            .forms = .init(gpa),
            .scratch = .init(gpa),
        };
        t.file_writer = t.file.writerStreaming(io, &t.buf);
        t.ecu = EcuForms.init(t.forms.allocator(), ecu_path) catch {
            t.deinit();
            return error.OutOfMemory;
        };
    }

    fn deinit(t: *TraceFile) void {
        t.file.close(t.io);
        t.line.deinit(t.gpa);
        t.scratch.deinit();
        t.forms.deinit();
    }

    fn finish(t: *TraceFile) !void {
        try t.file_writer.interface.flush();
    }

    fn sink(t: *TraceFile) engine.JobSink {
        return .{ .ctx = t, .beginFn = begin, .endFn = end };
    }

    fn begin(ctx: *anyopaque, _: []const u8, _: []const u8, _: machine.JobKind, _: []const u8) anyerror!?*std.Io.Writer {
        const t: *TraceFile = @ptrCast(@alignCast(ctx));
        t.line.clearRetainingCapacity();
        return if (t.on) &t.writer else null;
    }

    fn end(_: *anyopaque, _: run.Outcome) anyerror!void {}

    fn drain(w: *std.Io.Writer, data: []const []const u8, splat: usize) std.Io.Writer.Error!usize {
        const t: *TraceFile = @alignCast(@fieldParentPtr("writer", w));
        var n: usize = 0;
        for (data[0 .. data.len - 1]) |d| {
            try t.feed(d);
            n += d.len;
        }
        const last = data[data.len - 1];
        for (0..splat) |_| try t.feed(last);
        return n + last.len * splat;
    }

    fn feed(t: *TraceFile, bytes: []const u8) std.Io.Writer.Error!void {
        var rest = bytes;
        while (std.mem.indexOfScalar(u8, rest, '\n')) |i| {
            t.line.appendSlice(t.gpa, rest[0..i]) catch return error.WriteFailed;
            _ = t.scratch.reset(.retain_capacity);
            const sa = t.scratch.allocator();
            var room: std.ArrayList(u8) = .empty;
            const stable_line = t.ecu.stable(sa, &room, t.line.items) catch return error.WriteFailed;
            try t.file_writer.interface.writeAll(stable_line);
            try t.file_writer.interface.writeByte('\n');
            t.line.clearRetainingCapacity();
            rest = rest[i + 1 ..];
        }
        t.line.appendSlice(t.gpa, rest) catch return error.WriteFailed;
    }
};

// ---- tests --------------------------------------------------------------------------------

const testing = std.testing;

/// The record's line as `coverage run` writes it.
fn recordLine(a: Allocator, rec: coverage_model.JobRecord) ![]const u8 {
    var out: std.Io.Writer.Allocating = .init(a);
    try coverage_model.writeRecord(&out.writer, rec);
    return out.written();
}

/// The record of one job whose only set (after an empty set 0) holds `entries`.
fn oneSet(a: Allocator, entries: []const results.Entry, formats: []const []const u8, volatile_names: []const []const u8, ecu: []const u8) ![]const u8 {
    const sets = [_]results.Set{ .{ .entries = &.{} }, .{ .entries = entries } };
    return recordLine(a, try record(a, "r", 3, "s", "J#A", .{ .ok = &sets }, .none, formats, volatile_names, ecu));
}

fn res(name: []const u8, t: numbers.ResultType, v: numbers.Result) results.Entry {
    return .{ .name = name, .type = t, .value = v };
}

test "record: a result's type name and value as coverage run writes them, one case per ResultType" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    // Program.cs's casts: Int (a long as it is, a double through (long), a text through
    // StringToValue), then cut to the type's size; a real from a long or a text (StringToFloat,
    // ',' read as '.'); a text as it is (Windows-1252, written as UTF-8), else FormatResult's
    // text for ""; a binary as upper-case hex; ResType.ToString() for the two types no opcode
    // stores.
    const got = try oneSet(a, &.{
        res("C", .C, .{ .integer = 0x1FF }),
        res("C2", .C, .{ .real = 300.7 }),
        res("B", .B, .{ .integer = -1 }),
        res("I", .I, .{ .integer = 0x18000 }),
        res("W", .W, .{ .text = "0x10" }),
        res("W2", .W, .{ .binary = "\x01" }),
        res("L", .L, .{ .integer = 0x1_0000_0005 }),
        res("D", .D, .{ .integer = -1 }),
        res("R", .R, .{ .real = 0.25 }),
        res("R2", .R, .{ .integer = 3 }),
        res("R3", .R, .{ .text = "1,5" }),
        res("R4", .R, .{ .binary = "" }),
        res("S", .S, .{ .text = "ab\xE4\x80" }),
        res("S2", .S, .{ .integer = 7 }),
        res("Y", .Y, .{ .binary = "\x0a\xff" }),
        res("Y2", .Y, .{ .binary = "" }),
        res("Y3", .Y, .{ .text = "x" }),
        res("Q", .Q, .{ .integer = 5 }),
        res("LL", .LL, .{ .binary = "\x00" }),
        res("N\xC4ME", .L, .{ .integer = 1 }),
    }, &.{}, &.{}, "/ecu");
    try testing.expectEqualStrings("{\"run\":\"r\",\"index\":3,\"sgbd\":\"s\",\"job\":\"J#A\",\"ok\":true,\"error\":null,\"sets\":[[],[" ++
        \\{"name":"C","type":"char","value":-1,"formatted":{}},{"name":"C2","type":"char","value":44,"formatted":{}},
    ++
        \\{"name":"B","type":"byte","value":255,"formatted":{}},{"name":"I","type":"integer","value":-32768,"formatted":{}},
    ++
        \\{"name":"W","type":"word","value":16,"formatted":{}},{"name":"W2","type":"word","value":0,"formatted":{}},
    ++
        \\{"name":"L","type":"long","value":5,"formatted":{}},{"name":"D","type":"dword","value":4294967295,"formatted":{}},
    ++
        \\{"name":"R","type":"real","value":0.25,"formatted":{}},{"name":"R2","type":"real","value":3,"formatted":{}},
    ++
        \\{"name":"R3","type":"real","value":1.5,"formatted":{}},{"name":"R4","type":"real","value":null,"formatted":{}},
    ++
        "{\"name\":\"S\",\"type\":\"text\",\"value\":\"ab\u{e4}\u{20ac}\",\"formatted\":{}}," ++
        \\{"name":"S2","type":"text","value":"7","formatted":{}},
    ++
        \\{"name":"Y","type":"binary","value":"0AFF","formatted":{}},{"name":"Y2","type":"binary","value":"","formatted":{}},
    ++
        \\{"name":"Y3","type":"binary","value":null,"formatted":{}},{"name":"Q","type":"TypeQ","value":"5","formatted":{}},
    ++
        \\{"name":"LL","type":"TypeLL","value":"System.Byte[]","formatted":{}},
    ++
        "{\"name\":\"N\u{c4}ME\",\"type\":\"long\",\"value\":1,\"formatted\":{}}]]}", got);
}

test "record: a real that is not finite is text; a volatile name's value is <volatile>; the Ecu folder is <ECU>" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const entries = [_]results.Entry{
        res("NAN", .R, .{ .real = std.math.nan(f64) }),
        res("INF", .R, .{ .real = std.math.inf(f64) }),
        res("NINF", .R, .{ .text = "-Infinity" }),
        // Volatile by any case: its type kept, no formatted text though one is asked for.
        res("Clock", .L, .{ .integer = 12 }),
        // The folder, with or without the trailing separator the run was given it with, in the
        // value and in a formatted text; another folder that only starts the same is replaced
        // as far as it matches (Replace is a plain text replace, as Stable.Text's).
        res("PATH", .S, .{ .text = "/x/ecu/a.txt;/x/ecu;/x/ecu2" }),
    };
    const rec = try record(a, "r", 0, "s", "J", .{ .ok = &.{.{ .entries = &entries }} }, .none, &.{ "clock=T", "PATH=T" }, &.{"CLOCK"}, "/x/ecu/");
    const v = rec.sets[0];
    try testing.expectEqualStrings("NaN", v[0].value.text);
    try testing.expectEqualStrings("Infinity", v[1].value.text);
    try testing.expectEqualStrings("-Infinity", v[2].value.text);
    try testing.expectEqualStrings("Clock", v[3].name);
    try testing.expectEqualStrings("long", v[3].type);
    try testing.expectEqualStrings(volatile_mark, v[3].value.text);
    try testing.expectEqual(0, v[3].formatted.len);
    try testing.expectEqualStrings("<ECU>/a.txt;<ECU>;<ECU>2", v[4].value.text);
    try testing.expectEqualStrings("<ECU>/a.txt;<ECU>;<ECU>2", v[4].formatted[0].text.?);
    try testing.expectEqualStrings(
        \\[{"name":"NAN","type":"real","value":"NaN","formatted":{}},{"name":"INF","type":"real","value":"Infinity","formatted":{}},{"name":"NINF","type":"real","value":"-Infinity","formatted":{}},{"name":"Clock","type":"long","value":"<volatile>","formatted":{}},{"name":"PATH","type":"text","value":"<ECU>/a.txt;<ECU>;<ECU>2","formatted":{"T":"<ECU>/a.txt;<ECU>;<ECU>2"}}]]}
    , (try recordLine(a, rec))[std.mem.indexOf(u8, try recordLine(a, rec), "[[").? + 1 ..]);
    // An empty folder replaces nothing.
    const bare = try record(a, "r", 0, "s", "J", .{ .ok = &.{.{ .entries = entries[4..] }} }, .none, &.{}, &.{}, "/");
    try testing.expectEqualStrings("/x/ecu/a.txt;/x/ecu;/x/ecu2", bare.sets[0][0].value.text);
}

test "record: a raised error is its code and text; a failed job is 90, SYS-0000: INTERNAL ERROR, with no sets" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const bip_0006 = errors.bip_0006;
    // Raised, ErrorCodeLast the same: its code and GetErrorDescription's text.
    try testing.expectEqualStrings(
        \\{"run":"r","index":1,"sgbd":"s","job":"J","ok":false,"error":{"code":66,"text":"BIP-0006: BEST FILE ERROR"},"sets":[]}
    , try recordLine(a, try record(a, "r", 1, "s", "J", .{ .failure = .{ .raised = bip_0006 } }, bip_0006, &.{}, &.{}, "/ecu")));
    // Program.cs's order: ErrorCodeLast first, whatever the exception was.
    try testing.expectEqualStrings(
        \\{"run":"r","index":1,"sgbd":"s","job":"J","ok":false,"error":{"code":98,"text":"SYS-0008: JOB NOT FOUND"},"sets":[]}
    , try recordLine(a, try record(a, "r", 1, "s", "J", .{ .failure = .{ .raised = bip_0006 } }, errors.sys_0008, &.{}, &.{}, "/ecu")));
    try testing.expectEqualStrings(
        \\{"run":"r","index":1,"sgbd":"s","job":"J","ok":false,"error":{"code":98,"text":"SYS-0008: JOB NOT FOUND"},"sets":[]}
    , try recordLine(a, try record(a, "r", 1, "s", "J", .{ .failure = .{ .failed = "Open SGBD failed /ecu/s.prg" } }, errors.sys_0008, &.{}, &.{}, "/ecu")));
    // No EDIABAS error: .NET's other exception, coverage's EDIABAS_SYS_0000; the message is not
    // used (GetErrorDescription is never null).
    for ([_]engine.Failure{ .{ .failed = engine.open_failed_message }, .cancelled, .step_limit }) |f| {
        try testing.expectEqualStrings(
            \\{"run":"r","index":1,"sgbd":"s","job":"J","ok":false,"error":{"code":90,"text":"SYS-0000: INTERNAL ERROR"},"sets":[]}
        , try recordLine(a, try record(a, "r", 1, "s", "J", .{ .failure = f }, .none, &.{}, &.{}, "/ecu")));
    }
}

test "record: formats give each named result its formatted texts" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    // Values and texts as dev/golden/coverage-offline.jsonl has them (results20, results21).
    const entries = [_]results.Entry{
        res("ERGS", .S, .{ .text = "Ulrich" }),
        res("ERGR", .R, .{ .real = -13.45 }),
        res("OTHER", .L, .{ .integer = 7 }),
    };
    // FormatsByName: NAME=FORMAT by name in any case, in order; a format given twice keeps its
    // first place, with the later text (Ordinal: " T" and "T" are two formats); an entry
    // without '=' or with nothing before it is passed over; FormatResult's null is null; an
    // empty format is a format.
    const formats = [_][]const u8{ "ERGS=T", "ergr=R", "Ergs=10.4T", "ERGS", "=T", "ERGS=Q", "ERGS= T", "ergs=T", "ERGR=", "ERGR=08X", "NONE=T" };
    const rec = try record(a, "r", 0, "s", "J", .{ .ok = &.{.{ .entries = &entries }} }, .none, &formats, &.{}, "/ecu");
    const text = try recordLine(a, rec);
    try testing.expectEqualStrings(
        \\[[{"name":"ERGS","type":"text","value":"Ulrich","formatted":{"T":"Ulrich","10.4T":"      Ulri","Q":null," T":"Ulrich"}},{"name":"ERGR","type":"real","value":-13.45,"formatted":{"R":"-13.450000","":"-1.345000E+001","08X":"00000000"}},{"name":"OTHER","type":"long","value":7,"formatted":{}}]]}
    , text[std.mem.indexOf(u8, text, "[[").?..]);
}

test "isAllowed: upstream's five test SGBDs, any case, with or without .prg or .grp, never in a folder" {
    for ([_][]const u8{ "cmd_test1", "CMD_TEST2", "base1.prg", "Base2.PRG", "cmd_ident.grp", "cmd_ident" }) |n| try testing.expect(isAllowed(n));
    for ([_][]const u8{ "adapter_prg", "cmd_test1.b1v", "x/cmd_test1", "..\\base1", "cmd_test3", "" }) |n| try testing.expect(!isAllowed(n));
}
