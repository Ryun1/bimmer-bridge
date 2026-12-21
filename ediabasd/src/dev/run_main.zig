//! ediabasd-run: the Zig interpreter's developer runner. Never installed by `zig build`'s default
//! step; `zig build runner` installs zig-out/dev/ediabasd-run.
//!
//!     ediabasd-run listing FILE                    BESTDIS's listing of one SGBD to stdout
//!     ediabasd-run listing-hashes DIR --out FILE   one line per .prg/.grp of DIR, as
//!                                                  `census listing-hashes` writes them
//!     ediabasd-run follow STEPS.gz --ecu DIR [--jobs FILE] [--interface offline|capture|replay]
//!                         [--trace DIR]
//!                                                  the interpreter held to a steps file
//!                                                  (policy/cases/golden/trace-*.txt.gz), step by step;
//!                                                  with --jobs, the engine runs the job list
//!     ediabasd-run run --out FILE [--jobs FILE] [--ecu DIR] [--interface offline|capture|replay]
//!                      [--replay FILE | --strict-replay FILE | --replay-dir DIR | --strict-replay-dir DIR]
//!                      [--record DIR] [--calls FILE] [--trace DIR]
//!                                                  a job list through the engine, one record
//!                                                  per job as `coverage run` writes it
//!     ediabasd-run init-census DIR --out FILE      each .prg's INITIALISIERUNG on the capture
//!                                                  interface, one row per file as `census
//!                                                  concepts --rows` writes it
//!     ediabasd-run gate-screen --ecu DIR --rows FILE [--with-args SGBD:JOB]... SGBD...
//!                                                  the gate screen on an empty replay, one row
//!                                                  per probe as `gate-screen --rows` writes it
//!
//! Exit 0 ok (for follow: no mismatch), 1 an error (for follow: a mismatch), 2 usage, 3 (run)
//! a replay or recording not as it must be. Nothing here opens a port or talks to a car: the
//! replay interface replays a recording file.

