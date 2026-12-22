//! `ediabasd-run run`: a coverage job list (reference/harness/coverage/*.json) through the Zig engine, one
//! JSONL record per job, byte for byte as `coverage run` (reference/harness/coverage/Program.cs) writes them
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
//! folder as `<ECU>`, as `follow --trace` writes them, for `node tools/trace-diff.ts` against the
//! .NET engine's file of the same run; after a job that changed TracePath, IfhTrace or
//! IfhTraceName (which closes upstream's trace, Net:3697) nothing more is written.
//!
//! The replay interface (plan 4): each run gets, as RunOne gives it a KlineInterface over its own
//! KlineTransport.Replay, a fresh `Replay` of its recording (testing/replay.zig: only a regular
//! file, opened afresh at each connect, strict or lenient, recorded or not) and a fresh `Live`
//! over it (link/live.zig, the interface the cable will have), and a fresh engine on that.
//! Without a recording named, every run replays an empty one. After the run's engine has
//! closed, the Live is closed (Dispose), so each session the run opened goes back to the
//! Replay once, whichever way the run ends; then the replay is judged as Program.cs judges it:
//! a strict one by StrictReplay.Problem (exit 3), a lenient named one that mismatched with a
//! warning. Nothing here opens a device.

const std = @import("std");
const builtin = @import("builtin");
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
const clock = @import("../interp/clock.zig");
const run = @import("../interp/run.zig");
const live_mod = @import("../link/live.zig");
const replay_mod = @import("../testing/replay.zig");
const coverage_model = @import("../testing/coverage_model.zig");
const EcuForms = @import("../testing/trace_follow.zig").EcuForms;
const win1252 = @import("../win1252.zig");
const Allocator = std.mem.Allocator;

pub const Interface = enum { offline, capture, replay };

/// One invocation: the paths as given.
pub const Setup = struct {
    jobs_path: []const u8 = default_jobs,
    ecu_path: []const u8 = default_ecu,
    out_path: []const u8,
    interface: Interface = .offline,
    /// Capture only.
    calls_path: ?[]const u8 = null,
    trace_dir: ?[]const u8 = null,
    /// Replay only, and at most one of the two: the one recording every run replays (--replay,
    /// --strict-replay), or the folder where run R replays R.jsonl (--replay-dir,
    /// --strict-replay-dir). With neither, every run replays an empty recording.
    recording: ?[]const u8 = null,
    replay_dir: ?[]const u8 = null,
    /// Every cable call must be the recording's next event, and the run must use it up.
    strict: bool = false,
    /// Replay only: each session is recorded in this folder (--record), run R's under DIR/R/ and
    /// then moved to DIR/R.jsonl when the runs each have their recording.
    record_dir: ?[]const u8 = null,
    /// Where the empty recording is made: TMPDIR, else /tmp (as .NET's Path.GetTempPath).
    temp_dir: []const u8 = "/tmp",
    /// For tests only: what every run's recording saw, summed. Outside a test build the field is
    /// void, so `ediabasd-run` holds no test hook (m3-results section 37, task 9 Minor 1).
    replay_seen: SeenHook = if (builtin.is_test) null else {},
};

/// Setup.replay_seen's type: the hook in a test build, nothing otherwise.
const SeenHook = if (builtin.is_test) ?*ReplaySeen else void;

/// The hook a run reports to: always null outside a test build, so what reports to it is not
/// compiled into `ediabasd-run`.
inline fn seenOf(hook: SeenHook) ?*ReplaySeen {
    return if (builtin.is_test) hook else null;
}

/// For tests: the sessions the runs' recordings opened and closed (Replay.opens and
/// Replay.closed), and how many were still open when their Replay was freed (none: the Live
/// closes each). `stop_after` ends a run's way otherwise than at its end, after that many of
/// its jobs: as an output that fails (the run's error), or as a cancel (AbortJobFunc) that the
/// run's later jobs end with.
pub const ReplaySeen = struct {
    runs: u32 = 0,
    opens: u32 = 0,
    closes: u32 = 0,
    left_open: u32 = 0,
    stop_after: ?struct { jobs: u32, as: enum { output_error, cancel } } = null,
    cancel: std.atomic.Value(bool) = .init(false),
};

/// RecordingNames.LacksSends (Program.cs; ruling P4-R7): what a lenient replay's recording
/// lacks after a mismatch.
pub const lacks_sends = "the recording written lacks this send and every later send of the session (the other calls are written): do not replay it strictly";

/// Upstream's test folder (the build's `-Dtest_ecu_dir`, by default the submodule's).
pub const default_ecu: []const u8 = build_options.test_ecu_dir;
/// reference/harness/coverage/jobs.json, corpus a.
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
/// A run's replay or recording is not as it must be (Program.cs's Problems).
const exit_problem = 3;

