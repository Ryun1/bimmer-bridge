//! Follows a steps file (reference/harness/coverage/TraceSteps.cs; policy/cases/golden/trace-*.txt.gz): runs each job
//! it names, in its order, on the Zig engine's JobHost (interp/host.zig), and holds every trace
//! line the run loop writes to the file's next line, and the job's outcome to its `end` line.
//!
//! Each run gets what `coverage run --trace` gives the .NET engine (reference/harness/coverage/Program.cs): a
//! fresh interface (offline or capture) whose names are the config's Interface and IfhVersion, a
//! fresh set of config properties with EcuPath the Ecu folder, then TracePath, IfhTraceName
//! `<run>.trc` and IfhTrace 3 (an SGBD that reads IfhTrace reads 3), its own user files and
//! machine, and one JobHost per SGBD it opens. One shared memory serves the whole file, as one
//! process's static SharedDataDict does, emptied before each run as upstream's last instance
//! empties it when the run's EdiabasNet is disposed (Net:3409: followJobs' engines do it as they
//! are disposed, followText at each run); waits go to one clock.Fixed and wait for nothing. A job
//! list's config is not applied by followText (ruling F14), which runs the jobs the steps file
//! names, each own job's results request given as Setup.requests (a steps file does not carry
//! it). followJobs runs from the job list instead: the engine (`src/interp/engine.zig`) decides
//! which jobs run (INITIALISIERUNG, ENDE, IDENTIFIKATION, the virtual jobs), the job list's
//! config is applied, and the steps file's job lines and end lines are compared too.
//!
//! The Ecu folder in a line the engine writes, as text or as a string register's bytes, is
//! written `<ECU>` before the line is compared, as TraceSteps.cs writes the .NET engine's.

const std = @import("std");
const interp = struct {
    const clock = @import("../interp/clock.zig");
    const container = @import("../interp/container.zig");
    const errors = @import("../interp/errors.zig");
    const files = @import("../interp/files.zig");
    const host = @import("../interp/host.zig");
    const iface = @import("../interp/iface.zig");
    const iface_capture = @import("../interp/iface_capture.zig");
    const iface_offline = @import("../interp/iface_offline.zig");
    const engine = @import("../interp/engine.zig");
    const machine = @import("../interp/machine.zig");
    const operand = @import("../interp/operand.zig");
    const ops_tables = @import("../interp/ops_tables.zig");
    const props = @import("../interp/props.zig");
    const run = @import("../interp/run.zig");
};
const coverage_model = @import("coverage_model.zig");
const replay_mod = @import("replay.zig");
const link_live = @import("../link/live.zig");
const win1252 = @import("../win1252.zig");
const no_files = @import("no_files.zig");
const run = interp.run;
const container = interp.container;

const Allocator = std.mem.Allocator;
const Machine = interp.machine.Machine;

/// The first line that differs: the steps file's line (1-based), its text and what the Zig run
/// loop wrote there (a trace line, or the job's outcome as an end line).
pub const Mismatch = struct { run: []const u8, job: []const u8, line: u32, expected: []const u8, got: []const u8 };

/// One run as followed: its ">" lines compared, and where it stopped (as in Followed.stopped_at,
/// without the run's name), if it did.
pub const Run = struct { name: []const u8, steps: u32, stopped_at: ?[]const u8 };

/// Where the lines the Zig run loop writes go, run by run, besides the comparison (the dev
/// runner's `follow --trace`): `beginFn` at each run, which gives the writer for that run's lines
/// (null: none), `endFn` once the run is over. Each line is written whole, with its newline and
/// the Ecu folder as `<ECU>`, before it is compared, so a run's last line is the one that
/// differed, if one did.
pub const TraceSink = struct {
    ctx: *anyopaque,
    beginFn: *const fn (ctx: *anyopaque, run: []const u8) anyerror!?*std.Io.Writer,
    endFn: *const fn (ctx: *anyopaque) anyerror!void,
};

pub const Followed = struct {
    runs: u32 = 0,
    /// Runs followed to the end of their trace: every line compared and every end line held. A
    /// run whose trace ends inside a job (stopped_at "end of the trace") counts.
    runs_complete: u32 = 0,
    /// The ">" lines compared, but for the step a run stops at.
    steps: u32 = 0,
    /// The opcodes that ran under comparison, core or host.
    opcodes: std.StaticBitSet(256) = .initEmpty(),
    /// "results11: end of the trace", one per run whose trace ends inside a job (the reference
    /// was closed there; the run is complete), and "results10: tabset" for a run stopped at an
    /// opcode this engine does not run (not complete; none is left since the JobHost runs all 71
    /// host opcodes).
    stopped_at: []const []const u8 = &.{},
    /// Every run followed, in the file's order; a run that ends in a mismatch is not in it.
    per_run: []const Run = &.{},
    /// followJobs only: the job lines the engine's jobs matched, by kind (machine.JobKind's
    /// order: own, init, exit, ident), and the end lines.
    job_lines: [4]u32 = @splat(0),
    end_lines: u32 = 0,
    /// The first line that differs; following stops there.
    mismatch: ?Mismatch = null,

    /// Fails unless the opcodes that ran are exactly `names` (upstream's mnemonics, any order),
    /// printing each one that differs.
    pub fn expectOpcodes(self: *const Followed, names: []const []const u8) !void {
        var ok = true;
        for (0..interp.operand.opcode_count) |c| {
            const op = run.opcode(@intCast(c)).?;
            const listed = for (names) |n| {
                if (std.mem.eql(u8, n, op.mnemonic)) break true;
            } else false;
            if (listed != self.opcodes.isSet(c)) {
                std.debug.print("opcode {s}: {s}\n", .{ op.mnemonic, if (listed) "listed, not run" else "run, not listed" });
                ok = false;
            }
        }
        for (names) |n| {
            for (0..interp.operand.opcode_count) |c| {
                if (std.mem.eql(u8, n, run.opcode(@intCast(c)).?.mnemonic)) break;
            } else {
                std.debug.print("opcode {s}: no such mnemonic\n", .{n});
                ok = false;
            }
        }
        if (!ok or self.opcodes.count() != names.len) return error.TestUnexpectedResult;
    }
};

/// Which interface each run gets, a fresh one per run. `replay` is the live interface
/// (link/live.zig) over a lenient replay of Setup.recording, as `coverage run --interface replay`
/// gives each run a KlineInterface over its own KlineTransport.Replay.
pub const Interface = enum { offline, capture, replay };

/// One own job's results request (a job string's third part, ResultsRequests).
pub const Request = struct { job: []const u8, results: []const u8 };
/// A run's own jobs with their requests, in the job list's order.
pub const RunRequests = struct { run: []const u8, jobs: []const Request };

/// How the engine is built for each run.
pub const Setup = struct {
    /// EcuPath: the folder the steps file's `<ECU>` stands for. Without a trailing `/`, as the
    /// .NET runs had it (a `cfgsg "EcuPath"` line shows `{<ECU>}` and nothing after it).
    ecu_path: []const u8,
    interface: Interface = .offline,
    /// The recording each run's live interface replays, leniently, on `.replay` (opened afresh
    /// at each connect, through testing/replay.zig, so only a regular file); needs `io`. The
    /// golden traces were written on an empty one.
    recording: ?[]const u8 = null,
    /// The Ecu folder, for the user files (fopen); with no folder or no io, every fopen fails.
    files_dir: ?std.Io.Dir = null,
    io: ?std.Io = null,
    /// The results requests of the runs' own jobs. An own job line takes the next of its run's
    /// requests with the same job name (any case), or none ("") when none is left; a job of the
    /// list that ran no instruction has no line, and its entry is passed over when the next
    /// line has another name. An entry that asks for something and is left at the end of a run
    /// followed to its end is error.InvalidRequests: a same-name line took it. The request is set at the
    /// own job's line: the INITIALISIERUNG or ENDE the .NET engine ran inside that job already
    /// had it (ResultsRequests is set before ExecuteJob), which no corpus job's init or exit
    /// reads (only etag does).
    requests: []const RunRequests = &.{},
    /// Hold FILE_OUTSIDE to the .NET engine's lines as the steps file has them, not to this
    /// engine's (withFileOutside). Only to show the difference is that one.
    net_file_outside: bool = false,
};

/// Decision C's one difference (ruling F7, README D22), applied to every steps file followed:
/// fix_files' FILE_OUTSIDE opens /etc/hosts, outside the Ecu folder. The .NET engine opens it
/// (handle 0); this engine refuses it (BIP-0006, unmasked: the job ends at the fopen with that
/// error, I0 left at FILE_MISSING's $FFFF). So the steps file's FILE_OUTSIDE is replaced by what
/// this engine does, and FILE_PRESENT's first fopen line, the one line after it that shows I0
/// before it is written again, carries $FFFF. A steps file without FILE_OUTSIDE is returned
/// as it is; one whose FILE_OUTSIDE is not the shape the .NET engine wrote is InvalidSteps.
/// Each replacement must match exactly once; nothing else of the file is touched.
pub fn withFileOutside(a: Allocator, text: []const u8) ![]const u8 {
    const head = "job fix_files.prg FILE_OUTSIDE own -\n";
    const start = std.mem.indexOf(u8, text, head) orelse return text;
    if (std.mem.indexOfPos(u8, text, start + 1, head) != null) return error.InvalidSteps;
    const fopen_line = ">000001AD: fopen I0: $FFFF, #\"/etc/hosts\"\n";
    if (!std.mem.startsWith(u8, text[start + head.len ..], fopen_line)) return error.InvalidSteps;
    const stop = (std.mem.indexOfPos(u8, text, start, "\nend ok\n") orelse return error.InvalidSteps) + "\nend ok\n".len;
    // The .NET engine's FILE_OUTSIDE: fopen, ergi, fclose, eoj, each with its "<" line.
    if (std.mem.count(u8, text[start..stop], "\n>") != 4) return error.InvalidSteps;
    const zig_outside = head ++ fopen_line ++ "SetError: EDIABAS_BIP_0006\nend error EDIABAS_BIP_0006\n";
    const replaced = try std.mem.concat(a, u8, &.{ text[0..start], zig_outside, text[stop..] });
    const present = ">000001F5: fopen I0: $0, S1: \"<ECU>/fixture.txt\"\n";
    if (std.mem.count(u8, replaced, present) != 1) return error.InvalidSteps;
    return std.mem.replaceOwned(u8, a, replaced, present, ">000001F5: fopen I0: $FFFF, S1: \"<ECU>/fixture.txt\"\n");
}

/// Setup.requests from a job list (reference/harness/coverage/*.json): each run's own jobs, with the results
/// part of their job strings ("" for none). Nothing else of the list is used here.
pub fn requestsOf(arena: Allocator, runs: []const coverage_model.CoverageRun) ![]const RunRequests {
    const out = try arena.alloc(RunRequests, runs.len);
    for (runs, out) |r, *o| {
        const jobs = try arena.alloc(Request, r.jobs.len);
        for (r.jobs, jobs) |s, *j| {
            const spec = try coverage_model.parseJobString(arena, s);
            j.* = .{ .job = spec.job, .results = spec.results };
        }
        o.* = .{ .run = r.run, .jobs = jobs };
    }
    return out;
}

