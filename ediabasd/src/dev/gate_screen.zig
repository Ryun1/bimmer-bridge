//! `ediabasd-run gate-screen`: corpus d. The gate screen of reference/harness/gate-screen/Program.cs on the Zig
//! engine: for each SGBD named, every job the policy allows by name that takes no argument (and
//! each `--with-args SGBD:JOB`) runs on the live interface (link/live.zig) over an empty
//! recording, and what libkline's frame gate did with the first telegram the job handed the
//! cable is one row: refused, let through (the empty replay then fails the job), or nothing sent.
//! The rows are the ones `gate-screen --rows` writes for the .NET engine, byte for byte, so that
//! the two files can be compared with `diff`.
//!
//! As Program.cs's Screen, Run and VirtualList: every probe on a fresh engine (EdiabasFactory.Create
//! with NoInitForVJobs set) over a fresh Live over a fresh Replay of the one empty recording, the
//! job run through run_jobs.callJob (the per-job sequence written once, P4-F18), the probe judged
//! before the engine is closed. Per SGBD: its own jobs from `_JOBS`; when that fails or sends a
//! telegram (a group: its IDENTIFIKATION runs as the name resolves), one row `<ident>` for the
//! resolve alone and nothing more; else, when it has an INITIALISIERUNG, one row `<init>` for it,
//! and when that sent anything no other job is run (every job's first telegram would be
//! INITIALISIERUNG's); else a row per job that is not INITIALISIERUNG, does not start with `_`,
//! is allowed by the policy's name rules (no description screen) and declares no argument.
//!
//! Where it differs from the .NET tool: a job's arguments are read from the file (sgbd.zig, the
//! `ARG:` lines of the job's description, an empty name not counted), where the .NET tool runs
//! `_ARGUMENTS`, which this engine does not port (README D29); a file sgbd.zig cannot read has
//! every job counted as taking an argument, as the .NET tool counts a job whose `_ARGUMENTS`
//! throws. An SGBD that sets D-CAN answers IFH-0014 here (decision J), where the .NET engine has a
//! transport: the one expected difference. A row whose job set D-CAN before any telegram went out
//! (an INITIALISIERUNG that sets it, and every job after it) is nothing_sent with IFH-0014, where
//! the .NET engine's is let_through; one that set it after its first telegram (a group's
//! identification that tries BMW-FAST, then D-CAN) keeps that telegram's outcome, frame and
//! service, and its error is IFH-0014, where the .NET engine's is that of its D-CAN send.
//!
//! The row: `{"sgbd","job","outcome","frame","service","refusal","error"}`, the first line
//! `{"policyVersion":N}`, the rows sorted by the SGBD's bytes, then the job's. `outcome` is
//! refused (the gate latched: Live.lastReason is GateRefused), let_through (a telegram was handed
//! to the cable: Live.firstSent) or nothing_sent; `frame` that first telegram in upper-case hex,
//! `service` its service byte (ServiceOf); `refusal` the gate's reason when refused; `error` null
//! when the job ended well, else ErrorCodeLast's name when one is set, else the raised error's,
//! else "failed". Names and service bytes only: no exception text, no path.
//!
//! Beside the rows, tallies go to stderr, totals only (rulings P4-R9 and P4-R14): the longest
//! parameter block any SGBD set, and how many SGBDs ran an xsetpar with IFH-0041's trap masked
//! (of those, how many for a concept this engine has no transport for), each counting only the
//! xsetpar calls the screen's own probes reached; and how many SGBDs' files sgbd.zig could not
//! read (D46 among the reasons).
//!
//! FILE must be outside the Ecu folder (real paths, links resolved, without ASCII case; ruling
//! P4-R15): it is written whole beside its real path and renamed over it. Nothing here opens a
//! device: the live interface is only ever handed the replay's opener.

