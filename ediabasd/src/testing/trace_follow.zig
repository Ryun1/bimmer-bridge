//! Follows a steps file (dev/coverage/TraceSteps.cs; dev/golden/trace-*.txt.gz): runs each job
//! it names, in its order, on the Zig run loop, and holds every trace line the loop writes to
//! the file's next line, and the job's outcome to its `end` line.

const std = @import("std");
const interp = struct {
    const container = @import("../interp/container.zig");
    const errors = @import("../interp/errors.zig");
    const machine = @import("../interp/machine.zig");
    const operand = @import("../interp/operand.zig");
    const run = @import("../interp/run.zig");
};
const run = interp.run;
const container = interp.container;

const Allocator = std.mem.Allocator;
const Machine = interp.machine.Machine;
const OpError = interp.machine.OpError;

/// The 16 opcodes that change nothing in the machine: executed as nothing. Anything else is
/// NotPorted. They store results (the nine erg*, enewset, ergsysi), report progress (iupdate,
/// irange, iincpos) or wait (wait, waitex): plan 3 runs them. Their operands are still read by
/// the ">" and "<" lines, and so compared.
pub const quiet_host: run.Host = .{ .ctx = @ptrCast(@constCast(&quiet_mnemonics)), .execFn = quietExec };

const quiet_mnemonics = [_][]const u8{ "ergb", "ergw", "ergd", "ergi", "ergr", "ergs", "ergy", "ergc", "ergl", "enewset", "ergsysi", "iupdate", "irange", "iincpos", "wait", "waitex" };

fn quietExec(ctx: *anyopaque, m: *Machine, op: *const run.Opcode, ins: *const interp.operand.Instruction) OpError!void {
    _ = ctx;
    _ = m;
    _ = ins;
    for (quiet_mnemonics) |q| {
        if (std.mem.eql(u8, q, op.mnemonic)) return;
    }
    return error.NotPorted;
}

/// The first line that differs: the steps file's line (1-based), its text and what the Zig run
/// loop wrote there (a trace line, or the job's outcome as an end line).
pub const Mismatch = struct { run: []const u8, job: []const u8, line: u32, expected: []const u8, got: []const u8 };

/// One run as followed: its ">" lines compared, and where it stopped when it was not followed to
/// its end (as in Followed.stopped_at, without the run's name).
pub const Run = struct { name: []const u8, steps: u32, stopped_at: ?[]const u8 };

/// Where the lines the Zig run loop writes go, run by run, besides the comparison (the dev
/// runner's `follow --trace`): `beginFn` at each run, which gives the writer for that run's lines
/// (null: none), `endFn` once the run is over. Each line is written whole, with its newline,
/// before it is compared, so a run's last line is the one that differed, if one did.
pub const TraceSink = struct {
    ctx: *anyopaque,
    beginFn: *const fn (ctx: *anyopaque, run: []const u8) anyerror!?*std.Io.Writer,
    endFn: *const fn (ctx: *anyopaque) anyerror!void,
};