/// Follows a steps file. Each job is begun as its `job` line says (its file, kind and
/// arguments) and run by the JobHost of its file; every trace line the run loop writes is
/// compared with the file's next line as it is written, the job's outcome with its `end` line.
/// A job with no `end` line (the reference trace was closed inside it) is compared as far as
/// its lines go and ends the run.
pub fn follow(arena: Allocator, loader: container.Loader, steps_gz: []const u8, setup: Setup) !Followed {
    return followText(arena, loader, try gunzip(arena, steps_gz), setup);
}

/// follow, each run's lines also written to `sink`.
pub fn followTo(arena: Allocator, loader: container.Loader, steps_gz: []const u8, setup: Setup, sink: ?TraceSink) !Followed {
    return followTextTo(arena, loader, try gunzip(arena, steps_gz), setup, sink);
}

/// The most text a steps file may gunzip to. The committed corpus a file is 16 MiB of text.
pub const max_steps_text = 256 << 20;

/// The steps file's text, gunzipped. StepsTooLarge past max_steps_text bytes.
pub fn gunzip(arena: Allocator, gz: []const u8) ![]const u8 {
    return gunzipMax(arena, gz, max_steps_text);
}

/// gunzip with its own cap: StepsTooLarge when the text is longer than `max` bytes. A small gzip
/// can expand to far more, so the text is never grown past the cap.
pub fn gunzipMax(arena: Allocator, gz: []const u8, max: usize) ![]const u8 {
    var in: std.Io.Reader = .fixed(gz);
    var decompress: std.compress.flate.Decompress = .init(&in, .gzip, &.{});
    // appendRemaining fails when the limit is reached, so a text of exactly `max` bytes needs one more.
    return decompress.reader.allocRemaining(arena, .limited(max +| 1)) catch |e| switch (e) {
        error.StreamTooLong => error.StepsTooLarge,
        else => |other| other,
    };
}

/// follow, over the steps text itself.
pub fn followText(arena: Allocator, loader: container.Loader, text: []const u8, setup: Setup) !Followed {
    return followTextTo(arena, loader, text, setup, null);
}

/// The clock the waits go to: a set time, nothing waited (the traces hold no clock value).
const fixed_local: interp.clock.Local = .{ .year = 2026, .month = 1, .day = 1, .hour = 0, .minute = 0, .second = 0, .ticks_ms = 0 };

/// The TracePath the .NET runner sets (its trace folder). No SGBD of the corpora reads it, and a
/// golden file holds no path, so it is this word.
const trace_path = "trace";

/// A run's fresh interface, as RunOne makes one per run. On replay it is a Live over a Replay of
/// its own (KlineInterface over KlineTransport.Replay), which `close` closes once the run's engine
/// has closed (Dispose: ENDE first, then the interface): the opener's close runs once for each
/// session the run opened, whichever way the run ends.
const Fresh = struct {
    interface: interp.iface.Interface,
    live: ?*link_live.Live = null,
    replay: ?*replay_mod.Replay = null,

    /// The config properties the live interface reads (RetryComm): the run's engine's, which
    /// exist only once the engine, given this interface, does.
    fn useProps(self: Fresh, p: *const interp.props.Props) void {
        if (self.live) |l| l.props = p;
    }

    fn close(self: Fresh) void {
        if (self.live) |l| l.close();
        if (self.replay) |r| r.deinit();
    }
};

/// A fresh interface of `setup.interface`. `clk` is the run's clock; `p` the config properties
/// the live interface reads until `Fresh.useProps` names the engine's.
fn freshInterface(arena: Allocator, setup: Setup, clk: interp.clock.Clock, p: *const interp.props.Props) !Fresh {
    return switch (setup.interface) {
        .offline => offline: {
            const o = try arena.create(interp.iface_offline.Offline);
            o.* = .{};
            break :offline .{ .interface = o.interface() };
        },
        .capture => capture: {
            const c = try arena.create(interp.iface_capture.Capture);
            c.* = .init(arena);
            break :capture .{ .interface = c.interface() };
        },
        .replay => live: {
            const path = setup.recording orelse return error.NoRecording;
            const io = setup.io orelse return error.NoRecording;
            const r = try arena.create(replay_mod.Replay);
            r.* = .init(arena, io, path, .{});
            const l = try arena.create(link_live.Live);
            l.* = .init(arena, r.opener(), clk, p);
            break :live .{ .interface = l.interface(), .live = l, .replay = r };
        },
    };
}

/// What `coverage run --trace` sets after the job list's config (Program.cs): TracePath,
/// IfhTraceName `<run>.trc`, IfhTrace 3.
fn setTracing(arena: Allocator, p: *interp.props.Props, run_name: []const u8) !void {
    try p.set("TracePath", trace_path, false);
    try p.set("IfhTraceName", try std.fmt.allocPrint(arena, "{s}.trc", .{run_name}), false);
    try p.set("IfhTrace", "3", false);
}

/// Whether a job changed one of the three properties whose change closes upstream's trace
/// (SetConfigProperty, Net:3697: TracePath, IfhTrace, IfhTraceName, ordinal), so the steps
/// file rightly ends inside the run.
fn tracingChanged(arena: Allocator, p: *const interp.props.Props, run_name: []const u8) !bool {
    const name = try std.fmt.allocPrint(arena, "{s}.trc", .{run_name});
    const want = [_]struct { []const u8, []const u8 }{ .{ "TracePath", trace_path }, .{ "IfhTrace", "3" }, .{ "IfhTraceName", name } };
    for (want) |w| {
        if (!std.mem.eql(u8, p.get(w[0], .api) orelse "", w[1])) return true;
    }
    return false;
}

/// One run's engine, as reference/harness/coverage/Program.cs's RunOne builds it.
const RunEngine = struct {
    props: *interp.props.Props,
    files: *interp.files.Files,
    interface: interp.iface.Interface,
    /// The interface's owner: `close` at the run's end.
    fresh: Fresh,
    clock: interp.clock.Clock,
    m: Machine,
    /// The SGBD open and its host: replaced when a job line names another file.
    open: ?struct { file: []const u8, host: *interp.host.JobHost } = null,
    /// The next of the run's requests (Setup.requests) an own job line may take.
    requests: []const Request = &.{},

    fn init(arena: Allocator, setup: Setup, run_name: []const u8, shared: *interp.machine.SharedMemory, clock: interp.clock.Clock) !RunEngine {
        const p = try arena.create(interp.props.Props);
        p.* = try .init(arena, setup.ecu_path);
        const fresh = try freshInterface(arena, setup, clock, p);
        errdefer fresh.close();
        const interface = fresh.interface;
        // EdiabasFactory.Create: the interface, then EcuPath (Props.init's); then the tracing.
        try interp.host.setInterface(p, interface);
        try setTracing(arena, p, run_name);
        const f = try arena.create(interp.files.Files);
        f.* = .init(arena, setup.io orelse no_files.io, setup.files_dir orelse std.Io.Dir.cwd(), "");
        var requests: []const Request = &.{};
        for (setup.requests) |r| {
            if (std.mem.eql(u8, r.run, run_name)) requests = r.jobs;
        }
        return .{ .props = p, .files = f, .interface = interface, .fresh = fresh, .clock = clock, .m = try .init(arena, shared), .requests = requests };
    }

    /// The run is over: its interface is closed (a replay session it opened goes back).
    fn close(self: *RunEngine) void {
        self.fresh.close();
    }

    /// The host of `file`'s program: the open one, or a new one (the SGBD changed: a fresh
    /// open, its tables read).
    fn hostFor(self: *RunEngine, arena: Allocator, loader: container.Loader, file: []const u8, program: *const container.Program) !*interp.host.JobHost {
        if (self.open) |o| {
            if (win1252.eqlIgnoreCase(o.file, file)) return o.host;
        }
        const cache = try arena.create(interp.ops_tables.Cache);
        cache.* = try .init(arena, program);
        const h = try arena.create(interp.host.JobHost);
        h.* = .init(arena, .{
            .program = program,
            .loader = loader,
            .cache = cache,
            .props = self.props,
            .files = self.files,
            .clock = self.clock,
            .interface = self.interface,
        });
        self.open = .{ .file = file, .host = h };
        return h;
    }

    /// The results request of an own job named `job`: the next request with its name.
    fn requestFor(self: *RunEngine, job: []const u8) ?[]const u8 {
        for (self.requests, 0..) |r, i| {
            if (win1252.eqlIgnoreCase(r.job, job)) {
                self.requests = self.requests[i + 1 ..];
                return r.results;
            }
        }
        return null;
    }
};