const std = @import("std");
const engine = @import("../interp/engine.zig");
const errors = @import("../interp/errors.zig");
const machine = @import("../interp/machine.zig");
const container = @import("../interp/container.zig");
const iface = @import("../interp/iface.zig");
const props_mod = @import("../interp/props.zig");
const clock = @import("../interp/clock.zig");
const results = @import("../interp/results.zig");
const live_mod = @import("../link/live.zig");
const params = @import("../link/params.zig");
const replay_mod = @import("../testing/replay.zig");
const policy_mod = @import("../policy.zig");
const sgbd_mod = @import("../sgbd.zig");
const ecu_folder = @import("../ecu_folder.zig");
const win1252 = @import("../win1252.zig");
const run_jobs = @import("run_jobs.zig");
const Allocator = std.mem.Allocator;
const Machine = machine.Machine;

pub const exit_ok = 0;
pub const exit_error = 1;
pub const exit_usage = 2;

pub const Outcome = enum { refused, let_through, nothing_sent };

/// One probe's row. Every slice lives in the screen's arena.
pub const Row = struct {
    sgbd: []const u8,
    job: []const u8,
    outcome: Outcome,
    frame: ?[]const u8 = null,
    service: ?[]const u8 = null,
    refusal: ?[]const u8 = null,
    @"error": ?[]const u8 = null,
};

/// The row of an SGBD screened by its identification alone (a group, or a file `_JOBS` fails on).
pub const ident_job = "<ident>";
/// The row of an SGBD's INITIALISIERUNG.
pub const init_job = "<init>";

/// What the screen's own probes saw the SGBDs set (rulings P4-R9, P4-R14), totals only.
pub const Tally = struct {
    /// The longest parameter block an xsetpar handed the link, and how many SGBDs set one.
    longest_block: usize = 0,
    sgbds_setting: usize = 0,
    /// SGBDs that ran an xsetpar with IFH-0041's trap bit masked, and those of them where that
    /// block was for a concept EdiabasLib has a transport for and this engine has not (DS1, DS2,
    /// 0x010C: params.parse's `upstream_only`), after which this engine's answers differ (P4-R9).
    sgbds_trapping: usize = 0,
    sgbds_trapping_no_transport: usize = 0,
    /// SGBDs whose file sgbd.zig could not read or parse (a job name outside `[A-Za-z0-9_]`, D46,
    /// among the reasons), each screened as if every job took an argument; counted whether or
    /// not its INITIALISIERUNG sends. A group's file is screened by its identification and not
    /// read here.
    sgbds_unreadable: usize = 0,
};

pub const Setup = struct {
    ecu_path: []const u8,
    sgbds: []const []const u8,
    /// `SGBD:JOB` pairs run although the job declares arguments (any ASCII case).
    with_args: []const []const u8 = &.{},
    /// Where the empty recording is made.
    temp_dir: []const u8 = "/tmp",
};

pub const Screened = struct { policy_version: u32, rows: []const Row, tally: Tally };

/// Screens `setup.sgbds` (the folder `setup.ecu_path` must exist) and gives the rows, sorted.
/// Everything lives in `arena`; `gpa` is for the engines and the replays.
pub fn screen(io: std.Io, gpa: Allocator, arena: Allocator, setup: Setup) !Screened {
    var ecu = try std.Io.Dir.cwd().openDir(io, setup.ecu_path, .{ .iterate = true });
    defer ecu.close(io);
    const ecu_real = try ecu.realPathFileAlloc(io, ".", arena);
    const policy = try policy_mod.embedded(arena);
    const empty = try replay_mod.EmptyRecording.make(io, arena, setup.temp_dir);
    defer empty.remove(io);

    var shared: machine.SharedMemory = .init(gpa);
    defer shared.deinit();
    const ctx: Ctx = .{ .io = io, .gpa = gpa, .ecu = ecu, .ecu_path = ecu_real, .empty = empty.path, .shared = &shared };
    var rows: std.ArrayList(Row) = .empty;
    var tally: Tally = .{};
    for (setup.sgbds) |name| {
        var seen: Seen = .{};
        try screenOne(ctx, arena, &policy, name, setup.with_args, &seen, &rows);
        if (seen.set) {
            tally.sgbds_setting += 1;
            tally.longest_block = @max(tally.longest_block, seen.longest);
        }
        if (seen.trapping) tally.sgbds_trapping += 1;
        if (seen.trapping_no_transport) tally.sgbds_trapping_no_transport += 1;
        if (seen.unreadable) tally.sgbds_unreadable += 1;
    }
    std.mem.sort(Row, rows.items, {}, rowBefore);
    return .{ .policy_version = policy.version orelse 0, .rows = rows.items, .tally = tally };
}