/// The largest recording read, for a strict verdict's first unused event.
const max_recording = 256 << 20;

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
    // The recording options (the command line checks them too): the replay interface only, at
    // most one recording or folder.
    if (setup.interface != .replay and (setup.recording != null or setup.replay_dir != null or setup.record_dir != null or setup.strict))
        return usageError(err, "--replay, --strict-replay, --replay-dir, --strict-replay-dir and --record need --interface replay", .{});
    if (setup.recording != null and setup.replay_dir != null) return usageError(err, "give one recording or one replay folder, not both", .{});
    // A run's name becomes a file name in the replay folder and, with --record, the record
    // folder, and in the trace folder (RecordingNames.Problem, as Program.cs runs it whenever
    // --trace is given too).
    if (setup.replay_dir != null or setup.trace_dir != null) {
        if (try recordingNamesProblem(arena, runs)) |why| return fail(err, "{s}: {s}", .{ setup.jobs_path, why });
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
    // The record folder is an output too (ruling P4-R15): libkline writes each session into it.
    const record_at = if (setup.record_dir) |rp| try outputAt(io, arena, rp) else null;
    for ([_]?[]const u8{ out_at, calls_at, record_at }, [_]?[]const u8{ setup.out_path, setup.calls_path, setup.record_dir }) |at, given| {
        if (at != null and isLink(io, at.?)) return fail(err, "cannot write {s}: a link to nothing", .{given.?});
    }
    // No output in the Ecu folder (ruling R-outreal, extended): --out, --calls, the trace folder,
    // each run's trace file and the record folder, by the real path each has or will have, as
    // init-census checks its --out. A mistyped path there would truncate an SGBD.
    const trace_would = if (setup.trace_dir) |p| try wouldBe(io, arena, p) else null;
    for ([_]?[]const u8{ out_at, calls_at, trace_would, record_at }, [_][]const u8{ "--out", "--calls", "--trace", "--record" }) |at, flag| {
        if (at) |p| if (isInside(ecu_real, p)) return usageError(err, "{s} must be outside the Ecu folder it reads: {s}", .{ flag, p });
    }
    // libkline refuses to open a replay it cannot record into (kline.h), so say so first.
    if (record_at) |p| {
        if (cwd.statFile(io, p, .{})) |st| {
            if (st.kind != .directory) return usageError(err, "could not record to {s}: it is a file, not a folder", .{setup.record_dir.?});
        } else |_| {}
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

    // The recording, or the replay folder, before anything is made. A recording is a regular file
    // only (testing/replay.zig's check, the one its open makes: ruling P4-R10 b).
    if (setup.recording) |p| switch (replay_mod.kindOf(io, p)) {
        .file => {},
        .missing => return fail(err, "{s}: no such recording", .{p}),
        .other => return fail(err, "{s}: not a regular file, and only a regular file is a recording", .{p}),
    };
    var replay_dir_real: ?[]const u8 = null;
    if (setup.replay_dir) |p| {
        var d = cwd.openDir(io, p, .{}) catch return fail(err, "{s}: no such folder", .{p});
        defer d.close(io);
        replay_dir_real = d.realPathFileAlloc(io, ".", arena) catch |e| return fail(err, "{s}: {s}", .{ p, @errorName(e) });
    }
    // A run is only ever given a recording this invocation wrote (RecordingNames.Stale).
    if (setup.replay_dir != null and record_at != null) {
        const stale = try staleRecordings(io, arena, record_at.?, runs);
        if (stale.len > 0) return fail(err, "{s} holds recordings from an earlier run; use an empty folder, or move them away: {s}", .{ setup.record_dir.?, try std.mem.join(arena, "; ", stale) });
    }

    // With no recording named, the replay is an empty one, made in the temp folder (Program.cs
    // writes it to Path.GetTempPath()).
    var empty: ?replay_mod.EmptyRecording = null;
    if (setup.interface == .replay and setup.recording == null and setup.replay_dir == null) {
        empty = replay_mod.EmptyRecording.make(io, arena, setup.temp_dir) catch |e| return fail(err, "cannot make an empty recording: {s}", .{@errorName(e)});
    }
    defer if (empty) |*e| e.remove(io);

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
    // The record folder after the outputs: an --out or --calls that cannot be opened leaves none
    // behind. --out is made (empty) by then, so a folder that cannot be made says so.
    // So is the trace folder, when there is one: the message names it too.
    var record_real: ?[]const u8 = null;
    if (setup.record_dir) |p| {
        const no_trace = if (setup.trace_dir) |t| try std.fmt.allocPrint(arena, "; no trace was written to {s}", .{t}) else "";
        var d = cwd.createDirPathOpen(io, p, .{}) catch |e| return fail(err, "cannot make the folder {s}: {s}; {s} is INCOMPLETE: it holds 0 records{s}", .{ p, @errorName(e), setup.out_path, no_trace });
        defer d.close(io);
        record_real = d.realPathFileAlloc(io, ".", arena) catch |e| return fail(err, "{s}: {s}; {s} is INCOMPLETE: it holds 0 records{s}", .{ p, @errorName(e), setup.out_path, no_trace });
    }

    var shared: machine.SharedMemory = .init(gpa);
    defer shared.deinit();
    var written: usize = 0;
    var verdicts: Verdicts = .{ .arena = arena };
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
        .strict = setup.strict,
        .named = setup.recording != null or setup.replay_dir != null,
        .verdicts = &verdicts,
        .seen = setup.replay_seen,
    };
    var jobs: usize = 0;
    var done_runs: usize = 0;
    for (runs, specs, refused) |r, list, no| {
        if (no) continue;
        // The run's recording (Setup.RecordingFor) and where its session is recorded
        // (Setup.RecordDirFor).
        var rec: ?RunRecording = null;
        if (setup.interface == .replay) {
            const own = if (replay_dir_real) |d| try std.fs.path.join(arena, &.{ d, try std.fmt.allocPrint(arena, "{s}.jsonl", .{r.run}) }) else setup.recording orelse empty.?.path;
            if (replay_dir_real != null) switch (replay_mod.kindOf(io, own)) {
                .file => {},
                // Its jobs are not run and not written; the other runs still run.
                .missing => {
                    try verdicts.add(.errors, "{s}: no recording {s}: the run was not run", .{ r.run, own });
                    continue;
                },
                .other => {
                    try verdicts.add(.errors, "{s}: {s} is not a regular file, so not a recording: the run was not run", .{ r.run, own });
                    continue;
                },
            };
            const record_for = if (record_real) |d| (if (replay_dir_real != null) try std.fs.path.join(arena, &.{ d, r.run }) else d) else null;
            rec = .{ .path = own, .record_dir = record_for, .per_run = replay_dir_real != null and record_real != null, .record_root = record_real };
        }
        runOne(ctx, r, list, rec) catch |e| {
            // What was written stays, flushed: whole records of the jobs before the failure
            // (coverage run, too, leaves the runs before an exception in its file). What the runs
            // before it found is still said, then the error.
            out.writer.interface.flush() catch {};
            if (calls) |c| c.writer.interface.flush() catch {};
            try verdicts.print(err);
            const why: []const u8 = switch (e) {
                error.OutWriteFailed => "cannot write the records",
                error.CallsWriteFailed => "cannot write the calls",
                error.TraceWriteFailed => "cannot write its trace",
                error.BadRunName => "a run name that is not a file name, for the trace",
                error.ConfigRefused => "its config was refused",
                error.RecordFolderFailed => "cannot make its record folder",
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
    try verdicts.print(err);
    if (refused_runs > 0) return fail(err, "{d} runs refused (above): {s} lacks their jobs", .{ refused_runs, setup.out_path });
    try err.flush();
    if (verdicts.errors.items.len > 0) return exit_error;
    if (verdicts.problems.items.len > 0) return exit_problem;
    return exit_ok;
}

/// What ended the runs beside their records (Program.cs's Verdicts): an error (exit 1), a
/// problem (exit 3), a warning (no change to the exit). Printed in that file's order: warnings,
/// errors, problems.
const Verdicts = struct {
    arena: Allocator,
    warnings: std.ArrayList([]const u8) = .empty,
    errors: std.ArrayList([]const u8) = .empty,
    problems: std.ArrayList([]const u8) = .empty,

    fn add(self: *Verdicts, comptime which: enum { warnings, errors, problems }, comptime fmt: []const u8, args: anytype) !void {
        try @field(self, @tagName(which)).append(self.arena, try std.fmt.allocPrint(self.arena, fmt, args));
    }

    fn print(self: *const Verdicts, err: *std.Io.Writer) !void {
        for ([_][]const []const u8{ self.warnings.items, self.errors.items, self.problems.items }) |list| {
            for (list) |line| try err.print("ediabasd-run: {s}\n", .{line});
        }
        try err.flush();
    }
};

/// A run's recording on the replay interface: the file it replays, the folder its session is
/// recorded in, and, recording one file per run, the record folder its session moves to.
const RunRecording = struct {
    path: []const u8,
    record_dir: ?[]const u8,
    per_run: bool,
    record_root: ?[]const u8,
};

/// The empty recording a run replays when none is named (testing/replay.zig's; the one type).
pub const EmptyRecording = replay_mod.EmptyRecording;

/// RecordingNames.Problem (Program.cs): null when every run name may name a file in the replay
/// and record folders, else why not. A name is a plain file name: not empty, not `.` or `..`, no
/// `/`, `\\`, NUL or control character; run R claims R and R.jsonl, and no two runs may claim one
/// name, compared without ASCII case (a Mac's folders ignore case). This runner takes ASCII
/// names only: the .NET tool compares names in Unicode form C ignoring case, which this one
/// cannot, so it refuses more, never less.
fn recordingNamesProblem(arena: Allocator, runs: []const coverage_model.CoverageRun) !?[]const u8 {
    var claimed: std.StringHashMapUnmanaged([]const u8) = .empty;
    for (runs) |r| {
        const plain = r.run.len > 0 and !std.mem.eql(u8, r.run, ".") and !std.mem.eql(u8, r.run, "..") and
            for (r.run) |c| {
                if (c == '/' or c == '\\' or c < 0x20 or c == 0x7F) break false;
            } else true;
        if (!plain) return try std.fmt.allocPrint(arena, "run \"{s}\" cannot name a file: a run name must be a plain file name", .{try printable(arena, r.run)});
        for (r.run) |c| if (c >= 0x80) return try std.fmt.allocPrint(arena, "run \"{s}\" cannot name a file here: this runner takes run names of ASCII characters only", .{r.run});
        // As given, for the message; without ASCII case, for the claim.
        const names = [_][]const u8{ r.run, try std.fmt.allocPrint(arena, "{s}.jsonl", .{r.run}) };
        var keys: [2][]const u8 = undefined;
        for (names, &keys) |n, *k| {
            k.* = try std.ascii.allocLowerString(arena, n);
            if (claimed.get(k.*)) |other| return try std.fmt.allocPrint(arena, "runs \"{s}\" and \"{s}\" would share the file name \"{s}\"", .{ other, r.run, n });
        }
        for (keys) |k| try claimed.put(arena, k, r.run);
    }
    return null;
}

/// A name as one line: each control character as \uXXXX.
fn printable(arena: Allocator, name: []const u8) ![]const u8 {
    var out: std.ArrayList(u8) = .empty;
    for (name) |c| {
        if (c < 0x20 or c == 0x7F) try out.print(arena, "\\u{X:0>4}", .{c}) else try out.append(arena, c);
    }
    return out.items;
}

/// RecordingNames.Stale (Program.cs): what in the record folder a run could take for its own
/// recording: anything at R.jsonl, a file or a symbolic link at R (a link is never followed: the
/// session would be written at its target, final review B Minor 3), a folder at R that is not
/// empty.
fn staleRecordings(io: std.Io, arena: Allocator, record_dir: []const u8, runs: []const coverage_model.CoverageRun) ![]const []const u8 {
    var stale: std.ArrayList([]const u8) = .empty;
    const cwd = std.Io.Dir.cwd();
    for (runs) |r| {
        const folder = try std.fs.path.join(arena, &.{ record_dir, r.run });
        const target = try std.fmt.allocPrint(arena, "{s}.jsonl", .{folder});
        if (cwd.statFile(io, target, .{ .follow_symlinks = false })) |_| {
            try stale.append(arena, try std.fmt.allocPrint(arena, "{s} already exists", .{target}));
        } else |_| {}
        const st = cwd.statFile(io, folder, .{ .follow_symlinks = false }) catch continue;
        if (st.kind == .sym_link) {
            try stale.append(arena, try std.fmt.allocPrint(arena, "{s} is a symbolic link", .{folder}));
            continue;
        }
        if (st.kind != .directory) {
            try stale.append(arena, try std.fmt.allocPrint(arena, "{s} is a file", .{folder}));
            continue;
        }
        var d = cwd.openDir(io, folder, .{ .iterate = true }) catch continue;
        defer d.close(io);
        var it = d.iterate();
        if (it.next(io) catch null) |_| try stale.append(arena, try std.fmt.allocPrint(arena, "{s} is not empty", .{folder}));
    }
    return stale.items;
}

/// RecordingNames.MoveSession (Program.cs): moves run's recording from DIR/R/ to DIR/R.jsonl
/// when that folder holds exactly one file with exactly one "open" event, and removes the
/// folder; null then. Else nothing moves, nothing is deleted or overwritten (the move refuses an
/// existing target itself), and the answer says why. The answer is allocated in `arena`; the
/// recording's text (up to 256 MiB) and its parse only in an arena of `scratch`'s, freed here.
fn moveSession(io: std.Io, arena: Allocator, scratch: Allocator, record_dir: []const u8, run_name: []const u8) !?[]const u8 {
    var text_arena = std.heap.ArenaAllocator.init(scratch);
    defer text_arena.deinit();
    const cwd = std.Io.Dir.cwd();
    const folder = try std.fs.path.join(arena, &.{ record_dir, run_name });
    const target = try std.fmt.allocPrint(arena, "{s}.jsonl", .{folder});
    var files: std.ArrayList([]const u8) = .empty;
    if (cwd.openDir(io, folder, .{ .iterate = true })) |d_| {
        var d = d_;
        defer d.close(io);
        var it = d.iterate();
        while (it.next(io) catch null) |e| try files.append(arena, try std.fs.path.join(arena, &.{ folder, e.name }));
    } else |_| {}
    const why: ?[]const u8 = why: {
        if (files.items.len != 1) break :why try std.fmt.allocPrint(arena, "{s} holds {d} files, not one", .{ folder, files.items.len });
        const only = files.items[0];
        // A regular file past the bound is not read (readText would refuse it as not a file).
        if (cwd.statFile(io, only, .{})) |st| {
            if (st.kind == .file and st.size > max_recording) break :why try std.fmt.allocPrint(arena, "{s} is larger than 256 MiB", .{only});
        } else |_| {}
        const text = replay_mod.readText(io, text_arena.allocator(), only, max_recording) orelse break :why try std.fmt.allocPrint(arena, "{s} is not a file", .{only});
        const n = openEvents(text_arena.allocator(), text);
        if (n != 1) break :why try std.fmt.allocPrint(arena, "{s} holds {d} sessions (\"open\" events), not one: split it with node tools/telegrams.ts split", .{ only, n });
        cwd.renamePreserve(only, cwd, target, io) catch |e| break :why switch (e) {
            error.PathAlreadyExists => try std.fmt.allocPrint(arena, "{s} already exists", .{target}),
            else => @errorName(e),
        };
        break :why null;
    };
    if (why) |w| return try std.fmt.allocPrint(arena, "{s}: its recording was not moved to {s}: {s}; the files stay where they are", .{ run_name, target, w });
    cwd.deleteDir(io, folder) catch {};
    return null;
}

/// One line of a recording as Program.cs reads it: trimmed of spaces, tabs and \r; its "op" if
/// it is a JSON object with a string "op", else null (not an event).
fn eventOp(arena: Allocator, raw: []const u8) ?[]const u8 {
    const line = std.mem.trim(u8, raw, " \r\t");
    const v = std.json.parseFromSliceLeaky(std.json.Value, arena, line, .{}) catch return null;
    if (v != .object) return null;
    const op = v.object.get("op") orelse return null;
    return if (op == .string) op.string else null;
}

/// How many lines of a recording are an "open" event (RecordingNames.Opens).
fn openEvents(arena: Allocator, text: []const u8) usize {
    var n: usize = 0;
    var lines = std.mem.splitScalar(u8, text, '\n');
    while (lines.next()) |raw| {
        if (std.mem.trim(u8, raw, " \r\t").len == 0) continue;
        if (eventOp(arena, raw)) |op| {
            if (std.mem.eql(u8, op, "open")) n += 1;
        }
    }
    return n;
}

/// firstUnused of the recording at `path`: the text (up to 256 MiB) read and parsed in an arena
/// of `scratch`'s, freed here, the answer allocated in `arena`. Null when nothing is left or the
/// file cannot be read.
fn firstUnusedIn(io: std.Io, arena: Allocator, scratch: Allocator, path: []const u8, remaining: usize) !?[]const u8 {
    if (remaining == 0) return null;
    var text_arena = std.heap.ArenaAllocator.init(scratch);
    defer text_arena.deinit();
    const ta = text_arena.allocator();
    const text = replay_mod.readText(io, ta, path, max_recording) orelse return null;
    const first = try firstUnused(ta, text, remaining) orelse return null;
    return try arena.dupe(u8, first);
}

/// StrictReplay.Problem (reference/harness/coverage/CoverageModel.cs:123): null when the strict replay went
/// as recorded, else the message for exit 3. `opens` is how many times the recording was opened;
/// `first_unused`, firstUnused's answer for the events left over.
pub fn strictProblem(arena: Allocator, run_name: []const u8, was_opened: bool, mismatch: ?[]const u8, remaining: usize, opens: u32, first_unused: ?[]const u8) !?[]const u8 {
    if (!was_opened) return try std.fmt.allocPrint(arena, "{s}: the strict replay was never opened: no job connected, or libkline refused the recording. " ++
        "If the recording's receives have no \"want\" (it was made before 2026-12-04), a strict replay refuses it: " ++
        "re-record it through a replay (coverage run --replay OLD --record DIR) and use the recording that writes.", .{run_name});
    if (mismatch) |m| return try std.fmt.allocPrint(arena, "{s}: the strict replay did not go as recorded: {s}", .{ run_name, m });
    if (opens > 1) return try std.fmt.allocPrint(arena, "{s}: the strict replay opened the recording {d} times: a strict replay is one session, and each open " ++
        "starts the recording again from its first event, so every session after the first was compared with the first one's events. " ++
        "A recording that holds several sessions (several \"open\" events) must be split into one file per session first.", .{ run_name, opens });
    if (remaining > 0) {
        const first = if (first_unused) |f| try std.fmt.allocPrint(arena, ", the first unused is {s}", .{f}) else "";
        return try std.fmt.allocPrint(arena, "{s}: the strict replay has {d} {s} left over{s}: the engine stopped before the recording did", .{ run_name, remaining, if (remaining == 1) "event" else "events", first });
    }
    return null;
}

/// StrictReplay.FirstUnused (CoverageModel.cs): the first event a strict replay left unused, as
/// "event 7 (send)", numbered as libkline numbers a mismatch: the event's 1-based position among
/// the file's events (a line trimmed of spaces, tabs and \r; a blank line is no event).
/// `remaining` counts the events after the cursor other than open, close, refused and sendfail
/// (format 3; libkline's strict replay skips it). Null when nothing is left, when the text holds
/// fewer such events, or when a line is not an event with a known op (libkline refuses that
/// recording whole).
pub fn firstUnused(arena: Allocator, text: []const u8, remaining: usize) !?[]const u8 {
    if (remaining == 0) return null;
    const ops = [_][]const u8{ "open", "line", "dtr", "rts", "break", "concept", "interbyte", "send", "recv", "purge", "refused", "close", "dsr", "sendfail" };
    const Counted = struct { index: usize, op: []const u8 };
    var counted: std.ArrayList(Counted) = .empty;
    var index: usize = 0;
    var lines = std.mem.splitScalar(u8, text, '\n');
    while (lines.next()) |raw| {
        if (std.mem.trim(u8, raw, " \r\t").len == 0) continue;
        index += 1;
        const op = eventOp(arena, raw) orelse return null;
        for (ops) |known| {
            if (std.mem.eql(u8, known, op)) break;
        } else return null;
        const skipped = for ([_][]const u8{ "open", "close", "refused", "sendfail" }) |s| {
            if (std.mem.eql(u8, op, s)) break true;
        } else false;
        if (!skipped) try counted.append(arena, .{ .index = index, .op = op });
    }
    if (remaining > counted.items.len) return null;
    const c = counted.items[counted.items.len - remaining];
    return try std.fmt.allocPrint(arena, "event {d} ({s})", .{ c.index, c.op });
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
/// `listing-hashes`); `coverage run` and `census` have its C# twin (reference/harness/coverage/RealPaths.cs).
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
    /// The replay is strict; a recording (or a replay folder) was named, not the empty one.
    strict: bool,
    named: bool,
    verdicts: *Verdicts,
    seen: SeenHook,
};

const RunError = error{ OutOfMemory, OutWriteFailed, CallsWriteFailed, TraceWriteFailed, BadRunName, ConfigRefused, RecordFolderFailed };

/// RunOne: one run on a fresh engine (and, on the replay interface, `recording`'s fresh Replay and
/// Live).
fn runOne(ctx: Ctx, r: coverage_model.CoverageRun, specs: []const coverage_model.JobSpec, recording: ?RunRecording) RunError!void {
    var run_arena = std.heap.ArenaAllocator.init(ctx.gpa);
    defer run_arena.deinit();
    const ra = run_arena.allocator();

    // The engine's clock (what Options.clock null makes), which the live interface times its
    // transmits by too.
    const system = try ra.create(clock.System);
    system.* = .{ .io = ctx.io };
    const clk = system.clock();

    // The live interface over the run's own replay. Both are closed after the engine on every
    // way out of the run (Dispose: ENDE first, then the interface): the Live first, which hands
    // the session it holds back to the Replay, then the Replay. These defers come before the
    // engine's, so they run after it.
    var replay: ?*replay_mod.Replay = null;
    var live: ?*live_mod.Live = null;
    defer if (replay) |p| {
        if (seenOf(ctx.seen)) |s| {
            s.runs += 1;
            s.opens += p.opens();
            s.closes += p.closed;
            if (p.current != null) s.left_open += 1;
        }
        p.deinit();
    };
    defer if (live) |l| l.close();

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
        .replay => on_replay: {
            // runJobs gives every run on the replay interface its recording.
            const own = recording.?;
            if (own.record_dir) |d| std.Io.Dir.cwd().createDirPath(ctx.io, d) catch return error.RecordFolderFailed;
            const p = try ra.create(replay_mod.Replay);
            p.* = .init(ctx.gpa, ctx.io, own.path, .{ .strict = ctx.strict, .record_dir = own.record_dir });
            replay = p;
            // The config the Live reads (RetryComm) is the engine's, named once it exists.
            const no_props = try ra.create(props_mod.Props);
            no_props.* = try .init(ra, ctx.ecu_path);
            const l = try ra.create(live_mod.Live);
            l.* = .init(ra, p.opener(), clk, no_props);
            live = l;
            break :on_replay l.interface();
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
        .clock = clk,
        .shared = ctx.shared,
        .sink = if (trace) |t| t.sink() else null,
        .cancel = if (seenOf(ctx.seen)) |s| &s.cancel else null,
    });
    defer e.deinit();
    if (live) |l| l.props = e.props();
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
        const result = callJob(&e, live, .of(spec, r.sgbd)) catch |x| return switch (x) {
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
        if (seenOf(ctx.seen)) |s| if (s.stop_after) |stop| if (index + 1 == stop.jobs) switch (stop.as) {
            .output_error => return error.OutWriteFailed,
            .cancel => s.cancel.store(true, .monotonic),
        };
    }
    // Dispose: ENDE of the SGBD still open; its calls are on no line. Then the interface: the
    // replay session goes back, its mismatch and remaining count kept, its recording closed.
    e.close() catch |x| return switch (x) {
        error.OutOfMemory => error.OutOfMemory,
        error.WriteFailed => error.TraceWriteFailed,
    };
    if (live) |l| l.close();
    if (replay) |p| try judgeReplay(ctx, r.run, p, recording.?);
    if (trace) |t| t.finish() catch return error.TraceWriteFailed;
}

/// One job, as every runner of jobs on this engine runs it (the per-job sequence written once,
/// ruling F9; `gate-screen` too, P4-F18): on the live interface the job's reason made its own
/// first (KlineTransport.ClearReason, as the .NET service clears it before each job,
/// NativeEdiabasApi.cs:302; the latch and the refusal stay, and the first telegram sent is
/// forgotten), then `Engine.call`.
pub fn callJob(e: *engine.Engine, live: ?*live_mod.Live, c: engine.Call) error{ OutOfMemory, WriteFailed }!engine.JobResult {
    if (live) |l| l.clearReason();
    return e.call(c);
}

/// RunOne's end on the replay interface: a strict replay judged (a problem, exit 3), a lenient
/// one that mismatched a warning, and a run's own recording moved to DIR/R.jsonl.
fn judgeReplay(ctx: Ctx, run_name: []const u8, p: *const replay_mod.Replay, rec: RunRecording) error{OutOfMemory}!void {
    const v = ctx.verdicts;
    if (ctx.strict) {
        const remaining = p.remaining();
        const first = try firstUnusedIn(ctx.io, v.arena, ctx.gpa, rec.path, remaining);
        if (try strictProblem(v.arena, run_name, p.opens() > 0, p.mismatch(), remaining, p.opens(), first)) |why| try v.problems.append(v.arena, why);
    } else if (ctx.named) {
        // Lenient: the run went on, but the recording did not cover what the engine did.
        if (p.mismatch()) |m| try v.add(.warnings, "{s}: the lenient replay mismatched: {s}{s}{s}", .{ run_name, m, if (rec.record_dir != null) "; " else "", if (rec.record_dir != null) lacks_sends else "" });
    }
    if (rec.per_run) {
        if (try moveSession(ctx.io, v.arena, ctx.gpa, rec.record_root.?, run_name)) |why| try v.problems.append(v.arena, why);
    }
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
/// sets none), held to policy/cases/golden/json-escaping.txt.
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
        return .{ .ctx = t, .reads = .upstream, .beginFn = begin, .endFn = end };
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

test "moveSession: a recording over the size bound is said to be larger, not \"not a file\"" {
    // Final review B, Minor 6. A sparse file one byte past the bound: nothing is read or moved.
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const io = std.testing.io;
    try tmp.dir.createDirPath(io, "rec/r1");
    const f = try tmp.dir.createFile(io, "rec/r1/kline-1.jsonl", .{});
    try f.setLength(io, max_recording + 1);
    f.close(io);
    const dir = try tmp.dir.realPathFileAlloc(io, "rec", a);
    const why = (try moveSession(io, a, std.testing.allocator, dir, "r1")) orelse return error.TestUnexpectedResult;
    const only = try std.fs.path.join(a, &.{ dir, "r1", "kline-1.jsonl" });
    try std.testing.expectEqualStrings(try std.fmt.allocPrint(a, "r1: its recording was not moved to {s}/r1.jsonl: {s} is larger than 256 MiB; the files stay where they are", .{ dir, only }), why);
    try tmp.dir.access(io, "rec/r1/kline-1.jsonl", .{});
}

test "moveSession: the recording's text is read in the scratch allocator, so the verdicts' arena keeps none of it" {
    // m3-results section 37, task 9 Minor 6: up to 256 MiB of recording text per run was kept in
    // the invocation's arena. One open event, then 1 MiB of blank line.
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const io = std.testing.io;
    try tmp.dir.createDirPath(io, "rec/r1");
    const text = try std.mem.concat(std.testing.allocator, u8, &.{ "{\"op\":\"open\"}\n", &(@as([1 << 20]u8, @splat(' '))), "\n" });
    defer std.testing.allocator.free(text);
    try tmp.dir.writeFile(io, .{ .sub_path = "rec/r1/kline-1.jsonl", .data = text });
    const dir = try tmp.dir.realPathFileAlloc(io, "rec", std.testing.allocator);
    defer std.testing.allocator.free(dir);
    const before = arena.queryCapacity();
    try std.testing.expectEqual(null, try moveSession(io, a, std.testing.allocator, dir, "r1"));
    try tmp.dir.access(io, "rec/r1.jsonl", .{});
    try std.testing.expect(arena.queryCapacity() - before < 64 << 10);
}

test "firstUnusedIn: the recording's text is read in the scratch allocator; the answer is the verdicts'" {
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const io = std.testing.io;
    const text = try std.mem.concat(std.testing.allocator, u8, &.{ "{\"op\":\"open\"}\n", &(@as([1 << 20]u8, @splat(' '))), "\n{\"op\":\"send\",\"hex\":\"01\"}\n" });
    defer std.testing.allocator.free(text);
    try tmp.dir.writeFile(io, .{ .sub_path = "r1.jsonl", .data = text });
    const path = try tmp.dir.realPathFileAlloc(io, "r1.jsonl", std.testing.allocator);
    defer std.testing.allocator.free(path);
    const before = arena.queryCapacity();
    try std.testing.expectEqualStrings("event 2 (send)", (try firstUnusedIn(io, a, std.testing.allocator, path, 1)).?);
    try std.testing.expect(arena.queryCapacity() - before < 64 << 10);
    try std.testing.expectEqual(null, try firstUnusedIn(io, a, std.testing.allocator, path, 0));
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
    // Values and texts as policy/cases/golden/coverage-offline.jsonl has them (results20, results21).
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

test "strictProblem: StrictReplay.Problem's four refusals, in its order, and none when the replay went as recorded" {
    const a = std.testing.allocator;
    var arena = std.heap.ArenaAllocator.init(a);
    defer arena.deinit();
    const ar = arena.allocator();
    try std.testing.expectEqual(null, try strictProblem(ar, "r", true, null, 0, 1, null));
    // Opened more than once (CoverageModel.cs:137): said before the events left over.
    try std.testing.expectEqualStrings("r: the strict replay opened the recording 2 times: a strict replay is one session, and each open " ++
        "starts the recording again from its first event, so every session after the first was compared with the first one's events. " ++
        "A recording that holds several sessions (several \"open\" events) must be split into one file per session first.", (try strictProblem(ar, "r", true, null, 3, 2, "event 4 (send)")).?);
    // A mismatch is said before the opens.
    try std.testing.expectEqualStrings("r: the strict replay did not go as recorded: m", (try strictProblem(ar, "r", true, "m", 0, 2, null)).?);
    // Never opened is said first of all.
    try std.testing.expect(std.mem.startsWith(u8, (try strictProblem(ar, "r", false, "m", 1, 0, null)).?, "r: the strict replay was never opened: "));
    // Events left over, the first unused unknown: the count alone.
    try std.testing.expectEqualStrings("r: the strict replay has 2 events left over: the engine stopped before the recording did", (try strictProblem(ar, "r", true, null, 2, 1, null)).?);
    try std.testing.expectEqualStrings("r: the strict replay has 1 event left over, the first unused is event 3 (recv): the engine stopped before the recording did", (try strictProblem(ar, "r", true, null, 1, 1, "event 3 (recv)")).?);
}

test "firstUnused: numbered among the file's events, open close and refused not counted; unknown when it cannot say" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const ar = arena.allocator();
    // A line indented and ended by \r\n, and a blank line: both as Program.cs trims them.
    const text = "{\"op\":\"open\"}\n\n  {\"op\":\"send\",\"hex\":\"01\"}\r\n{\"op\":\"recv\",\"hex\":\"02\"}\n{\"op\":\"close\"}\n{\"op\":\"dsr\",\"on\":true}\n";
    // Counted from the end: dsr (event 5), recv (event 3), send (event 2); the blank line is no event.
    try std.testing.expectEqualStrings("event 5 (dsr)", (try firstUnused(ar, text, 1)).?);
    try std.testing.expectEqualStrings("event 3 (recv)", (try firstUnused(ar, text, 2)).?);
    try std.testing.expectEqualStrings("event 2 (send)", (try firstUnused(ar, text, 3)).?);
    // Nothing left; more left than the text holds; a line that is no event with a known op.
    try std.testing.expectEqual(null, try firstUnused(ar, text, 0));
    try std.testing.expectEqual(null, try firstUnused(ar, text, 4));
    try std.testing.expectEqual(null, try firstUnused(ar, "{\"op\":\"send\"}\n{\"op\":\"wiggle\"}\n", 1));
    try std.testing.expectEqual(null, try firstUnused(ar, "{\"op\":\"send\"}\nnot json\n", 1));
    try std.testing.expectEqual(null, try firstUnused(ar, "{\"op\":\"send\"}\n{\"op\":7}\n", 1));
}

test "firstUnused: a sendfail (format 3) is not counted, as libkline's strict replay skips it" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const ar = arena.allocator();
    const text = "{\"op\":\"open\",\"v\":3}\n{\"op\":\"send\",\"hex\":\"01\"}\n{\"op\":\"sendfail\",\"written\":0,\"reason\":\"io\"}\n{\"op\":\"recv\",\"hex\":\"\"}\n{\"op\":\"close\"}\n";
    try std.testing.expectEqualStrings("event 4 (recv)", (try firstUnused(ar, text, 1)).?);
    try std.testing.expectEqualStrings("event 2 (send)", (try firstUnused(ar, text, 2)).?);
    try std.testing.expectEqual(null, try firstUnused(ar, text, 3));
}