/// followText, each run's lines also written to `sink`.
pub fn followTextTo(arena: Allocator, loader: container.Loader, steps: []const u8, setup: Setup, sink: ?TraceSink) !Followed {
    const text = if (setup.net_file_outside) steps else try withFileOutside(arena, steps);
    var lines: Lines = .{ .text = text };
    var f: Followed = .{};
    var stops: std.ArrayList([]const u8) = .empty;
    var per_run: std.ArrayList(Run) = .empty;
    var programs: std.StringHashMapUnmanaged(*container.Program) = .empty;
    const ecu: EcuForms = try .init(arena, setup.ecu_path);
    const shared = try arena.create(interp.machine.SharedMemory);
    shared.* = .init(arena);
    const fixed = try arena.create(interp.clock.Fixed);
    fixed.* = .{ .gpa = arena, .local = fixed_local };
    while (lines.next()) |run_line| {
        const run_name = after(run_line, "run ") orelse return error.InvalidSteps;
        f.runs += 1;
        const steps_before = f.steps;
        const tee: ?*std.Io.Writer = if (sink) |k| try k.beginFn(k.ctx, run_name) else null;
        // A fresh engine per run: the integer and float registers carry from job to job only
        // within it. The shared memory starts empty, as the traced run's EdiabasNet found it:
        // `coverage run` disposes each run's engine, the last one, which empties SharedDataDict
        // (Net:3409), as followJobs' and `run`'s engines do.
        shared.clear();
        var engine: RunEngine = try .init(arena, setup, run_name, shared, fixed.clock());
        defer engine.close();
        var stopped: ?[]const u8 = null;
        var complete = true;
        while (lines.peek()) |l| {
            if (std.mem.startsWith(u8, l, "run ")) break;
            _ = lines.next();
            if (stopped != null) continue; // nothing after a stop is compared
            const job_line = after(l, "job ") orelse return error.InvalidSteps;
            const j = try parseJob(arena, job_line);
            var cmp: Comparer = .init(arena, &lines, run_name, j.name, &f.opcodes, ecu);
            cmp.tee = tee;

            const program = programs.get(j.file) orelse load: {
                var diag: container.Diagnostic = .{};
                const p = try arena.create(container.Program);
                p.* = container.open(arena, loader, j.file, &diag) catch |e| switch (e) {
                    error.OutOfMemory, error.Canceled => |fatal| return fatal,
                    error.FileNotFound, error.NotSgbd, error.Ambiguous => {
                        f.mismatch = try cmp.mismatchAt(lines.number, l, diag.message);
                        return finishAt(arena, &f, &stops, &per_run, sink);
                    },
                };
                try programs.put(arena, j.file, p);
                break :load p;
            };
            const job = program.job(j.name) orelse {
                f.mismatch = try cmp.mismatchAt(lines.number, l, "no such job");
                return finishAt(arena, &f, &stops, &per_run, sink);
            };
            const host = engine.hostFor(arena, loader, j.file, program) catch |e| switch (e) {
                error.Corrupt => {
                    f.mismatch = try cmp.mismatchAt(lines.number, l, "the table list is corrupt");
                    return finishAt(arena, &f, &stops, &per_run, sink);
                },
                else => |other| return other,
            };
            // Program.cs sets ResultsRequests before every job, "" for none: a job line with no
            // entry left runs with no request, never with the last job's.
            if (j.kind == .own) host.store.setRequests(engine.requestFor(j.name) orelse "") catch |e| switch (e) {
                error.OutOfMemory => return error.OutOfMemory,
                error.DuplicateName => return error.InvalidRequests,
            };

            // The job's arguments reach the machine as GetActiveArgBinary's bytes.
            const ended = host.runJob(&engine.m, job, .{ .kind = j.kind, .args = j.args, .trace = &cmp.writer }) catch |e| switch (e) {
                error.OutOfMemory => return error.OutOfMemory,
                error.WriteFailed => {
                    if (cmp.out_of_memory) return error.OutOfMemory;
                    if (cmp.tee_failed) return error.TraceWriteFailed;
                    f.steps += cmp.steps;
                    if (cmp.mismatch) |mm| {
                        f.mismatch = mm;
                        return finishAt(arena, &f, &stops, &per_run, sink);
                    }
                    stopped = "end of the trace"; // cmp.closed
                    continue;
                },
            };
            f.steps += cmp.steps;
            switch (ended.outcome) {
                .not_ported => |np| {
                    f.steps -= 1; // its ">" line was compared; the step is not
                    stopped = if (run.opcode(np.opcode)) |op| op.mnemonic else "?";
                    complete = false;
                    continue;
                },
                .done, .raised, .failed, .step_limit, .cancelled => {},
            }

            const got = try endText(arena, ended.outcome);
            const next = lines.peek() orelse {
                stopped = "end of the trace";
                continue;
            };
            if (std.mem.startsWith(u8, next, "run ")) {
                stopped = "end of the trace";
                continue;
            }
            if (!std.mem.eql(u8, next, got)) {
                f.mismatch = try cmp.mismatchAt(lines.number + 1, next, got);
                return finishAt(arena, &f, &stops, &per_run, sink);
            }
            _ = lines.next();
        }
        // A run followed to its end has taken every request that asks for something: one left
        // means an earlier job line took an entry of the same name meant for a later one (a
        // listed job that ran no instruction has no line), so the requests were guessed wrong.
        if (stopped == null) {
            for (engine.requests) |r| {
                if (r.results.len != 0) return error.InvalidRequests;
            }
        }
        if (stopped) |s| try stops.append(arena, try std.fmt.allocPrint(arena, "{s}: {s}", .{ run_name, s }));
        if (complete) f.runs_complete += 1;
        try per_run.append(arena, .{ .name = run_name, .steps = f.steps - steps_before, .stopped_at = stopped });
        if (sink) |k| try k.endFn(k.ctx);
    }
    return finishAt(arena, &f, &stops, &per_run, null);
}

/// One job string of a job list (reference/harness/coverage's JobString.Parse: coverage_model.parseJobString)
/// as Engine.call takes it: the job's own SGBD if the string names one, else the run's; binary
/// arguments before text ones, as Program.cs sets them. The slices are `spec`'s.
/// The engine decides which jobs run: each run of `jobs` (a job list, reference/harness/coverage/*.json; a
/// run with "trace": false is left out, as TraceSteps.FromRuns leaves it out) is executed as
/// `coverage run --trace` executes it (Program.cs's RunOne: a fresh engine and interface, the
/// run's config, the tracing, then Engine.call for each job, then the engine closed as Dispose
/// closes it), and the job lines, steps and end lines it produces are held to the steps file's
/// (ruling F9: Engine.call is the per-job sequence the dev runner's `run` uses too). A job
/// TraceSteps leaves no line for (it ran no instruction) writes none here either. A run must
/// produce every line the file has for it, and no more: a line left over at the run's end is a
/// mismatch, as is a run name out of the list's order. The one exception is a trace the .NET
/// engine closed inside a run (an SGBD changed TracePath, IfhTrace or IfhTraceName, as
/// results11's TEST_CFG_FLAGS does): it is followed to the end of its trace, and its later jobs
/// are not run; a run that ends early without such a change is a mismatch. Setup.requests is
/// not used: the job strings carry the requests.
pub fn followJobs(arena: Allocator, loader: container.Loader, steps_gz: []const u8, jobs: []const coverage_model.CoverageRun, setup: Setup) !Followed {
    return followJobsTextTo(arena, loader, try gunzip(arena, steps_gz), jobs, setup, null);
}

/// The JobSink that holds the engine's jobs to the steps file: each job's line when it writes
/// its first line (Comparer.pending), its end line when it ends, nothing for a job that wrote
/// none.
const JobLines = struct {
    cmp: *Comparer,
    arena: Allocator,
    f: *Followed,
    header: std.ArrayList(u8) = .empty,
    name: std.ArrayList(u8) = .empty,

    fn sink(self: *JobLines) interp.engine.JobSink {
        return .{ .ctx = self, .reads = .upstream, .beginFn = begin, .endFn = end };
    }

    fn begin(ctx: *anyopaque, file: []const u8, job: []const u8, kind: interp.machine.JobKind, args: []const u8) anyerror!?*std.Io.Writer {
        const self: *JobLines = @ptrCast(@alignCast(ctx));
        self.header.clearRetainingCapacity();
        try self.header.print(self.arena, "job {s} {s} {t} ", .{ file, job, kind });
        if (args.len == 0) try self.header.append(self.arena, '-') else try self.header.print(self.arena, "{X}", .{args});
        self.name.clearRetainingCapacity();
        try self.name.appendSlice(self.arena, job);
        self.cmp.pending = self.header.items;
        self.cmp.pending_kind = kind;
        self.cmp.job_name = self.name.items;
        return &self.cmp.writer;
    }

    fn end(ctx: *anyopaque, outcome: run.Outcome) anyerror!void {
        const self: *JobLines = @ptrCast(@alignCast(ctx));
        const c = self.cmp;
        if (c.pending != null) {
            c.pending = null; // no line written: none in the file either
            return;
        }
        const got = try endText(self.arena, outcome);
        const next = c.lines.peek() orelse {
            c.closed = true;
            return error.WriteFailed;
        };
        if (std.mem.startsWith(u8, next, "run ")) {
            c.closed = true;
            return error.WriteFailed;
        }
        if (!std.mem.eql(u8, next, got)) {
            c.mismatch = try c.mismatchAt(c.lines.number + 1, next, got);
            return error.WriteFailed;
        }
        _ = c.lines.next();
        self.f.end_lines += 1;
    }
};

/// followJobs over the steps text, each run's lines also written to `sink`.
pub fn followJobsTextTo(arena: Allocator, loader: container.Loader, steps: []const u8, jobs: []const coverage_model.CoverageRun, setup: Setup, sink: ?TraceSink) !Followed {
    const text = if (setup.net_file_outside) steps else try withFileOutside(arena, steps);
    var lines: Lines = .{ .text = text };
    var f: Followed = .{};
    var stops: std.ArrayList([]const u8) = .empty;
    var per_run: std.ArrayList(Run) = .empty;
    const ecu: EcuForms = try .init(arena, setup.ecu_path);
    const shared = try arena.create(interp.machine.SharedMemory);
    shared.* = .init(arena);
    const fixed = try arena.create(interp.clock.Fixed);
    fixed.* = .{ .gpa = arena, .local = fixed_local };
    // What a live interface reads until its run's engine exists (Fresh.useProps).
    const no_props = try arena.create(interp.props.Props);
    no_props.* = try .init(arena, setup.ecu_path);
    for (jobs) |r| {
        if (!r.trace) continue;
        const want = try std.fmt.allocPrint(arena, "run {s}", .{r.run});
        var cmp: Comparer = .init(arena, &lines, r.run, "", &f.opcodes, ecu);
        cmp.job_lines = &f.job_lines;
        const run_line = lines.peek() orelse "(the end of the steps file)";
        if (!std.mem.eql(u8, run_line, want)) {
            f.mismatch = try cmp.mismatchAt(lines.number + 1, run_line, want);
            return finishAt(arena, &f, &stops, &per_run, null);
        }
        _ = lines.next();
        f.runs += 1;
        cmp.tee = if (sink) |k| try k.beginFn(k.ctx, r.run) else null;
        var lines_sink: JobLines = .{ .cmp = &cmp, .arena = arena, .f = &f };

        // RunOne: EdiabasFactory.Create (the interface; EcuPath the folder), the run's config,
        // the tracing. The interface is closed after the engine (Dispose), on every way out.
        const fresh = try freshInterface(arena, setup, fixed.clock(), no_props);
        defer fresh.close();
        var e: interp.engine.Engine = try .init(arena, .{
            .gpa = arena,
            .loader = loader,
            .ecu_path = setup.ecu_path,
            .files_io = setup.io orelse no_files.io,
            .files_dir = setup.files_dir orelse std.Io.Dir.cwd(),
            .interface = fresh.interface,
            .clock = fixed.clock(),
            .shared = shared,
            .sink = lines_sink.sink(),
        });
        defer e.deinit();
        fresh.useProps(e.props());
        for (r.config) |c| try e.props().set(c.name, c.value, false);
        try setTracing(arena, e.props(), r.run);

        var stopped: ?[]const u8 = null;
        const outcome: RunEnd = run_jobs: {
            for (r.jobs) |s| {
                const spec = try coverage_model.parseJobString(arena, s);
                _ = e.call(.of(spec, r.sgbd)) catch |err| switch (err) {
                    error.OutOfMemory => return error.OutOfMemory,
                    error.WriteFailed => break :run_jobs try writeFailed(&cmp),
                };
            }
            // Dispose: ENDE of the SGBD still open.
            e.close() catch |err| switch (err) {
                error.OutOfMemory => return error.OutOfMemory,
                error.WriteFailed => break :run_jobs try writeFailed(&cmp),
            };
            break :run_jobs .done;
        };
        f.steps += cmp.steps;
        switch (outcome) {
            .mismatch => {
                f.mismatch = cmp.mismatch;
                return finishAt(arena, &f, &stops, &per_run, sink);
            },
            .closed => {
                if (!try tracingChanged(arena, e.props(), r.run)) {
                    f.mismatch = try cmp.mismatchAt(lines.number + 1, lines.peek() orelse "(the end of the steps file)", try std.fmt.allocPrint(arena, "a line of job {s}", .{cmp.job_name}));
                    return finishAt(arena, &f, &stops, &per_run, sink);
                }
                stopped = "end of the trace";
                // Nothing after the trace closed is compared: the run's lines are all taken.
                while (lines.peek()) |l| {
                    if (std.mem.startsWith(u8, l, "run ")) break;
                    _ = lines.next();
                }
            },
            .done => if (lines.peek()) |l| {
                if (!std.mem.startsWith(u8, l, "run ")) {
                    f.mismatch = try cmp.mismatchAt(lines.number + 1, l, "(the run's end: no job of the list wrote it)");
                    return finishAt(arena, &f, &stops, &per_run, sink);
                }
            },
        }
        if (stopped) |at| try stops.append(arena, try std.fmt.allocPrint(arena, "{s}: {s}", .{ r.run, at }));
        f.runs_complete += 1;
        try per_run.append(arena, .{ .name = r.run, .steps = cmp.steps, .stopped_at = stopped });
        if (sink) |k| try k.endFn(k.ctx);
    }
    if (lines.peek()) |l| {
        var cmp: Comparer = .init(arena, &lines, "", "", &f.opcodes, ecu);
        f.mismatch = try cmp.mismatchAt(lines.number + 1, l, "(no run left in the job list)");
    }
    return finishAt(arena, &f, &stops, &per_run, null);
}