fn rowBefore(_: void, a: Row, b: Row) bool {
    return switch (std.mem.order(u8, a.sgbd, b.sgbd)) {
        .lt => true,
        .gt => false,
        .eq => std.mem.order(u8, a.job, b.job) == .lt,
    };
}

/// The rows file: the policy's version, then one line per row.
pub fn writeRows(w: *std.Io.Writer, s: Screened) std.Io.Writer.Error!void {
    try w.print("{{\"policyVersion\":{d}}}\n", .{s.policy_version});
    for (s.rows) |r| try writeRow(w, r);
}

pub fn writeRow(w: *std.Io.Writer, r: Row) std.Io.Writer.Error!void {
    try w.writeAll("{\"sgbd\":");
    try writeString(w, r.sgbd);
    try w.writeAll(",\"job\":");
    try writeString(w, r.job);
    try w.print(",\"outcome\":\"{t}\",\"frame\":", .{r.outcome});
    try writeString(w, r.frame);
    try w.writeAll(",\"service\":");
    try writeString(w, r.service);
    try w.writeAll(",\"refusal\":");
    try writeString(w, r.refusal);
    try w.writeAll(",\"error\":");
    try writeString(w, r.@"error");
    try w.writeAll("}\n");
}

/// A JSON string as the .NET tool's JsonString writes it: `"` and `\` escaped, a control
/// character as \uXXXX (upper-case hex), every other byte as it is (UTF-8). Null as null.
pub fn writeString(w: *std.Io.Writer, s: ?[]const u8) std.Io.Writer.Error!void {
    const text = s orelse return w.writeAll("null");
    try w.writeByte('"');
    for (text) |c| switch (c) {
        '"' => try w.writeAll("\\\""),
        '\\' => try w.writeAll("\\\\"),
        0...0x1F => try w.print("\\u{X:0>4}", .{c}),
        else => try w.writeByte(c),
    };
    try w.writeByte('"');
}

/// ServiceOf (Program.cs): the service byte of a KWP2000-style frame (format byte, target,
/// source, [length], service) in upper-case hex; null for a frame of fewer than 4 bytes, one whose
/// format byte lacks 0x80, or one too short to hold it.
pub fn serviceOf(arena: Allocator, frame: []const u8) Allocator.Error!?[]const u8 {
    if (frame.len < 4 or frame[0] & 0x80 == 0) return null;
    const i: usize = if (frame[0] & 0x3F == 0) 4 else 3;
    if (i >= frame.len) return null;
    return try std.fmt.allocPrint(arena, "{X:0>2}", .{frame[i]});
}

const Ctx = struct {
    io: std.Io,
    gpa: Allocator,
    ecu: std.Io.Dir,
    ecu_path: []const u8,
    empty: []const u8,
    shared: *machine.SharedMemory,
};

/// What one SGBD's probes handed the link's xsetpar.
const Seen = struct {
    set: bool = false,
    longest: usize = 0,
    trapping: bool = false,
    trapping_no_transport: bool = false,
    /// sgbd.zig could not read the SGBD's file.
    unreadable: bool = false,

    fn note(self: *Seen, m: *const Machine, block: []const u32) void {
        self.set = true;
        self.longest = @max(self.longest, block.len);
        const bit: u5 = errors.trapBit(errors.ifh_0041);
        if ((@as(u32, 1) << bit) & m.trap_mask == 0) return;
        self.trapping = true;
        if (params.parse(block) == .upstream_only) self.trapping_no_transport = true;
    }
};