pub const Followed = struct {
    runs: u32 = 0,
    /// Runs every job of which was followed to its end line.
    runs_complete: u32 = 0,
    /// The ">" lines compared, but for the step a run stops at.
    steps: u32 = 0,
    /// Ported (.core) opcodes that ran under comparison.
    opcodes: std.StaticBitSet(256) = .initEmpty(),
    /// "results10: tabset", one per run not followed to its end: the opcode it stopped at, or
    /// "end of the trace" for a run whose trace stops inside a job.
    stopped_at: []const []const u8 = &.{},
    /// Every run followed, in the file's order; a run that ends in a mismatch is not in it.
    per_run: []const Run = &.{},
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

/// Follows a steps file: one Machine and one SharedMemory per run, each job begun as its `job`
/// line says and run with quiet_host, every trace line the run loop writes compared with the
/// file's next line as it is written, the job's outcome with its `end` line. A run stops at its
/// first not_ported outcome and is not complete. A job with no `end` line (the reference trace
/// was closed inside it) is compared as far as its lines go and ends the run.
pub fn follow(arena: Allocator, loader: container.Loader, steps_gz: []const u8) !Followed {
    return followText(arena, loader, try gunzip(arena, steps_gz));
}

/// follow, each run's lines also written to `sink`.
pub fn followTo(arena: Allocator, loader: container.Loader, steps_gz: []const u8, sink: ?TraceSink) !Followed {
    return followTextTo(arena, loader, try gunzip(arena, steps_gz), sink);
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
pub fn followText(arena: Allocator, loader: container.Loader, text: []const u8) !Followed {
    return followTextTo(arena, loader, text, null);
}

/// followText, each run's lines also written to `sink`.
pub fn followTextTo(arena: Allocator, loader: container.Loader, text: []const u8, sink: ?TraceSink) !Followed {
    var lines: Lines = .{ .text = text };
    var f: Followed = .{};
    var stops: std.ArrayList([]const u8) = .empty;
    var per_run: std.ArrayList(Run) = .empty;
    var programs: std.StringHashMapUnmanaged(container.Program) = .empty;
    while (lines.next()) |run_line| {
        const run_name = after(run_line, "run ") orelse return error.InvalidSteps;
        f.runs += 1;
        const steps_before = f.steps;
        const tee: ?*std.Io.Writer = if (sink) |k| try k.beginFn(k.ctx, run_name) else null;
        // A fresh engine per run: the integer and float registers carry from job to job only
        // within it.
        const shared = try arena.create(interp.machine.SharedMemory);
        shared.* = .init(arena);
        var m: Machine = try .init(arena, shared);
        var stopped: ?[]const u8 = null;
        // The SGBD the run's last job ran in: an exit job runs that file's ENDE (see below).
        var open_file: ?[]const u8 = null;
        while (lines.peek()) |l| {
            if (std.mem.startsWith(u8, l, "run ")) break;
            _ = lines.next();
            if (stopped != null) continue; // nothing after a stop is compared
            const job_line = after(l, "job ") orelse return error.InvalidSteps;
            const j = try parseJob(arena, job_line);
            var cmp: Comparer = .init(arena, &lines, run_name, j.name, &f.opcodes);
            cmp.tee = tee;

            // Quirk of upstream's log, not of its engine: the exit job an SGBD change runs is
            // ENDE of the file being closed, but it is logged under the new file's name
            // (CloseSgbdFs runs inside ExecuteJobPrivate after SgbdFileName has changed,
            // EdiabasNet.cs:3003 and :5634; corpus a's results17_5 to _7 log cmd_test2's ENDE as
            // cmd_test1.prg's). So an exit job runs from the SGBD the run's last job ran in.
            const file = if (j.kind == .exit) open_file orelse j.file else j.file;
            open_file = file;
            const program = programs.get(file) orelse load: {
                var diag: container.Diagnostic = .{};
                const p = container.open(arena, loader, file, &diag) catch |e| switch (e) {
                    error.OutOfMemory => return error.OutOfMemory,
                    error.FileNotFound, error.NotSgbd, error.Ambiguous => {
                        f.mismatch = try cmp.mismatchAt(lines.number, l, diag.message);
                        return finishAt(arena, &f, &stops, &per_run, sink);
                    },
                };
                try programs.put(arena, file, p);
                break :load p;
            };
            const job = program.job(j.name) orelse {
                f.mismatch = try cmp.mismatchAt(lines.number, l, "no such job");
                return finishAt(arena, &f, &stops, &per_run, sink);
            };

            const outcome: run.Outcome = begun: {
                // The job's arguments reach the machine here, as GetActiveArgBinary's bytes.
                m.beginJob(&program.units[job.unit], job, j.kind, j.args) catch |e| switch (e) {
                    error.OutOfMemory => return error.OutOfMemory,
                    error.Raised => break :begun .{ .raised = m.raised },
                    error.Failed, error.NotPorted, error.WriteFailed => break :begun .{ .failed = m.failure },
                };
                break :begun run.runJob(&m, .{ .host = quiet_host, .trace = &cmp.writer }) catch |e| switch (e) {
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
            };
            f.steps += cmp.steps;
            switch (outcome) {
                .not_ported => |np| {
                    f.steps -= 1; // its ">" line was compared; the step is not
                    stopped = if (run.opcode(np.opcode)) |op| op.mnemonic else "?";
                    continue;
                },
                .done, .raised, .failed, .step_limit => {},
            }

            const got = try endText(arena, outcome);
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
        if (stopped) |s| {
            try stops.append(arena, try std.fmt.allocPrint(arena, "{s}: {s}", .{ run_name, s }));
        } else {
            f.runs_complete += 1;
        }
        try per_run.append(arena, .{ .name = run_name, .steps = f.steps - steps_before, .stopped_at = stopped });
        if (sink) |k| try k.endFn(k.ctx);
    }
    return finishAt(arena, &f, &stops, &per_run, null);
}

/// The result as it stands; `sink` (when a run is open at a mismatch) is told the run is over.
fn finishAt(arena: Allocator, f: *Followed, stops: *std.ArrayList([]const u8), per_run: *std.ArrayList(Run), sink: ?TraceSink) !Followed {
    if (sink) |k| try k.endFn(k.ctx);
    f.stopped_at = try stops.toOwnedSlice(arena);
    f.per_run = try per_run.toOwnedSlice(arena);
    return f.*;
}

/// The end line an outcome is: `end ok`, `end error NAME` (or its number), `end failed` (the
/// message is not compared). step_limit (never asked for here) is no end line at all.
fn endText(arena: Allocator, outcome: run.Outcome) ![]const u8 {
    return switch (outcome) {
        .done => "end ok",
        .raised => |code| if (interp.errors.name(code)) |n|
            std.fmt.allocPrint(arena, "end error {s}", .{n})
        else
            std.fmt.allocPrint(arena, "end error {d}", .{@intFromEnum(code)}),
        .failed => "end failed",
        .not_ported, .step_limit => "(step limit)",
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

/// The trace writer the run loop is given: unbuffered, so each line is compared with the steps
/// file's next one as soon as its newline is written. A difference, or a line where the file has
/// its job's end, is recorded and fails the write (the run loop stops: error.WriteFailed); so is
/// a line past the file's last line for a job that has no end line (`closed`).
const Comparer = struct {
    writer: std.Io.Writer,
    arena: Allocator,
    lines: *Lines,
    run_name: []const u8,
    job_name: []const u8,
    opcodes: *std.StaticBitSet(256),
    /// The line being written.
    got: std.ArrayList(u8) = .empty,
    steps: u32 = 0,
    mismatch: ?Mismatch = null,
    closed: bool = false,
    out_of_memory: bool = false,
    /// Where each whole line is also written (TraceSink), and whether that write failed.
    tee: ?*std.Io.Writer = null,
    tee_failed: bool = false,

    const vtable: std.Io.Writer.VTable = .{ .drain = drain };

    fn init(arena: Allocator, lines: *Lines, run_name: []const u8, job_name: []const u8, opcodes: *std.StaticBitSet(256)) Comparer {
        return .{
            .writer = .{ .vtable = &vtable, .buffer = &.{} },
            .arena = arena,
            .lines = lines,
            .run_name = run_name,
            .job_name = job_name,
            .opcodes = opcodes,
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

    /// One whole line written: the file's next line must be a step line equal to it. A step line
    /// holding <ECU> (the Ecu folder, after cfgsg) never matches: this engine does not write it.
    fn line(c: *Comparer) std.Io.Writer.Error!void {
        const got = c.got.items;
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
        const expected = c.lines.peek() orelse {
            c.closed = true;
            return error.WriteFailed;
        };
        if (std.mem.startsWith(u8, expected, "run ")) {
            c.closed = true;
            return error.WriteFailed;
        }
        const is_step = !std.mem.startsWith(u8, expected, "end ") and !std.mem.startsWith(u8, expected, "job ");
        if (!is_step or std.mem.indexOf(u8, expected, "<ECU>") != null or !std.mem.eql(u8, expected, got)) {
            c.mismatch = c.mismatchAt(c.lines.number + 1, expected, got) catch {
                c.out_of_memory = true;
                return error.WriteFailed;
            };
            return error.WriteFailed;
        }
        _ = c.lines.next();
        if (got.len > 0 and got[0] == '>') {
            c.steps += 1;
            if (coreOpcode(got)) |code| c.opcodes.set(code);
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

/// The opcode of a ">ADDRESS: mnemonic …" line, when it is a .core one.
fn coreOpcode(step_line: []const u8) ?u8 {
    const prefix = ">00000000: ".len;
    if (step_line.len <= prefix) return null;
    const rest = step_line[prefix..];
    const mnemonic = rest[0 .. std.mem.indexOfScalar(u8, rest, ' ') orelse rest.len];
    for (0..interp.operand.opcode_count) |c| {
        const op = run.opcode(@intCast(c)) orelse return null;
        if (std.mem.eql(u8, op.mnemonic, mnemonic)) return if (op.kind == .core) op.code else null;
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

test "the quiet host accepts exactly the 16 quiet opcodes" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var shared: interp.machine.SharedMemory = .init(arena.allocator());
    var m: interp.machine.Machine = try .init(arena.allocator(), &shared);
    const ins: interp.operand.Instruction = .{ .addr = 0, .next = 0, .opcode = 0, .a0 = .{}, .a1 = .{} };
    const quiet = [_][]const u8{ "ergb", "ergw", "ergd", "ergi", "ergr", "ergs", "ergy", "ergc", "ergl", "enewset", "ergsysi", "iupdate", "irange", "iincpos", "wait", "waitex" };
    var accepted: usize = 0;
    for (0..interp.operand.opcode_count) |c| {
        const op = run.opcode(@intCast(c)).?;
        const listed = for (quiet) |q| {
            if (std.mem.eql(u8, q, op.mnemonic)) break true;
        } else false;
        if (quiet_host.execFn(quiet_host.ctx, &m, op, &ins)) {
            try testing.expect(listed);
            try testing.expect(op.kind == .host);
            accepted += 1;
        } else |e| {
            try testing.expectEqual(error.NotPorted, e);
            try testing.expect(!listed);
        }
    }
    try testing.expectEqual(16, accepted);
}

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
    return followText(a, files.loader(), steps);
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
    const f = try followTextTo(a, files.loader(), steps, sink);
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

test "follow: a job with no end line is compared as far as its lines go and ends its run, not complete" {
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
    try testing.expectEqual(1, f.runs_complete); // r4, on a machine of its own (B0 is 0)
    try testing.expectEqual(3, f.steps);
    try testing.expectEqual(1, f.stopped_at.len);
    try testing.expectEqualStrings("r3: end of the trace", f.stopped_at[0]);
}

test "follow: a line with <ECU> is a mismatch, never skipped" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const f = try followTwoJobs(a, try std.mem.replaceOwned(u8, a, two_jobs_steps, "<000000A4: move B0: $1, #$1.B", "<000000A4: move B0: $1, #$1.B <ECU>"));
    try testing.expectEqual(4, f.mismatch.?.line);
}

test "follow: a run stops at its first opcode outside the port, after comparing its > line" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var j: best_asm.Asm = .init(a);
    _ = j.op("ergb", .{ .imm_str = "X\x00" }, .{ .imm8 = 1 }) // quiet: runs as nothing
        .op("tabset", .{ .imm_str = "T\x00" }, .none) // plan 3's: the run stops
        .op("eoj", .none, .none);
    var b: SgbdBuilder = .init(a);
    var files: FilesLoader = .{ .files = &.{.{ .name = "u.prg", .data = b.job("J", "", j.bytes()).build() }} };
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
        \\job u.prg J own -
        \\>000000A0: anything at all
        \\end ok
        \\
    ;
    const f = try followText(a, files.loader(), steps);
    try testing.expectEqual(null, f.mismatch);
    try testing.expectEqual(0, f.runs_complete);
    try testing.expectEqual(1, f.steps); // ergb; tabset's step is not counted
    try testing.expectEqualStrings("r5: tabset", f.stopped_at[0]);
    try testing.expectEqual(0, f.opcodes.count()); // ergb is the host's
    // The stop step's ">" line is still held to the file.
    const g = try followText(a, files.loader(), try std.mem.replaceOwned(u8, a, steps, ">000000A7: tabset #\"T\"", ">000000A7: tabset #\"U\""));
    try testing.expectEqual(5, g.mismatch.?.line);
}

test "follow: an exit job runs ENDE of the SGBD the run's last job ran in, whatever file its line names" {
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
    // As results17_7: u.prg's ENDE, logged as t.prg's when t.prg is opened next.
    const steps =
        \\run r6
        \\job u.prg J own -
        \\>000000A0: eoj
        \\<000000A2: eoj
        \\end ok
        \\job t.prg ENDE exit -
        \\>000000A2: nop
        \\<000000A4: nop
        \\>000000A4: eoj
        \\<000000A6: eoj
        \\end ok
        \\job t.prg ENDE exit -
        \\>000000A2: nop
        \\<000000A4: nop
        \\>000000A4: eoj
        \\<000000A6: eoj
        \\end ok
        \\
    ;
    const f = try followText(a, files.loader(), steps);
    try testing.expectEqual(null, f.mismatch);
    try testing.expectEqual(1, f.runs_complete);
    // A run's first job names its own file.
    const g = try followText(a, files.loader(), "run r7\njob t.prg ENDE exit -\n>000000A0: eoj\n<000000A2: eoj\nend ok\n");
    try testing.expectEqual(null, g.mismatch);
    try testing.expectEqual(1, g.steps);
}

test "init and exit jobs read the standard arguments the follower gives them" {
    // A job line's ARGS is what GetActiveArgBinary returns while that job runs
    // (dev/coverage/TraceSteps.cs): the own job's arguments for an own job, the standard ones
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
    const f = try followText(a, files.loader(), steps);
    try testing.expectEqual(null, f.mismatch);
    try testing.expectEqual(1, f.runs_complete);
    try testing.expectEqual(8, f.steps);
    // The init job given the own job's arguments instead reads those.
    const g = try followText(a, files.loader(), try std.mem.replaceOwned(u8, a, steps, "init 5354443B31", "init 61"));
    try testing.expectEqual(4, g.mismatch.?.line);
    try testing.expectEqualStrings("<000000A3: pary S0: {$61.B}", g.mismatch.?.got);
}

/// The 75 ported opcodes corpus a runs under comparison: all 97 but the 22 its followed part
/// never reaches (context.md). In order: Core (task 8, with the jumps, flag and stack opcodes
/// the runs reach past their arithmetic), the arguments and shared memory (task 9), three
/// strings (task 10), the arithmetic (task 11), and 13 of the 22 conversions and floats (task
/// 12). The corpus a test pins it exactly; the fixtures' test of all 97 (fixtures.zig) joins it
/// with fix_core's.
pub const corpus_a_opcodes = [_][]const u8{
    "move",    "clear",   "jz",      "jnz",      "clrc",  "eoj",    "push",   "pop",
    "settmr",  "sett",    "clrt",    "break",    "eerr",  "atsp",   "generr", "jump",
    "jc",      "jae",     "jv",      "jnv",      "jmi",   "jpl",    "jg",     "jge",
    "jl",      "jle",     "ja",      "jbe",      "setc",  "clrv",   "pushf",  "popf",
    "jt",      "jnt",     "parb",    "parw",     "parl",  "pars",   "parr",   "pary",
    "parn",    "shmset",  "shmget",  "strcmp",   "ssize", "strcat", "comp",   "subb",
    "adds",    "mult",    "divs",    "addc",     "subc",  "test",   "and",    "or",
    "xor",     "not",     "asr",     "lsl",      "lsr",   "asl",    "a2flt",  "a2fix",
    "fix2flt", "fix2hex", "fix2dez", "ufix2dez", "y2bcd", "y2hex",  "fadd",   "fsub",
    "fmul",    "fdiv",    "fcomp",
};

test "corpus a: 122 runs followed to their end, 43,040 steps, no mismatch" {
    const io = testing.io;
    var dir = try test_ecu.openTestEcu(io);
    defer dir.close(io);
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var d: container.DirLoader = .{ .io = io, .dir = dir };
    const f = try follow(arena.allocator(), .dir(&d), @embedFile("trace_offline_gz"));
    if (f.mismatch) |mm| {
        std.debug.print("{s} {s} line {d}\nexpected: {s}\ngot:      {s}\n", .{ mm.run, mm.job, mm.line, mm.expected, mm.got });
        return error.TestUnexpectedResult;
    }
    // The plan's final pins for this plan's 97 opcodes (context.md), computed from the reference.
    try testing.expectEqual(125, f.runs);
    try testing.expectEqual(122, f.runs_complete);
    try testing.expectEqual(43040, f.steps);
    try testing.expectEqual(75, f.opcodes.count());
    try testing.expectEqual(75, corpus_a_opcodes.len);
    try f.expectOpcodes(&corpus_a_opcodes);
    // The 3 runs that stop, each at a table opcode (plan 3).
    const stops = [_][]const u8{ "results10: tabset", "results11: tabcols", "results32: tabset" };
    try testing.expectEqual(stops.len, f.stopped_at.len);
    for (stops, f.stopped_at) |want, got| try testing.expectEqualStrings(want, got);
}