/// How followJobs' run ended: every job run and the engine closed, the steps file's run ended
/// inside a job, or a line differed.
const RunEnd = enum { done, closed, mismatch };

/// What a failed write in followJobs was: a line that differed, the steps file's run ended
/// inside a job (closed), or the tee or memory (as errors).
fn writeFailed(cmp: *const Comparer) !RunEnd {
    if (cmp.out_of_memory) return error.OutOfMemory;
    if (cmp.tee_failed) return error.TraceWriteFailed;
    if (cmp.mismatch != null) return .mismatch;
    if (cmp.closed) return .closed;
    return error.WriteFailed;
}

/// The result as it stands; `sink` (when a run is open at a mismatch) is told the run is over.
fn finishAt(arena: Allocator, f: *Followed, stops: *std.ArrayList([]const u8), per_run: *std.ArrayList(Run), sink: ?TraceSink) !Followed {
    if (sink) |k| try k.endFn(k.ctx);
    f.stopped_at = try stops.toOwnedSlice(arena);
    f.per_run = try per_run.toOwnedSlice(arena);
    return f.*;
}

/// The end line an outcome is: `end ok`, `end error NAME` (or its number), `end failed` (the
/// message is not compared: a .NET exception's text is not the steps file's). A step limit or a
/// cancel (never asked for here) is no end line at all.
fn endText(arena: Allocator, outcome: run.Outcome) ![]const u8 {
    return switch (outcome) {
        .done => "end ok",
        .raised => |code| if (interp.errors.name(code)) |n|
            std.fmt.allocPrint(arena, "end error {s}", .{n})
        else
            std.fmt.allocPrint(arena, "end error {d}", .{@intFromEnum(code)}),
        .failed => "end failed",
        .not_ported, .step_limit => "(step limit)",
        .cancelled => "(cancelled)",
    };
}

const JobLine = struct { file: []const u8, name: []const u8, kind: interp.machine.JobKind, args: []const u8 };

/// "FILE NAME KIND ARGS": ARGS upper-case hex, or "-" for none.
fn parseJob(arena: Allocator, text: []const u8) !JobLine {
    var it = std.mem.splitScalar(u8, text, ' ');
    const file = it.next() orelse return error.InvalidSteps;
    const name = it.next() orelse return error.InvalidSteps;
    const kind = std.meta.stringToEnum(interp.machine.JobKind, it.next() orelse return error.InvalidSteps) orelse return error.InvalidSteps;
    const hex = it.next() orelse return error.InvalidSteps;
    if (it.next() != null) return error.InvalidSteps;
    if (std.mem.eql(u8, hex, "-")) return .{ .file = file, .name = name, .kind = kind, .args = "" };
    if (hex.len == 0 or hex.len % 2 != 0) return error.InvalidSteps;
    const args = try arena.alloc(u8, hex.len / 2);
    _ = std.fmt.hexToBytes(args, hex) catch return error.InvalidSteps;
    return .{ .file = file, .name = name, .kind = kind, .args = args };
}

fn after(line: []const u8, prefix: []const u8) ?[]const u8 {
    return if (std.mem.startsWith(u8, line, prefix)) line[prefix.len..] else null;
}

/// The steps text line by line; `number` is the 1-based number of the line last taken.
const Lines = struct {
    text: []const u8,
    pos: usize = 0,
    number: u32 = 0,

    fn peek(self: *const Lines) ?[]const u8 {
        if (self.pos >= self.text.len) return null;
        const end = std.mem.indexOfScalarPos(u8, self.text, self.pos, '\n') orelse self.text.len;
        return self.text[self.pos..end];
    }

    fn next(self: *Lines) ?[]const u8 {
        const line = self.peek() orelse return null;
        self.pos += line.len + 1;
        self.number += 1;
        return line;
    }
};

/// The Ecu folder as a line shows it (TraceSteps.EcuForms): as text, and as a string register's
/// bytes ("$2F.B,…", GetStringText's form for a register that is not text ending in 0), each
/// without the folder's trailing `/` or `\`. An empty folder has no forms.
pub const EcuForms = struct {
    text: []const u8,
    bytes: []const u8,

    pub fn init(arena: Allocator, ecu_path: []const u8) !EcuForms {
        const bare = std.mem.trimEnd(u8, ecu_path, "/\\");
        if (bare.len == 0) return .{ .text = "", .bytes = "" };
        var out: std.Io.Writer.Allocating = .init(arena);
        for (bare, 0..) |b, i| try out.writer.print("{s}${X}.B", .{ if (i > 0) "," else "", b });
        return .{ .text = bare, .bytes = out.written() };
    }

    /// `line` with every bytes form, then every text form, replaced by <ECU> (TraceSteps.Stable's
    /// order), built in `buf`; `line` itself when it holds neither.
    pub fn stable(self: EcuForms, arena: Allocator, buf: *std.ArrayList(u8), line: []const u8) ![]const u8 {
        if (self.text.len == 0) return line;
        const has_bytes = std.mem.indexOf(u8, line, self.bytes) != null;
        if (!has_bytes and std.mem.indexOf(u8, line, self.text) == null) return line;
        var first: std.ArrayList(u8) = .empty;
        const once = if (has_bytes) try replaceInto(arena, &first, line, self.bytes) else line;
        buf.clearRetainingCapacity();
        try buf.ensureTotalCapacity(arena, once.len);
        var rest = once;
        while (std.mem.indexOf(u8, rest, self.text)) |i| {
            try buf.appendSlice(arena, rest[0..i]);
            try buf.appendSlice(arena, "<ECU>");
            rest = rest[i + self.text.len ..];
        }
        try buf.appendSlice(arena, rest);
        return buf.items;
    }

    fn replaceInto(arena: Allocator, out: *std.ArrayList(u8), line: []const u8, needle: []const u8) ![]const u8 {
        var rest = line;
        while (std.mem.indexOf(u8, rest, needle)) |i| {
            try out.appendSlice(arena, rest[0..i]);
            try out.appendSlice(arena, "<ECU>");
            rest = rest[i + needle.len ..];
        }
        try out.appendSlice(arena, rest);
        return out.items;
    }
};

/// The trace writer the run loop is given: unbuffered, so each line is compared with the steps
/// file's next one as soon as its newline is written, after the Ecu folder in it is made
/// `<ECU>`. A difference, or a line where the file has its job's end, is recorded and fails the
/// write (the run loop stops: error.WriteFailed); so is a line past the file's last line for a
/// job that has no end line (`closed`).
const Comparer = struct {
    writer: std.Io.Writer,
    arena: Allocator,
    lines: *Lines,
    run_name: []const u8,
    job_name: []const u8,
    opcodes: *std.StaticBitSet(256),
    ecu: EcuForms,
    /// The line being written.
    got: std.ArrayList(u8) = .empty,
    /// Room the line with <ECU> is built in.
    stable_buf: std.ArrayList(u8) = .empty,
    steps: u32 = 0,
    mismatch: ?Mismatch = null,
    closed: bool = false,
    out_of_memory: bool = false,
    /// Where each whole line is also written (TraceSink), and whether that write failed.
    tee: ?*std.Io.Writer = null,
    tee_failed: bool = false,
    /// followJobs: the job line of the job the engine began, held to the file's next line when
    /// the job writes its first line (TraceSteps writes a job's line at its first step), then
    /// null; still set at the job's end, the job wrote nothing and has no line.
    pending: ?[]const u8 = null,
    /// followJobs: where a matched job line is counted, by kind.
    job_lines: ?*[4]u32 = null,
    pending_kind: interp.machine.JobKind = .own,

    const vtable: std.Io.Writer.VTable = .{ .drain = drain };

    fn init(arena: Allocator, lines: *Lines, run_name: []const u8, job_name: []const u8, opcodes: *std.StaticBitSet(256), ecu: EcuForms) Comparer {
        return .{
            .writer = .{ .vtable = &vtable, .buffer = &.{} },
            .arena = arena,
            .lines = lines,
            .run_name = run_name,
            .job_name = job_name,
            .opcodes = opcodes,
            .ecu = ecu,
        };
    }

    fn drain(w: *std.Io.Writer, data: []const []const u8, splat: usize) std.Io.Writer.Error!usize {
        const c: *Comparer = @alignCast(@fieldParentPtr("writer", w));
        var n: usize = 0;
        for (data[0 .. data.len - 1]) |d| {
            try c.feed(d);
            n += d.len;
        }
        const last = data[data.len - 1];
        for (0..splat) |_| try c.feed(last);
        return n + last.len * splat;
    }

    fn feed(c: *Comparer, bytes: []const u8) std.Io.Writer.Error!void {
        var rest = bytes;
        while (std.mem.indexOfScalar(u8, rest, '\n')) |i| {
            try c.append(rest[0..i]);
            try c.line();
            c.got.clearRetainingCapacity();
            rest = rest[i + 1 ..];
        }
        try c.append(rest);
    }

    fn append(c: *Comparer, bytes: []const u8) std.Io.Writer.Error!void {
        c.got.appendSlice(c.arena, bytes) catch {
            c.out_of_memory = true;
            return error.WriteFailed;
        };
    }

    /// One whole line written: with the Ecu folder as <ECU>, the file's next line must be a step
    /// line equal to it.
    fn line(c: *Comparer) std.Io.Writer.Error!void {
        const got = c.ecu.stable(c.arena, &c.stable_buf, c.got.items) catch {
            c.out_of_memory = true;
            return error.WriteFailed;
        };
        if (c.tee) |t| {
            t.writeAll(got) catch {
                c.tee_failed = true;
                return error.WriteFailed;
            };
            t.writeByte('\n') catch {
                c.tee_failed = true;
                return error.WriteFailed;
            };
        }
        if (c.pending) |header| {
            const at_header = c.lines.peek() orelse {
                c.closed = true;
                return error.WriteFailed;
            };
            if (std.mem.startsWith(u8, at_header, "run ")) {
                c.closed = true;
                return error.WriteFailed;
            }
            if (!std.mem.eql(u8, at_header, header)) {
                c.mismatch = c.mismatchAt(c.lines.number + 1, at_header, header) catch {
                    c.out_of_memory = true;
                    return error.WriteFailed;
                };
                return error.WriteFailed;
            }
            _ = c.lines.next();
            c.pending = null;
            if (c.job_lines) |counts| counts[@intFromEnum(c.pending_kind)] += 1;
        }
        const expected = c.lines.peek() orelse {
            c.closed = true;
            return error.WriteFailed;
        };
        if (std.mem.startsWith(u8, expected, "run ")) {
            c.closed = true;
            return error.WriteFailed;
        }
        const is_step = !std.mem.startsWith(u8, expected, "end ") and !std.mem.startsWith(u8, expected, "job ");
        if (!is_step or !std.mem.eql(u8, expected, got)) {
            c.mismatch = c.mismatchAt(c.lines.number + 1, expected, got) catch {
                c.out_of_memory = true;
                return error.WriteFailed;
            };
            return error.WriteFailed;
        }
        _ = c.lines.next();
        if (got.len > 0 and got[0] == '>') {
            c.steps += 1;
            if (opcodeOf(got)) |code| c.opcodes.set(code);
        }
    }

    fn mismatchAt(c: *const Comparer, number: u32, expected: []const u8, got: []const u8) !Mismatch {
        return .{
            .run = c.run_name,
            .job = c.job_name,
            .line = number,
            .expected = try c.arena.dupe(u8, expected),
            .got = try c.arena.dupe(u8, got),
        };
    }
};