/// Program.cs's Screen for one SGBD.
fn screenOne(ctx: Ctx, arena: Allocator, policy: *const policy_mod.Policy, name: []const u8, with_args: []const []const u8, seen: *Seen, rows: *std.ArrayList(Row)) !void {
    const listed = try probe(ctx, arena, name, .list, seen);
    const jobs = switch (listed.kind) {
        .jobs => |j| j,
        // A group file's _JOBS needs its variant, which needs the module: screen its
        // identification.
        .unlisted => {
            const ident = try probe(ctx, arena, name, .resolve, seen);
            try rows.append(arena, ident.row(name, ident_job));
            return;
        },
    };
    // Read (and counted when sgbd.zig cannot read it) before INITIALISIERUNG runs, so an SGBD
    // whose INITIALISIERUNG sends is counted too.
    const file = sgbdFile(ctx, arena, listed.file_name);
    if (file == null) seen.unreadable = true;
    var init_sends = false;
    for (jobs) |j| {
        if (!std.ascii.eqlIgnoreCase(j, "INITIALISIERUNG")) continue;
        const init = try probe(ctx, arena, name, .{ .job = j }, seen);
        try rows.append(arena, init.row(name, init_job));
        init_sends = init.outcome != .nothing_sent;
        break;
    }
    if (init_sends) return;
    for (jobs) |j| {
        if (j.len > 0 and j[0] == '_') continue;
        if (std.ascii.eqlIgnoreCase(j, "INITIALISIERUNG")) continue;
        // The policy and --with-args judge the name as the .NET tool has it: decoded from
        // Windows-1252. (The policy's name shape is ASCII, so it refuses a name outside ASCII
        // decoded or not; the file and the engine take the bytes.)
        const text = try win1252.decodeAlloc(arena, j);
        if (!(try policy.evaluate(arena, name, text, null, null)).allowed) continue;
        if (takesArguments(file, j) and !named(with_args, name, text)) continue;
        const p = try probe(ctx, arena, name, .{ .job = j }, seen);
        try rows.append(arena, p.row(name, text));
    }
}

/// The SGBD's file as sgbd.zig reads it; null when it cannot be read or parsed.
fn sgbdFile(ctx: Ctx, arena: Allocator, file_name: []const u8) ?sgbd_mod.File {
    const data = (ecu_folder.readFile(ctx.io, arena, ctx.ecu, file_name) catch return null) orelse return null;
    var diag: sgbd_mod.Diagnostic = .{};
    return sgbd_mod.parse(arena, data, &diag) catch null;
}

/// Whether `job` declares an argument with a name (the .NET tool's `_ARGUMENTS` list, empty
/// values dropped); true when the file could not be read, as a `_ARGUMENTS` that throws.
fn takesArguments(file: ?sgbd_mod.File, job: []const u8) bool {
    const f = file orelse return true;
    const j = f.job(job) orelse return false;
    for (j.arguments) |arg| {
        if (arg.name.len > 0) return true;
    }
    return false;
}

/// Whether `SGBD:JOB` is one of `with_args` (ASCII case ignored, as the .NET tool's
/// OrdinalIgnoreCase set compares these names).
fn named(with_args: []const []const u8, sgbd: []const u8, job: []const u8) bool {
    for (with_args) |w| {
        if (w.len != sgbd.len + 1 + job.len or w[sgbd.len] != ':') continue;
        if (std.ascii.eqlIgnoreCase(w[0..sgbd.len], sgbd) and std.ascii.eqlIgnoreCase(w[sgbd.len + 1 ..], job)) return true;
    }
    return false;
}

const What = union(enum) {
    /// VirtualList(_JOBS): the SGBD's own jobs.
    list,
    /// Run with job null: the name resolved, nothing more.
    resolve,
    job: []const u8,
};