const std = @import("std");
const ediabasd = @import("ediabasd");
const listing = ediabasd.dev.listing;
const run_jobs = ediabasd.dev.run_jobs;
const init_census = ediabasd.dev.init_census;
const gate_screen = ediabasd.dev.gate_screen;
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
    \\       ediabasd-run follow STEPS.gz --ecu DIR [--jobs JOBS.json] [--interface offline|capture|replay] [--trace DIR]
    \\       ediabasd-run run --out FILE [--jobs FILE] [--ecu DIR] [--interface offline|capture|replay]
    \\                        [--replay FILE | --strict-replay FILE | --replay-dir DIR | --strict-replay-dir DIR]
    \\                        [--record DIR] [--calls FILE] [--trace DIR]
    \\       ediabasd-run init-census DIR --out FILE
    \\       ediabasd-run gate-screen --ecu DIR --rows FILE [--with-args SGBD:JOB]... SGBD...
    \\
    \\listing: upstream BESTDIS's listing of one SGBD to stdout, its bytes as BESTDIS writes them (Windows-1252).
    \\listing-hashes: one line per .prg/.grp of DIR (extension in any case), written to FILE,
    \\  "<sha256 of the listing, lower-case hex>  <file name>\n" or "error  <file name>\n" for a file
    \\  whose layout is refused or that BESTDIS throws on (the reason goes to stderr as
    \\  "<file name>: <reason>", never into FILE). Lines are sorted by the file name as on disk, by byte.
    \\  FILE must not be inside DIR (real paths, links resolved, without ASCII case; exit 2): it is
    \\  written whole beside its real path, then renamed over it (a link is replaced at its target).
    \\follow: runs the jobs of a steps file (reference/harness/coverage/TraceSteps.cs, as policy/cases/golden/trace-offline.txt.gz)
    \\  on the Zig interpreter over the SGBDs of --ecu DIR (its EcuPath, and the folder fopen reads),
    \\  every trace line held to the file's with the folder as <ECU>, and fix_files' FILE_OUTSIDE to
    \\  what this engine does (decision C, README D22). Prints a line per run ("NAME: N steps", or
    \\  "NAME: the trace ends inside a job, after N steps"), then the totals; at a mismatch, both
    \\  lines, and exit 1.
    \\  --jobs FILE: the job list the steps file was traced from (reference/harness/coverage/*.json). The engine
    \\  runs each run's jobs from it, with its config and results requests, and decides itself
    \\  which jobs run (INITIALISIERUNG, ENDE, IDENTIFIKATION, the virtual jobs); the file's job
    \\  and end lines are compared too, and their counts printed before the totals. Without it,
    \\  each job the steps file names runs on the job host, with no results request.
    \\  --interface: the interface each run gets, fresh, as the trace's (default offline); replay is the
    \\  live interface (the one the cable will have) over an empty recording, as the .NET traces were made.
    \\  --trace DIR: each run's lines as the Zig engine wrote them, to DIR/<run>.trc, for
    \\  `node tools/trace-diff.ts` against the .NET engine's (reference/harness/coverage run --trace). DIR, and each
    \\  trace file, must be outside --ecu DIR (real paths, links resolved, without ASCII case): exit 2
    \\  for DIR, before it is made; exit 1 for a trace file (a link in DIR into the Ecu folder).
    \\run: runs a job list (default reference/harness/coverage/jobs.json) on the Zig engine over the SGBDs of --ecu DIR
    \\  (default upstream's test folder, where only its five test SGBDs may be named), a fresh engine
    \\  per run, and writes one JSON line per job to FILE, byte for byte as `reference/harness/coverage run` writes
    \\  the .NET engine's (compare them with `coverage compare A B --exact`). FILE is created, or
    \\  truncated when it exists; one that is a folder is an error, and so is --out, --calls or a run's
    \\  trace file naming the same file (exit 2). The run's config is set as given, but a run whose
    \\  config sets EcuPath to anything but DIR's real path, byte for byte, is refused before anything
    \\  runs (README D24: this engine serves that one folder); the other runs run, and the exit is 1.
    \\  --interface: offline (the default, but with a recording option), capture, or replay: the live
    \\  interface (the one the cable will have) over a libkline recording, a fresh one per run, as
    \\  `coverage run --interface replay` gives KlineInterface. With no recording named, every run
    \\  replays an empty one: a connect opens it, and every send fails.
    \\  --replay FILE: a lenient replay of FILE; --strict-replay FILE: every cable call must be its next
    \\  event, and at the run's end the replay must have been opened, have met no mismatch and have
    \\  no event left over, else exit 3 with the run and what went wrong (StrictReplay.Problem's
    \\  text). --replay-dir DIR, --strict-replay-dir DIR: the same, run R replaying DIR/R.jsonl; a run
    \\  with no file there is not run (an error, exit 1), and the others run; run names must then be
    \\  plain ASCII file names, no two the same but for case (exit 1). A recording is a regular file
    \\  only: a folder, a device or a pipe is refused before it is opened (exit 1). At most one of the
    \\  four, and none with offline or capture (exit 2). A lenient replay that mismatched is a
    \\  warning, with --record saying what the recording written lacks.
    \\  --record DIR: each replay session is recorded to DIR (libkline's kline-<time>-<pid>.jsonl); with
    \\  --replay-dir or --strict-replay-dir, run R's under DIR/R/ and then moved to DIR/R.jsonl (exit 1
    \\  before anything runs if one is there already; exit 3 if a run's folder does not end up holding
    \\  one session). DIR must be outside --ecu DIR (exit 2), not a link to nothing (exit 1), not a file
    \\  (exit 2).
    \\  --calls FILE (capture only): one line per job, what the interface recorded, as `coverage run`'s.
    \\  --trace DIR: as `coverage run --trace` sets the tracing (but for runs with "trace": false),
    \\  each run's lines as the Zig engine wrote them, to DIR/<run>.trc, as `follow --trace` writes them.
    \\  FILE, --calls, the trace folder and each run's trace file must be outside --ecu DIR (real
    \\  paths, links resolved, without ASCII case; exit 2 before anything is made), as `coverage run`.
    \\  Exit 0 when every job ran (whatever its result), 1 on an I/O or job-list error, a refused run or a
    \\  run with no recording, 3 when a replay or recording was not as it must be (and no error).
    \\  An error after the runs began leaves FILE INCOMPLETE (stderr says so and how many records it
    \\  holds): whole records of the jobs before the failure, as `coverage run` leaves its runs.
    \\init-census: runs the INITIALISIERUNG of each .prg of DIR (extension in any case) on the capture
    \\  interface (no cable, no device: it records what the job asks and stops it at the first call that
    \\  would reach a car), a fresh engine per file over DIR's real path, and writes one JSON line per
    \\  file to FILE, byte for byte as `census concepts DIR --rows FILE` writes the .NET engine's:
    \\  {"file","status","concept","params","calls","error","sets"}, sorted by the bytes of the name;
    \\  status ok, no_xsetpar, job_error or error; error null, an EDIABAS error's name, "stopped: MEMBER"
    \\  or "failed"; sets as `run` writes them. An entry named so that is not a regular file of at
    \\  least one byte (a folder, a FIFO, a device, an empty file) or is a symbolic link (README D31)
    \\  is never opened: a row with status error. FILE must be outside DIR (real paths, links
    \\  resolved; exit 2): it is written whole beside its real path, then renamed over it (a link is
    \\  replaced at its target), so nothing in DIR is written, renamed or deleted. Exit 0 when every
    \\  file has its row, 1 on an I/O error: FILE is not written, or, when the rows of the files before
    \\  the failure could be written, stderr says FILE is INCOMPLETE and how many rows it holds.
    \\gate-screen: for each SGBD of --ecu DIR, every job the policy allows by name that takes no argument
    \\  (and each --with-args SGBD:JOB) runs on the live interface over an empty recording, a fresh engine
    \\  per probe, and FILE gets one JSON line per probe, byte for byte as reference/harness/gate-screen's --rows writes
    \\  the .NET engine's: {"policyVersion":N}, then {"sgbd","job","outcome","frame","service","refusal",
    \\  "error"} sorted by SGBD then job (by byte). outcome is refused, let_through or nothing_sent: what
    \\  libkline's frame gate did with the first telegram the job handed the cable. A group (or an SGBD
    \\  whose _JOBS fails) is screened by its identification alone (job <ident>); INITIALISIERUNG is job
    \\  <init>, and when it sends no other job runs. An SGBD that sets D-CAN answers IFH-0014 here. stderr
    \\  gets the totals by outcome, and the longest parameter block set and the SGBDs that ran xsetpar
    \\  with IFH-0041 trapped (totals only). FILE must be outside DIR (real paths, links resolved,
    \\  without ASCII case; exit 2); it is written whole, then renamed over FILE. Exit 0 written, 1 an
    \\  I/O error (nothing written). Nothing is opened but the empty recording.
    \\
;

/// `noinline`: the canary of this file's symbol check on ediabasd-run, found by name,
/// ReleaseSafe included.
pub noinline fn main(init: std.process.Init) !u8 {
    const io = init.io;
    const arena = init.arena.allocator();
    const argv = try init.minimal.args.toSlice(arena);
    var out_buf: [64 * 1024]u8 = undefined;
    var stdout = std.Io.File.stdout().writerStreaming(io, &out_buf);
    var err_buf: [1024]u8 = undefined;
    var stderr = std.Io.File.stderr().writerStreaming(io, &err_buf);
    defer stdout.interface.flush() catch {};
    defer stderr.interface.flush() catch {};
    // The temp folder, as .NET's Path.GetTempPath on a Mac or Linux: TMPDIR, else /tmp.
    const temp_dir = init.environ_map.get("TMPDIR") orelse "";
    return run(io, init.gpa, if (temp_dir.len > 0) temp_dir else "/tmp", if (argv.len > 0) argv[1..] else argv, &stdout.interface, &stderr.interface);
}

/// Parses `args` (without the program name), runs the command, returns the exit code.
/// `temp_dir` is where an empty recording is made.
pub fn run(io: std.Io, gpa: Allocator, temp_dir: []const u8, args: []const []const u8, out: *std.Io.Writer, err: *std.Io.Writer) !u8 {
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
            std.meta.stringToEnum(trace_follow.Interface, name) orelse return usage(err, "--interface is offline, capture or replay, not {s}", .{name})
        else
            .offline;
        return withUsage(err, try followCommand(io, gpa, .{ .steps = steps.?, .ecu = ecu.?, .trace = trace, .jobs = jobs, .interface = kind, .temp_dir = temp_dir }, trace_follow.max_steps_text, out, err));
    }
    if (std.mem.eql(u8, command, "run")) {
        var out_path: ?[]const u8 = null;
        var jobs: ?[]const u8 = null;
        var ecu: ?[]const u8 = null;
        var interface: ?[]const u8 = null;
        var calls: ?[]const u8 = null;
        var trace: ?[]const u8 = null;
        var replay: ?[]const u8 = null;
        var strict_replay: ?[]const u8 = null;
        var replay_dir: ?[]const u8 = null;
        var strict_replay_dir: ?[]const u8 = null;
        var record: ?[]const u8 = null;
        var i: usize = 1;
        while (i < args.len) : (i += 1) {
            const slot: *?[]const u8 = if (std.mem.eql(u8, args[i], "--out"))
                &out_path
            else if (std.mem.eql(u8, args[i], "--jobs"))
                &jobs
            else if (std.mem.eql(u8, args[i], "--ecu"))
                &ecu
            else if (std.mem.eql(u8, args[i], "--interface"))
                &interface
            else if (std.mem.eql(u8, args[i], "--calls"))
                &calls
            else if (std.mem.eql(u8, args[i], "--trace"))
                &trace
            else if (std.mem.eql(u8, args[i], "--replay"))
                &replay
            else if (std.mem.eql(u8, args[i], "--strict-replay"))
                &strict_replay
            else if (std.mem.eql(u8, args[i], "--replay-dir"))
                &replay_dir
            else if (std.mem.eql(u8, args[i], "--strict-replay-dir"))
                &strict_replay_dir
            else if (std.mem.eql(u8, args[i], "--record"))
                &record
            else
                return usage(err, "run does not take {s}", .{args[i]});
            if (i + 1 >= args.len or slot.* != null) return usage(err, "{s} needs one value", .{args[i]});
            i += 1;
            slot.* = args[i];
        }
        const out_file = out_path orelse return usage(err, "run needs --out FILE", .{});
        // As `coverage run`: at most one recording option, and only on the replay interface,
        // which they (or --record) imply when no interface is named.
        var recording_options: usize = 0;
        for ([_]?[]const u8{ replay, strict_replay, replay_dir, strict_replay_dir }) |given| {
            if (given != null) recording_options += 1;
        }
        if (recording_options > 1) return usage(err, "give at most one of --replay, --strict-replay, --replay-dir and --strict-replay-dir", .{});
        const kind: run_jobs.Interface = if (interface) |name|
            std.meta.stringToEnum(run_jobs.Interface, name) orelse return usage(err, "--interface is offline, capture or replay, not {s}", .{name})
        else if (recording_options > 0 or record != null) .replay else .offline;
        if (kind != .replay and (recording_options > 0 or record != null)) return usage(err, "--replay, --strict-replay, --replay-dir, --strict-replay-dir and --record need --interface replay", .{});
        if (calls != null and kind != .capture) return usage(err, "--calls needs --interface capture", .{});
        return withUsage(err, try run_jobs.runJobs(io, gpa, .{
            .jobs_path = jobs orelse run_jobs.default_jobs,
            .ecu_path = ecu orelse run_jobs.default_ecu,
            .out_path = out_file,
            .interface = kind,
            .calls_path = calls,
            .trace_dir = trace,
            .recording = strict_replay orelse replay,
            .replay_dir = strict_replay_dir orelse replay_dir,
            .strict = strict_replay != null or strict_replay_dir != null,
            .record_dir = record,
            .temp_dir = temp_dir,
        }, err));
    }
    if (std.mem.eql(u8, command, "init-census")) {
        var dir: ?[]const u8 = null;
        var out_file: ?[]const u8 = null;
        var i: usize = 1;
        while (i < args.len) : (i += 1) {
            if (std.mem.eql(u8, args[i], "--out")) {
                if (i + 1 >= args.len or out_file != null) return usage(err, "--out needs one FILE", .{});
                i += 1;
                out_file = args[i];
            } else if (std.mem.startsWith(u8, args[i], "--")) {
                return usage(err, "init-census does not take {s}", .{args[i]});
            } else if (dir == null) {
                dir = args[i];
            } else return usage(err, "init-census takes one DIR", .{});
        }
        if (dir == null or out_file == null) return usage(err, "init-census needs DIR and --out FILE", .{});
        return withUsage(err, try init_census.census(io, gpa, dir.?, out_file.?, err));
    }
    if (std.mem.eql(u8, command, "gate-screen")) {
        var ecu: ?[]const u8 = null;
        var rows: ?[]const u8 = null;
        var with_args: std.ArrayList([]const u8) = .empty;
        defer with_args.deinit(gpa);
        var sgbds: std.ArrayList([]const u8) = .empty;
        defer sgbds.deinit(gpa);
        var i: usize = 1;
        while (i < args.len) : (i += 1) {
            if (std.mem.eql(u8, args[i], "--with-args")) {
                if (i + 1 >= args.len) return usage(err, "--with-args needs SGBD:JOB", .{});
                i += 1;
                try with_args.append(gpa, args[i]);
                continue;
            }
            const slot: ?*?[]const u8 = if (std.mem.eql(u8, args[i], "--ecu"))
                &ecu
            else if (std.mem.eql(u8, args[i], "--rows"))
                &rows
            else
                null;
            if (slot) |sl| {
                if (i + 1 >= args.len or sl.* != null) return usage(err, "{s} needs one value", .{args[i]});
                i += 1;
                sl.* = args[i];
            } else if (std.mem.startsWith(u8, args[i], "--")) {
                return usage(err, "gate-screen does not take {s}", .{args[i]});
            } else try sgbds.append(gpa, args[i]);
        }
        if (ecu == null or rows == null or sgbds.items.len == 0) return usage(err, "gate-screen needs --ecu DIR, --rows FILE and at least one SGBD", .{});
        return withUsage(err, try gate_screen.gateScreen(io, gpa, .{
            .ecu_path = ecu.?,
            .sgbds = sgbds.items,
            .with_args = with_args.items,
            .temp_dir = temp_dir,
        }, rows.?, err));
    }
    return usage(err, "unknown command {s}", .{command});
}

/// A command's exit code; for a usage error (2, its message already written) the usage text too,
/// as `usage` writes it.
fn withUsage(err: *std.Io.Writer, code: u8) !u8 {
    if (code == exit_usage) {
        try err.writeAll(usage_text);
        try err.flush();
    }
    return code;
}

fn usage(err: *std.Io.Writer, comptime fmt: []const u8, args: anytype) !u8 {
    try err.print("ediabasd-run: " ++ fmt ++ "\n", args);
    try err.writeAll(usage_text);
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

/// SgbdFiles.Find (reference/harness/census/ConceptCensus.cs): the regular files at DIR's top level whose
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
    // --out's real path (links resolved; one that does not exist yet as its folder's real path and
    // its name): what is checked, and the one path the file is made, written and renamed at
    // (ruling R-outreal), so a link outside DIR to a file inside it is refused, never written
    // through.
    const out_path = try run_jobs.wouldBe(io, arena, out_arg) orelse {
        try err.print("ediabasd-run: no folder for --out: {s}\n", .{out_arg});
        try err.flush();
        return exit_error;
    };
    if (run_jobs.isInside(dir_path, out_path)) {
        try err.print("ediabasd-run: --out must not be inside the folder it reads: {s}\n", .{out_path});
        try err.flush();
        return exit_usage;
    }
    // Its folder is there before any file is read.
    const out_folder_kind = if (cwd.statFile(io, std.fs.path.dirname(out_path) orelse "/", .{})) |st| st.kind else |_| null;
    if (out_folder_kind != .directory) {
        try err.print("ediabasd-run: no folder for --out: {s}\n", .{out_arg});
        try err.flush();
        return exit_error;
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
    writeReplacing(io, out_path, text.items) catch |e| {
        try err.print("ediabasd-run: cannot write {s}: {s}\n", .{ out_path, @errorName(e) });
        try err.flush();
        return exit_error;
    };
    try out.print("{d} files, {d} errors: {s}\n", .{ names.items.len, errors, out_path });
    try out.flush();
    return exit_ok;
}

/// `data` written whole to a new file beside `path`, then renamed over it: an existing file at
/// `path` (a hard link to a file elsewhere among them) is replaced, never written through.
fn writeReplacing(io: std.Io, path: []const u8, data: []const u8) !void {
    var af = try std.Io.Dir.cwd().createFileAtomic(io, path, .{ .replace = true });
    defer af.deinit(io);
    var buf: [64 * 1024]u8 = undefined;
    var fw = af.file.writerStreaming(io, &buf);
    try fw.interface.writeAll(data);
    try fw.interface.flush();
    try af.replace(io);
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
    /// Where an empty recording is made (replay).
    temp_dir: []const u8 = "/tmp",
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
    // The folder's real path is the EcuPath: the steps file's <ECU> stands for it, and fopen
    // opens files under it (decision C).
    const real = ecu.realPathFileAlloc(io, ".", arena) catch |e| {
        try err.print("ediabasd-run: {s}: {s}\n", .{ ecu_path, @errorName(e) });
        try err.flush();
        return exit_error;
    };
    var traces: ?TraceFiles = null;
    if (trace_path) |p| {
        // Not in the Ecu folder (ruling R-outreal, extended), by the real path it has or will
        // have, before it is made; each trace file is checked again as it is made (a link there).
        const would = try run_jobs.wouldBe(io, arena, p) orelse p;
        if (run_jobs.isInside(real, would)) {
            try err.print("ediabasd-run: --trace must be outside the Ecu folder it reads: {s}\n", .{would});
            try err.flush();
            return exit_usage;
        }
        var dir = cwd.createDirPathOpen(io, p, .{}) catch |e| {
            try err.print("ediabasd-run: cannot make the folder {s}: {s}\n", .{ p, @errorName(e) });
            try err.flush();
            return exit_error;
        };
        const dir_real = dir.realPathFileAlloc(io, ".", arena) catch |e| {
            dir.close(io);
            try err.print("ediabasd-run: {s}: {s}\n", .{ p, @errorName(e) });
            try err.flush();
            return exit_error;
        };
        traces = .{ .io = io, .dir = dir, .arena = arena, .dir_real = dir_real, .ecu_real = real };
    }
    defer if (traces) |*t| t.dir.close(io);
    // A run still open when following ends in an error keeps the lines written so far. The follower
    // ends each run itself otherwise, a mismatch included, and a second end does nothing.
    defer if (traces) |*t| TraceFiles.end(t) catch {};

    var loader: container.DirLoader = .{ .io = io, .dir = ecu };
    const sink: ?trace_follow.TraceSink = if (traces) |*t| t.sink() else null;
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
    // On replay, every run replays an empty recording, as the .NET traces were written.
    var empty: ?run_jobs.EmptyRecording = null;
    if (args.interface == .replay) {
        empty = run_jobs.EmptyRecording.make(io, arena, args.temp_dir) catch |e| {
            try err.print("ediabasd-run: cannot make an empty recording: {s}\n", .{@errorName(e)});
            try err.flush();
            return exit_error;
        };
    }
    defer if (empty) |*e| e.remove(io);
    const setup: trace_follow.Setup = .{ .ecu_path = real, .interface = args.interface, .recording = if (empty) |e| e.path else null, .files_dir = ecu, .io = io };
    // With a job list the engine decides which jobs run (followJobs); without one, each job the
    // steps file names runs on the job host (followText).
    const followed = if (list) |l|
        trace_follow.followJobsTextTo(arena, .dir(&loader), text, l, setup, sink)
    else
        trace_follow.followTextTo(arena, .dir(&loader), text, setup, sink);
    const f = followed catch |e| {
        const what = switch (e) {
            error.InvalidSteps => "not a steps file",
            error.BadRunName => "a run name that is not a file name",
            error.TraceInsideEcu => "a trace file that would be in the Ecu folder (a link in the trace folder)",
            error.TraceLinkToNothing => "a trace file that is a link to nothing",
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
    arena: Allocator,
    /// The trace folder's real path, and the Ecu folder's: a trace file is made at its real path
    /// (links resolved), which must be outside the Ecu folder (ruling R-outreal).
    dir_real: []const u8,
    ecu_real: []const u8,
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
        const joined = try std.fs.path.join(t.arena, &.{ t.dir_real, name });
        const at = try run_jobs.wouldBe(t.io, t.arena, joined) orelse joined;
        if (run_jobs.isInside(t.ecu_real, at)) return error.TraceInsideEcu;
        // A link to nothing resolves to the trace folder above, and making the file would follow
        // it to wherever it points: refused, as `run` refuses it.
        if (run_jobs.isLink(t.io, at)) return error.TraceLinkToNothing;
        t.file = try std.Io.Dir.cwd().createFile(t.io, at, .{});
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

/// Upstream's five test SGBDs, the files policy/cases/golden/bestdis-listings.json holds.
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
        return c.runEnv(args, null);
    }

    /// `run` with the environment `env` in place of this process's.
    fn runEnv(c: *Cli, args: []const []const u8, env: ?*const std.process.Environ.Map) !Result {
        const a = c.arena.allocator();
        const exe = try std.Io.Dir.cwd().realPathFileAlloc(testing.io, @import("cli_options").exe_path, a);
        const argv = try std.mem.concat(a, []const u8, &.{ &.{exe}, args });
        const r = try std.process.run(a, testing.io, .{ .argv = argv, .cwd = .{ .path = c.root }, .environ_map = env });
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

/// Corpus a's steps file (policy/cases/golden/trace-offline.txt.gz), by its absolute path.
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
    // What tools/README.md's recipes run. With --jobs the engine decides which jobs run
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
        // On replay every run replays an empty recording, made in the temp folder by the runner
        // (the pins are test 4's in testing/fixtures.zig, through the command line).
        .{ .steps = o.trace_tail_replay_gz, .ecu = upstream_path, .jobs = o.tail_jobs, .interface = "replay", .totals = "\n2 of 2 runs followed to their end, 30179 steps compared\n", .job_lines = tail_lines },
        .{ .steps = o.trace_fixtures_replay_gz, .ecu = fixtures_ecu, .jobs = o.fixture_jobs_replay, .interface = "replay", .totals = "\n4 of 4 runs followed to their end, 1892 steps compared\n", .job_lines = "\n56 job lines (52 own, 4 init, 0 exit, 0 ident), 56 end lines\n" },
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
        try testing.expect(std.mem.indexOf(u8, r.stderr, "ediabasd-run follow STEPS.gz --ecu DIR [--jobs JOBS.json] [--interface offline|capture|replay] [--trace DIR]") != null);
    }
}

test "isInside: the root holds every path, and a folder whose name only starts the same is outside" {
    const isInside = init_census.isInside;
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

// ---- run ----------------------------------------------------------------------------------

/// A file by its absolute path (a golden file), or by a path under the test's folder.
fn readAbs(a: Allocator, path: []const u8) ![]const u8 {
    return std.Io.Dir.cwd().readFileAlloc(testing.io, path, a, .unlimited);
}

/// Every line of `got` is `golden`'s, but the line whose `"job"` is `except_job`, which is
/// `except_line` (decision C, README D22: FILE_OUTSIDE). Prints the first line that differs.
fn expectLines(golden: []const u8, got: []const u8, except_job: ?[]const u8, except_line: []const u8) !void {
    var g = std.mem.splitScalar(u8, golden, '\n');
    var z = std.mem.splitScalar(u8, got, '\n');
    var n: usize = 0;
    var excepted: usize = 0;
    while (g.next()) |gl| {
        n += 1;
        const zl = z.next() orelse {
            std.debug.print("line {d}: missing\n", .{n});
            return error.TestUnexpectedResult;
        };
        const job = if (except_job) |j| std.mem.indexOf(u8, gl, j) != null else false;
        const want = if (job) except_line else gl;
        if (job) excepted += 1;
        testing.expectEqualStrings(want, zl) catch |e| {
            std.debug.print("line {d} differs\n", .{n});
            return e;
        };
    }
    try testing.expectEqual(null, z.next());
    if (except_job != null) try testing.expectEqual(1, excepted);
}

const file_outside_line =
    \\{"run":"fix_files","index":2,"sgbd":"fix_files","job":"FILE_OUTSIDE","ok":false,"error":{"code":66,"text":"BIP-0006: BEST FILE ERROR"},"sets":[]}
;

test "ediabasd-run run, corpus a on offline: 217 records, each the same as coverage-offline.jsonl's" {
    const c = try Cli.init();
    defer c.deinit();
    const a = c.arena.allocator();
    const o = @import("cli_options");
    // The defaults: reference/harness/coverage/jobs.json on upstream's test folder.
    const r = try c.run(&.{ "run", "--out", "a.jsonl", "--interface", "offline" });
    try testing.expectEqualStrings("ediabasd-run: 217 jobs in 125 runs written to a.jsonl\n", r.stderr);
    try testing.expectEqualStrings("", r.stdout);
    try testing.expectEqual(@as(u8, 0), r.code);
    const got = try c.tmp.dir.readFileAlloc(testing.io, "a.jsonl", a, .unlimited);
    const golden = try readAbs(a, o.coverage_offline);
    try testing.expectEqual(217, std.mem.count(u8, got, "\n"));
    try expectLines(golden, got, null, "");
    // Byte for byte, and each record the same by `coverage compare --exact`'s rule.
    try testing.expectEqualStrings(golden, got);
    var lines = std.mem.splitScalar(u8, std.mem.trimEnd(u8, got, "\n"), '\n');
    var gold = std.mem.splitScalar(u8, std.mem.trimEnd(u8, golden, "\n"), '\n');
    const model = ediabasd.testing.coverage_model;
    while (lines.next()) |l| try testing.expect(model.same(try model.readRecord(a, gold.next().?), try model.readRecord(a, l)));
}

test "ediabasd-run run, the fixtures on offline: every record as fixtures-offline.jsonl's, but FILE_OUTSIDE, which is BIP-0006 here" {
    // With --trace, as the golden file was written (the tracing a run is given changes none of
    // its records): a file per traced run, none for fix_clock ("trace": false).
    const c = try Cli.init();
    defer c.deinit();
    const a = c.arena.allocator();
    const o = @import("cli_options");
    const ecu = try std.Io.Dir.cwd().realPathFileAlloc(testing.io, o.fixtures_ecu, a);
    const r = try c.run(&.{ "run", "--out", "f.jsonl", "--ecu", ecu, "--jobs", o.fixture_jobs, "--trace", "trc" });
    try testing.expectEqualStrings("ediabasd-run: 51 jobs in 5 runs written to f.jsonl\n", r.stderr);
    try testing.expectEqual(@as(u8, 0), r.code);
    try expectLines(try readAbs(a, o.fixtures_offline), try c.tmp.dir.readFileAlloc(testing.io, "f.jsonl", a, .unlimited), "\"job\":\"FILE_OUTSIDE\"", file_outside_line);
    var dir = try c.tmp.dir.openDir(testing.io, "trc", .{ .iterate = true });
    defer dir.close(testing.io);
    var names: std.ArrayList([]const u8) = .empty;
    var it = dir.iterate();
    while (try it.next(testing.io)) |e| try names.append(a, try a.dupe(u8, e.name));
    std.mem.sort([]const u8, names.items, {}, byName);
    try testing.expectEqual(4, names.items.len);
    for (names.items, [_][]const u8{ "fix_core.trc", "fix_files.trc", "fix_host.trc", "fix_iface.trc" }) |n, want| try testing.expectEqualStrings(want, n);
    // The lines the run loop wrote, the folder as <ECU>: fix_files' FILE_PRESENT opens the
    // fixture's file.
    const files_trc = try dir.readFileAlloc(testing.io, "fix_files.trc", a, .unlimited);
    try testing.expect(std.mem.indexOf(u8, files_trc, ">000001F5: fopen I0: $FFFF, S1: \"<ECU>/fixture.txt\"\n") != null);
    try testing.expect(std.mem.indexOf(u8, files_trc, ecu) == null);
}

test "ediabasd-run run, the fixtures and the tail on capture: records and calls files byte for byte the golden files" {
    // The fixtures' records carry the one FILE_OUTSIDE exception the offline ones do (ruling F7);
    // everything else, and both calls files whole, are exact.
    const c = try Cli.init();
    defer c.deinit();
    const a = c.arena.allocator();
    const o = @import("cli_options");
    const ecu = try std.Io.Dir.cwd().realPathFileAlloc(testing.io, o.fixtures_ecu, a);
    const f = try c.run(&.{ "run", "--out", "f.jsonl", "--ecu", ecu, "--jobs", o.fixture_jobs, "--interface", "capture", "--calls", "f-calls.jsonl" });
    try testing.expectEqualStrings("ediabasd-run: 51 jobs in 5 runs written to f.jsonl\n", f.stderr);
    try testing.expectEqual(@as(u8, 0), f.code);
    try expectLines(try readAbs(a, o.fixtures_capture), try c.tmp.dir.readFileAlloc(testing.io, "f.jsonl", a, .unlimited), "\"job\":\"FILE_OUTSIDE\"", file_outside_line);
    try testing.expectEqualStrings(try readAbs(a, o.fixtures_capture_calls), try c.tmp.dir.readFileAlloc(testing.io, "f-calls.jsonl", a, .unlimited));

    const t = try c.run(&.{ "run", "--out", "t.jsonl", "--jobs", o.tail_jobs, "--interface", "capture", "--calls", "t-calls.jsonl" });
    try testing.expectEqualStrings("ediabasd-run: 24 jobs in 2 runs written to t.jsonl\n", t.stderr);
    try testing.expectEqual(@as(u8, 0), t.code);
    try testing.expectEqualStrings(try readAbs(a, o.tail_capture), try c.tmp.dir.readFileAlloc(testing.io, "t.jsonl", a, .unlimited));
    try testing.expectEqualStrings(try readAbs(a, o.tail_capture_calls), try c.tmp.dir.readFileAlloc(testing.io, "t-calls.jsonl", a, .unlimited));
}

test "ediabasd-run run, the tail on offline: every record as tail-offline.jsonl's" {
    const c = try Cli.init();
    defer c.deinit();
    const a = c.arena.allocator();
    const o = @import("cli_options");
    const r = try c.run(&.{ "run", "--out", "t.jsonl", "--jobs", o.tail_jobs });
    try testing.expectEqual(@as(u8, 0), r.code);
    try testing.expectEqualStrings(try readAbs(a, o.tail_offline), try c.tmp.dir.readFileAlloc(testing.io, "t.jsonl", a, .unlimited));
}

test "ediabasd-run run without --out, with --calls not on capture, or a flag with no value, is exit 2 with usage" {
    const c = try Cli.init();
    defer c.deinit();
    for ([_][]const []const u8{
        &.{"run"},
        &.{ "run", "--jobs", "j.json" },
        &.{ "run", "--out" },
        &.{ "run", "--out", "x.jsonl", "--calls", "c.jsonl" },
        &.{ "run", "--out", "x.jsonl", "--interface", "offline", "--calls", "c.jsonl" },
        &.{ "run", "--out", "x.jsonl", "--interface", "replay", "--calls", "c.jsonl" },
        &.{ "run", "--out", "x.jsonl", "--interface", "cable" },
        &.{ "run", "--out", "x.jsonl", "--out", "y.jsonl" },
        &.{ "run", "--out", "x.jsonl", "extra" },
        &.{ "run", "--out", "x.jsonl", "--record" },
        &.{ "run", "--out", "x.jsonl", "--trace" },
    }) |args| {
        const r = try c.run(args);
        try testing.expectEqual(@as(u8, 2), r.code);
        try testing.expectEqualStrings("", r.stdout);
        try testing.expect(std.mem.endsWith(u8, r.stderr, usage_text));
    }
    // Nothing was made.
    var dir = try c.tmp.dir.openDir(testing.io, ".", .{ .iterate = true });
    defer dir.close(testing.io);
    var it = dir.iterate();
    try testing.expectEqual(null, try it.next(testing.io));
}

test "ediabasd-run run makes or truncates exactly the files it is named; a folder, a missing folder or another SGBD of upstream's folder is exit 1" {
    const c = try Cli.init();
    defer c.deinit();
    const a = c.arena.allocator();
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "one.json", .data =
        \\{"runs":[{"run":"one","sgbd":"cmd_test1","jobs":["_JOBS"]}]}
    });
    // An --out that exists is truncated: its old text is gone.
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "out.jsonl", .data = "old\n" ** 10_000 });
    const r = try c.run(&.{ "run", "--out", "out.jsonl", "--jobs", "one.json" });
    try testing.expectEqual(@as(u8, 0), r.code);
    const out = try c.tmp.dir.readFileAlloc(testing.io, "out.jsonl", a, .unlimited);
    try testing.expectEqual(1, std.mem.count(u8, out, "\n"));
    try testing.expect(std.mem.startsWith(u8, out, "{\"run\":\"one\",\"index\":0,\"sgbd\":\"cmd_test1\",\"job\":\"_JOBS\",\"ok\":true,"));

    // A folder as --out (or --calls): nothing runs.
    try c.tmp.dir.createDirPath(testing.io, "adir");
    const dir_out = try c.run(&.{ "run", "--out", "adir", "--jobs", "one.json" });
    try testing.expectEqual(@as(u8, 1), dir_out.code);
    try testing.expect(std.mem.startsWith(u8, dir_out.stderr, "ediabasd-run: cannot write adir: "));
    const dir_calls = try c.run(&.{ "run", "--out", "c.jsonl", "--jobs", "one.json", "--interface", "capture", "--calls", "adir" });
    try testing.expectEqual(@as(u8, 1), dir_calls.code);
    try testing.expect(std.mem.startsWith(u8, dir_calls.stderr, "ediabasd-run: cannot write adir: "));

    // Exit 1 before any file is made: no such folder, no job list, not a job list, a job string
    // that is not one, and on upstream's folder an SGBD that is not one of its five (the run's,
    // or a job's own).
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "bad.json", .data = "{\"runs\":[{\"run\":\"x\"}]}" });
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "empty_name.json", .data = "{\"runs\":[{\"run\":\"x\",\"sgbd\":\"cmd_test1\",\"jobs\":[\"#A\"]}]}" });
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "other.json", .data = "{\"runs\":[{\"run\":\"x\",\"sgbd\":\"adapter_prg\",\"jobs\":[\"J\"]}]}" });
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "other_job.json", .data = "{\"runs\":[{\"run\":\"x\",\"sgbd\":\"cmd_test1\",\"jobs\":[\"J####d60m47a0_dcan.prg\"]}]}" });
    for ([_]struct { []const []const u8, []const u8 }{
        .{ &.{ "--ecu", "nope", "--jobs", "one.json" }, "ediabasd-run: no such folder: nope\n" },
        .{ &.{ "--jobs", "nope.json" }, "ediabasd-run: cannot read nope.json: FileNotFound\n" },
        .{ &.{ "--jobs", "bad.json" }, "ediabasd-run: bad.json: not a job list: MissingField\n" },
        .{ &.{ "--jobs", "empty_name.json" }, "ediabasd-run: empty_name.json: x: \"#A\": EmptyJobName\n" },
        .{ &.{ "--jobs", "other.json" }, "ediabasd-run: x: adapter_prg is not one of upstream's test SGBDs (cmd_test1, cmd_test2, base1, base2, cmd_ident)\n" },
        .{ &.{ "--jobs", "other_job.json" }, "ediabasd-run: x: J####d60m47a0_dcan.prg names d60m47a0_dcan, which is not one of upstream's test SGBDs\n" },
    }) |k| {
        const args = try std.mem.concat(a, []const u8, &.{ &.{ "run", "--out", "new.jsonl", "--trace", "trc" }, k[0] });
        const bad = try c.run(args);
        try testing.expectEqual(@as(u8, 1), bad.code);
        try testing.expectEqualStrings(k[1], bad.stderr);
        try testing.expectError(error.FileNotFound, c.tmp.dir.access(testing.io, "new.jsonl", .{}));
        try testing.expectError(error.FileNotFound, c.tmp.dir.access(testing.io, "trc", .{}));
    }
}

/// An SGBD of the given jobs, each code its instructions then eoj, INITIALISIERUNG (DONE 1)
/// first.
fn testSgbd(a: Allocator, jobs: []const struct { []const u8, *ediabasd.testing.best_asm.Asm }) ![]const u8 {
    const best_asm = ediabasd.testing.best_asm;
    var b: ediabasd.testing.sgbd_builder.SgbdBuilder = .init(a);
    var init_code: best_asm.Asm = .init(a);
    _ = init_code.op("move", .{ .reg_l = best_asm.reg.L0 }, .{ .imm32 = 1 }).op("ergl", .{ .imm_str = "DONE\x00" }, .{ .reg_l = best_asm.reg.L0 }).op("eoj", .none, .none);
    _ = b.job("INITIALISIERUNG", "", init_code.bytes());
    for (jobs) |j| _ = b.job(j[0], "", j[1].op("eoj", .none, .none).bytes());
    return b.build();
}

test "ediabasd-run run --calls: what ENDE does at close is on no job's line (R-dispose), and an ENDE as the SGBD changes is the next job's" {
    // t's ENDE reads the battery voltage, u's the key bytes; J reads the ignition voltage. K on
    // u closes t first (its ENDE, inside K's call); the run's end closes u (its ENDE at Dispose).
    // The trace shows u's ENDE ran; the calls file has its KeyBytes on no line.
    const c = try Cli.init();
    defer c.deinit();
    const a = c.arena.allocator();
    const best_asm = ediabasd.testing.best_asm;
    const L4 = best_asm.Arg{ .reg_l = best_asm.reg.L4 };
    var t_ende: best_asm.Asm = .init(a);
    _ = t_ende.op("xconnect", .none, .none).op("xbatt", L4, .none);
    var j: best_asm.Asm = .init(a);
    _ = j.op("xconnect", .none, .none).op("xignit", L4, .none);
    var u_ende: best_asm.Asm = .init(a);
    _ = u_ende.op("xconnect", .none, .none).op("xkeyb", .{ .reg_s = best_asm.reg.S2 }, .none);
    var k: best_asm.Asm = .init(a);
    try c.tmp.dir.createDirPath(testing.io, "ecu");
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "ecu/t.prg", .data = try testSgbd(a, &.{ .{ "ENDE", &t_ende }, .{ "J", &j } }) });
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "ecu/u.prg", .data = try testSgbd(a, &.{ .{ "ENDE", &u_ende }, .{ "K", &k } }) });
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "jobs.json", .data =
        \\{"runs":[{"run":"d","sgbd":"t","jobs":["J","K####u"]}]}
    });
    const r = try c.run(&.{ "run", "--out", "d.jsonl", "--ecu", "ecu", "--jobs", "jobs.json", "--interface", "capture", "--calls", "calls.jsonl", "--trace", "trc" });
    try testing.expectEqualStrings("ediabasd-run: 2 jobs in 1 runs written to d.jsonl\n", r.stderr);
    try testing.expectEqual(@as(u8, 0), r.code);
    const records = try c.tmp.dir.readFileAlloc(testing.io, "d.jsonl", a, .unlimited);
    try testing.expectEqual(2, std.mem.count(u8, records, "\"ok\":true"));
    try testing.expectEqualStrings(
        \\{"run":"d","index":0,"job":"J","calls":["IgnitionVoltage"],"parameterSets":0,"lastCommParameter":null,"lastCommAnswerLen":null}
        \\{"run":"d","index":1,"job":"K####u","calls":["BatteryVoltage"],"parameterSets":0,"lastCommParameter":null,"lastCommAnswerLen":null}
        \\
    , try c.tmp.dir.readFileAlloc(testing.io, "calls.jsonl", a, .unlimited));
    // u's ENDE ran at close: its xkeyb comes after J's xignit and t's xbatt (inside K), and
    // only an eoj follows it.
    const trace = try c.tmp.dir.readFileAlloc(testing.io, "trc/d.trc", a, .unlimited);
    const keyb = std.mem.lastIndexOf(u8, trace, ": xkeyb ") orelse return error.TestUnexpectedResult;
    try testing.expect(keyb > (std.mem.lastIndexOf(u8, trace, ": xbatt ") orelse return error.TestUnexpectedResult));
    try testing.expect(keyb > (std.mem.lastIndexOf(u8, trace, ": xignit ") orelse return error.TestUnexpectedResult));
    try testing.expectEqual(1, std.mem.count(u8, trace[keyb..], "\n>"));
    try testing.expect(std.mem.indexOf(u8, trace[keyb..], ": eoj") != null);
}

test "ediabasd-run run: a run whose config sets EcuPath to another spelling or folder is refused before anything runs (README D24)" {
    // coverage run would open the other folder's SGBDs; this engine serves --ecu's folder only,
    // as its real path. Set to that path, byte for byte (or to "", the default), the run runs; set
    // to another folder, or to the same folder through a symlink, the run is refused up front, the
    // others run, and the exit is 1.
    const c = try Cli.init();
    defer c.deinit();
    const a = c.arena.allocator();
    const best_asm = ediabasd.testing.best_asm;
    var from_a: best_asm.Asm = .init(a);
    _ = from_a.op("ergs", .{ .imm_str = "FROM\x00" }, .{ .imm_str = "A\x00" });
    var from_b: best_asm.Asm = .init(a);
    _ = from_b.op("ergs", .{ .imm_str = "FROM\x00" }, .{ .imm_str = "B\x00" });
    try c.tmp.dir.createDirPath(testing.io, "a");
    try c.tmp.dir.createDirPath(testing.io, "b");
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "a/t.prg", .data = try testSgbd(a, &.{.{ "J", &from_a }}) });
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "b/t.prg", .data = try testSgbd(a, &.{.{ "J", &from_b }}) });
    try c.tmp.dir.symLink(testing.io, "a", "link", .{ .is_directory = true });
    const a_path = try std.fs.path.join(a, &.{ c.root, "a" });
    const b_path = try std.fs.path.join(a, &.{ c.root, "b" });
    const link_path = try std.fs.path.join(a, &.{ c.root, "link" });
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "jobs.json", .data = try std.fmt.allocPrint(a,
        \\{{"runs":[{{"run":"same","sgbd":"t","jobs":["J"],"config":{{"EcuPath":"{s}"}}}},{{"run":"other","sgbd":"t","jobs":["J"],"config":{{"EcuPath":"{s}"}}}},
        \\{{"run":"link","sgbd":"t","jobs":["J"],"config":{{"ecupath":"{s}"}}}},{{"run":"default","sgbd":"t","jobs":["J"],"config":{{"EcuPath":""}}}}]}}
    , .{ a_path, b_path, link_path }) });
    const r = try c.run(&.{ "run", "--out", "o.jsonl", "--ecu", "a", "--jobs", "jobs.json" });
    try testing.expectEqual(@as(u8, 1), r.code);
    try testing.expectEqualStrings(try std.fmt.allocPrint(a,
        \\ediabasd-run: other: refused, its config sets EcuPath to {s}; this engine serves only {s}, spelled so, byte for byte (README D24)
        \\ediabasd-run: link: refused, its config sets EcuPath to {s}; this engine serves only {s}, spelled so, byte for byte (README D24)
        \\ediabasd-run: 2 jobs in 2 runs written to o.jsonl
        \\ediabasd-run: 2 runs refused (above): o.jsonl lacks their jobs
        \\
    , .{ b_path, a_path, link_path, a_path }), r.stderr);
    const text = try c.tmp.dir.readFileAlloc(testing.io, "o.jsonl", a, .unlimited);
    try testing.expectEqual(2, std.mem.count(u8, text, "\n"));
    try testing.expectEqual(2, std.mem.count(u8, text, "\"ok\":true"));
    try testing.expectEqual(2, std.mem.count(u8, text, "{\"name\":\"FROM\",\"type\":\"text\",\"value\":\"A\",\"formatted\":{}}"));
    try testing.expect(std.mem.startsWith(u8, text, "{\"run\":\"same\","));
    try testing.expect(std.mem.indexOf(u8, text, "\n{\"run\":\"default\",") != null);
}

test "ediabasd-run run: --out, --calls and a trace file on one path is exit 2; a run name no trace file can have is exit 1 before any file is made" {
    const c = try Cli.init();
    defer c.deinit();
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "one.json", .data =
        \\{"runs":[{"run":"one","sgbd":"cmd_test1","jobs":["_JOBS"]}]}
    });
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "slash.json", .data =
        \\{"runs":[{"run":"one","sgbd":"cmd_test1","jobs":["_JOBS"]},{"run":"a/b","sgbd":"cmd_test1","jobs":["_JOBS"]}]}
    });
    try c.tmp.dir.createDirPath(testing.io, "sub");
    for ([_]struct { []const []const u8, []const u8, u8 }{
        .{ &.{ "--out", "x.jsonl", "--interface", "capture", "--calls", "sub/../X.jsonl" }, "ediabasd-run: --out and --calls name the same file\n", 2 },
        .{ &.{ "--out", "sub/one.trc", "--trace", "sub" }, "ediabasd-run: --out is the trace file of run one\n", 2 },
        .{ &.{ "--out", "y.jsonl", "--interface", "capture", "--calls", "sub/one.trc", "--trace", "sub" }, "ediabasd-run: --calls is the trace file of run one\n", 2 },
        // A trace folder that does not exist yet: the clash is found before it is made.
        .{ &.{ "--out", "new/deeper/../one.trc", "--trace", "new" }, "ediabasd-run: --out is the trace file of run one\n", 2 },
        .{ &.{ "--out", "z.jsonl", "--jobs", "slash.json", "--trace", "trc" }, "ediabasd-run: a/b: a run name that is not a file name, for the trace\n", 1 },
    }) |k| {
        const args = try std.mem.concat(c.arena.allocator(), []const u8, &.{ &.{ "run", "--jobs", "one.json" }, k[0] });
        // --jobs given twice is usage; the last case names its own list.
        const final = if (std.mem.indexOf(u8, k[1], "a/b") != null) try std.mem.concat(c.arena.allocator(), []const u8, &.{ &.{"run"}, k[0] }) else args;
        const r = try c.run(final);
        // A usage error (2) is followed by the usage text, as every other.
        if (k[2] == 2) {
            try testing.expectEqualStrings(k[1], r.stderr[0..@min(k[1].len, r.stderr.len)]);
            try testing.expectEqualStrings(usage_text, r.stderr[k[1].len..]);
        } else try testing.expectEqualStrings(k[1], r.stderr);
        try testing.expectEqual(k[2], r.code);
    }
    // Nothing was written but the folders named; no trace folder made for a clash.
    for ([_][]const u8{ "x.jsonl", "X.jsonl", "y.jsonl", "z.jsonl", "sub/one.trc", "trc", "new" }) |name| {
        try testing.expectError(error.FileNotFound, c.tmp.dir.access(testing.io, name, .{}));
    }
}

// ---- init-census ----------------------------------------------------------------------------

/// The entries of the folder `sub`, sorted, joined by spaces; a link is marked ":L".
fn folderEntries(a: Allocator, root: std.Io.Dir, sub: []const u8) ![]const u8 {
    var dir = try root.openDir(testing.io, sub, .{ .iterate = true });
    defer dir.close(testing.io);
    var names: std.ArrayList([]const u8) = .empty;
    var it = dir.iterate();
    while (try it.next(testing.io)) |e| {
        try names.append(a, if (e.kind == .sym_link) try std.fmt.allocPrint(a, "{s}:L", .{e.name}) else try a.dupe(u8, e.name));
    }
    std.mem.sort([]const u8, names.items, {}, byName);
    return std.mem.join(a, " ", names.items);
}

/// The row init-census and `census concepts --rows` give an entry that is not a regular file of
/// at least one byte, or a file that is not an SGBD (ConceptCensusTests' NotAFileRow).
fn notAFileRow(a: Allocator, name: []const u8) ![]const u8 {
    return std.fmt.allocPrint(a, "{{\"file\":\"{s}\",\"status\":\"error\",\"concept\":null,\"params\":[],\"calls\":[],\"error\":\"failed\",\"sets\":[]}}", .{name});
}

test "init-census on upstream's folder writes the rows census concepts --rows writes" {
    // policy/cases/golden/init-rows.jsonl, written by reference/harness/census.Tests (ConceptCensusTests'
    // Rows_of_upstreams_folder_have_a_line_per_prg_with_sets) from upstream's five test SGBDs,
    // copied: the folder holds BMW-derived SGBDs beside them, which no golden file may hold.
    const c = try Cli.init();
    defer c.deinit();
    const a = c.arena.allocator();
    const golden = try readAbs(a, @import("cli_options").init_rows);
    for ([_][]const u8{ "ecu", "elsewhere/Ecu" }) |sub| {
        try c.copyUpstreamFive(sub);
        const r = try c.run(&.{ "init-census", sub, "--out", "rows.jsonl" });
        try testing.expectEqualStrings("ediabasd-run: 4 rows written to rows.jsonl: ok 0, no_xsetpar 4, job_error 0, error 0\n", r.stderr);
        try testing.expectEqualStrings("", r.stdout);
        try testing.expectEqual(@as(u8, 0), r.code);
        // Byte for byte, from either folder: no path in it.
        try testing.expectEqualStrings(golden, try c.tmp.dir.readFileAlloc(testing.io, "rows.jsonl", a, .unlimited));
    }
}

test "init-census refuses an --out inside the folder it reads" {
    const c = try Cli.init();
    defer c.deinit();
    const a = c.arena.allocator();
    try c.copyUpstreamFive("ecu");
    try c.tmp.dir.createDirPath(testing.io, "ecu/sub");
    try c.tmp.dir.createDirPath(testing.io, "out");
    try c.tmp.dir.symLink(testing.io, "../ecu", "out/into", .{ .is_directory = true });
    try c.tmp.dir.symLink(testing.io, "../ecu/cmd_test1.prg", "out/link.jsonl", .{});
    // A link inside the folder to nothing: its real path is itself, inside.
    try c.tmp.dir.symLink(testing.io, "nowhere.jsonl", "ecu/dang.jsonl", .{});
    // A link inside the folder to a file outside it (R-outreal): allowed, written at the target.
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "out/target.jsonl", .data = "old\n" });
    try c.tmp.dir.symLink(testing.io, "../out/target.jsonl", "ecu/l.jsonl", .{});
    // A link outside the folder to a file not there yet inside it: its real path is itself.
    try c.tmp.dir.symLink(testing.io, "../ecu/new.jsonl", "out/later.jsonl", .{});
    const before = try c.tmp.dir.readFileAlloc(testing.io, "ecu/cmd_test1.prg", a, .unlimited);
    const listing_before = try folderEntries(a, c.tmp.dir, "ecu");
    for ([_][]const u8{
        "ecu/rows.jsonl",
        "ecu/sub/../rows.jsonl",
        "ecu/new/rows.jsonl",
        "ecu/sub",
        "ecu",
        // The folder through a link: --out's folder is DIR.
        "out/into/rows.jsonl",
        // A link outside to a file of the folder: its real path is inside.
        "out/link.jsonl",
        "ecu/dang.jsonl",
        // Without case: one folder on a Mac (on Linux a folder that does not exist, refused all
        // the same: more is refused, never less).
        "ECU/rows.jsonl",
    }) |out| {
        const r = try c.run(&.{ "init-census", "ecu", "--out", out });
        try testing.expectEqual(@as(u8, 2), r.code);
        try testing.expect(std.mem.startsWith(u8, r.stderr, "ediabasd-run: --out must be outside the folder it reads: "));
        try testing.expect(std.mem.endsWith(u8, r.stderr, usage_text));
    }
    // Nothing in the folder written, made or removed.
    try testing.expectEqualStrings("base1.prg base2.prg cmd_ident.grp cmd_test1.prg cmd_test2.prg dang.jsonl:L l.jsonl:L sub", listing_before);
    try testing.expectEqualStrings(listing_before, try folderEntries(a, c.tmp.dir, "ecu"));
    try testing.expectEqualStrings(before, try c.tmp.dir.readFileAlloc(testing.io, "ecu/cmd_test1.prg", a, .unlimited));

    // A link in the folder to a file outside: the target is replaced, and the new file was made
    // beside the target; the link stays a link and nothing is made in the folder.
    const via = try c.run(&.{ "init-census", "ecu", "--out", "ecu/l.jsonl" });
    try testing.expectEqual(@as(u8, 0), via.code);
    try testing.expect(std.mem.startsWith(u8, try c.tmp.dir.readFileAlloc(testing.io, "out/target.jsonl", a, .unlimited), "{\"file\":\"base1.prg\""));
    var link_buf: [64]u8 = undefined;
    const link_len = try c.tmp.dir.readLink(testing.io, "ecu/l.jsonl", &link_buf);
    try testing.expectEqualStrings("../out/target.jsonl", link_buf[0..link_len]);
    try testing.expectEqualStrings(listing_before, try folderEntries(a, c.tmp.dir, "ecu"));
    // A link outside to a path in the folder that is not there yet: the link itself is replaced,
    // outside; nothing is made in the folder.
    const later = try c.run(&.{ "init-census", "ecu", "--out", "out/later.jsonl" });
    try testing.expectEqual(@as(u8, 0), later.code);
    try testing.expectEqual(std.Io.File.Kind.file, (try c.tmp.dir.statFile(testing.io, "out/later.jsonl", .{ .follow_symlinks = false })).kind);
    try testing.expectEqualStrings(listing_before, try folderEntries(a, c.tmp.dir, "ecu"));

    // Outside: an existing file is replaced, not written through. A hard link to a file of the
    // folder leaves that file as it was.
    try c.tmp.dir.hardLink("ecu/cmd_test1.prg", c.tmp.dir, "out/hard.jsonl", testing.io, .{});
    const ok = try c.run(&.{ "init-census", "ecu", "--out", "out/hard.jsonl" });
    try testing.expectEqual(@as(u8, 0), ok.code);
    try testing.expectEqualStrings(before, try c.tmp.dir.readFileAlloc(testing.io, "ecu/cmd_test1.prg", a, .unlimited));
    try testing.expect(std.mem.startsWith(u8, try c.tmp.dir.readFileAlloc(testing.io, "out/hard.jsonl", a, .unlimited), "{\"file\":\"base1.prg\""));

    // Usage, and the errors that make nothing.
    for ([_]struct { []const []const u8, u8 }{
        .{ &.{"init-census"}, 2 },
        .{ &.{ "init-census", "ecu" }, 2 },
        .{ &.{ "init-census", "--out", "x.jsonl" }, 2 },
        .{ &.{ "init-census", "ecu", "--out" }, 2 },
        .{ &.{ "init-census", "ecu", "other", "--out", "x.jsonl" }, 2 },
        .{ &.{ "init-census", "ecu", "--out", "x.jsonl", "--out", "y.jsonl" }, 2 },
        .{ &.{ "init-census", "ecu", "--out", "x.jsonl", "--jobs", "j.json" }, 2 },
        .{ &.{ "init-census", "missing", "--out", "x.jsonl" }, 1 },
        .{ &.{ "init-census", "ecu", "--out", "out" }, 1 },
        .{ &.{ "init-census", "ecu", "--out", "nowhere/x.jsonl" }, 1 },
    }) |k| {
        const r = try c.run(k[0]);
        try testing.expectEqual(k[1], r.code);
        if (k[1] == 2) try testing.expect(std.mem.endsWith(u8, r.stderr, usage_text));
    }
    try testing.expectError(error.FileNotFound, c.tmp.dir.access(testing.io, "x.jsonl", .{}));
    try testing.expectError(error.FileNotFound, c.tmp.dir.access(testing.io, "y.jsonl", .{}));
}

test "init-census: a file that is not an SGBD is a row with status error, and the run goes on" {
    // ConceptCensusTests' Entries_that_are_not_SGBD_files_are_error_rows_and_the_run_goes_on, the
    // same entries and the same rows: a file that is not an SGBD, an empty one, one past the
    // 32 MiB cap (sparse; the .NET engine reads it as a group file whose IDENTIFIKATION cannot
    // open, the Zig engine refuses it at the cap: the same row), a folder, links to a folder, a
    // device and nothing, a FIFO, which is never opened (its open would block), and links to an
    // SGBD in the folder and outside it, never opened either (README D31: EdiabasLib's
    // GetFileType fails on a link too, with no EDIABAS error, which is this row).
    const c = try Cli.init();
    defer c.deinit();
    const a = c.arena.allocator();
    try c.tmp.dir.createDirPath(testing.io, "ecu/dir.prg");
    var src = try ediabasd.testing.ecu.openTestEcu(testing.io);
    defer src.close(testing.io);
    var ecu = try c.tmp.dir.openDir(testing.io, "ecu", .{});
    defer ecu.close(testing.io);
    try src.copyFile("cmd_test1.prg", ecu, "cmd_test1.prg", testing.io, .{});
    try ecu.writeFile(testing.io, .{ .sub_path = "junk.prg", .data = &.{ 1, 2, 3 } });
    try ecu.writeFile(testing.io, .{ .sub_path = "empty.prg", .data = "" });
    {
        var big = try ecu.createFile(testing.io, "big.prg", .{});
        defer big.close(testing.io);
        try big.setLength(testing.io, ediabasd.sgbd.max_file_bytes + 1);
    }
    try ecu.symLink(testing.io, "dir.prg", "linkdir.prg", .{ .is_directory = true });
    try ecu.symLink(testing.io, "/dev/null", "null.prg", .{});
    try ecu.symLink(testing.io, "nowhere", "dangling.prg", .{});
    try ecu.symLink(testing.io, "cmd_test1.prg", "linkin.prg", .{});
    try c.tmp.dir.createDirPath(testing.io, "outside");
    try src.copyFile("cmd_test2.prg", c.tmp.dir, "outside/cmd_test2.prg", testing.io, .{});
    try ecu.symLink(testing.io, "../outside/cmd_test2.prg", "linkout.prg", .{});
    const fifo = try std.fs.path.join(a, &.{ c.root, "ecu", "fifo.prg" });
    const made = try std.process.run(a, testing.io, .{ .argv = &.{ "mkfifo", fifo } });
    try testing.expect(made.term == .exited and made.term.exited == 0);

    const r = try c.run(&.{ "init-census", "ecu", "--out", "rows.jsonl" });
    try testing.expectEqualStrings("ediabasd-run: 11 rows written to rows.jsonl: ok 0, no_xsetpar 1, job_error 0, error 10\n", r.stderr);
    try testing.expectEqual(@as(u8, 0), r.code);
    const got = try c.tmp.dir.readFileAlloc(testing.io, "rows.jsonl", a, .unlimited);
    var lines = std.mem.splitScalar(u8, std.mem.trimEnd(u8, got, "\n"), '\n');
    for ([_][]const u8{ "big.prg", "cmd_test1.prg", "dangling.prg", "dir.prg", "empty.prg", "fifo.prg", "junk.prg", "linkdir.prg", "linkin.prg", "linkout.prg", "null.prg" }) |name| {
        const line = lines.next() orelse return error.TestUnexpectedResult;
        if (std.mem.eql(u8, name, "cmd_test1.prg")) {
            try testing.expect(std.mem.startsWith(u8, line, "{\"file\":\"cmd_test1.prg\",\"status\":\"no_xsetpar\",\"concept\":null,\"params\":[],\"calls\":[],\"error\":null,\"sets\":[[{\"name\":\"VARIANTE\""));
        } else try testing.expectEqualStrings(try notAFileRow(a, name), line);
    }
    try testing.expectEqual(null, lines.next());
}

test "init-census: names that differ only by case each have a row, status error: the engine refuses both (README D16)" {
    // Only a case-sensitive folder (Linux) holds both names; a Mac's default volume cannot.
    // EdiabasLib on Linux opens the lower-cased name when it exists (D16), so the .NET rows
    // differ there: policy/cases/golden/README.md says so.
    const c = try Cli.init();
    defer c.deinit();
    const a = c.arena.allocator();
    try c.tmp.dir.createDirPath(testing.io, "ecu");
    var ecu = try c.tmp.dir.openDir(testing.io, "ecu", .{ .iterate = true });
    defer ecu.close(testing.io);
    if (!try ediabasd.testing.ecu.caseSensitive(testing.io, ecu)) return error.SkipZigTest;
    var src = try ediabasd.testing.ecu.openTestEcu(testing.io);
    defer src.close(testing.io);
    try src.copyFile("cmd_test1.prg", ecu, "x.prg", testing.io, .{});
    try src.copyFile("cmd_test2.prg", ecu, "X.PRG", testing.io, .{});
    const r = try c.run(&.{ "init-census", "ecu", "--out", "rows.jsonl" });
    try testing.expectEqualStrings("ediabasd-run: 2 rows written to rows.jsonl: ok 0, no_xsetpar 0, job_error 0, error 2\n", r.stderr);
    try testing.expectEqual(@as(u8, 0), r.code);
    const want = try std.mem.concat(a, u8, &.{ try notAFileRow(a, "X.PRG"), "\n", try notAFileRow(a, "x.prg"), "\n" });
    try testing.expectEqualStrings(want, try c.tmp.dir.readFileAlloc(testing.io, "rows.jsonl", a, .unlimited));
}

test "listing-hashes --out (R-outreal): a link outside the folder to a file in it is refused; a link in it to a file outside is written at the target" {
    const c = try Cli.init();
    defer c.deinit();
    const a = c.arena.allocator();
    try c.copyUpstreamFive("ecu");
    try c.tmp.dir.createDirPath(testing.io, "out");
    const before = try c.tmp.dir.readFileAlloc(testing.io, "ecu/base1.prg", a, .unlimited);
    try c.tmp.dir.symLink(testing.io, "../ecu/base1.prg", "out/link.txt", .{});
    try c.tmp.dir.symLink(testing.io, "nowhere.txt", "ecu/dang.txt", .{});
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "out/target.txt", .data = "old\n" });
    try c.tmp.dir.symLink(testing.io, "../out/target.txt", "ecu/l.txt", .{});
    const listing_before = try folderEntries(a, c.tmp.dir, "ecu");
    for ([_][]const u8{ "out/link.txt", "ecu/dang.txt", "ECU/h.txt" }) |out| {
        const r = try c.run(&.{ "listing-hashes", "ecu", "--out", out });
        try testing.expectEqual(@as(u8, 2), r.code);
        try testing.expect(std.mem.indexOf(u8, r.stderr, "--out must not be inside the folder it reads") != null);
    }
    try testing.expectEqualStrings(before, try c.tmp.dir.readFileAlloc(testing.io, "ecu/base1.prg", a, .unlimited));
    const ok = try c.run(&.{ "listing-hashes", "ecu", "--out", "ecu/l.txt" });
    try testing.expectEqual(@as(u8, 0), ok.code);
    try testing.expect(std.mem.endsWith(u8, try c.tmp.dir.readFileAlloc(testing.io, "out/target.txt", a, .unlimited), "  cmd_test2.prg\n"));
    try testing.expectEqualStrings(listing_before, try folderEntries(a, c.tmp.dir, "ecu"));
    try testing.expectEqual(std.Io.File.Kind.sym_link, (try c.tmp.dir.statFile(testing.io, "ecu/l.txt", .{ .follow_symlinks = false })).kind);
}

test "run and follow (R-outreal, extended): an output inside the Ecu folder is refused before anything is made" {
    const c = try Cli.init();
    defer c.deinit();
    const a = c.arena.allocator();
    try c.copyUpstreamFive("ecu");
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "one.json", .data =
        \\{"runs":[{"run":"one","sgbd":"cmd_test1","jobs":["_JOBS"]}]}
    });
    try c.tmp.dir.createDirPath(testing.io, "out");
    // A link outside the folder to an SGBD in it, and a trace folder outside whose run file is a
    // link into the folder.
    try c.tmp.dir.symLink(testing.io, "../ecu/cmd_test1.prg", "out/link.jsonl", .{});
    try c.tmp.dir.createDirPath(testing.io, "trc");
    try c.tmp.dir.symLink(testing.io, "../ecu/cmd_test2.prg", "trc/one.trc", .{});
    const before = try c.tmp.dir.readFileAlloc(testing.io, "ecu/cmd_test1.prg", a, .unlimited);
    const before2 = try c.tmp.dir.readFileAlloc(testing.io, "ecu/cmd_test2.prg", a, .unlimited);
    const listing_before = try folderEntries(a, c.tmp.dir, "ecu");
    const Case = struct { args: []const []const u8, flag: []const u8 };
    for ([_]Case{
        .{ .args = &.{ "--out", "ecu/out.jsonl" }, .flag = "--out" },
        .{ .args = &.{ "--out", "ecu/cmd_test1.prg" }, .flag = "--out" },
        .{ .args = &.{ "--out", "ECU/new.jsonl" }, .flag = "--out" },
        .{ .args = &.{ "--out", "out/link.jsonl" }, .flag = "--out" },
        .{ .args = &.{ "--out", "out/x.jsonl", "--interface", "capture", "--calls", "ecu/calls.jsonl" }, .flag = "--calls" },
        .{ .args = &.{ "--out", "out/x.jsonl", "--trace", "ecu/trc" }, .flag = "--trace" },
        .{ .args = &.{ "--out", "out/x.jsonl", "--trace", "ecu" }, .flag = "--trace" },
        .{ .args = &.{ "--out", "out/x.jsonl", "--trace", "trc" }, .flag = "--trace: the trace file of run one" },
    }) |case| {
        const r = try c.run(try std.mem.concat(a, []const u8, &.{ &.{ "run", "--ecu", "ecu", "--jobs", "one.json" }, case.args }));
        errdefer std.debug.print("{s}\n", .{r.stderr});
        try testing.expectEqual(@as(u8, 2), r.code);
        try testing.expect(std.mem.startsWith(u8, r.stderr, try std.fmt.allocPrint(a, "ediabasd-run: {s} must be outside the Ecu folder it reads: ", .{case.flag})));
        try testing.expect(std.mem.endsWith(u8, r.stderr, usage_text));
        try testing.expectError(error.FileNotFound, c.tmp.dir.access(testing.io, "out/x.jsonl", .{}));
    }
    // follow --trace: the folder, before it is made.
    for ([_][]const u8{ "ecu/trc", "ecu" }) |dir| {
        const r = try c.run(&.{ "follow", @import("cli_options").trace_offline_gz, "--ecu", "ecu", "--trace", dir });
        errdefer std.debug.print("{s}\n", .{r.stderr});
        try testing.expectEqual(@as(u8, 2), r.code);
        try testing.expect(std.mem.startsWith(u8, r.stderr, "ediabasd-run: --trace must be outside the Ecu folder it reads: "));
        try testing.expect(std.mem.endsWith(u8, r.stderr, usage_text));
    }
    // follow --trace: a run's trace file that is a link into the folder, when the run begins.
    try c.tmp.dir.symLink(testing.io, "../ecu/cmd_test2.prg", "trc/results10.trc", .{});
    const linked = try c.run(&.{ "follow", @import("cli_options").trace_offline_gz, "--ecu", "ecu", "--trace", "trc" });
    try testing.expectEqual(@as(u8, 1), linked.code);
    try testing.expect(std.mem.endsWith(u8, linked.stderr, ": a trace file that would be in the Ecu folder (a link in the trace folder)\n"));
    // follow --trace: a run's trace file that is a link to nothing in the folder; making it would
    // make the file the link points at (ecu/new.prg), so it is refused, as `run` refuses it.
    try c.tmp.dir.deleteFile(testing.io, "trc/results10.trc");
    try c.tmp.dir.symLink(testing.io, "../ecu/new.prg", "trc/results10.trc", .{});
    const dangling = try c.run(&.{ "follow", @import("cli_options").trace_offline_gz, "--ecu", "ecu", "--trace", "trc" });
    try testing.expectEqual(@as(u8, 1), dangling.code);
    try testing.expect(std.mem.endsWith(u8, dangling.stderr, ": a trace file that is a link to nothing\n"));
    try testing.expectError(error.FileNotFound, c.tmp.dir.access(testing.io, "ecu/new.prg", .{}));
    // Nothing in the folder written, made or removed.
    try testing.expectEqualStrings(listing_before, try folderEntries(a, c.tmp.dir, "ecu"));
    try testing.expectEqualStrings(before, try c.tmp.dir.readFileAlloc(testing.io, "ecu/cmd_test1.prg", a, .unlimited));
    try testing.expectEqualStrings(before2, try c.tmp.dir.readFileAlloc(testing.io, "ecu/cmd_test2.prg", a, .unlimited));
}

test "run (R-outreal): outputs are compared and opened at their real paths; a link to nothing is refused" {
    const c = try Cli.init();
    defer c.deinit();
    const a = c.arena.allocator();
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "one.json", .data =
        \\{"runs":[{"run":"one","sgbd":"cmd_test1","jobs":["_JOBS"]}]}
    });
    try c.tmp.dir.createDirPath(testing.io, "real");
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "real/a.jsonl", .data = "old\n" });
    try c.tmp.dir.symLink(testing.io, "real/a.jsonl", "same.jsonl", .{});
    try c.tmp.dir.symLink(testing.io, "made.jsonl", "dang.jsonl", .{});

    // --calls a link to --out: one file.
    const same = try c.run(&.{ "run", "--jobs", "one.json", "--out", "real/a.jsonl", "--interface", "capture", "--calls", "same.jsonl" });
    try testing.expectEqual(@as(u8, 2), same.code);
    try testing.expect(std.mem.startsWith(u8, same.stderr, "ediabasd-run: --out and --calls name the same file\n"));
    // A link to nothing, as --out or as a run's trace file: refused, its target never made.
    const dang = try c.run(&.{ "run", "--jobs", "one.json", "--out", "dang.jsonl" });
    try testing.expectEqual(@as(u8, 1), dang.code);
    try testing.expectEqualStrings("ediabasd-run: cannot write dang.jsonl: a link to nothing\n", dang.stderr);
    try testing.expectError(error.FileNotFound, c.tmp.dir.access(testing.io, "made.jsonl", .{}));
    try c.tmp.dir.createDirPath(testing.io, "trc");
    try c.tmp.dir.symLink(testing.io, "../made.trc", "trc/one.trc", .{});
    const dang_trace = try c.run(&.{ "run", "--jobs", "one.json", "--out", "x.jsonl", "--trace", "trc" });
    try testing.expectEqual(@as(u8, 1), dang_trace.code);
    try testing.expect(std.mem.startsWith(u8, dang_trace.stderr, "ediabasd-run: one: cannot write its trace "));
    try testing.expectError(error.FileNotFound, c.tmp.dir.access(testing.io, "made.trc", .{}));
    try testing.expectError(error.FileNotFound, c.tmp.dir.access(testing.io, "x.jsonl", .{}));
    // A link to a file: the file is written, the link stays.
    const via = try c.run(&.{ "run", "--jobs", "one.json", "--out", "same.jsonl" });
    try testing.expectEqual(@as(u8, 0), via.code);
    try testing.expect(std.mem.startsWith(u8, try c.tmp.dir.readFileAlloc(testing.io, "real/a.jsonl", a, .unlimited), "{\"run\":\"one\""));
    try testing.expectEqual(std.Io.File.Kind.sym_link, (try c.tmp.dir.statFile(testing.io, "same.jsonl", .{ .follow_symlinks = false })).kind);
}

test "ediabasd-run, and this test binary, hold no device open" {
    // The symbol check (src/testing/symbols.zig) on the compiled runner and on the binary running
    // these tests.
    const symbols = ediabasd.testing.symbols;
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    try symbols.expectNoDeviceOpen(testing.io, a, @import("cli_options").exe_path, "run_main.main");
    try symbols.expectNoDeviceOpenInSelf(testing.io, a);
}

test "the CLI's test binary and the fixtures executable hold no device open" {
    // The two artifacts that cannot read their own symbols: src/main.zig cannot import the symbol
    // check (the front reaches nothing under testing/ but its two builders), and the fixtures
    // executable is not a test. Each canary is a function of that binary's own source, found in
    // its symbol table, so a stripped build fails.
    const symbols = ediabasd.testing.symbols;
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const opts = @import("cli_options");
    try symbols.expectNoDeviceOpen(testing.io, a, opts.cli_tests_bin, "main.Cli.init");
    try symbols.expectNoDeviceOpen(testing.io, a, opts.fixtures_exe, "fixtures.main");
}

test "the installed ediabasd, ediabasd-run, the fixtures executable and this test binary call libSystem's memset on macOS" {
    // src/libc_memset.zig's strong memset in place of compiler_rt's byte loop, read from each
    // binary's symbol table by address (src/testing/symbols.zig). It is linked where the engine
    // module's root (src/root.zig) is: not in the CLI's test binary, whose tests run the built
    // executable and which holds no code of the engine module, so it keeps compiler_rt's.
    const symbols = ediabasd.testing.symbols;
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const opts = @import("cli_options");
    for ([_][]const u8{ opts.ediabasd_exe, opts.exe_path, opts.fixtures_exe, try std.process.executablePathAlloc(testing.io, a) }) |path|
        try symbols.expectLibcMemset(testing.io, a, path);
}

// ---- run on a recording (plan 4, task 9) ---------------------------------------------------

/// concept-cases.json's "0x010F, 7 values" strict list: what the BMW-FAST setter asks of the
/// cable, as a recording (one event a line, as libkline writes them).
const fast_recording =
    \\{"t_us":0,"op":"concept","params":[271,115200,1200,20,10,2,5000]}
    \\{"t_us":0,"op":"line","baud":115200,"bits":8,"parity":"none"}
    \\{"t_us":0,"op":"dtr","on":true}
    \\{"t_us":0,"op":"rts","on":false}
    \\{"t_us":0,"op":"interbyte","ms":0}
    \\
;
/// The same of "0x010D, 8 values" (KWP2000*).
const kwp_recording =
    \\{"t_us":0,"op":"concept","params":[269,9600,1200,20,10,5,2,5000]}
    \\{"t_us":0,"op":"line","baud":9600,"bits":8,"parity":"even"}
    \\{"t_us":0,"op":"dtr","on":false}
    \\{"t_us":0,"op":"rts","on":false}
    \\{"t_us":0,"op":"interbyte","ms":0}
    \\
;
/// fix_iface's IFACE_SETPAR of those two blocks (long words, little-endian: byte 1 is 01).
const fast_job = "IFACE_SETPAR#|0F01000000C20100B0040000140000000A0000000200000088130000";
const kwp_job = "IFACE_SETPAR#|0D01000080250000B0040000140000000A000000050000000200000088130000";

/// A Cli with the fixtures' folder, fast.jsonl and kwp.jsonl, and job lists: one.json (run
/// "fast", the BMW-FAST block), core.json (run "core", a job that never connects), and
/// both.json (runs "fast" and "kwp").
fn recordingCli() !struct { c: *Cli, ecu: []const u8 } {
    const c = try Cli.init();
    errdefer c.deinit();
    const a = c.arena.allocator();
    const ecu = try std.Io.Dir.cwd().realPathFileAlloc(testing.io, @import("cli_options").fixtures_ecu, a);
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "fast.jsonl", .data = fast_recording });
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "kwp.jsonl", .data = kwp_recording });
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "one.json", .data = "{\"runs\":[{\"run\":\"fast\",\"sgbd\":\"fix_iface\",\"jobs\":[\"" ++ fast_job ++ "\"]}]}" });
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "core.json", .data = "{\"runs\":[{\"run\":\"core\",\"sgbd\":\"fix_core\",\"jobs\":[\"CORE_MISC\"]}]}" });
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "both.json", .data = "{\"runs\":[{\"run\":\"fast\",\"sgbd\":\"fix_iface\",\"jobs\":[\"" ++ fast_job ++ "\"]},{\"run\":\"kwp\",\"sgbd\":\"fix_iface\",\"jobs\":[\"" ++ kwp_job ++ "\"]}]}" });
    return .{ .c = c, .ecu = ecu };
}

test "ediabasd-run run, corpus a on an empty replay: 217 records, each the same as coverage-replay.jsonl's" {
    const c = try Cli.init();
    defer c.deinit();
    const a = c.arena.allocator();
    const o = @import("cli_options");
    // The defaults: reference/harness/coverage/jobs.json on upstream's test folder; no recording named, so
    // every run replays an empty one (and no warning: the empty replay is not named).
    const r = try c.run(&.{ "run", "--out", "a.jsonl", "--interface", "replay" });
    try testing.expectEqualStrings("ediabasd-run: 217 jobs in 125 runs written to a.jsonl\n", r.stderr);
    try testing.expectEqualStrings("", r.stdout);
    try testing.expectEqual(@as(u8, 0), r.code);
    const got = try c.tmp.dir.readFileAlloc(testing.io, "a.jsonl", a, .unlimited);
    const golden = try readAbs(a, o.coverage_replay);
    try testing.expectEqual(217, std.mem.count(u8, got, "\n"));
    try expectLines(golden, got, null, "");
    try testing.expectEqualStrings(golden, got);
    var lines = std.mem.splitScalar(u8, std.mem.trimEnd(u8, got, "\n"), '\n');
    var gold = std.mem.splitScalar(u8, std.mem.trimEnd(u8, golden, "\n"), '\n');
    const model = ediabasd.testing.coverage_model;
    while (lines.next()) |l| try testing.expect(model.same(try model.readRecord(a, gold.next().?), try model.readRecord(a, l)));
}

test "TEST_IFACE_FLAGS on an empty replay: XTYPE OBD, XVERS 209, XBATT 0, XIGNIT 0, XSTATE 0030, XSEND error 13" {
    // Read from the record this run writes: the live interface's names, DSR low on an empty
    // recording (no voltage, state 00 30), and a transmit that gets no echo (IFH-0013).
    const c = try Cli.init();
    defer c.deinit();
    const a = c.arena.allocator();
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "iface.json", .data =
        \\{"runs":[{"run":"iface","sgbd":"cmd_test2","jobs":["TEST_IFACE_FLAGS"]}]}
    });
    const r = try c.run(&.{ "run", "--out", "i.jsonl", "--jobs", "iface.json", "--interface", "replay" });
    try testing.expectEqual(@as(u8, 0), r.code);
    const line = try c.tmp.dir.readFileAlloc(testing.io, "i.jsonl", a, .unlimited);
    const rec = try ediabasd.testing.coverage_model.readRecord(a, std.mem.trimEnd(u8, line, "\n"));
    try testing.expect(rec.ok);
    const Want = struct { set_has: []const u8, name: []const u8, value: ediabasd.testing.coverage_model.Value };
    for ([_]Want{
        .{ .set_has = "XTYPE_S", .name = "XTYPE_S", .value = .{ .text = "OBD" } },
        .{ .set_has = "XVERS", .name = "XVERS", .value = .{ .integer = 209 } },
        .{ .set_has = "XBATT", .name = "XBATT", .value = .{ .integer = 0 } },
        .{ .set_has = "XIGNIT", .name = "XIGNIT", .value = .{ .integer = 0 } },
        .{ .set_has = "XSTATE_Y", .name = "XSTATE_Y", .value = .{ .text = "0030" } },
        .{ .set_has = "XSEND", .name = "VALUE_ERROR", .value = .{ .integer = 13 } },
    }) |w| {
        const got = for (rec.sets) |set| {
            const has = for (set) |v| {
                if (std.mem.eql(u8, v.name, w.set_has)) break true;
            } else false;
            if (!has) continue;
            break for (set) |v| {
                if (std.mem.eql(u8, v.name, w.name)) break v.value;
            } else null;
        } else null;
        const v = got orelse {
            std.debug.print("no {s} in a set with {s}\n", .{ w.name, w.set_has });
            return error.TestUnexpectedResult;
        };
        switch (w.value) {
            .text => |t| try testing.expectEqualStrings(t, v.text),
            .integer => |n| try testing.expectEqual(n, v.integer),
            else => return error.TestUnexpectedResult,
        }
    }
}

test "ediabasd-run run, the tail and the fixtures on an empty replay: every record as the golden files'" {
    // The fixtures from their replay list (fixture-jobs-replay.json), with the one FILE_OUTSIDE
    // exception the offline ones have (decision C); the tail byte for byte.
    const c = try Cli.init();
    defer c.deinit();
    const a = c.arena.allocator();
    const o = @import("cli_options");
    const t = try c.run(&.{ "run", "--out", "t.jsonl", "--jobs", o.tail_jobs, "--interface", "replay" });
    try testing.expectEqualStrings("ediabasd-run: 24 jobs in 2 runs written to t.jsonl\n", t.stderr);
    try testing.expectEqual(@as(u8, 0), t.code);
    try testing.expectEqualStrings(try readAbs(a, o.tail_replay), try c.tmp.dir.readFileAlloc(testing.io, "t.jsonl", a, .unlimited));
    const ecu = try std.Io.Dir.cwd().realPathFileAlloc(testing.io, o.fixtures_ecu, a);
    const f = try c.run(&.{ "run", "--out", "f.jsonl", "--ecu", ecu, "--jobs", o.fixture_jobs_replay, "--interface", "replay" });
    try testing.expectEqualStrings("ediabasd-run: 53 jobs in 5 runs written to f.jsonl\n", f.stderr);
    try testing.expectEqual(@as(u8, 0), f.code);
    try expectLines(try readAbs(a, o.fixtures_replay), try c.tmp.dir.readFileAlloc(testing.io, "f.jsonl", a, .unlimited), "\"job\":\"FILE_OUTSIDE\"", file_outside_line);
}

test "ediabasd-run run --strict-replay: a recording that goes as recorded is exit 0; one event altered is exit 3 with the run and the mismatch" {
    const s = try recordingCli();
    const c = s.c;
    defer c.deinit();
    const a = c.arena.allocator();
    const ok = try c.run(&.{ "run", "--out", "o.jsonl", "--ecu", s.ecu, "--jobs", "one.json", "--interface", "replay", "--strict-replay", "fast.jsonl" });
    try testing.expectEqualStrings("ediabasd-run: 1 jobs in 1 runs written to o.jsonl\n", ok.stderr);
    try testing.expectEqual(@as(u8, 0), ok.code);
    const out = try c.tmp.dir.readFileAlloc(testing.io, "o.jsonl", a, .unlimited);
    try testing.expect(std.mem.startsWith(u8, out, "{\"run\":\"fast\",\"index\":0,\"sgbd\":\"fix_iface\",\"job\":\"" ++ fast_job ++ "\",\"ok\":true,"));
    // The line's baud altered: the setter's second call mismatches. The records are still
    // written; the problem is said after the summary, with its run (StrictReplay.Problem).
    const altered = try std.mem.replaceOwned(u8, a, fast_recording, "\"baud\":115200", "\"baud\":9600");
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "altered.jsonl", .data = altered });
    const bad = try c.run(&.{ "run", "--out", "o.jsonl", "--ecu", s.ecu, "--jobs", "one.json", "--strict-replay", "altered.jsonl" });
    try testing.expectEqual(@as(u8, 3), bad.code);
    const head = "ediabasd-run: 1 jobs in 1 runs written to o.jsonl\nediabasd-run: fast: the strict replay did not go as recorded: ";
    try testing.expect(std.mem.startsWith(u8, bad.stderr, head));
    try testing.expectEqualStrings("event 2 (line): recorded 9600 8 none, asked 115200 8 none\n", bad.stderr[head.len..]);
    try testing.expectEqual(1, std.mem.count(u8, try c.tmp.dir.readFileAlloc(testing.io, "o.jsonl", a, .unlimited), "\n"));
    // An event the run never reached: left over, the first unused named as libkline numbers it.
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "longer.jsonl", .data = fast_recording ++ "{\"t_us\":0,\"op\":\"dsr\",\"on\":true}\n" });
    const longer = try c.run(&.{ "run", "--out", "o.jsonl", "--ecu", s.ecu, "--jobs", "one.json", "--strict-replay", "longer.jsonl" });
    try testing.expectEqual(@as(u8, 3), longer.code);
    try testing.expectEqualStrings("ediabasd-run: 1 jobs in 1 runs written to o.jsonl\n" ++
        "ediabasd-run: fast: the strict replay has 1 event left over, the first unused is event 6 (dsr): the engine stopped before the recording did\n", longer.stderr);
}

test "ediabasd-run run --strict-replay: a job that never connects is exit 3, never opened" {
    const s = try recordingCli();
    const c = s.c;
    defer c.deinit();
    const r = try c.run(&.{ "run", "--out", "o.jsonl", "--ecu", s.ecu, "--jobs", "core.json", "--strict-replay", "fast.jsonl" });
    try testing.expectEqual(@as(u8, 3), r.code);
    try testing.expectEqualStrings("ediabasd-run: 1 jobs in 1 runs written to o.jsonl\n" ++
        "ediabasd-run: core: the strict replay was never opened: no job connected, or libkline refused the recording. " ++
        "If the recording's receives have no \"want\" (it was made before 2026-12-04), a strict replay refuses it: " ++
        "re-record it through a replay (coverage run --replay OLD --record DIR) and use the recording that writes.\n", r.stderr);
}

test "ediabasd-run run --replay-dir: each run replays DIR/<run>.jsonl; a run with no file fails alone" {
    const s = try recordingCli();
    const c = s.c;
    defer c.deinit();
    const a = c.arena.allocator();
    try c.tmp.dir.createDirPath(testing.io, "rd");
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "rd/fast.jsonl", .data = fast_recording });
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "rd/kwp.jsonl", .data = kwp_recording });
    // Strictly: each run's recording is its own (the other's would mismatch at its concept).
    const both = try c.run(&.{ "run", "--out", "o.jsonl", "--ecu", s.ecu, "--jobs", "both.json", "--strict-replay-dir", "rd" });
    try testing.expectEqualStrings("ediabasd-run: 2 jobs in 2 runs written to o.jsonl\n", both.stderr);
    try testing.expectEqual(@as(u8, 0), both.code);
    // A third run with no file: it is not run and writes no record; the others run; exit 1.
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "three.json", .data = "{\"runs\":[{\"run\":\"fast\",\"sgbd\":\"fix_iface\",\"jobs\":[\"" ++ fast_job ++ "\"]},{\"run\":\"gone\",\"sgbd\":\"fix_iface\",\"jobs\":[\"" ++ fast_job ++ "\"]},{\"run\":\"kwp\",\"sgbd\":\"fix_iface\",\"jobs\":[\"" ++ kwp_job ++ "\"]}]}" });
    const rd = try c.tmp.dir.realPathFileAlloc(testing.io, "rd", a);
    for ([_][]const u8{ "--replay-dir", "--strict-replay-dir" }) |flag| {
        const three = try c.run(&.{ "run", "--out", "o.jsonl", "--ecu", s.ecu, "--jobs", "three.json", flag, "rd" });
        try testing.expectEqual(@as(u8, 1), three.code);
        try testing.expectEqualStrings(try std.fmt.allocPrint(a, "ediabasd-run: 2 jobs in 2 runs written to o.jsonl\nediabasd-run: gone: no recording {s}/gone.jsonl: the run was not run\n", .{rd}), three.stderr);
        const out = try c.tmp.dir.readFileAlloc(testing.io, "o.jsonl", a, .unlimited);
        try testing.expectEqual(2, std.mem.count(u8, out, "\n"));
        try testing.expect(std.mem.indexOf(u8, out, "\"run\":\"gone\"") == null);
    }
    // A folder that is not there: exit 1 before anything is made.
    const none = try c.run(&.{ "run", "--out", "n.jsonl", "--ecu", s.ecu, "--jobs", "both.json", "--replay-dir", "nope" });
    try testing.expectEqual(@as(u8, 1), none.code);
    try testing.expectEqualStrings("ediabasd-run: nope: no such folder\n", none.stderr);
    try testing.expectError(error.FileNotFound, c.tmp.dir.access(testing.io, "n.jsonl", .{}));
    // Run names that would share a file there: refused before anything runs (RecordingNames).
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "clash.json", .data =
        \\{"runs":[{"run":"a","sgbd":"fix_core","jobs":["CORE_MISC"]},{"run":"A.jsonl","sgbd":"fix_core","jobs":["CORE_MISC"]}]}
    });
    const clash = try c.run(&.{ "run", "--out", "n.jsonl", "--ecu", s.ecu, "--jobs", "clash.json", "--replay-dir", "rd" });
    try testing.expectEqual(@as(u8, 1), clash.code);
    try testing.expectEqualStrings("ediabasd-run: clash.json: runs \"a\" and \"A.jsonl\" would share the file name \"A.jsonl\"\n", clash.stderr);
    try testing.expectError(error.FileNotFound, c.tmp.dir.access(testing.io, "n.jsonl", .{}));
    // So are they under --trace alone, as coverage run refuses them (Program.cs: a run's name is
    // a trace file's): on a Mac "a" and "A" would share one .trc (final review B, plan 3's item).
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "case.json", .data =
        \\{"runs":[{"run":"a","sgbd":"fix_core","jobs":["CORE_MISC"]},{"run":"A","sgbd":"fix_core","jobs":["CORE_MISC"]}]}
    });
    const traced = try c.run(&.{ "run", "--out", "n.jsonl", "--ecu", s.ecu, "--jobs", "case.json", "--trace", "trc" });
    try testing.expectEqual(@as(u8, 1), traced.code);
    try testing.expectEqualStrings("ediabasd-run: case.json: runs \"a\" and \"A\" would share the file name \"A\"\n", traced.stderr);
    try testing.expectError(error.FileNotFound, c.tmp.dir.access(testing.io, "n.jsonl", .{}));
    try testing.expectError(error.FileNotFound, c.tmp.dir.access(testing.io, "trc", .{}));
}

/// The one file in `sub`, a recording libkline named kline-<time>-<pid>.jsonl.
fn onlyRecording(c: *Cli, sub: []const u8) ![]const u8 {
    const a = c.arena.allocator();
    var dir = try c.tmp.dir.openDir(testing.io, sub, .{ .iterate = true });
    defer dir.close(testing.io);
    var it = dir.iterate();
    const e = (try it.next(testing.io)) orelse return error.TestUnexpectedResult;
    const name = try std.fs.path.join(a, &.{ sub, e.name });
    try testing.expect(std.mem.startsWith(u8, e.name, "kline-") and std.mem.endsWith(u8, e.name, ".jsonl"));
    try testing.expectEqual(null, try it.next(testing.io));
    return name;
}

test "ediabasd-run run --record: the recording written replays strictly with the same records" {
    const s = try recordingCli();
    const c = s.c;
    defer c.deinit();
    const a = c.arena.allocator();
    // One recording for every run: libkline's own name in DIR.
    const first = try c.run(&.{ "run", "--out", "o1.jsonl", "--ecu", s.ecu, "--jobs", "one.json", "--replay", "fast.jsonl", "--record", "rec" });
    try testing.expectEqualStrings("ediabasd-run: 1 jobs in 1 runs written to o1.jsonl\n", first.stderr);
    try testing.expectEqual(@as(u8, 0), first.code);
    const written = try onlyRecording(c, "rec");
    const again = try c.run(&.{ "run", "--out", "o2.jsonl", "--ecu", s.ecu, "--jobs", "one.json", "--strict-replay", written });
    try testing.expectEqualStrings("ediabasd-run: 1 jobs in 1 runs written to o2.jsonl\n", again.stderr);
    try testing.expectEqual(@as(u8, 0), again.code);
    const o1 = try c.tmp.dir.readFileAlloc(testing.io, "o1.jsonl", a, .unlimited);
    try testing.expectEqualStrings(o1, try c.tmp.dir.readFileAlloc(testing.io, "o2.jsonl", a, .unlimited));

    // One recording per run: run R's moved to DIR/R.jsonl, its folder gone; then that folder
    // replayed strictly gives the same records.
    try c.tmp.dir.createDirPath(testing.io, "rd");
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "rd/fast.jsonl", .data = fast_recording });
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "rd/kwp.jsonl", .data = kwp_recording });
    const per = try c.run(&.{ "run", "--out", "o3.jsonl", "--ecu", s.ecu, "--jobs", "both.json", "--replay-dir", "rd", "--record", "rec2" });
    try testing.expectEqualStrings("ediabasd-run: 2 jobs in 2 runs written to o3.jsonl\n", per.stderr);
    try testing.expectEqual(@as(u8, 0), per.code);
    for ([_][]const u8{ "rec2/fast", "rec2/kwp" }) |gone| try testing.expectError(error.FileNotFound, c.tmp.dir.access(testing.io, gone, .{}));
    const strict = try c.run(&.{ "run", "--out", "o4.jsonl", "--ecu", s.ecu, "--jobs", "both.json", "--strict-replay-dir", "rec2" });
    try testing.expectEqualStrings("ediabasd-run: 2 jobs in 2 runs written to o4.jsonl\n", strict.stderr);
    try testing.expectEqual(@as(u8, 0), strict.code);
    try testing.expectEqualStrings(try c.tmp.dir.readFileAlloc(testing.io, "o3.jsonl", a, .unlimited), try c.tmp.dir.readFileAlloc(testing.io, "o4.jsonl", a, .unlimited));
    // The same folder again: a run would take an earlier recording for its own (exit 1, nothing run).
    const stale = try c.run(&.{ "run", "--out", "o5.jsonl", "--ecu", s.ecu, "--jobs", "both.json", "--replay-dir", "rd", "--record", "rec2" });
    try testing.expectEqual(@as(u8, 1), stale.code);
    try testing.expect(std.mem.startsWith(u8, stale.stderr, "ediabasd-run: rec2 holds recordings from an earlier run; use an empty folder, or move them away: "));
    try testing.expectError(error.FileNotFound, c.tmp.dir.access(testing.io, "o5.jsonl", .{}));
    // A link at DIR/R, even to an empty folder, is refused the same way (final review B, Minor
    // 3): followed, the run's session would be written at the link's target, which may lie
    // inside the Ecu folder that --record may not name.
    try c.tmp.dir.createDirPath(testing.io, "target");
    try c.tmp.dir.createDirPath(testing.io, "rec4");
    try c.tmp.dir.symLink(testing.io, "../target", "rec4/fast", .{ .is_directory = true });
    const linked = try c.run(&.{ "run", "--out", "o7.jsonl", "--ecu", s.ecu, "--jobs", "both.json", "--replay-dir", "rd", "--record", "rec4" });
    try testing.expectEqual(@as(u8, 1), linked.code);
    try testing.expect(std.mem.indexOf(u8, linked.stderr, "fast is a symbolic link") != null);
    try testing.expectError(error.FileNotFound, c.tmp.dir.access(testing.io, "o7.jsonl", .{}));
    var target = try c.tmp.dir.openDir(testing.io, "target", .{ .iterate = true });
    defer target.close(testing.io);
    var target_it = target.iterate();
    try testing.expectEqual(null, try target_it.next(testing.io));

    // A lenient replay that mismatched (a lenient replay compares sends only: cmd_test2's
    // TEST_IFACE_FLAGS sends, and this recording's one send is another), recorded: a warning
    // saying what the recording lacks (ruling P4-R7), and the exit as it was. Without --record,
    // the warning alone.
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "iface.json", .data =
        \\{"runs":[{"run":"iface","sgbd":"cmd_test2","jobs":["TEST_IFACE_FLAGS"]}]}
    });
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "send.jsonl", .data = "{\"t_us\":0,\"op\":\"send\",\"hex\":\"00\"}\n" });
    const mismatch = "ediabasd-run: 1 jobs in 1 runs written to o6.jsonl\nediabasd-run: iface: the lenient replay mismatched: event 1 (send): recorded 00, asked 8412F11802FFFF9F";
    const warned = try c.run(&.{ "run", "--out", "o6.jsonl", "--jobs", "iface.json", "--replay", "send.jsonl", "--record", "rec3" });
    try testing.expectEqual(@as(u8, 0), warned.code);
    try testing.expectEqualStrings(mismatch ++ "; " ++ ediabasd.dev.run_jobs.lacks_sends ++ "\n", warned.stderr);
    const plain = try c.run(&.{ "run", "--out", "o6.jsonl", "--jobs", "iface.json", "--replay", "send.jsonl" });
    try testing.expectEqual(@as(u8, 0), plain.code);
    try testing.expectEqualStrings(mismatch ++ "\n", plain.stderr);
}

test "ediabasd-run run: two recording options, or one with --interface offline, is exit 2" {
    const c = try Cli.init();
    defer c.deinit();
    // Each refused by the rule it breaks, said on the first line, then the usage.
    const two = "ediabasd-run: give at most one of --replay, --strict-replay, --replay-dir and --strict-replay-dir\n";
    const not_replay = "ediabasd-run: --replay, --strict-replay, --replay-dir, --strict-replay-dir and --record need --interface replay\n";
    for ([_]struct { []const []const u8, []const u8 }{
        .{ &.{ "run", "--out", "x.jsonl", "--replay", "a.jsonl", "--strict-replay", "b.jsonl" }, two },
        .{ &.{ "run", "--out", "x.jsonl", "--replay-dir", "d", "--replay", "a.jsonl" }, two },
        .{ &.{ "run", "--out", "x.jsonl", "--strict-replay-dir", "d", "--replay-dir", "e" }, two },
        .{ &.{ "run", "--out", "x.jsonl", "--interface", "replay", "--strict-replay", "a.jsonl", "--strict-replay-dir", "d" }, two },
        .{ &.{ "run", "--out", "x.jsonl", "--interface", "offline", "--replay", "a.jsonl" }, not_replay },
        .{ &.{ "run", "--out", "x.jsonl", "--interface", "offline", "--strict-replay-dir", "d" }, not_replay },
        .{ &.{ "run", "--out", "x.jsonl", "--interface", "capture", "--strict-replay", "a.jsonl" }, not_replay },
        .{ &.{ "run", "--out", "x.jsonl", "--interface", "offline", "--record", "d" }, not_replay },
    }) |k| {
        const r = try c.run(k[0]);
        try testing.expectEqual(@as(u8, 2), r.code);
        try testing.expectEqualStrings("", r.stdout);
        try testing.expectEqualStrings(try std.mem.concat(c.arena.allocator(), u8, &.{ k[1], usage_text }), r.stderr);
    }
    // Nothing was made.
    var dir = try c.tmp.dir.openDir(testing.io, ".", .{ .iterate = true });
    defer dir.close(testing.io);
    var it = dir.iterate();
    try testing.expectEqual(null, try it.next(testing.io));
}

test "ediabasd-run run: a recording that is not a regular file is refused before anything opens it (ruling P4-R10 b)" {
    // testing/replay.zig's check, the one its open makes: a folder, a device or a link to one is
    // never handed to libkline; a run's file in a replay folder the same, that run alone.
    const s = try recordingCli();
    const c = s.c;
    defer c.deinit();
    try c.tmp.dir.createDirPath(testing.io, "adir");
    try c.tmp.dir.symLink(testing.io, "/dev/null", "null.jsonl", .{});
    for ([_]struct { []const u8, []const u8, []const u8 }{
        .{ "--replay", "adir", "ediabasd-run: adir: not a regular file, and only a regular file is a recording\n" },
        .{ "--strict-replay", "/dev/null", "ediabasd-run: /dev/null: not a regular file, and only a regular file is a recording\n" },
        .{ "--replay", "null.jsonl", "ediabasd-run: null.jsonl: not a regular file, and only a regular file is a recording\n" },
        .{ "--strict-replay", "missing.jsonl", "ediabasd-run: missing.jsonl: no such recording\n" },
    }) |k| {
        const r = try c.run(&.{ "run", "--out", "o.jsonl", "--ecu", s.ecu, "--jobs", "one.json", k[0], k[1] });
        try testing.expectEqual(@as(u8, 1), r.code);
        try testing.expectEqualStrings(k[2], r.stderr);
        try testing.expectError(error.FileNotFound, c.tmp.dir.access(testing.io, "o.jsonl", .{}));
    }
    try c.tmp.dir.createDirPath(testing.io, "rd/fast.jsonl");
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "rd/kwp.jsonl", .data = kwp_recording });
    const r = try c.run(&.{ "run", "--out", "o.jsonl", "--ecu", s.ecu, "--jobs", "both.json", "--strict-replay-dir", "rd" });
    try testing.expectEqual(@as(u8, 1), r.code);
    const a = c.arena.allocator();
    try testing.expectEqualStrings(try std.fmt.allocPrint(a, "ediabasd-run: 1 jobs in 1 runs written to o.jsonl\nediabasd-run: fast: {s}/fast.jsonl is not a regular file, so not a recording: the run was not run\n", .{try c.tmp.dir.realPathFileAlloc(testing.io, "rd", a)}), r.stderr);
}

test "run --record (R-outreal, ruling P4-R15): inside the Ecu folder is exit 2, a link to nothing exit 1, a file exit 2, before anything is made" {
    const c = try Cli.init();
    defer c.deinit();
    try c.copyUpstreamFive("ecu");
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "one.json", .data =
        \\{"runs":[{"run":"one","sgbd":"cmd_test1","jobs":["_JOBS"]}]}
    });
    try c.tmp.dir.symLink(testing.io, "ecu/new", "dang", .{});
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "afile", .data = "x" });
    for ([_]struct { []const u8, u8, []const u8 }{
        .{ "ecu/rec", 2, "ediabasd-run: --record must be outside the Ecu folder it reads: " },
        .{ "ecu", 2, "ediabasd-run: --record must be outside the Ecu folder it reads: " },
        .{ "dang", 1, "ediabasd-run: cannot write dang: a link to nothing\n" },
        .{ "afile", 2, "ediabasd-run: could not record to afile: it is a file, not a folder\n" },
    }) |k| {
        const r = try c.run(&.{ "run", "--out", "o.jsonl", "--ecu", "ecu", "--jobs", "one.json", "--interface", "replay", "--record", k[0] });
        try testing.expectEqual(k[1], r.code);
        try testing.expect(std.mem.startsWith(u8, r.stderr, k[2]));
        try testing.expectError(error.FileNotFound, c.tmp.dir.access(testing.io, "o.jsonl", .{}));
    }
    try testing.expectError(error.FileNotFound, c.tmp.dir.access(testing.io, "ecu/rec", .{}));
    try testing.expectError(error.FileNotFound, c.tmp.dir.access(testing.io, "ecu/new", .{}));
}

test "runJobs on replay: each session a run opened is closed once, whichever way the run ends" {
    // At the runner's level (Setup.replay_seen): a run that ends as it should, a job that fails,
    // a strict replay that mismatches, a job cancelled, and an output that fails mid-run (the
    // run's error, with the session still open when it is raised). Each run's Live is closed
    // after its engine, so the Replay sees one close for each open and none left open.
    const s = try recordingCli();
    const c = s.c;
    defer c.deinit();
    const a = c.arena.allocator();
    const altered = try std.mem.replaceOwned(u8, a, fast_recording, "\"baud\":115200", "\"baud\":9600");
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "altered.jsonl", .data = altered });
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "xsend.json", .data = "{\"runs\":[{\"run\":\"x\",\"sgbd\":\"fix_iface\",\"jobs\":[\"IFACE_XSEND\"]}]}" });
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "two.json", .data = "{\"runs\":[{\"run\":\"two\",\"sgbd\":\"fix_iface\",\"jobs\":[\"" ++ fast_job ++ "\",\"" ++ fast_job ++ "\"]}]}" });
    try c.tmp.dir.createDirPath(testing.io, "rd");
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "rd/fast.jsonl", .data = fast_recording });
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "rd/kwp.jsonl", .data = kwp_recording });
    const at = try c.tmp.dir.realPathFileAlloc(testing.io, ".", a);
    const Case = struct {
        name: []const u8,
        jobs: []const u8,
        recording: ?[]const u8 = null,
        replay_dir: ?[]const u8 = null,
        strict: bool = false,
        stop: @FieldType(run_jobs.ReplaySeen, "stop_after") = null,
        code: u8,
        runs: u32,
    };
    for ([_]Case{
        .{ .name = "as recorded", .jobs = "one.json", .recording = "fast.jsonl", .strict = true, .code = 0, .runs = 1 },
        .{ .name = "two runs, a folder", .jobs = "both.json", .replay_dir = "rd", .strict = true, .code = 0, .runs = 2 },
        .{ .name = "a job that fails", .jobs = "xsend.json", .code = 0, .runs = 1 },
        .{ .name = "a strict mismatch", .jobs = "one.json", .recording = "altered.jsonl", .strict = true, .code = 3, .runs = 1 },
        .{ .name = "a job cancelled", .jobs = "two.json", .stop = .{ .jobs = 1, .as = .cancel }, .code = 0, .runs = 1 },
        .{ .name = "an output error", .jobs = "two.json", .stop = .{ .jobs = 1, .as = .output_error }, .code = 1, .runs = 1 },
    }) |k| {
        var seen: run_jobs.ReplaySeen = .{ .stop_after = k.stop };
        var err: std.Io.Writer.Allocating = .init(a);
        const path = struct {
            fn of(arena: Allocator, dir: []const u8, name: ?[]const u8) !?[]const u8 {
                return if (name) |n| try std.fs.path.join(arena, &.{ dir, n }) else null;
            }
        }.of;
        const code = try run_jobs.runJobs(testing.io, testing.allocator, .{
            .jobs_path = (try path(a, at, k.jobs)).?,
            .ecu_path = s.ecu,
            .out_path = (try path(a, at, "o.jsonl")).?,
            .interface = .replay,
            .recording = try path(a, at, k.recording),
            .replay_dir = try path(a, at, k.replay_dir),
            .strict = k.strict,
            .replay_seen = &seen,
        }, &err.writer);
        testing.expectEqual(k.code, code) catch |e| {
            std.debug.print("{s}: {s}\n", .{ k.name, err.written() });
            return e;
        };
        try testing.expectEqual(k.runs, seen.runs);
        try testing.expectEqual(k.runs, seen.opens);
        try testing.expectEqual(seen.opens, seen.closes);
        try testing.expectEqual(0, seen.left_open);
        if (k.stop) |stop| if (stop.as == .cancel) {
            const out = try c.tmp.dir.readFileAlloc(testing.io, "o.jsonl", a, .unlimited);
            try testing.expectEqual(2, std.mem.count(u8, out, "\n"));
            try testing.expect(std.mem.indexOf(u8, out, "\"index\":1,") != null);
        };
    }
}

test "ediabasd-run run --record: an --out that cannot be opened leaves no record folder (made after the outputs)" {
    const c = try Cli.init();
    defer c.deinit();
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "iface.json", .data =
        \\{"runs":[{"run":"iface","sgbd":"cmd_test2","jobs":["TEST_IFACE_FLAGS"]}]}
    });
    try c.tmp.dir.createDirPath(testing.io, "adir");
    for ([_]struct { []const u8, []const u8 }{
        .{ "nodir/o.jsonl", "ediabasd-run: cannot write nodir/o.jsonl: FileNotFound\n" },
        .{ "adir", "ediabasd-run: cannot write adir: IsDir\n" },
    }) |k| {
        const r = try c.run(&.{ "run", "--out", k[0], "--jobs", "iface.json", "--record", "rec" });
        try testing.expectEqual(@as(u8, 1), r.code);
        try testing.expectEqualStrings(k[1], r.stderr);
        try testing.expectError(error.FileNotFound, c.tmp.dir.access(testing.io, "rec", .{}));
    }
}

test "ediabasd-run run --record: a record folder that cannot be made leaves --out INCOMPLETE, and says so" {
    // The record folder is made after the outputs (the test above), so --out is already made
    // empty when the folder fails: stderr says what FILE holds, as for a failure after the runs
    // began (review of task 9, round 1).
    const c = try Cli.init();
    defer c.deinit();
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "iface.json", .data =
        \\{"runs":[{"run":"iface","sgbd":"cmd_test2","jobs":["TEST_IFACE_FLAGS"]}]}
    });
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "afile", .data = "x" });
    const r = try c.run(&.{ "run", "--out", "o.jsonl", "--jobs", "iface.json", "--record", "afile/rec" });
    try testing.expectEqual(@as(u8, 1), r.code);
    try testing.expectEqualStrings("ediabasd-run: cannot make the folder afile/rec: NotDir; o.jsonl is INCOMPLETE: it holds 0 records\n", r.stderr);
}

test "ediabasd-run run --record --trace: a record folder that cannot be made names the trace folder made before it too" {
    // m3-results section 37, task 10 Minor 6: the message named only --out, though the trace
    // folder was made (empty) before the record folder failed.
    const c = try Cli.init();
    defer c.deinit();
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "iface.json", .data =
        \\{"runs":[{"run":"iface","sgbd":"cmd_test2","jobs":["TEST_IFACE_FLAGS"]}]}
    });
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "afile", .data = "x" });
    const r = try c.run(&.{ "run", "--out", "o.jsonl", "--jobs", "iface.json", "--trace", "tr", "--record", "afile/rec" });
    try testing.expectEqual(@as(u8, 1), r.code);
    try testing.expectEqualStrings("ediabasd-run: cannot make the folder afile/rec: NotDir; o.jsonl is INCOMPLETE: it holds 0 records; no trace was written to tr\n", r.stderr);
}

test "ediabasd-run run and follow on an empty replay: the empty recording is made in TMPDIR and removed" {
    // As Program.cs's Path.GetTempPath: TMPDIR, else /tmp.
    const c = try Cli.init();
    defer c.deinit();
    const a = c.arena.allocator();
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "iface.json", .data =
        \\{"runs":[{"run":"iface","sgbd":"cmd_test2","jobs":["TEST_IFACE_FLAGS"]}]}
    });
    var env = std.process.Environ.Map.init(a);
    try env.put("TMPDIR", try std.fs.path.join(a, &.{ c.root, "nowhere" }));
    // A TMPDIR that is not there: the empty recording cannot be made there (exit 1, nothing run).
    const missing = try c.runEnv(&.{ "run", "--out", "o.jsonl", "--jobs", "iface.json", "--interface", "replay" }, &env);
    try testing.expectEqual(@as(u8, 1), missing.code);
    try testing.expectEqualStrings("ediabasd-run: cannot make an empty recording: FileNotFound\n", missing.stderr);
    try testing.expectError(error.FileNotFound, c.tmp.dir.access(testing.io, "o.jsonl", .{}));
    const o = @import("cli_options");
    var upstream = try ediabasd.testing.ecu.openTestEcu(testing.io);
    defer upstream.close(testing.io);
    const upstream_path = try upstream.realPathFileAlloc(testing.io, ".", a);
    const steps = try std.Io.Dir.cwd().realPathFileAlloc(testing.io, o.trace_tail_replay_gz, a);
    const follow_missing = try c.runEnv(&.{ "follow", steps, "--ecu", upstream_path, "--jobs", try std.Io.Dir.cwd().realPathFileAlloc(testing.io, o.tail_jobs, a), "--interface", "replay" }, &env);
    try testing.expectEqual(@as(u8, 1), follow_missing.code);
    try testing.expectEqualStrings("ediabasd-run: cannot make an empty recording: FileNotFound\n", follow_missing.stderr);
    // A TMPDIR that is there: the run replays the recording made in it, which is gone after.
    try c.tmp.dir.createDirPath(testing.io, "tmpd");
    try env.put("TMPDIR", try std.fs.path.join(a, &.{ c.root, "tmpd" }));
    const ok = try c.runEnv(&.{ "run", "--out", "o.jsonl", "--jobs", "iface.json", "--interface", "replay" }, &env);
    try testing.expectEqual(@as(u8, 0), ok.code);
    var dir = try c.tmp.dir.openDir(testing.io, "tmpd", .{ .iterate = true });
    defer dir.close(testing.io);
    var it = dir.iterate();
    try testing.expectEqual(null, try it.next(testing.io));
}

// ---- gate-screen ----------------------------------------------------------------------------

test "ediabasd-run gate-screen on the fixtures: the rows are gate-rows.jsonl's but the D-CAN ones, which end in IFH-0014" {
    // The screen's own tests (src/testing/fixtures.zig) hold every row; this holds the command:
    // its arguments, the file it writes and what it says.
    const c = try Cli.init();
    defer c.deinit();
    const a = c.arena.allocator();
    const o = @import("cli_options");
    const ecu = try std.Io.Dir.cwd().realPathFileAlloc(testing.io, o.fixtures_ecu, a);
    const r = try c.run(&.{ "gate-screen", "--ecu", ecu, "--rows", "rows.jsonl", "fix_gate", "fix_gate_dcan", "fix_gate_grp", "fix_gate_grp_dcan", "fix_gate_sends", "fix_gate_trap" });
    try testing.expectEqual(@as(u8, 0), r.code);
    // fix_gate_sends: its <init> sends (let through); fix_gate_trap: its <init> sets DS2 with
    // IFH-0041 masked, which the gate refuses: one SGBD trapping, for a concept with no transport.
    try testing.expectEqualStrings("ediabasd-run: 12 rows of 6 SGBDs written to rows.jsonl: refused 2, let_through 4, nothing_sent 6\n" ++
        "ediabasd-run: parameter blocks: 6 SGBDs set one, the longest 30 elements; 1 SGBDs ran xsetpar with IFH-0041 trapped, 1 of them for a concept with no transport here\n" ++
        "ediabasd-run: 0 SGBDs that sgbd.zig could not read, each screened as if every job took an argument (README D46)\n", r.stderr);
    const golden = try readAbs(a, o.gate_rows);
    const got = try c.tmp.dir.readFileAlloc(testing.io, "rows.jsonl", a, .unlimited);
    var want_lines: usize = 0;
    var lines = std.mem.splitScalar(u8, got, '\n');
    while (lines.next()) |line| {
        if (line.len == 0) continue;
        if (std.mem.startsWith(u8, line, "{\"sgbd\":\"fix_gate_dcan\",")) {
            try testing.expect(std.mem.endsWith(u8, line, ",\"outcome\":\"nothing_sent\",\"frame\":null,\"service\":null,\"refusal\":null,\"error\":\"EDIABAS_IFH_0014\"}"));
        } else if (std.mem.startsWith(u8, line, "{\"sgbd\":\"fix_gate_grp_dcan\",")) {
            try testing.expect(std.mem.endsWith(u8, line, ",\"outcome\":\"let_through\",\"frame\":\"8212F11A801F\",\"service\":\"1A\",\"refusal\":null,\"error\":\"EDIABAS_IFH_0014\"}"));
        } else {
            try testing.expect(std.mem.indexOf(u8, golden, try std.fmt.allocPrint(a, "{s}\n", .{line})) != null);
            want_lines += 1;
        }
    }
    // {"policyVersion":N}, fix_gate's four, fix_gate_grp's one, fix_gate_sends' and fix_gate_trap's
    // <init>.
    try testing.expectEqual(8, want_lines);
    try testing.expectEqual(std.mem.count(u8, golden, "\n"), std.mem.count(u8, got, "\n"));
}

test "ediabasd-run gate-screen: --rows inside the Ecu folder is refused (exit 2) and nothing is written" {
    // Ruling P4-R15: as the runner's other outputs, by the real path FILE has or will have.
    const c = try Cli.init();
    defer c.deinit();
    const a = c.arena.allocator();
    const o = @import("cli_options");
    var src = try std.Io.Dir.cwd().openDir(testing.io, o.fixtures_ecu, .{});
    defer src.close(testing.io);
    try c.tmp.dir.createDirPath(testing.io, "Ecu");
    var dst = try c.tmp.dir.openDir(testing.io, "Ecu", .{});
    defer dst.close(testing.io);
    try src.copyFile("fix_gate.prg", dst, "fix_gate.prg", testing.io, .{});
    try c.tmp.dir.createDirPath(testing.io, "elsewhere");
    for ([_][]const u8{ "Ecu/rows.jsonl", "elsewhere/../ecu/rows.jsonl", "Ecu" }) |rows| {
        const r = try c.run(&.{ "gate-screen", "--ecu", "Ecu", "--rows", rows, "fix_gate" });
        try testing.expectEqual(@as(u8, 2), r.code);
        try testing.expect(std.mem.startsWith(u8, r.stderr, "ediabasd-run: --rows must be outside the Ecu folder it reads: "));
    }
    try testing.expectError(error.FileNotFound, c.tmp.dir.access(testing.io, "Ecu/rows.jsonl", .{}));
    // Outside it, the same command writes its rows.
    const ok = try c.run(&.{ "gate-screen", "--ecu", "Ecu", "--rows", "elsewhere/rows.jsonl", "fix_gate" });
    try testing.expectEqual(@as(u8, 0), ok.code);
    const text = try c.tmp.dir.readFileAlloc(testing.io, "elsewhere/rows.jsonl", a, .unlimited);
    try testing.expectEqual(5, std.mem.count(u8, text, "\n"));
}

test "ediabasd-run gate-screen: a missing --ecu, --rows or SGBD, or an option it does not take, is a usage error" {
    const c = try Cli.init();
    defer c.deinit();
    for ([_][]const []const u8{
        &.{ "gate-screen", "--rows", "r.jsonl", "fix_gate" },
        &.{ "gate-screen", "--ecu", "Ecu", "fix_gate" },
        &.{ "gate-screen", "--ecu", "Ecu", "--rows", "r.jsonl" },
        &.{ "gate-screen", "--ecu", "Ecu", "--rows", "r.jsonl", "--out", "x", "fix_gate" },
        &.{ "gate-screen", "--ecu", "Ecu", "--rows", "r.jsonl", "fix_gate", "--with-args" },
    }) |args| {
        const r = try c.run(args);
        try testing.expectEqual(@as(u8, 2), r.code);
        try testing.expect(std.mem.indexOf(u8, r.stderr, "usage: ediabasd-run listing FILE") != null);
    }
    try testing.expectError(error.FileNotFound, c.tmp.dir.access(testing.io, "r.jsonl", .{}));
}