/// The opcode of a ">ADDRESS: mnemonic …" line.
fn opcodeOf(step_line: []const u8) ?u8 {
    const prefix = ">00000000: ".len;
    if (step_line.len <= prefix) return null;
    const rest = step_line[prefix..];
    const mnemonic = rest[0 .. std.mem.indexOfScalar(u8, rest, ' ') orelse rest.len];
    for (0..interp.operand.opcode_count) |c| {
        const op = run.opcode(@intCast(c)) orelse return null;
        if (std.mem.eql(u8, op.mnemonic, mnemonic)) return op.code;
    }
    return null;
}

/// Files by name, matched without case, for tests that build their SGBDs (here and in
/// src/testing/fixtures.zig).
pub const FilesLoader = struct {
    files: []const File,

    pub const File = struct { name: []const u8, data: []const u8 };

    pub fn loader(self: *FilesLoader) container.Loader {
        return .{ .ctx = self, .loadFn = load };
    }

    fn load(ctx: *anyopaque, arena: Allocator, name: []const u8) container.Error![]const u8 {
        _ = arena;
        const self: *FilesLoader = @ptrCast(@alignCast(ctx));
        for (self.files) |f| {
            if (std.ascii.eqlIgnoreCase(f.name, name)) return f.data;
        }
        return error.FileNotFound;
    }
};

const testing = std.testing;
const best_asm = @import("best_asm.zig");
const SgbdBuilder = @import("sgbd_builder.zig").SgbdBuilder;
const test_ecu = @import("ecu.zig");
const reg = best_asm.reg;

const test_setup: Setup = .{ .ecu_path = "/ecu" };

/// t.prg: job A sets B0 to 1; job B copies B0 to B1 (the integer registers survive from job to
/// job); job C is break with its bit unmasked.
fn twoJobs(a: std.mem.Allocator) []const u8 {
    var ja: best_asm.Asm = .init(a);
    _ = ja.op("move", .{ .reg_ab = reg.B0 }, .{ .imm8 = 1 }).op("eoj", .none, .none); // 0xA0, 6 bytes
    var jb: best_asm.Asm = .init(a);
    _ = jb.op("move", .{ .reg_ab = reg.B1 }, .{ .reg_ab = reg.B0 }).op("eoj", .none, .none); // 0xA6
    var jc: best_asm.Asm = .init(a);
    _ = jc.op("break", .none, .none).op("eoj", .none, .none); // 0xAC
    var b: SgbdBuilder = .init(a);
    return b.job("A", "", ja.bytes()).job("B", "", jb.bytes()).job("C", "", jc.bytes()).build();
}

const two_jobs_steps =
    \\run r1
    \\job t.prg A own -
    \\>000000A0: move B0: $0, #$1.B
    \\<000000A4: move B0: $1, #$1.B
    \\>000000A4: eoj
    \\<000000A6: eoj
    \\end ok
    \\job t.prg B own 4142
    \\>000000A6: move B1: $0, B0: $1
    \\<000000AA: move B1: $1, B0: $1
    \\>000000AA: eoj
    \\<000000AC: eoj
    \\end ok
    \\
;

fn followTwoJobs(a: std.mem.Allocator, steps: []const u8) !Followed {
    var files: FilesLoader = .{ .files = &.{.{ .name = "t.prg", .data = twoJobs(a) }} };
    return followText(a, files.loader(), steps, test_setup);
}

test "follow: two jobs that agree with the steps, the registers carried from one to the next" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const f = try followTwoJobs(arena.allocator(), two_jobs_steps);
    try testing.expectEqual(null, f.mismatch);
    try testing.expectEqual(1, f.runs);
    try testing.expectEqual(1, f.runs_complete);
    try testing.expectEqual(4, f.steps);
    try testing.expectEqual(0, f.stopped_at.len);
    try testing.expectEqual(2, f.opcodes.count()); // move, eoj
    try testing.expect(f.opcodes.isSet(0x00) and f.opcodes.isSet(0x1D));
}

test "follow: each run's steps and stop, and the lines the run loop wrote, run by run" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const Collect = struct {
        out: std.Io.Writer.Allocating,
        begun: std.ArrayList(u8) = .empty,
        ended: u32 = 0,
        fn begin(ctx: *anyopaque, run_name: []const u8) anyerror!?*std.Io.Writer {
            const self: *@This() = @ptrCast(@alignCast(ctx));
            try self.begun.appendSlice(self.out.allocator, run_name);
            try self.out.writer.print("== {s}\n", .{run_name});
            return &self.out.writer;
        }
        fn end(ctx: *anyopaque) anyerror!void {
            const self: *@This() = @ptrCast(@alignCast(ctx));
            self.ended += 1;
        }
    };
    var c: Collect = .{ .out = .init(a) };
    const sink: TraceSink = .{ .ctx = &c, .beginFn = Collect.begin, .endFn = Collect.end };
    var files: FilesLoader = .{ .files = &.{.{ .name = "t.prg", .data = twoJobs(a) }} };
    // r1 as two_jobs_steps; r2 stops at a job the file has no end line for.
    const steps = two_jobs_steps ++
        \\run r2
        \\job t.prg A own -
        \\>000000A0: move B0: $0, #$1.B
        \\
    ;
    const f = try followTextTo(a, files.loader(), steps, test_setup, sink);
    try testing.expectEqual(null, f.mismatch);
    try testing.expectEqual(2, f.per_run.len);
    try testing.expectEqualStrings("r1", f.per_run[0].name);
    try testing.expectEqual(4, f.per_run[0].steps);
    try testing.expectEqual(null, f.per_run[0].stopped_at);
    try testing.expectEqualStrings("r2", f.per_run[1].name);
    try testing.expectEqual(1, f.per_run[1].steps);
    try testing.expectEqualStrings("end of the trace", f.per_run[1].stopped_at.?);
    try testing.expectEqual(2, c.ended);
    try testing.expectEqualStrings("r1r2", c.begun.items);
    // The run loop's own lines, r2's fresh machine (B0 is 0) and the line past the file's end
    // included.
    try testing.expectEqualStrings(
        \\== r1
        \\>000000A0: move B0: $0, #$1.B
        \\<000000A4: move B0: $1, #$1.B
        \\>000000A4: eoj
        \\<000000A6: eoj
        \\>000000A6: move B1: $0, B0: $1
        \\<000000AA: move B1: $1, B0: $1
        \\>000000AA: eoj
        \\<000000AC: eoj
        \\== r2
        \\>000000A0: move B0: $0, #$1.B
        \\<000000A4: move B0: $1, #$1.B
        \\
    , c.out.written());
}

test "follow reports the first differing line, with both texts" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const altered = try std.mem.replaceOwned(u8, a, two_jobs_steps, "<000000AA: move B1: $1, B0: $1", "<000000AA: move B1: $2, B0: $1");
    const f = try followTwoJobs(a, altered);
    const mm = f.mismatch.?;
    try testing.expectEqualStrings("r1", mm.run);
    try testing.expectEqualStrings("B", mm.job);
    try testing.expectEqual(10, mm.line);
    try testing.expectEqualStrings("<000000AA: move B1: $2, B0: $1", mm.expected);
    try testing.expectEqualStrings("<000000AA: move B1: $1, B0: $1", mm.got);
    try testing.expectEqual(0, f.runs_complete);
    // A step the engine does not take: its end where the file has a step.
    const short = try std.mem.replaceOwned(u8, a, two_jobs_steps, "end ok\njob t.prg B", ">000000A6: nop\nend ok\njob t.prg B");
    const g = try followTwoJobs(a, short);
    try testing.expectEqual(7, g.mismatch.?.line);
    try testing.expectEqualStrings(">000000A6: nop", g.mismatch.?.expected);
    try testing.expectEqualStrings("end ok", g.mismatch.?.got);
    // A step the file does not have: the step where the file has its end.
    const long = try std.mem.replaceOwned(u8, a, two_jobs_steps, ">000000A4: eoj\n<000000A6: eoj\n", "");
    const h = try followTwoJobs(a, long);
    try testing.expectEqual(5, h.mismatch.?.line);
    try testing.expectEqualStrings("end ok", h.mismatch.?.expected);
    try testing.expectEqualStrings(">000000A4: eoj", h.mismatch.?.got);
}

test "follow checks a job's end line: ok against a raised error is a mismatch" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const steps =
        \\run r2
        \\job t.prg C own -
        \\>000000AC: break
        \\SetError: EDIABAS_BIP_0008
        \\end ok
        \\
    ;
    const f = try followTwoJobs(a, steps);
    try testing.expectEqual(5, f.mismatch.?.line);
    try testing.expectEqualStrings("end ok", f.mismatch.?.expected);
    try testing.expectEqualStrings("end error EDIABAS_BIP_0008", f.mismatch.?.got);
    // And the right end line agrees.
    const g = try followTwoJobs(a, try std.mem.replaceOwned(u8, a, steps, "end ok", "end error EDIABAS_BIP_0008"));
    try testing.expectEqual(null, g.mismatch);
    try testing.expectEqual(1, g.runs_complete);
    try testing.expectEqual(1, g.steps);
    // `end failed` does not match a raised error either.
    const h = try followTwoJobs(a, try std.mem.replaceOwned(u8, a, steps, "end ok", "end failed"));
    try testing.expectEqualStrings("end error EDIABAS_BIP_0008", h.mismatch.?.got);
}