const Probed = struct {
    outcome: Outcome,
    frame: ?[]const u8,
    service: ?[]const u8,
    refusal: ?[]const u8,
    @"error": ?[]const u8,
    /// For `.list`: the job names (Windows-1252 bytes), or none when _JOBS failed or sent; and
    /// the SGBD's file name as the engine opened it.
    kind: union(enum) { jobs: []const []const u8, unlisted } = .unlisted,
    file_name: []const u8 = "",

    fn row(p: Probed, sgbd: []const u8, job: []const u8) Row {
        return .{ .sgbd = sgbd, .job = job, .outcome = p.outcome, .frame = p.frame, .service = p.service, .refusal = p.refusal, .@"error" = p.@"error" };
    }
};

/// Program.cs's Run (and VirtualList): one probe on a fresh engine, its outcome taken before the
/// engine is closed (Dispose: ENDE). What it gives lives in `arena`.
fn probe(ctx: Ctx, arena: Allocator, sgbd: []const u8, what: What, seen: *Seen) !Probed {
    var probe_arena = std.heap.ArenaAllocator.init(ctx.gpa);
    defer probe_arena.deinit();
    const pa = probe_arena.allocator();

    var system: clock.System = .{ .io = ctx.io };
    const clk = system.clock();
    // The Live is closed before the Replay is freed (defers run in reverse), and after the
    // engine (declared after it).
    var replay = replay_mod.Replay.init(ctx.gpa, ctx.io, ctx.empty, .{});
    defer replay.deinit();
    const no_props = try pa.create(props_mod.Props);
    no_props.* = try .init(pa, ctx.ecu_path);
    const watched = try pa.create(Watched);
    watched.init(pa, replay.opener(), clk, no_props, seen);
    defer watched.live.close();

    var cache = std.heap.ArenaAllocator.init(ctx.gpa);
    defer cache.deinit();
    var loader: container.DirLoader = .{ .io = ctx.io, .dir = ctx.ecu, .cache = &cache };
    var e: engine.Engine = try .init(pa, .{
        .gpa = ctx.gpa,
        .loader = .dir(&loader),
        .ecu_path = ctx.ecu_path,
        .files_io = ctx.io,
        .files_dir = ctx.ecu,
        .interface = watched.interface(),
        .clock = clk,
        .shared = ctx.shared,
        .no_init_for_vjobs = true,
    });
    defer e.deinit();
    watched.live.props = e.props();

    const failure: ?engine.Failure, const sets: ?[]const results.Set = switch (what) {
        .resolve => resolve: {
            watched.live.clearReason();
            break :resolve .{ try e.resolveSgbd(sgbd), null };
        },
        .list, .job => called: {
            const job = switch (what) {
                .job => |j| j,
                else => "_JOBS",
            };
            // No sink is given, so nothing is written: WriteFailed is not expected, and is handed
            // on as it is if it ever comes.
            const result = try run_jobs.callJob(&e, &watched.live, .{ .sgbd = sgbd, .job = job });
            break :called switch (result) {
                .ok => |s| .{ null, s },
                .failure => |f| .{ f, null },
            };
        },
    };

    const l = &watched.live;
    const first = l.firstSent();
    var p: Probed = .{
        .outcome = if (l.lastReason() == .gate_refused) .refused else if (first != null) .let_through else .nothing_sent,
        .frame = if (first) |f| try std.fmt.allocPrint(arena, "{X}", .{f}) else null,
        .service = if (first) |f| try serviceOf(arena, f) else null,
        .refusal = null,
        .@"error" = if (failure) |f| try errorName(arena, f, e.errorLast()) else null,
    };
    if (p.outcome == .refused) {
        if (l.refusal()) |r| p.refusal = try arena.dupe(u8, @tagName(r.reason));
    }
    if (what == .list and failure == null and first == null) {
        // VirtualList: each set after set 0, its JOBNAME text when it is one and not empty.
        var names: std.ArrayList([]const u8) = .empty;
        const all: []const results.Set = sets orelse &.{};
        for (all[@min(1, all.len)..]) |set| {
            for (set.entries) |entry| {
                if (!std.mem.eql(u8, entry.name, "JOBNAME")) continue;
                if (entry.value == .text and entry.value.text.len > 0) try names.append(arena, try arena.dupe(u8, entry.value.text));
                break;
            }
        }
        p.kind = .{ .jobs = names.items };
        p.file_name = try arena.dupe(u8, e.sgbd_file_name.items);
    }
    try e.close();
    return p;
}

/// The row's error: ErrorCodeLast's name when one is set, else the raised error's, else
/// "failed" (an exception that is not an EDIABAS error). A code .NET has no name for is its
/// number, as Enum.ToString writes it.
fn errorName(arena: Allocator, f: engine.Failure, last: errors.Code) Allocator.Error![]const u8 {
    const code: errors.Code = if (last != .none) last else switch (f) {
        .raised => |c| c,
        .failed, .cancelled, .step_limit => return "failed",
    };
    if (errors.name(code)) |n| return n;
    return std.fmt.allocPrint(arena, "{d}", .{@intFromEnum(code)});
}

/// The Live with its interface table, every member the Live's but xsetpar, which first notes what
/// it is handed (Seen) and then hands it on unchanged. The Live is the table's context, so its own
/// members see it as they always do.
const Watched = struct {
    live: live_mod.Live,
    base: *const iface.VTable,
    vtable: iface.VTable,
    seen: *Seen,

    fn init(self: *Watched, arena: Allocator, opener: live_mod.Opener, clk: clock.Clock, p: *const props_mod.Props, seen: *Seen) void {
        self.live = .init(arena, opener, clk, p);
        self.base = self.live.interface().vtable;
        self.vtable = self.base.*;
        self.vtable.set_comm_parameter = setCommParameter;
        self.seen = seen;
    }

    fn interface(self: *Watched) iface.Interface {
        return .{ .ctx = &self.live, .vtable = &self.vtable };
    }

    fn setCommParameter(ctx: *anyopaque, m: *Machine, block: []const u32) iface.Error!void {
        const l: *live_mod.Live = @ptrCast(@alignCast(ctx));
        const self: *Watched = @fieldParentPtr("live", l);
        self.seen.note(m, block);
        return self.base.set_comm_parameter(ctx, m, block);
    }
};