test "follow: a job line whose file does not open, whose job the file lacks, or whose table list is corrupt is a mismatch at that line" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var jb: best_asm.Asm = .init(a);
    _ = jb.op("eoj", .none, .none);
    var b: SgbdBuilder = .init(a);
    const broken = b.job("A", "", jb.bytes()).table("T", &.{ &.{"K"}, &.{"a"} }).build();
    std.mem.writeInt(i32, broken[0x84..][0..4], @intCast(broken.len), .little); // the list past the end
    var files: FilesLoader = .{ .files = &.{ .{ .name = "t.prg", .data = twoJobs(a) }, .{ .name = "broken.prg", .data = broken } } };
    const cases = [_]struct { line: []const u8, got: []const u8 }{
        .{ .line = "job gone.prg A own -", .got = "gone.prg and gone.grp are not in the folder" },
        .{ .line = "job t.prg Z own -", .got = "no such job" },
        .{ .line = "job broken.prg A own -", .got = "the table list is corrupt" },
    };
    for (cases) |c| {
        const steps = try std.mem.concat(a, u8, &.{ "run r1\n", c.line, "\n>000000A0: eoj\n<000000A2: eoj\nend ok\n" });
        const f = try followText(a, files.loader(), steps, test_setup);
        const mm = f.mismatch orelse return error.TestExpectedMismatch;
        try testing.expectEqual(2, mm.line);
        try testing.expectEqualStrings(c.line, mm.expected);
        try testing.expectEqualStrings(c.got, mm.got);
        try testing.expectEqual(0, f.runs_complete);
    }
}

test "follow: a job with no end line is compared as far as its lines go and ends its run, which is complete" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const steps =
        \\run r3
        \\job t.prg A own -
        \\>000000A0: move B0: $0, #$1.B
        \\<000000A4: move B0: $1, #$1.B
        \\run r4
        \\job t.prg B own -
        \\>000000A6: move B1: $0, B0: $0
        \\<000000AA: move B1: $0, B0: $0
        \\>000000AA: eoj
        \\<000000AC: eoj
        \\end ok
        \\
    ;
    const f = try followTwoJobs(a, steps);
    try testing.expectEqual(null, f.mismatch);
    try testing.expectEqual(2, f.runs);
    // r3's trace ends inside A (as results11's ends at TEST_CFG_FLAGS, whose cfgis "IfhTrace"
    // closes the .NET trace): followed to the end of its trace. r4 runs on a machine of its own
    // (B0 is 0).
    try testing.expectEqual(2, f.runs_complete);
    try testing.expectEqual(3, f.steps);
    try testing.expectEqual(1, f.stopped_at.len);
    try testing.expectEqualStrings("r3: end of the trace", f.stopped_at[0]);
}

/// e.prg's job J: the Ecu folder read with cfgsg (a string register's bytes: no terminating
/// zero), then a name added (text), as fix_files' FILE_READ does.
fn ecuJob(a: std.mem.Allocator) []const u8 {
    var j: best_asm.Asm = .init(a);
    _ = j.op("cfgsg", .{ .reg_s = reg.S1 }, .{ .imm_str = "EcuPath\x00" }) // 0xA0, 13 bytes
        .op("scat", .{ .reg_s = reg.S1 }, .{ .imm_str = "/x\x00" }) // 0xAD, 8 bytes
        .op("eoj", .none, .none); // 0xB5
    var b: SgbdBuilder = .init(a);
    return b.job("J", "", j.bytes()).build();
}

const ecu_steps =
    \\run r9
    \\job e.prg J own -
    \\>000000A0: cfgsg S1: { }, #"EcuPath"
    \\<000000AD: cfgsg S1: {<ECU>}, #"EcuPath"
    \\>000000AD: scat S1: {<ECU>}, #"/x"
    \\<000000B5: scat S1: "<ECU>/x", #"/x"
    \\>000000B5: eoj
    \\<000000B7: eoj
    \\end ok
    \\
;

test "follow: the Ecu folder in a line the Zig engine writes is <ECU>, as text and as a string register's bytes" {
    // TraceSteps.EcuForms: "$2F.B,$6D.B,…" for the register cfgsg fills, the path itself once
    // scat has made it text; the bytes form first, then the text (TraceSteps.Stable).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var files: FilesLoader = .{ .files = &.{.{ .name = "e.prg", .data = ecuJob(a) }} };
    const Collect = struct {
        out: std.Io.Writer.Allocating,
        fn begin(ctx: *anyopaque, _: []const u8) anyerror!?*std.Io.Writer {
            const self: *@This() = @ptrCast(@alignCast(ctx));
            return &self.out.writer;
        }
        fn end(_: *anyopaque) anyerror!void {}
    };
    var c: Collect = .{ .out = .init(a) };
    const f = try followTextTo(a, files.loader(), ecu_steps, .{ .ecu_path = "/my/ecu" }, .{ .ctx = &c, .beginFn = Collect.begin, .endFn = Collect.end });
    try testing.expectEqual(null, f.mismatch);
    try testing.expectEqual(1, f.runs_complete);
    try testing.expectEqual(3, f.steps);
    // What the engine wrote, as compared: no path, in either form.
    try testing.expect(std.mem.indexOf(u8, c.out.written(), "/my/ecu") == null);
    try testing.expect(std.mem.indexOf(u8, c.out.written(), "$2F.B") == null);
    try testing.expectEqual(3, std.mem.count(u8, c.out.written(), "<ECU>"));
    // A trailing separator is not part of the folder's forms (TrimEnd('/', '\\')).
    const forms: EcuForms = try .init(a, "/my/ecu/");
    try testing.expectEqualStrings("/my/ecu", forms.text);
    try testing.expectEqualStrings("$2F.B,$6D.B,$79.B,$2F.B,$65.B,$63.B,$75.B", forms.bytes);
    var buf: std.ArrayList(u8) = .empty;
    try testing.expectEqualStrings("x {<ECU>} <ECU>/y <ECU>", try forms.stable(a, &buf, "x {$2F.B,$6D.B,$79.B,$2F.B,$65.B,$63.B,$75.B} /my/ecu/y /my/ecu"));
    try testing.expectEqualStrings("no folder", try forms.stable(a, &buf, "no folder"));
    // An empty folder has no forms: nothing is replaced.
    const none: EcuForms = try .init(a, "/");
    try testing.expectEqualStrings("/my/ecu", try none.stable(a, &buf, "/my/ecu"));
}

test "follow: a line with <ECU> in the steps file is compared with the engine's line after the same substitution" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var files: FilesLoader = .{ .files = &.{.{ .name = "e.prg", .data = ecuJob(a) }} };
    // Any folder gives the same lines: <ECU> is what it is replaced by.
    try testing.expectEqual(null, (try followText(a, files.loader(), ecu_steps, .{ .ecu_path = "/somewhere/else" })).mismatch);
    // A line with <ECU> that differs elsewhere is a mismatch, never skipped.
    const g = try followText(a, files.loader(), try std.mem.replaceOwned(u8, a, ecu_steps, "<000000B5: scat S1: \"<ECU>/x\"", "<000000B5: scat S1: \"<ECU>/y\""), .{ .ecu_path = "/my/ecu" });
    try testing.expectEqual(6, g.mismatch.?.line);
    try testing.expectEqualStrings("<000000B5: scat S1: \"<ECU>/y\", #\"/x\"", g.mismatch.?.expected);
    try testing.expectEqualStrings("<000000B5: scat S1: \"<ECU>/x\", #\"/x\"", g.mismatch.?.got);
    // The folder itself where the steps file has <ECU> is a mismatch too: the engine's line is
    // compared after the substitution.
    const h = try followText(a, files.loader(), try std.mem.replaceOwned(u8, a, ecu_steps, "scat S1: \"<ECU>/x\"", "scat S1: \"/my/ecu/x\""), .{ .ecu_path = "/my/ecu" });
    try testing.expectEqual(6, h.mismatch.?.line);
    try testing.expectEqualStrings("<000000B5: scat S1: \"<ECU>/x\", #\"/x\"", h.mismatch.?.got);
}

test "follow: host opcodes run on the JobHost and count among the opcodes run" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var j: best_asm.Asm = .init(a);
    _ = j.op("ergb", .{ .imm_str = "X\x00" }, .{ .imm8 = 1 }) // 0xA0
        .op("tabset", .{ .imm_str = "T\x00" }, .none) // 0xA7
        .op("eoj", .none, .none); // 0xAD
    var b: SgbdBuilder = .init(a);
    var files: FilesLoader = .{ .files = &.{.{ .name = "u.prg", .data = b.job("J", "", j.bytes()).table("T", &.{&.{"A"}}).build() }} };
    const steps =
        \\run r5
        \\job u.prg J own -
        \\>000000A0: ergb #"X", #$1.B
        \\<000000A7: ergb #"X", #$1.B
        \\>000000A7: tabset #"T"
        \\<000000AD: tabset #"T"
        \\>000000AD: eoj
        \\<000000AF: eoj
        \\end ok
        \\
    ;
    const f = try followText(a, files.loader(), steps, test_setup);
    try testing.expectEqual(null, f.mismatch);
    try testing.expectEqual(1, f.runs_complete);
    try testing.expectEqual(3, f.steps);
    try testing.expectEqual(0, f.stopped_at.len);
    try f.expectOpcodes(&.{ "ergb", "tabset", "eoj" });
    // A table the file lacks: tabset's SYS-0005 (unmasked) ends the job, and a steps file that
    // says ok does not agree.
    const g = try followText(a, files.loader(), try std.mem.replaceOwned(u8, a, steps, "#\"T\"", "#\"U\""), test_setup);
    try testing.expect(g.mismatch != null);
}

test "follow: an exit job runs ENDE of the file its line names, on that file's host" {
    // TraceSteps names the file an ENDE closes (the file the job before it opened), not the one
    // upstream's log names (the new file, when the SGBD changed).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b1: SgbdBuilder = .init(a);
    var b2: SgbdBuilder = .init(a);
    var e1: best_asm.Asm = .init(a);
    var e2: best_asm.Asm = .init(a);
    var j2: best_asm.Asm = .init(a);
    _ = e1.op("eoj", .none, .none); // t.prg's ENDE at 0xA0
    _ = j2.op("eoj", .none, .none); // u.prg's J at 0xA0
    _ = e2.op("nop", .none, .none).op("eoj", .none, .none); // u.prg's ENDE at 0xA2
    var files: FilesLoader = .{ .files = &.{
        .{ .name = "t.prg", .data = b1.job("ENDE", "", e1.bytes()).build() },
        .{ .name = "u.prg", .data = b2.job("J", "", j2.bytes()).job("ENDE", "", e2.bytes()).build() },
    } };
    const steps =
        \\run r6
        \\job u.prg J own -
        \\>000000A0: eoj
        \\<000000A2: eoj
        \\end ok
        \\job u.prg ENDE exit -
        \\>000000A2: nop
        \\<000000A4: nop
        \\>000000A4: eoj
        \\<000000A6: eoj
        \\end ok
        \\job t.prg ENDE exit -
        \\>000000A0: eoj
        \\<000000A2: eoj
        \\end ok
        \\
    ;
    const f = try followText(a, files.loader(), steps, test_setup);
    try testing.expectEqual(null, f.mismatch);
    try testing.expectEqual(1, f.runs_complete);
    try testing.expectEqual(4, f.steps);
}

test "follow: an own job's results request is the next of its run's requests with its name" {
    // etag jumps over a result the request lacks; a steps file does not carry the request.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var j: best_asm.Asm = .init(a);
    _ = j.op("etag", .{ .imm32 = 2 }, .{ .imm_str = "W\x00" }) // 0xA0, 10 bytes; to 0xAC
        .op("nop", .none, .none) // 0xAA
        .op("eoj", .none, .none); // 0xAC
    var b: SgbdBuilder = .init(a);
    var files: FilesLoader = .{ .files = &.{.{ .name = "r.prg", .data = b.job("J", "", j.bytes()).build() }} };
    const steps =
        \\run r10
        \\job r.prg J own -
        \\>000000A0: etag #$AC.L, #"W"
        \\<000000AA: etag #$AC.L, #"W"
        \\>000000AA: nop
        \\<000000AC: nop
        \\>000000AC: eoj
        \\<000000AE: eoj
        \\end ok
        \\job r.prg J own -
        \\>000000A0: etag #$AC.L, #"W"
        \\<000000AC: etag #$AC.L, #"W"
        \\>000000AC: eoj
        \\<000000AE: eoj
        \\end ok
        \\
    ;
    // The job list (as fixture-jobs.json's fix_host): J with no request, then J##OTHER, which
    // lacks W; NOT_RUN ran no instruction and has no job line.
    const list = [_]coverage_model.CoverageRun{.{ .run = "r10", .sgbd = "r", .jobs = &.{ "NOT_RUN", "J", "J##OTHER" }, .formats = &.{}, .config = &.{}, .note = null, .@"volatile" = &.{}, .trace = true }};
    const requests = try requestsOf(a, &list);
    const f = try followText(a, files.loader(), steps, .{ .ecu_path = "/ecu", .requests = requests });
    try testing.expectEqual(null, f.mismatch);
    try testing.expectEqual(5, f.steps);
    // Without the requests the second J does not jump.
    try testing.expect((try followText(a, files.loader(), steps, test_setup)).mismatch != null);
}

/// r.prg's J: etag over W, a nop, eoj; and its two traces, with W requested (no jump) and not.
const EtagJob = struct {
    const with_w =
        \\job r.prg J own -
        \\>000000A0: etag #$AC.L, #"W"
        \\<000000AA: etag #$AC.L, #"W"
        \\>000000AA: nop
        \\<000000AC: nop
        \\>000000AC: eoj
        \\<000000AE: eoj
        \\end ok
        \\
    ;
    const without_w =
        \\job r.prg J own -
        \\>000000A0: etag #$AC.L, #"W"
        \\<000000AC: etag #$AC.L, #"W"
        \\>000000AC: eoj
        \\<000000AE: eoj
        \\end ok
        \\
    ;

    fn files(a: Allocator) FilesLoader {
        var j: best_asm.Asm = .init(a);
        _ = j.op("etag", .{ .imm32 = 2 }, .{ .imm_str = "W\x00" })
            .op("nop", .none, .none)
            .op("eoj", .none, .none);
        var b: SgbdBuilder = .init(a);
        const list = a.alloc(FilesLoader.File, 1) catch @panic("OOM");
        list[0] = .{ .name = "r.prg", .data = b.job("J", "", j.bytes()).build() };
        return .{ .files = list };
    }

    fn requests(a: Allocator, jobs: []const []const u8) ![]const RunRequests {
        const list = [_]coverage_model.CoverageRun{.{ .run = "r10", .sgbd = "r", .jobs = jobs, .formats = &.{}, .config = &.{}, .note = null, .@"volatile" = &.{}, .trace = true }};
        return requestsOf(a, &list);
    }
};

test "follow: an own job line with no request left in its run's list runs with none, as Program.cs sets \"\"" {
    // The list's one J lacks W, so the first J line jumps; the second has no entry left and
    // must not keep the first one's request.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var files = EtagJob.files(a);
    const steps = "run r10\n" ++ EtagJob.without_w ++ EtagJob.with_w;
    const f = try followText(a, files.loader(), steps, .{ .ecu_path = "/ecu", .requests = try EtagJob.requests(a, &.{"J##OTHER"}) });
    try testing.expectEqual(null, f.mismatch);
    try testing.expectEqual(1, f.runs_complete);
}

test "follow: a results request no job line took, at a run's end, is an error, never passed over" {
    // A listed job that ran no instruction has no line, so the next same-name line would take
    // its entry: with "J##W" then "J##OTHER" and one J line, that line takes J##W and J##OTHER is
    // left. Matching by name cannot tell which J ran; a request left over says it guessed wrong.
    // A request of "" left over (a job that ran nothing and asked for nothing) is no error.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var files = EtagJob.files(a);
    const steps = "run r10\n" ++ EtagJob.with_w;
    try testing.expectError(error.InvalidRequests, followText(a, files.loader(), steps, .{ .ecu_path = "/ecu", .requests = try EtagJob.requests(a, &.{ "J##W", "J##OTHER" }) }));
    const f = try followText(a, files.loader(), steps, .{ .ecu_path = "/ecu", .requests = try EtagJob.requests(a, &.{ "J##W", "J" }) });
    try testing.expectEqual(null, f.mismatch);
}

test "init and exit jobs read the standard arguments the follower gives them" {
    // A job line's ARGS is what GetActiveArgBinary returns while that job runs
    // (reference/harness/coverage/TraceSteps.cs): the own job's arguments for an own job, the standard ones
    // (ArgBinaryStd, EdiabasNet.cs:2718, chosen by _jobStd, which ExecuteInitJob, ExecuteExitJob
    // and ExecuteIdentJob set, :5466 to :5593) for the others. The machine takes them as given.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var init_job: best_asm.Asm = .init(a);
    _ = init_job.op("pary", .{ .reg_s = reg.S0 }, .none) // 0xA0
        .op("parn", .{ .reg_l = reg.L0 }, .none) // 0xA3
        .op("eoj", .none, .none); // 0xA6
    var own_job: best_asm.Asm = .init(a);
    _ = own_job.op("pars", .{ .reg_s = reg.S1 }, .{ .imm8 = 1 }) // 0xA8
        .op("parn", .{ .reg_l = reg.L1 }, .none) // 0xAC
        .op("eoj", .none, .none); // 0xAF
    var exit_job: best_asm.Asm = .init(a);
    _ = exit_job.op("pary", .{ .reg_s = reg.S0 }, .none) // 0xB1
        .op("eoj", .none, .none); // 0xB4
    var b: SgbdBuilder = .init(a);
    var files: FilesLoader = .{ .files = &.{.{
        .name = "t.prg",
        .data = b.job("INITIALISIERUNG", "", init_job.bytes()).job("J", "", own_job.bytes()).job("ENDE", "", exit_job.bytes()).build(),
    }} };
    // The standard arguments "STD;1" for INITIALISIERUNG, the job's own "a" for J, none for ENDE.
    const steps =
        \\run r8
        \\job t.prg INITIALISIERUNG init 5354443B31
        \\>000000A0: pary S0: { }
        \\<000000A3: pary S0: {$53.B,$54.B,$44.B,$3B.B,$31.B}
        \\>000000A3: parn L0: $0
        \\<000000A6: parn L0: $2
        \\>000000A6: eoj
        \\<000000A8: eoj
        \\end ok
        \\job t.prg J own 61
        \\>000000A8: pars S1: { }, #$1.B
        \\<000000AC: pars S1: "a", #$1.B
        \\>000000AC: parn L1: $0
        \\<000000AF: parn L1: $1
        \\>000000AF: eoj
        \\<000000B1: eoj
        \\end ok
        \\job t.prg ENDE exit -
        \\>000000B1: pary S0: { }
        \\<000000B4: pary S0: { }
        \\>000000B4: eoj
        \\<000000B6: eoj
        \\end ok
        \\
    ;
    const f = try followText(a, files.loader(), steps, test_setup);
    try testing.expectEqual(null, f.mismatch);
    try testing.expectEqual(1, f.runs_complete);
    try testing.expectEqual(8, f.steps);
    // The init job given the own job's arguments instead reads those.
    const g = try followText(a, files.loader(), try std.mem.replaceOwned(u8, a, steps, "init 5354443B31", "init 61"), test_setup);
    try testing.expectEqual(4, g.mismatch.?.line);
    try testing.expectEqualStrings("<000000A3: pary S0: {$61.B}", g.mismatch.?.got);
}

/// The 118 opcodes corpus a runs under comparison: 92 core (plan 2's 75 and the 17 its runs
/// reach once the table opcodes run) and 26 host. In run.zig's table order. The corpus a test
/// pins it exactly; the fixtures' test of all 168 (fixtures.zig) joins it with the tail's and
/// the fixtures'.
const corpus_a_core = [_][]const u8{
    "move",   "clear",    "comp",   "subb",    "adds",   "mult",   "divs",    "and",
    "or",     "xor",      "not",    "jump",    "jc",     "jae",    "jz",      "jnz",
    "jv",     "jnv",      "jmi",    "jpl",     "clrc",   "setc",   "asr",     "lsl",
    "lsr",    "asl",      "eoj",    "push",    "pop",    "scat",   "scut",    "spaste",
    "serase", "a2flt",    "fadd",   "fsub",    "fmul",   "fdiv",   "gettmr",  "settmr",
    "sett",   "clrt",     "jt",     "jnt",     "addc",   "subc",   "break",   "clrv",
    "eerr",   "popf",     "pushf",  "atsp",    "swap",   "setspc", "srevrs",  "stoken",
    "parb",   "parw",     "parl",   "pars",    "jg",     "jge",    "jl",      "jle",
    "ja",     "jbe",      "a2fix",  "fix2flt", "parr",   "test",   "fix2hex", "fix2dez",
    "strcat", "pary",     "parn",   "flt2a",   "setflt", "a2y",    "hex2y",   "strcmp",
    "y2bcd",  "y2hex",    "shmset", "shmget",  "flt2y4", "flt2y8", "y42flt",  "y82flt",
    "fcomp",  "ufix2dez", "generr", "ssize",
};
const corpus_a_host = [_][]const u8{
    "ergb",    "ergw",    "ergd",    "ergi",   "ergr",    "ergs",     "ergy",     "enewset",
    "fopen",   "tabset",  "tabseek", "tabget", "ergc",    "ergl",     "tabline",  "cfgig",
    "cfgsg",   "cfgis",   "iupdate", "irange", "iincpos", "tabseeku", "tabsetex", "waitex",
    "tabcols", "tabrows",
};
/// corpus_a_core, then corpus_a_host: 118.
pub const corpus_a_opcodes = corpus_a_core ++ corpus_a_host;