/// The command: screens, writes FILE, prints a summary and the tallies to `err`. 0 written, 1 an
/// I/O error (nothing written), 2 usage (FILE inside the Ecu folder).
pub fn gateScreen(io: std.Io, gpa: Allocator, setup: Setup, rows_path: []const u8, err: *std.Io.Writer) !u8 {
    var arena_state = std.heap.ArenaAllocator.init(gpa);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    const cwd = std.Io.Dir.cwd();

    var ecu = cwd.openDir(io, setup.ecu_path, .{}) catch return fail(err, "no such folder: {s}", .{setup.ecu_path});
    const ecu_real = ecu.realPathFileAlloc(io, ".", arena) catch |e| {
        ecu.close(io);
        return fail(err, "{s}: {s}", .{ setup.ecu_path, @errorName(e) });
    };
    ecu.close(io);
    // Before anything is made: FILE outside the Ecu folder, through any spelling (ruling P4-R15).
    const rows_real = try run_jobs.wouldBe(io, arena, rows_path) orelse return fail(err, "no folder for --rows: {s}", .{rows_path});
    if (run_jobs.isLink(io, rows_real)) return fail(err, "cannot write {s}: a link to nothing", .{rows_path});
    if (run_jobs.isInside(ecu_real, rows_real)) {
        try err.print("ediabasd-run: --rows must be outside the Ecu folder it reads: {s}\n", .{rows_real});
        try err.flush();
        return exit_usage;
    }
    if (cwd.statFile(io, rows_real, .{})) |st| {
        if (st.kind == .directory) return fail(err, "cannot write {s}: IsDir", .{rows_path});
    } else |_| {}

    const s = screen(io, gpa, arena, setup) catch |e| return fail(err, "gate-screen: {s}; {s} is not written", .{ @errorName(e), rows_path });

    var af = cwd.createFileAtomic(io, rows_real, .{ .replace = true }) catch |e| return fail(err, "cannot write {s}: {s}", .{ rows_path, @errorName(e) });
    defer af.deinit(io);
    var buf: [64 * 1024]u8 = undefined;
    var fw = af.file.writerStreaming(io, &buf);
    writeRows(&fw.interface, s) catch return fail(err, "cannot write {s}: nothing written", .{rows_path});
    fw.interface.flush() catch return fail(err, "cannot write {s}: nothing written", .{rows_path});
    af.replace(io) catch |e| return fail(err, "cannot write {s}: {s}; nothing written", .{ rows_path, @errorName(e) });

    var counts = std.enums.EnumArray(Outcome, usize).initFill(0);
    for (s.rows) |r| counts.getPtr(r.outcome).* += 1;
    try err.print("ediabasd-run: {d} rows of {d} SGBDs written to {s}: refused {d}, let_through {d}, nothing_sent {d}\n", .{
        s.rows.len, setup.sgbds.len, rows_path, counts.get(.refused), counts.get(.let_through), counts.get(.nothing_sent),
    });
    try err.print("ediabasd-run: parameter blocks: {d} SGBDs set one, the longest {d} elements; {d} SGBDs ran xsetpar with IFH-0041 trapped, {d} of them for a concept with no transport here\n", .{
        s.tally.sgbds_setting, s.tally.longest_block, s.tally.sgbds_trapping, s.tally.sgbds_trapping_no_transport,
    });
    try err.print("ediabasd-run: {d} SGBDs that sgbd.zig could not read, each screened as if every job took an argument (README D46)\n", .{s.tally.sgbds_unreadable});
    try err.flush();
    return exit_ok;
}

fn fail(err: *std.Io.Writer, comptime fmt: []const u8, args: anytype) !u8 {
    try err.print("ediabasd-run: " ++ fmt ++ "\n", args);
    try err.flush();
    return exit_error;
}

// Tests. The screen itself is tested on the gate fixtures in src/testing/fixtures.zig, where the
// fixture SGBDs are built (this module cannot reach them).

const testing = std.testing;

test "gate-screen: serviceOf reads the service byte after a length byte when the format byte has none" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    try testing.expectEqualStrings("1A", (try serviceOf(a, &.{ 0x82, 0x12, 0xF1, 0x1A, 0x80, 0x1F })).?);
    try testing.expectEqualStrings("1A", (try serviceOf(a, &.{ 0x80, 0x12, 0xF1, 0x02, 0x1A, 0x80, 0x1F })).?);
    try testing.expectEqual(null, try serviceOf(a, &.{ 0x02, 0x12, 0xF1, 0x1A }));
    try testing.expectEqual(null, try serviceOf(a, &.{ 0x82, 0x12, 0xF1 }));
    try testing.expectEqual(null, try serviceOf(a, &.{ 0x80, 0x12, 0xF1, 0x02 }));
}

test "gate-screen: a row is written as the .NET tool writes it, quotes, backslashes and control characters escaped" {
    var out: std.Io.Writer.Allocating = .init(testing.allocator);
    defer out.deinit();
    try writeRow(&out.writer, .{ .sgbd = "a\"b\\c\x01", .job = init_job, .outcome = .let_through, .frame = "8212F11A801F", .service = "1A", .@"error" = "EDIABAS_IFH_0009" });
    try testing.expectEqualStrings("{\"sgbd\":\"a\\\"b\\\\c\\u0001\",\"job\":\"<init>\",\"outcome\":\"let_through\",\"frame\":\"8212F11A801F\",\"service\":\"1A\",\"refusal\":null,\"error\":\"EDIABAS_IFH_0009\"}\n", out.written());
}