/// The opcodes the tail runs under comparison that corpus a's trace does not: ergsysi
/// (TEST_ERGSYI_FLAGS) and TEST_IFACE_FLAGS' interface opcodes, on offline and on capture.
pub const tail_only_opcodes = [_][]const u8{ "xconnect", "xsetpar", "xsend", "xkeyb", "xstate", "xtype", "xvers", "xbatt", "xignit", "ergsysi" };

/// Upstream's test SGBDs, opened for a follow: the folder, its loader and the Setup (offline or
/// capture) with its real path as EcuPath and the folder for the user files.
const TestEcu = struct {
    dir: std.Io.Dir,
    loader: container.DirLoader,
    path: []const u8,

    fn open(a: Allocator) !TestEcu {
        const io = testing.io;
        const dir = try test_ecu.openTestEcu(io);
        errdefer dir.close(io);
        return .{ .dir = dir, .loader = .{ .io = io, .dir = dir }, .path = try dir.realPathFileAlloc(io, ".", a) };
    }

    fn close(self: *TestEcu) void {
        self.dir.close(testing.io);
    }

    fn setup(self: *const TestEcu, interface: Interface) Setup {
        return .{ .ecu_path = self.path, .interface = interface, .files_dir = self.dir, .io = testing.io };
    }
};

fn expectNoMismatch(f: Followed) !void {
    if (f.mismatch) |mm| {
        std.debug.print("{s} {s} line {d}\nexpected: {s}\ngot:      {s}\n", .{ mm.run, mm.job, mm.line, mm.expected, mm.got });
        return error.TestUnexpectedResult;
    }
}

/// Corpus a (policy/cases/golden/trace-offline.txt.gz) followed on upstream's test SGBDs.
pub fn followCorpusA(a: Allocator) !Followed {
    var ecu: TestEcu = try .open(a);
    defer ecu.close();
    const f = try follow(a, .dir(&ecu.loader), @embedFile("trace_offline_gz"), ecu.setup(.offline));
    try expectNoMismatch(f);
    return f;
}

test "corpus a: 125 runs followed to their end, 58,920 steps, no mismatch" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const f = try followCorpusA(arena.allocator());
    // Every `>` line of policy/cases/golden/trace-offline.txt.gz, every end line held. results11's trace
    // ends inside TEST_CFG_FLAGS, whose cfgis "IfhTrace" closes the .NET trace (EdiabasNet.cs
    // :3705): that run is followed to the end of its trace.
    try testing.expectEqual(125, f.runs);
    try testing.expectEqual(125, f.runs_complete);
    try testing.expectEqual(58920, f.steps);
    try testing.expectEqual(1, f.stopped_at.len);
    try testing.expectEqualStrings("results11: end of the trace", f.stopped_at[0]);
}

test "corpus a runs 118 opcodes under comparison" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const f = try followCorpusA(arena.allocator());
    try testing.expectEqual(118, corpus_a_opcodes.len);
    try f.expectOpcodes(&corpus_a_opcodes);
    var host: usize = 0;
    for (corpus_a_opcodes) |n| {
        for (0..interp.operand.opcode_count) |c| {
            const op = run.opcode(@intCast(c)).?;
            if (std.mem.eql(u8, op.mnemonic, n) and op.kind == .host) host += 1;
        }
    }
    try testing.expectEqual(26, host);
}

/// Corpus a followed with the engine deciding which jobs run: the job list it was traced
/// from (reference/harness/coverage/jobs.json) on upstream's test SGBDs.
pub fn followCorpusAJobs(a: Allocator) !Followed {
    var ecu: TestEcu = try .open(a);
    defer ecu.close();
    const jobs = try coverage_model.readJobList(a, @embedFile("coverage_jobs"));
    const f = try followJobs(a, .dir(&ecu.loader), @embedFile("trace_offline_gz"), jobs, ecu.setup(.offline));
    try expectNoMismatch(f);
    return f;
}

test "followJobs, corpus a: 424 job lines (128 init, 176 own, 119 exit, 1 ident), 58,920 steps, every end line, no mismatch" {
    // Each run of reference/harness/coverage/jobs.json run by Engine.call as Program.cs runs it, every job
    // line the engine's jobs wrote held to the steps file's, in its order, with every step and
    // every end line: 307 `end ok` and 116 `end error`, 423 (results11's TEST_CFG_FLAGS has
    // none: its cfgis "IfhTrace" closes the .NET trace inside it, and the run's 21 jobs after it
    // are not run here).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const f = try followCorpusAJobs(arena.allocator());
    try testing.expectEqual(125, f.runs);
    try testing.expectEqual(125, f.runs_complete);
    try testing.expectEqual(58920, f.steps);
    const by_kind = f.job_lines;
    try testing.expectEqual(424, by_kind[0] + by_kind[1] + by_kind[2] + by_kind[3]);
    try testing.expectEqual(176, by_kind[@intFromEnum(interp.machine.JobKind.own)]);
    try testing.expectEqual(128, by_kind[@intFromEnum(interp.machine.JobKind.init)]);
    try testing.expectEqual(119, by_kind[@intFromEnum(interp.machine.JobKind.exit)]);
    try testing.expectEqual(1, by_kind[@intFromEnum(interp.machine.JobKind.ident)]);
    try testing.expectEqual(423, f.end_lines);
    try testing.expectEqual(1, f.stopped_at.len);
    try testing.expectEqualStrings("results11: end of the trace", f.stopped_at[0]);
    try f.expectOpcodes(&corpus_a_opcodes);
}

/// The tail (reference/harness/coverage/tail-jobs.json) followed on `interface`: its steps file and its opcodes.
/// On replay, each run replays an empty recording, as the .NET trace was written.
pub fn followTail(a: Allocator, interface: Interface) !Followed {
    var ecu: TestEcu = try .open(a);
    defer ecu.close();
    var empty: EmptyReplay = try .init(a);
    defer empty.deinit();
    const f = try follow(a, .dir(&ecu.loader), tailSteps(interface), empty.setup(ecu.setup(interface)));
    try expectNoMismatch(f);
    return f;
}

/// The tail followed with the engine deciding which jobs run (reference/harness/coverage/tail-jobs.json).
pub fn followTailJobs(a: Allocator, interface: Interface) !Followed {
    var ecu: TestEcu = try .open(a);
    defer ecu.close();
    var empty: EmptyReplay = try .init(a);
    defer empty.deinit();
    const jobs = try coverage_model.readJobList(a, @embedFile("tail_jobs"));
    const f = try followJobs(a, .dir(&ecu.loader), tailSteps(interface), jobs, empty.setup(ecu.setup(interface)));
    try expectNoMismatch(f);
    return f;
}

/// The tail's steps file on `interface`, as the .NET engine traced it.
fn tailSteps(interface: Interface) []const u8 {
    return switch (interface) {
        .offline => @embedFile("trace_tail_offline_gz"),
        .capture => @embedFile("trace_tail_capture_gz"),
        .replay => @embedFile("trace_tail_replay_gz"),
    };
}

/// For tests: the empty recording (testing/replay.zig's, the dev runner's) in a temp folder of
/// its own, the one `coverage run --interface replay` replays when none is named.
pub const EmptyReplay = struct {
    tmp: testing.TmpDir,
    path: []const u8,

    pub fn init(a: Allocator) !EmptyReplay {
        var tmp = testing.tmpDir(.{});
        errdefer tmp.cleanup();
        const folder = try tmp.dir.realPathFileAlloc(testing.io, ".", a);
        const rec = try replay_mod.EmptyRecording.make(testing.io, a, folder);
        return .{ .tmp = tmp, .path = rec.path };
    }

    pub fn deinit(self: *EmptyReplay) void {
        self.tmp.cleanup();
    }

    /// `setup` replaying this recording when its interface is replay.
    pub fn setup(self: *const EmptyReplay, s: Setup) Setup {
        var with = s;
        if (s.interface == .replay) with.recording = self.path;
        return with;
    }
};

test "the tail on offline and on capture: every run to its end, the steps task 1 pinned, no mismatch" {
    // policy/cases/golden/trace-tail-*.txt.gz: results11_tail (results11's 21 jobs after TEST_CFG_FLAGS)
    // and group_twice, 2 runs each; 10,991 `>` lines on offline, 20,390 on capture (where
    // TEST_IFACE_FLAGS runs on past the connect), as reference/harness/coverage.Tests pins them.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const off = try followTail(a, .offline);
    try testing.expectEqual(2, off.runs);
    try testing.expectEqual(2, off.runs_complete);
    try testing.expectEqual(0, off.stopped_at.len);
    try testing.expectEqual(10991, off.steps);
    const cap = try followTail(a, .capture);
    try testing.expectEqual(2, cap.runs);
    try testing.expectEqual(2, cap.runs_complete);
    try testing.expectEqual(0, cap.stopped_at.len);
    try testing.expectEqual(20390, cap.steps);
    // What they run beyond corpus a.
    var both = off.opcodes;
    both.setUnion(cap.opcodes);
    for (tail_only_opcodes) |n| {
        for (0..interp.operand.opcode_count) |c| {
            if (std.mem.eql(u8, run.opcode(@intCast(c)).?.mnemonic, n)) try testing.expect(both.isSet(c));
        }
    }
}

test "followJobs: a run whose steps end early with no tracing change is a mismatch, never a closed trace" {
    // The early end is accepted only where the .NET trace closed (TracePath, IfhTrace or
    // IfhTraceName changed, as results11's TEST_CFG_FLAGS does). Corpus a's first run, its
    // steps file cut after its fifth line: the engine writes on, and the follower names the
    // line it wanted.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var ecu: TestEcu = try .open(a);
    defer ecu.close();
    const all = try coverage_model.readJobList(a, @embedFile("coverage_jobs"));
    const text = try gunzip(a, @embedFile("trace_offline_gz"));
    var cut: usize = 0;
    for (0..5) |_| cut += (std.mem.indexOfScalar(u8, text[cut..], '\n') orelse return error.TestUnexpectedResult) + 1;
    const f = try followJobsTextTo(a, .dir(&ecu.loader), text[0..cut], all[0..1], ecu.setup(.offline), null);
    const mm = f.mismatch orelse return error.TestUnexpectedResult;
    try testing.expectEqualStrings(all[0].run, mm.run);
    try testing.expectEqualStrings("(the end of the steps file)", mm.expected);
    try testing.expectEqual(0, f.runs_complete);
    try testing.expectEqual(0, f.stopped_at.len);
}
