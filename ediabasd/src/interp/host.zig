//! The job host: what one job reaches outside the machine, and the run of one job as
//! ExecuteJobPrivate(fs, jobInfo, recursive) runs it (EdiabasNet.cs:5750 to :5884). The JobHost
//! owns a job's results (results.zig's Store and Progress), its table selection, _requestInit
//! and the interface opcodes' buffers, and borrows the engine's parts: the open SGBD and its
//! table cache, the config properties, the user files, the clock and the interface. It
//! dispatches each of run.zig's 71 host opcodes to the ops file that ports it:
//!
//! - ops_results.zig (15): the erg* opcodes, enewset, ergsysi, etag; iupdate, irange, iincpos
//! - ops_tables.zig (8): the tab* opcodes
//! - ops_env.zig (17): cfgig, cfgsg, cfgis; date, time, ticks; wait, waitex; the 9 plugin opcodes
//! - ops_files.zig (8): the f* opcodes
//! - ops_iface.zig (23): the x* opcodes
//!
//! What it does not do is the engine's (engine.zig): open and close the SGBD, run
//! INITIALISIERUNG when _requestInit is set (Net:5752) and ENDE when the SGBD closes, resolve
//! groups, and the arguments and the results request (set before the job, on `store`).

const std = @import("std");
const trace_mod = @import("trace.zig");
const machine = @import("machine.zig");
const operand = @import("operand.zig");
const container = @import("container.zig");
const results = @import("results.zig");
const props = @import("props.zig");
const tables = @import("tables.zig");
const clock = @import("clock.zig");
const files = @import("files.zig");
const iface = @import("iface.zig");
const run = @import("run.zig");
const ops_results = @import("ops_results.zig");
const ops_tables = @import("ops_tables.zig");
const ops_env = @import("ops_env.zig");
const ops_files = @import("ops_files.zig");
const ops_iface = @import("ops_iface.zig");
const win1252 = @import("../win1252.zig");
const Allocator = std.mem.Allocator;
const Machine = machine.Machine;
const Instruction = operand.Instruction;

/// The engine's parts a JobHost borrows. Each must outlive every job run on the host.
pub const Options = struct {
    /// The open SGBD (_sgbdFs) and the files it uses.
    program: *const container.Program,
    /// The Ecu folder's files, for tabsetex.
    loader: container.Loader,
    /// The tables of the open SGBD, made when it was opened (ruling R-tabcache).
    cache: *ops_tables.Cache,
    /// The engine's config properties (_configDict).
    props: *props.Props,
    /// The engine's user files (_userFilesArray). The JobHost points its ecu_path at the
    /// EcuPath a job reads (ruling R-fopenpath) and closes every file at each job's start and end.
    files: *files.Files,
    /// The clock: in production clock.System on the engine's own Io, whose ctx lives at least as
    /// long as the job (ruling R-clockhost); in tests clock.Fixed.
    clock: clock.Clock,
    /// The engine's interface (EdInterfaceClass).
    interface: iface.Interface,
    /// The path of the folder `files` opens from (its ecu_dir), when the caller serves one Ecu
    /// folder (the engine, README D24): a job whose EcuPath is not exactly this path gets no
    /// Ecu path for its user files, so every fopen is BIP-0006. Upstream opens the path the job
    /// gives, wherever EcuPath points (an EcuPath a refused cfgis left in the config, or one the
    /// API set to another folder); this engine opens only from its own folder. Null: the user
    /// files get the job's EcuPath as it is (the follower, whose folder is the one EcuPath names).
    ecu_folder: ?[]const u8 = null,
};

/// Which ops file runs a host opcode.
const Group = enum { results, tables, env, files, iface };

fn listed(comptime names: []const []const u8, mnemonic: []const u8) bool {
    for (names) |n| {
        if (std.mem.eql(u8, n, mnemonic)) return true;
    }
    return false;
}

/// The ops file of each host opcode, by code; null for the others. A host opcode in no ops file
/// does not compile.
const groups: [operand.opcode_count]?Group = blk: {
    @setEvalBranchQuota(200_000);
    var g: [operand.opcode_count]?Group = @splat(null);
    for (0..operand.opcode_count) |c| {
        const op = run.opcode(c).?;
        if (op.kind != .host) continue;
        g[c] = if (listed(&ops_results.mnemonics, op.mnemonic))
            .results
        else if (listed(&ops_tables.mnemonics, op.mnemonic))
            .tables
        else if (listed(&ops_env.mnemonics, op.mnemonic))
            .env
        else if (listed(&ops_files.mnemonics, op.mnemonic))
            .files
        else if (listed(&ops_iface.mnemonics, op.mnemonic))
            .iface
        else
            @compileError("host opcode " ++ op.mnemonic ++ " is in no ops file");
    }
    break :blk g;
};

/// How runJob runs a job: as run.Options, with the job's kind and arguments and set 0's group.
pub const Run = struct {
    /// own (ExecuteJob), init (ExecuteInitJob), exit (ExecuteExitJob) or ident (ExecuteIdentJob).
    kind: machine.JobKind = .own,
    /// GetActiveArgBinary's bytes while the job runs: the job's own arguments, or the standard
    /// ones for the other kinds.
    args: []const u8 = "",
    trace: ?*std.Io.Writer = null,
    trace_reads: trace_mod.Reads = .upstream,
    max_steps: ?u64 = null,
    /// AbortJobFunc: set, the job ends cancelled before its next instruction (run.Options.cancel).
    cancel: ?*const std.atomic.Value(bool) = null,
    /// GroupName and FamilyName, set 0's GRUPPE and FAMILIE: the engine's ("" with no group),
    /// as UTF-8 (the engine's names are; set 0 gets their Windows-1252 bytes).
    group: []const u8 = "",
    family: []const u8 = "",
};

/// How a job ended, and _resultSets. Valid until the next job begins on the same host (ruling
/// R-resultlife): whoever keeps either longer copies it.
pub const Ended = struct {
    /// A `failed` message is the JobHost's copy (ruling R-failmsg): it lives in the job arena,
    /// until the next job begins on the host.
    outcome: run.Outcome,
    /// Set 0 (CreateSystemResultDict) then the closed sets, as ExecuteJobPrivate's finally leaves
    /// them for every job whose loop began, however it ended. Null for a job that failed before
    /// its loop (the BipEcuFile set or ArrayMaxBufSize, which upstream does before its try, so
    /// its finally never runs and ResultSets stays null). In the job arena: valid until the next
    /// job begins on the host, which drops them as upstream's next job drops _resultSets.
    sets: ?[]const results.Set,
};

/// What one job reaches outside the machine. Lives as long as the SGBD is open.
pub const JobHost = struct {
    /// What is kept from job to job: the results request (store.long), as upstream keeps
    /// ResultsRequests, and the room of `progress` and `buffers` (ruling R-hostarena: they grow
    /// here, never in the machine's arena, which outlives the host). The engine gives the open
    /// SGBD's memory, which it resets at the next open, together with the host that holds them.
    arena: Allocator,
    /// Each job's results, set 0, failure message and names: reset when the next job begins,
    /// as upstream drops _resultSets then (:5768). Its room is kept, so jobs of the same size
    /// take no more memory one after another.
    job_arena: std.heap.ArenaAllocator,
    /// The system results a virtual job carries over the job arena's reset
    /// (beginVirtualJob): reset at each one, its room kept.
    carry: std.heap.ArenaAllocator,
    options: Options,
    store: results.Store,
    /// The progress text's room grows in `arena` and is reused from job to job.
    progress: results.Progress = .{},
    selection: tables.Selection = .{},
    /// _requestInit: true when the SGBD is opened (OpenSgbdFs, Net:3947); ergsysi
    /// "!INITIALISIERUNG" sets it again. The engine runs INITIALISIERUNG before a job while it
    /// is set and clears it when DONE is 1 (Net:5489).
    request_init: bool = true,
    /// xsetpar's and xawlen's arrays: their room grows in `arena` and is reused from job to job.
    buffers: ops_iface.Buffers = .{},
    /// The job running, between beginJob and endJob (tabset asks whether it runs from a used
    /// file).
    job: ?*const container.Job = null,
    /// SgbdFileName when the engine's is not the program's own name: an ENDE run while the SGBD
    /// closes after ResolveSgbdFile named another file, which upstream runs with the new name
    /// (BipEcuFile, set 0's VARIANTE and OBJECT read SgbdFileName, not the file the code is in).
    /// Null: the program's name. The caller keeps the bytes alive while a job runs.
    sgbd_file_name: ?[]const u8 = null,

    /// A host for the open SGBD. Everything it keeps lives in `arena` (the job arena's room
    /// included). A job's results (Ended) are valid until the next job begins on the host.
    pub fn init(arena: Allocator, options: Options) JobHost {
        return .{ .arena = arena, .job_arena = .init(arena), .carry = .init(arena), .options = options, .store = .init(arena) };
    }

    /// The run loop's Host: each host opcode to its ops file.
    pub fn host(self: *JobHost) run.Host {
        return .{ .ctx = self, .execFn = exec };
    }

    /// What ExecuteJobPrivate does before a job's first instruction (Net:5750 to :5791), but the
    /// machine's part (Machine.beginJob): the interface's TransmitCancel(false) (:5757); results
    /// and progress cleared (:5765, :5782); BipEcuFile set to the SGBD's name without its
    /// extension (:5773); the table selection closed (CloseTableFs, :5789) and every user file
    /// closed (CloseAllUserFiles, :5790). The user files' Ecu path becomes the EcuPath an opcode
    /// reads (cfgsg's bytes, ruling R-fopenpath; "" when there is none, which opens nothing).
    /// Fails only as the BipEcuFile set does: OutOfMemory, or TooLarge at the config cap (D19).
    pub fn beginJob(self: *JobHost, job: *const container.Job) props.SetError!void {
        const o = self.options;
        _ = o.interface.transmitCancel(false);
        // _resultSets = null (:5768): the last job's results are dropped, their room kept.
        _ = self.job_arena.reset(.retain_capacity);
        self.store.rebase(self.job_arena.allocator());
        self.store.beginJob();
        self.progress.beginJob();
        try o.props.set("BipEcuFile", try bytes1252(self.job_arena.allocator(), stem(self.fileName())), true);
        self.selection.close();
        o.files.closeAll();
        const ecu_path = o.props.get("EcuPath", .operation) orelse "";
        o.files.ecu_path = if (o.ecu_folder) |folder| (if (std.mem.eql(u8, ecu_path, folder)) ecu_path else "") else ecu_path;
        self.job = job;
    }

    /// What ExecuteJobPrivate's finally does after set 0 (Net:5873 to :5882): the table
    /// selection and every user file closed, BipEcuFile removed.
    pub fn endJob(self: *JobHost) void {
        const o = self.options;
        self.selection.close();
        o.files.closeAll();
        // beginJob added the name, so setting it to null only marks it removed: no room is
        // taken and the set cannot fail. (Called without a beginJob, the name may be new and
        // the config at its cap; then it stays out, which is what a reader sees either way.)
        o.props.set("BipEcuFile", null, true) catch {};
        self.job = null;
    }

    /// ExecuteJobPrivate(fs, jobInfo, recursive) (Net:5750 to :5884) for one job of the open
    /// SGBD: Machine.compat_mode from the config (ruling R-compat: a CompatMode set through the
    /// API counts, not only one cfgis set), beginJob, the machine's reset (Machine.beginJob), the
    /// run loop with this host, then for a job that ended at eoj the open set closed (:5856; at
    /// the set cap that fails the job, ruling R-endcap), eoj's status as set 0's JOBSTATUS
    /// (ruling R-jobstatus), set 0 built (CreateSystemResultDict) and endJob. A job that ends in
    /// any other way loses its open set, as upstream's exception does.
    ///
    /// The Ended, its sets and its message are valid until the next job begins on this host
    /// (ruling R-resultlife): the next runJob drops them, as upstream's next job drops
    /// _resultSets. A caller that keeps them longer copies them.
    ///
    /// OutOfMemory, or WriteFailed from the trace writer: the job is abandoned (endJob has run)
    /// and there are no result sets.
    pub fn runJob(self: *JobHost, m: *Machine, job: *const container.Job, r: Run) error{ OutOfMemory, WriteFailed }!Ended {
        const o = self.options;
        if (job.unit >= o.program.units.len) return .{ .sets = null, .outcome = .{ .failed = "JobHost: the job's file is not in the program" } };
        m.compat_mode = o.props.compatMode();
        self.beginJob(job) catch |e| return .{
            .sets = null,
            .outcome = .{
                .failed = switch (e) {
                    error.OutOfMemory => return error.OutOfMemory,
                    error.TooLarge => ops_env.too_large_message,
                    error.JobRunning => props.job_running_message, // not for BipEcuFile
                    error.NullValue => "Object reference not set to an instance of an object.", // not for a value
                },
            },
        };
        m.beginJob(&o.program.units[job.unit], job, r.kind, r.args) catch |e| return .{ .sets = null, .outcome = switch (e) {
            error.OutOfMemory => return error.OutOfMemory,
            error.Raised => .{ .raised = m.raised },
            error.Failed, error.NotPorted, error.WriteFailed => .{ .failed = try self.keep(m.failure) },
        } };
        errdefer self.endJob();

        // The cancel is checked on the clock's Io (Clock.io): the one a wait re-arms it on.
        var outcome = try run.runJob(m, .{ .host = self.host(), .trace = r.trace, .trace_reads = r.trace_reads, .max_steps = r.max_steps, .io = o.clock.io, .cancel = r.cancel });
        switch (outcome) {
            .done => self.store.newSet() catch |e| {
                outcome = .{ .failed = switch (e) {
                    error.OutOfMemory => return error.OutOfMemory,
                    error.TooManySets => ops_results.sets_cap_message,
                    error.TooLarge => ops_results.bytes_cap_message,
                } };
            },
            .failed => |message| outcome = .{ .failed = try self.keep(message) },
            // Upstream's abort (:5815 to :5823): TransmitCancel(true) before the exception, so
            // before the finally's part below (ruling R-canceltx). Every cancel route ends here:
            // the loop's check before an instruction, a cancel a wait re-armed (seen by that
            // check), and error.Canceled from the interface. On the cable it stops a
            // transmission in flight; the next job's beginJob calls TransmitCancel(false).
            .cancelled => _ = o.interface.transmitCancel(true),
            .raised, .not_ported, .step_limit => {},
        }
        self.store.job_status = m.job_status.items;
        const sets = try self.store.finish(.{
            .variant = try bytes1252(self.job_arena.allocator(), stem(self.fileName())),
            .group = try bytes1252(self.job_arena.allocator(), r.group),
            .family = try bytes1252(self.job_arena.allocator(), r.family),
            .object = try bytes1252(self.job_arena.allocator(), objectName(o.program, self.fileName(), job)),
            .job = try bytes1252(self.job_arena.allocator(), job.name),
            .system_results = o.props.systemResults(),
        });
        self.endJob();
        return .{ .outcome = outcome, .sets = sets };
    }

    /// What ExecuteVJob (Net:5887) does before a virtual job's delegate: _resultSets dropped
    /// and a new _resultSetsTemp (the last job's sets are dropped, their room reused), and
    /// BipEcuFile set. Unlike ExecuteJobPrivate it clears neither _resultSysDict nor
    /// _resultJobStatus, so set 0 carries the system results (ergsysi's) and JOBSTATUS of the
    /// last job run: `carried` are the system results the engine holds (ruling R-vjobsys:
    /// engine-wide, as upstream's _resultSysDict, whichever SGBD the last job ran on), copied
    /// over the reset (they may live in this host's job arena); JOBSTATUS is the machine's
    /// (finishVirtualJob). No TransmitCancel, no
    /// table selection or user files touched (ExecuteVJob does neither). The delegate's sets go
    /// into `store` (Store.appendSet), in the job arena. A failure message (null: none) only as
    /// the BipEcuFile set fails, at the config cap; then no set 0 is built, as upstream sets it
    /// before its try.
    pub fn beginVirtualJob(self: *JobHost, carried: []const results.Entry) error{OutOfMemory}!?[]const u8 {
        _ = self.carry.reset(.retain_capacity);
        const kept = try copyEntries(self.carry.allocator(), carried);
        _ = self.job_arena.reset(.retain_capacity);
        self.store.rebase(self.job_arena.allocator());
        self.store.beginJob();
        for (kept) |e| self.store.putSystem(e) catch |err| switch (err) {
            error.OutOfMemory => return error.OutOfMemory,
            error.TooLarge => return ops_results.bytes_cap_message, // they fitted in one job before
        };
        self.options.props.set("BipEcuFile", try bytes1252(self.job_arena.allocator(), stem(self.fileName())), true) catch |e| return switch (e) {
            error.OutOfMemory => error.OutOfMemory,
            error.TooLarge => ops_env.too_large_message,
            error.JobRunning => props.job_running_message, // not for BipEcuFile
            error.NullValue => "Object reference not set to an instance of an object.", // not for a value
        };
        return null;
    }

    /// ExecuteVJob's finally (Net:5911): set 0 for the virtual job `name` (CreateSystemResultDict
    /// with a JobInfo that has no UsesInfo: OBJECT is SgbdFileName's), with the last JOBSTATUS
    /// the machine holds, before the closed sets; BipEcuFile removed. The sets are valid until
    /// the next job begins on the host.
    pub fn finishVirtualJob(self: *JobHost, m: *const Machine, name: []const u8, group: []const u8, family: []const u8) error{OutOfMemory}![]const results.Set {
        const a = self.job_arena.allocator();
        self.store.job_status = m.job_status.items;
        const variant = try bytes1252(a, stem(self.fileName()));
        const sets = try self.store.finish(.{
            .variant = variant,
            .group = try bytes1252(a, group),
            .family = try bytes1252(a, family),
            .object = variant,
            .job = name,
            .system_results = self.options.props.systemResults(),
        });
        self.options.props.set("BipEcuFile", null, true) catch {}; // as endJob: only marks it removed
        return sets;
    }

    /// SgbdFileName: the engine's, else the program's own name.
    fn fileName(self: *const JobHost) []const u8 {
        return self.sgbd_file_name orelse sgbdFileName(self.options.program);
    }

    /// A failure message copied out of the machine (Machine.failFmt's room is reused).
    fn keep(self: *JobHost, message: []const u8) error{OutOfMemory}![]const u8 {
        return self.job_arena.allocator().dupe(u8, message);
    }

    fn exec(ctx: *anyopaque, m: *Machine, op: *const run.Opcode, ins: *const Instruction) run.HostError!void {
        const self: *JobHost = @ptrCast(@alignCast(ctx));
        const o = self.options;
        const group = groups[op.code] orelse return error.NotPorted;
        return switch (group) {
            .results => ops_results.exec(.{ .store = &self.store, .progress = &self.progress, .request_init = &self.request_init, .arena = self.arena }, m, op, ins),
            .tables => ops_tables.exec(.{
                .program = o.program,
                .job = self.job orelse return m.fail("JobHost: a table opcode outside a job"),
                .loader = o.loader,
                .cache = o.cache,
                .selection = &self.selection,
            }, m, op, ins),
            .env => ops_env.exec(.{ .props = o.props, .clock = o.clock }, m, op, ins),
            .files => ops_files.exec(.{ .files = o.files }, m, op, ins),
            // error.Canceled is handed on: the run loop ends the job as cancelled
            // (R-cancelcable, R-cancelhost).
            .iface => ops_iface.exec(.{ .interface = o.interface, .buffers = &self.buffers, .arena = self.arena }, m, op, ins),
        };
    }
};

/// EdInterfaceClass's setter (Net:3066): the config properties Interface and IfhVersion from
/// the interface's InterfaceName and InterfaceVerName. Outside a job.
pub fn setInterface(p: *props.Props, i: iface.Interface) props.SetError!void {
    try p.set("Interface", i.interfaceName(), false);
    try p.set("IfhVersion", i.interfaceVerName(), false);
}

/// A name of the program (container.zig keeps them as UTF-8, decoded from the file's
/// Windows-1252) as the Windows-1252 bytes the results and the config properties hold. ASCII,
/// as every name of the corpora is, is the name itself; a code point Windows-1252 lacks (none
/// can come from a file) is `?`, as Encoding.GetBytes writes it.
pub fn bytes1252(arena: Allocator, utf8: []const u8) error{OutOfMemory}![]const u8 {
    for (utf8) |c| {
        if (c >= 0x80) break;
    } else return utf8;
    var out: std.ArrayList(u8) = .empty;
    const view = std.unicode.Utf8View.init(utf8) catch return arena.dupe(u8, utf8);
    var it = view.iterator();
    while (it.nextCodepoint()) |cp| {
        const b: u8 = for (0..256) |i| {
            if (win1252.decodeByte(@intCast(i)) == cp) break @intCast(i);
        } else '?';
        try out.append(arena, b);
    }
    return out.items;
}

/// The opened file's name, its extension included: SgbdFileName, unless the engine says
/// otherwise (JobHost.sgbd_file_name).
fn sgbdFileName(program: *const container.Program) []const u8 {
    return if (program.units.len > 0) program.units[0].name else "";
}

/// Deep copies of `entries` in `a`.
pub fn copyEntries(a: Allocator, entries: []const results.Entry) error{OutOfMemory}![]results.Entry {
    const out = try a.dupe(results.Entry, entries);
    for (out) |*e| e.* = try copyEntry(a, e.*);
    return out;
}

/// `e` with its name and value copied into `a`.
fn copyEntry(a: Allocator, e: results.Entry) error{OutOfMemory}!results.Entry {
    return .{ .name = try a.dupe(u8, e.name), .type = e.type, .value = switch (e.value) {
        .integer, .real => e.value,
        .text => |t| .{ .text = try a.dupe(u8, t) },
        .binary => |b| .{ .binary = try a.dupe(u8, b) },
    } };
}

/// Path.GetFileNameWithoutExtension: the name after its last `/` (the one separator on Linux
/// and the Mac), up to its last dot. A variant name an IDENTIFIKATION gives may hold a `/`
/// (it opens nothing, but an ENDE runs under it as the SGBD closes).
fn stem(path: []const u8) []const u8 {
    const name = path[if (std.mem.lastIndexOfScalar(u8, path, '/')) |i| i + 1 else 0..];
    return name[0 .. std.mem.lastIndexOfScalar(u8, name, '.') orelse name.len];
}

/// Set 0's OBJECT (CreateSystemResultDict, Net:4620): for a job of a used file,
/// jobInfo.UsesInfo.Name, the name as the uses list writes it (the file was opened as its lower
/// case and .prg, Net:5687); else SgbdFileName without its extension.
fn objectName(program: *const container.Program, file_name: []const u8, job: *const container.Job) []const u8 {
    if (job.unit == 0 or job.unit >= program.units.len) return stem(file_name);
    const file = program.units[job.unit].name;
    for (program.units[0].uses) |u| {
        if (file.len == u.len + ".prg".len and win1252.eqlIgnoreCase(file[0..u.len], u) and std.mem.endsWith(u8, file, ".prg")) return u;
    }
    return stem(file);
}

// ---- tests ---------------------------------------------------------------------------------

const testing = std.testing;
const best_asm = @import("../testing/best_asm.zig");
const SgbdBuilder = @import("../testing/sgbd_builder.zig").SgbdBuilder;
const FilesLoader = @import("../testing/trace_follow.zig").FilesLoader;
const no_files = @import("../testing/no_files.zig");
const iface_offline = @import("iface_offline.zig");
const errors = @import("errors.zig");
const reg = best_asm.reg;

fn str(comptime s: []const u8) best_asm.Arg {
    return .{ .imm_str = s ++ "\x00" };
}

/// t.prg, built from `jobs` (name and code), opened on an offline interface with a fixed clock,
/// a JobHost on it and a fresh machine. User files open nothing unless `files` is replaced.
const Rig = struct {
    arena: std.heap.ArenaAllocator,
    shared: machine.SharedMemory,
    m: Machine,
    loader: FilesLoader,
    program: container.Program,
    cache: ops_tables.Cache,
    props: props.Props,
    files: files.Files,
    fixed: clock.Fixed,
    system: clock.System = .{ .io = std.Io.failing },
    rec: RecordingInterface,
    host: JobHost,

    const Job = struct { name: []const u8, code: []const u8 };

    fn create(jobs: []const Job) !*Rig {
        const t = try testing.allocator.create(Rig);
        errdefer testing.allocator.destroy(t);
        t.* = undefined;
        t.arena = .init(testing.allocator);
        errdefer t.arena.deinit();
        const a = t.arena.allocator();
        var b: SgbdBuilder = .init(a);
        for (jobs) |j| _ = b.job(j.name, "", j.code);
        _ = b.table("TAB", &.{ &.{ "A", "B" }, &.{ "1", "2" } });
        const file = try a.alloc(FilesLoader.File, 1);
        file[0] = .{ .name = "t.prg", .data = b.build() };
        t.loader = .{ .files = file };
        var diag: container.Diagnostic = .{};
        t.program = try container.open(a, t.loader.loader(), "t", &diag);
        t.cache = try .init(a, &t.program);
        t.props = try .init(a, "/ecu");
        t.files = .init(a, no_files.io, std.Io.Dir.cwd(), "");
        t.fixed = .{ .gpa = a, .local = .{ .year = 2026, .month = 12, .day = 5, .hour = 12, .minute = 0, .second = 0, .ticks_ms = 0 } };
        t.rec = .init(false);
        t.shared = .init(a);
        t.m = try .init(a, &t.shared);
        t.host = .init(a, .{
            .program = &t.program,
            .loader = t.loader.loader(),
            .cache = &t.cache,
            .props = &t.props,
            .files = &t.files,
            .clock = t.fixed.clock(),
            .interface = t.rec.interface(),
        });
        return t;
    }

    fn destroy(t: *Rig) void {
        t.files.deinit();
        t.arena.deinit();
        testing.allocator.destroy(t);
    }

    fn job(t: *Rig, name: []const u8) *const container.Job {
        return t.program.job(name).?;
    }

    fn run(t: *Rig, name: []const u8) !Ended {
        return t.host.runJob(&t.m, t.job(name), .{});
    }
};

fn code(a: Allocator) best_asm.Asm {
    return .init(a);
}

test "the JobHost handles exactly the 71 host opcodes of run.zig's table, each in one ops file" {
    const lists = [_][]const []const u8{ &ops_results.mnemonics, &ops_tables.mnemonics, &ops_env.mnemonics, &ops_files.mnemonics, &ops_iface.mnemonics };
    try testing.expectEqual(71, 15 + 8 + 17 + 8 + 23);
    try testing.expectEqual(15, ops_results.mnemonics.len);
    try testing.expectEqual(8, ops_tables.mnemonics.len);
    try testing.expectEqual(17, ops_env.mnemonics.len);
    try testing.expectEqual(8, ops_files.mnemonics.len);
    try testing.expectEqual(23, ops_iface.mnemonics.len);
    var hosts: usize = 0;
    for (0..operand.opcode_count) |c| {
        const op = run.opcode(@intCast(c)).?;
        var in: usize = 0;
        for (lists) |l| {
            for (l) |n| in += @intFromBool(std.mem.eql(u8, n, op.mnemonic));
        }
        if (op.kind == .host) {
            hosts += 1;
            errdefer std.debug.print("{s}: in {d} ops files\n", .{ op.mnemonic, in });
            try testing.expectEqual(1, in);
            try testing.expect(groups[c] != null);
        } else {
            try testing.expectEqual(0, in);
            try testing.expectEqual(null, groups[c]);
        }
    }
    try testing.expectEqual(71, hosts);
    // Every listed mnemonic is a host entry (counted once each above, so 71 in all).
    var total: usize = 0;
    for (lists) |l| total += l.len;
    try testing.expectEqual(71, total);
}

test "beginJob clears results, progress, the table selection and open files, and sets BipEcuFile; endJob removes it" {
    // ExecuteJobPrivate, Net:5765 to :5790, and its finally, :5873 to :5882.
    const io = testing.io;
    var tmp = testing.tmpDir(.{ .iterate = true });
    defer tmp.cleanup();
    try tmp.dir.writeFile(io, .{ .sub_path = "f.txt", .data = "x\n" });
    const ecu_path = try tmp.dir.realPathFileAlloc(io, ".", testing.allocator);
    defer testing.allocator.free(ecu_path);

    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var j = code(arena.allocator());
    const t = try Rig.create(&.{.{ .name = "J", .code = j.op("eoj", .none, .none).bytes() }});
    defer t.destroy();
    t.files = .init(t.arena.allocator(), io, tmp.dir, ecu_path);
    try t.props.set("EcuPath", ecu_path, false);
    const h = &t.host;

    // What a job before it left.
    try h.store.put(.{ .name = "OLD", .type = .S, .value = .{ .text = "x" } });
    try h.store.putSystem(.{ .name = "OLDSYS", .type = .S, .value = .{ .text = "x" } });
    try h.store.newSet();
    try h.store.put(.{ .name = "OPEN", .type = .S, .value = .{ .text = "x" } });
    h.store.job_status = "OLD";
    try h.progress.setText(t.arena.allocator(), "half");
    h.progress.pos = 5;
    h.progress.range = 10;
    h.selection = .{ .file = .{ .unit = 0 }, .table = 0, .row = 1 };
    _ = try t.files.open(try std.mem.concat(t.arena.allocator(), u8, &.{ ecu_path, "/f.txt" }));
    try testing.expect(t.files.slots[0] != null);

    try h.beginJob(t.job("J"));
    try testing.expectEqual(0, h.store.open.count());
    try testing.expectEqual(0, h.store.system.count());
    try testing.expectEqual(0, h.store.sets.items.len);
    try testing.expectEqualStrings("", h.store.job_status);
    try testing.expectEqualStrings("", h.progress.text);
    try testing.expectEqual(-1, h.progress.pos);
    try testing.expectEqual(-1, h.progress.range);
    try testing.expectEqual(tables.Selection{}, h.selection);
    for (t.files.slots) |s| try testing.expectEqual(null, s);
    try testing.expectEqualStrings("t", t.props.get("BipEcuFile", .operation).?);
    // The user files' Ecu path is the EcuPath an opcode reads.
    try testing.expectEqualStrings(t.props.get("EcuPath", .operation).?, t.files.ecu_path);
    try testing.expectEqual(t.job("J"), h.job.?);

    h.selection = .{ .file = .{ .unit = 0 }, .table = 0, .row = 1 };
    _ = try t.files.open(try std.mem.concat(t.arena.allocator(), u8, &.{ ecu_path, "/f.txt" }));
    h.endJob();
    try testing.expectEqual(null, t.props.get("BipEcuFile", .operation));
    try testing.expectEqual(tables.Selection{}, h.selection);
    for (t.files.slots) |s| try testing.expectEqual(null, s);
    try testing.expectEqual(null, h.job);
}

test "a job's open files are closed when the next job starts, and at its end" {
    // Ruling F10: CloseAllUserFiles at each job's start (Net:5790) and in its finally (:5874).
    // OPEN leaves its file open (no fclose); the end closes it, so the next job's first fopen
    // gets handle 0 again. A file a caller opened between jobs is closed by the next start.
    const io = testing.io;
    var tmp = testing.tmpDir(.{ .iterate = true });
    defer tmp.cleanup();
    try tmp.dir.writeFile(io, .{ .sub_path = "f.txt", .data = "x\n" });
    const ecu_path = try tmp.dir.realPathFileAlloc(io, ".", testing.allocator);
    defer testing.allocator.free(ecu_path);
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var j = code(a);
    _ = j.op("cfgsg", .{ .reg_s = reg.S1 }, str("EcuPath"))
        .op("scat", .{ .reg_s = reg.S1 }, str("/f.txt"))
        .op("fopen", .{ .reg_i = reg.I0 }, .{ .reg_s = reg.S1 })
        .op("ergi", str("HANDLE"), .{ .reg_i = reg.I0 })
        .op("eoj", .none, .none);
    const t = try Rig.create(&.{.{ .name = "OPEN", .code = j.bytes() }});
    defer t.destroy();
    t.files = .init(a, io, tmp.dir, ecu_path);
    try t.props.set("EcuPath", ecu_path, false);

    for (0..2) |_| {
        const e = try t.run("OPEN");
        try testing.expectEqual(run.Outcome.done, e.outcome);
        try testing.expectEqual(0, e.sets.?[1].get("HANDLE").?.value.integer);
        for (t.files.slots) |s| try testing.expectEqual(null, s);
    }
    // Opened between jobs (as no caller does today): the next job's start closes it.
    _ = try t.files.open(try std.mem.concat(a, u8, &.{ ecu_path, "/f.txt" }));
    _ = try t.files.open(try std.mem.concat(a, u8, &.{ ecu_path, "/f.txt" }));
    const e = try t.run("OPEN");
    try testing.expectEqual(0, e.sets.?[1].get("HANDLE").?.value.integer);
}

test "R-fopenpath: a whole job opens a file through the EcuPath cfgsg gives it, and reads it" {
    // Files.ecu_path is the exact bytes cfgsg hands the job, so EcuPath + "/" + a name in the
    // folder is opened; any other EcuPath than the folder's would make every fopen BIP-0006.
    const io = testing.io;
    var tmp = testing.tmpDir(.{ .iterate = true });
    defer tmp.cleanup();
    try tmp.dir.writeFile(io, .{ .sub_path = "fixture.txt", .data = "line one\nline two\n" });
    const ecu_path = try tmp.dir.realPathFileAlloc(io, ".", testing.allocator);
    defer testing.allocator.free(ecu_path);
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var j = code(a);
    _ = j.op("cfgsg", .{ .reg_s = reg.S1 }, str("EcuPath"))
        .op("scat", .{ .reg_s = reg.S1 }, str("/fixture.txt"))
        .op("fopen", .{ .reg_i = reg.I0 }, .{ .reg_s = reg.S1 })
        .op("freadln", .{ .reg_s = reg.S2 }, .{ .reg_i = reg.I0 })
        .op("ergs", str("LINE1"), .{ .reg_s = reg.S2 })
        .op("eoj", .none, .none);
    const t = try Rig.create(&.{.{ .name = "READ", .code = j.bytes() }});
    defer t.destroy();
    // The user files are made with no Ecu path, which opens nothing: the job's open works only
    // because the JobHost hands them the EcuPath the job reads.
    t.files = .init(a, io, tmp.dir, "");
    try t.props.set("EcuPath", ecu_path, false);
    const e = try t.run("READ");
    try testing.expectEqual(run.Outcome.done, e.outcome);
    try testing.expectEqualStrings("line one", e.sets.?[1].get("LINE1").?.value.text);
    try testing.expectEqualStrings(ecu_path, t.files.ecu_path);
}

test "R-jobstatus: set 0's JOBSTATUS is eoj's status, copied; with SystemResults 0 there is none" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var j = code(a);
    _ = j.op("move", .{ .reg_s = reg.S0 }, str("FROM_S0"))
        .op("eoj", .{ .reg_s = reg.S0 }, .none);
    var k = code(a);
    _ = k.op("eoj", str("IMMEDIATE"), .none);
    var n = code(a);
    _ = n.op("eoj", .none, .none);
    const t = try Rig.create(&.{ .{ .name = "REG", .code = j.bytes() }, .{ .name = "IMM", .code = k.bytes() }, .{ .name = "NONE", .code = n.bytes() } });
    defer t.destroy();
    // Each job's set 0 holds its own status, not the last job's. (A job's sets live until the
    // next job begins, so each is read before the next runs.)
    const reg_sets = (try t.run("REG")).sets.?;
    try testing.expectEqualStrings("FROM_S0", reg_sets[0].get("JOBSTATUS").?.value.text);
    try testing.expectEqualStrings("REG", reg_sets[0].get("JOBNAME").?.value.text);
    try testing.expectEqualStrings("T", reg_sets[0].get("VARIANTE").?.value.text);
    try testing.expectEqualStrings("t", reg_sets[0].get("OBJECT").?.value.text);
    try testing.expectEqualStrings("IMMEDIATE", (try t.run("IMM")).sets.?[0].get("JOBSTATUS").?.value.text);
    try testing.expectEqualStrings("", (try t.run("NONE")).sets.?[0].get("JOBSTATUS").?.value.text);
    try t.props.set("SystemResults", "0", false);
    try testing.expectEqual(null, (try t.run("IMM")).sets.?[0].get("JOBSTATUS"));
}

/// The loop body of the set-cap test: a result, a set closed, L0 counted down.
fn storeAndClose(x: *best_asm.Asm) *best_asm.Asm {
    return x.op("ergb", str("X"), .{ .imm8 = 1 })
        .op("enewset", .none, .none)
        .op("subb", .{ .reg_l = reg.L0 }, .{ .imm32 = 1 });
}

test "R-endcap: a job that ends with an open set and the set cap reached fails with the cap's message; set 0 is still built" {
    // Upstream closes the open set at eoj with no cap (Net:5856); here max_sets closed sets are
    // the most, so the end's newSet fails the job (README D17).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var body = code(a);
    const back: i32 = -@as(i32, @intCast(storeAndClose(&body).bytes().len + 6)); // jnz's own 6 bytes
    var j = code(a);
    _ = storeAndClose(j.op("move", .{ .reg_l = reg.L0 }, .{ .imm32 = results.max_sets }))
        .op("jnz", .{ .imm32 = @bitCast(back) }, .none)
        .op("ergb", str("Y"), .{ .imm8 = 1 })
        .op("eoj", .none, .none);
    // The same, ending with no open set: no failure at the cap itself.
    var k = code(a);
    _ = storeAndClose(k.op("move", .{ .reg_l = reg.L0 }, .{ .imm32 = results.max_sets }))
        .op("jnz", .{ .imm32 = @bitCast(back) }, .none)
        .op("eoj", .none, .none);
    const t = try Rig.create(&.{ .{ .name = "OVER", .code = j.bytes() }, .{ .name = "AT", .code = k.bytes() } });
    defer t.destroy();
    const over = try t.run("OVER");
    try testing.expectEqualStrings(ops_results.sets_cap_message, over.outcome.failed);
    try testing.expectEqual(results.max_sets + 1, over.sets.?.len);
    try testing.expectEqual(results.max_sets, over.sets.?[0].get("SAETZE").?.value.integer);
    const at = try t.run("AT");
    try testing.expectEqual(run.Outcome.done, at.outcome);
    try testing.expectEqual(results.max_sets + 1, at.sets.?.len);
}

test "R-compat: Machine.compat_mode follows a CompatMode set through the API before each job" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var j = code(arena.allocator());
    _ = j.op("eoj", .none, .none);
    const t = try Rig.create(&.{.{ .name = "J", .code = j.bytes() }});
    defer t.destroy();
    try testing.expectEqual(1, t.m.compat_mode);
    try t.props.set("CompatMode", "0", false);
    _ = try t.run("J");
    try testing.expectEqual(0, t.m.compat_mode);
    try t.props.set("CompatMode", "1", false);
    _ = try t.run("J");
    try testing.expectEqual(1, t.m.compat_mode);
}

test "R-tabsel: the table selection is closed at each job's start and end" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    // SEL selects TAB and leaves it; ROWS stores the selection's row count, header included
    // (TAB's 2), or 0 with no table selected (OpTabrows).
    var sel = code(a);
    _ = sel.op("tabset", str("TAB"), .none).op("eoj", .none, .none);
    var rows = code(a);
    _ = rows.op("tabrows", .{ .reg_l = reg.L0 }, .none)
        .op("ergl", str("ROWS"), .{ .reg_l = reg.L0 })
        .op("eoj", .none, .none);
    var both = code(a);
    _ = both.op("tabset", str("TAB"), .none)
        .op("tabrows", .{ .reg_l = reg.L0 }, .none)
        .op("ergl", str("ROWS"), .{ .reg_l = reg.L0 })
        .op("eoj", .none, .none);
    const t = try Rig.create(&.{ .{ .name = "SEL", .code = sel.bytes() }, .{ .name = "ROWS", .code = rows.bytes() }, .{ .name = "BOTH", .code = both.bytes() } });
    defer t.destroy();
    try testing.expectEqual(2, (try t.run("BOTH")).sets.?[1].get("ROWS").?.value.integer);
    // The end closes SEL's selection.
    try testing.expectEqual(run.Outcome.done, (try t.run("SEL")).outcome);
    try testing.expectEqual(tables.Selection{}, t.host.selection);
    try testing.expectEqual(0, (try t.run("ROWS")).sets.?[1].get("ROWS").?.value.integer);
    // A selection left from before is closed at the next start.
    t.host.selection = .{ .file = null, .table = 0, .row = -1 };
    try testing.expectEqual(0, (try t.run("ROWS")).sets.?[1].get("ROWS").?.value.integer);
}

test "R-failmsg: a job's failure message is the host's copy, not the machine's reused room" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var j = code(arena.allocator());
    _ = j.op("waitex", .{ .imm32 = 0x80000000 }, .none).op("eoj", .none, .none);
    const t = try Rig.create(&.{.{ .name = "J", .code = j.bytes() }});
    defer t.destroy();
    const e = try t.run("J");
    const want = "millisecondsTimeout ('-2147483648') must be greater than or equal to '-1'.";
    try testing.expectEqualStrings(want, e.outcome.failed);
    // The machine's room is written by the next failFmt.
    t.m.failFmt("another message {d}", .{1}) catch {};
    try testing.expectEqualStrings(want, e.outcome.failed);
    // A failed job still has set 0, and no open set closed.
    try testing.expectEqual(1, e.sets.?.len);
}

test "a table opcode given to the host outside a job fails, and touches no table" {
    // The run loop calls the host only inside runJob, between beginJob and endJob, so the
    // host's own guard is reached here by calling its exec directly.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var j = code(arena.allocator());
    _ = j.op("eoj", .none, .none);
    const t = try Rig.create(&.{.{ .name = "J", .code = j.bytes() }});
    defer t.destroy();
    var c = code(arena.allocator());
    _ = c.op("tabset", .{ .imm_str = "TAB\x00" }, .none);
    const r = try operand.TestRig.of(&c);
    defer r.destroy();
    const i = try r.next();
    try testing.expectEqual(null, t.host.job);
    try testing.expectError(error.Failed, JobHost.exec(&t.host, &r.m, run.opcode(i.opcode).?, &i));
    try testing.expectEqualStrings("JobHost: a table opcode outside a job", r.m.failure);
    try testing.expectEqual(tables.Selection{}, t.host.selection);
}

test "a job that fails before its loop has no result sets, as upstream's ResultSets stays null" {
    // ArrayMaxBufSize past the string register cap (Machine.beginJob) comes before
    // ExecuteJobPrivate's try (Net:5786), so its finally never builds set 0.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var j = code(arena.allocator());
    _ = j.op("eoj", .none, .none);
    const t = try Rig.create(&.{.{ .name = "J", .code = j.bytes() }});
    defer t.destroy();
    const units = @constCast(t.program.units);
    units[0].string_size = Machine.string_size_cap + 1;
    const e = try t.run("J");
    try testing.expect(e.outcome == .failed);
    try testing.expectEqual(null, e.sets);
}

/// An offline interface that records each TransmitCancel, with whether a job was running at
/// the call (BipEcuFile set: between beginJob and endJob), and whose InterfaceConnect returns
/// error.Canceled when `cancel_connect` is set, as a cable read would when the job is cancelled
/// while it waits. Every other member is the offline interface's, which reads no ctx (the
/// offline interface has no state), so the recorder is the ctx of them all.
const RecordingInterface = struct {
    vtable: iface.VTable,
    base: *const iface.VTable,
    cancel_connect: bool,
    props: ?*const props.Props = null,
    calls: [8]Call = undefined,
    n: usize = 0,

    const Call = struct { cancel: bool, in_job: bool };

    fn init(cancel_connect: bool) RecordingInterface {
        var o: iface_offline.Offline = .{};
        const base = o.interface().vtable;
        var v = base.*;
        v.connect = connect;
        v.transmit_cancel = transmitCancel;
        return .{ .vtable = v, .base = base, .cancel_connect = cancel_connect };
    }

    fn interface(self: *RecordingInterface) iface.Interface {
        return .{ .ctx = self, .vtable = &self.vtable };
    }

    fn of(ctx: *anyopaque) *RecordingInterface {
        return @ptrCast(@alignCast(ctx));
    }

    fn connect(ctx: *anyopaque, m: *Machine) iface.Error!bool {
        const self = of(ctx);
        if (self.cancel_connect) return error.Canceled;
        return self.base.connect(ctx, m);
    }

    fn transmitCancel(ctx: *anyopaque, cancel: bool) bool {
        const self = of(ctx);
        const in_job = if (self.props) |p| p.get("BipEcuFile", .operation) != null else false;
        if (self.n < self.calls.len) self.calls[self.n] = .{ .cancel = cancel, .in_job = in_job };
        self.n += 1;
        return true;
    }

    fn recorded(self: *const RecordingInterface) []const Call {
        return self.calls[0..@min(self.n, self.calls.len)];
    }
};

/// The three ways a job is cancelled (ruling R-canceltx).
const CancelRoute = enum {
    /// error.Canceled from the interface (R-cancelcable, R-cancelhost): xconnect.
    interface,
    /// The run loop's check before an instruction (AbortJobFunc's place, :5815): a job that
    /// loops for ever until the cancel.
    instruction,
    /// A cancel taken by a wait and re-armed (R-clockhost): waitex for the longest wait.
    wait,
    /// A cancel delivered inside fopen's Io (R-fopencancel): handed on by the open, never
    /// BIP-0006. Injected there, so it lands inside the open every time.
    file,
};

/// std.testing.io whose second file open answers error.Canceled at its stat, as the stat does when
/// the task's cancel request is delivered to it; the first open, and every other member, is
/// testing.io's.
const SecondOpenCanceled = struct {
    var opens: usize = 0;

    fn io(vtable: *std.Io.VTable) std.Io {
        opens = 0;
        vtable.* = testing.io.vtable.*;
        vtable.fileStat = stat;
        return .{ .userdata = testing.io.userdata, .vtable = vtable };
    }

    /// The open is a plain openat (files.zig's readEntry): its stat of what it opened is the
    /// open's first Io call after it, one per open.
    fn stat(userdata: ?*anyopaque, file: std.Io.File) std.Io.File.StatError!std.Io.File.Stat {
        opens += 1;
        if (opens == 2) return error.Canceled;
        return testing.io.vtable.fileStat(userdata, file);
    }
};

fn cancelledJob(t: *Rig) !run.Outcome {
    return (try t.run("J")).outcome;
}

test "R-canceltx: every cancel route calls TransmitCancel(true) before the job's end, and the next job starts clean" {
    // Upstream's abort (EdiabasNet.cs:5815 to :5823): TransmitCancel(true), then the exception,
    // whose finally closes the tables and files, builds set 0 and removes BipEcuFile; the next
    // job's start calls TransmitCancel(false) (:5757). J opens a file, selects TAB and stores
    // BEFORE, then is cancelled; N, on the same host, must see none of it: handle 0 again
    // (files closed), no table selected (ROWS 0), only its own results. On the instruction and
    // wait routes the cancel may land anywhere in J, its fopen included: since R-fopencancel a
    // cancel inside the open ends the job cancelled too, so the outcome does not depend on where
    // it lands; the file route lands it inside the open every time.
    const io = testing.io;
    var tmp = testing.tmpDir(.{ .iterate = true });
    defer tmp.cleanup();
    try tmp.dir.writeFile(io, .{ .sub_path = "f.txt", .data = "x\n" });
    const ecu_path = try tmp.dir.realPathFileAlloc(io, ".", testing.allocator);
    defer testing.allocator.free(ecu_path);
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var vtable: std.Io.VTable = undefined;
    for (std.enums.values(CancelRoute)) |route| {
        errdefer std.debug.print("route {s}\n", .{@tagName(route)});
        var j = code(a);
        _ = j.op("cfgsg", .{ .reg_s = reg.S1 }, str("EcuPath"))
            .op("scat", .{ .reg_s = reg.S1 }, str("/f.txt"))
            .op("fopen", .{ .reg_i = reg.I0 }, .{ .reg_s = reg.S1 })
            .op("tabset", str("TAB"), .none)
            .op("ergb", str("BEFORE"), .{ .imm8 = 1 });
        _ = switch (route) {
            .interface => j.op("xconnect", .none, .none),
            .instruction => j.op("jump", .{ .imm32 = @bitCast(@as(i32, -6)) }, .none), // itself
            .wait => j.op("waitex", .{ .imm32 = clock.max_wait_ms }, .none),
            .file => j.op("fopen", .{ .reg_i = reg.I1 }, .{ .reg_s = reg.S1 }),
        };
        _ = j.op("ergb", str("AFTER"), .{ .imm8 = 1 }).op("eoj", .none, .none);
        var n = code(a);
        _ = n.op("cfgsg", .{ .reg_s = reg.S1 }, str("EcuPath"))
            .op("scat", .{ .reg_s = reg.S1 }, str("/f.txt"))
            .op("fopen", .{ .reg_i = reg.I0 }, .{ .reg_s = reg.S1 })
            .op("ergi", str("HANDLE"), .{ .reg_i = reg.I0 })
            .op("tabrows", .{ .reg_l = reg.L0 }, .none)
            .op("ergl", str("ROWS"), .{ .reg_l = reg.L0 })
            .op("eoj", .none, .none);
        const t = try Rig.create(&.{ .{ .name = "J", .code = j.bytes() }, .{ .name = "N", .code = n.bytes() } });
        defer t.destroy();
        t.files = .init(a, io, tmp.dir, ecu_path);
        try t.props.set("EcuPath", ecu_path, false);
        t.rec.props = &t.props;
        t.rec.cancel_connect = route == .interface;
        t.system = .{ .io = io };
        t.host.options.clock = t.system.clock();

        // J's first fopen opens (handle 0); the cancel lands in its second.
        if (route == .file) t.files.io = SecondOpenCanceled.io(&vtable);
        const outcome = switch (route) {
            .interface, .file => try cancelledJob(t),
            .instruction, .wait => blk: {
                var f = try io.concurrent(cancelledJob, .{t});
                break :blk try f.cancel(io);
            },
        };
        try testing.expectEqual(run.Outcome.cancelled, outcome);
        // TransmitCancel(false) at the start, before BipEcuFile is set; TransmitCancel(true) at
        // the cancel, the job still running (BipEcuFile set: before the finally's part).
        const C = RecordingInterface.Call;
        try testing.expectEqualSlices(C, &.{ .{ .cancel = false, .in_job = false }, .{ .cancel = true, .in_job = true } }, t.rec.recorded());
        try testing.expectEqual(null, t.props.get("BipEcuFile", .operation));
        for (t.files.slots) |s| try testing.expectEqual(null, s);
        try testing.expectEqual(tables.Selection{}, t.host.selection);

        t.rec.cancel_connect = false;
        t.files.io = io;
        const e = try t.run("N");
        try testing.expectEqual(run.Outcome.done, e.outcome);
        try testing.expectEqualSlices(C, &.{ .{ .cancel = false, .in_job = false }, .{ .cancel = true, .in_job = true }, .{ .cancel = false, .in_job = false } }, t.rec.recorded());
        try testing.expectEqual(2, e.sets.?.len);
        try testing.expectEqual(1, e.sets.?[0].get("SAETZE").?.value.integer);
        try testing.expectEqual(0, e.sets.?[1].get("HANDLE").?.value.integer);
        try testing.expectEqual(0, e.sets.?[1].get("ROWS").?.value.integer);
        try testing.expectEqual(null, e.sets.?[1].get("BEFORE"));
        try testing.expectEqual(null, e.sets.?[1].get("AFTER"));
    }
}

test "R-cancelhost: error.Canceled from the interface ends a whole job as cancelled, never as an EDIABAS error or a failure" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var j = code(a);
    _ = j.op("ergb", str("BEFORE"), .{ .imm8 = 1 })
        .op("xconnect", .none, .none)
        .op("ergb", str("AFTER"), .{ .imm8 = 1 })
        .op("eoj", .none, .none);
    const t = try Rig.create(&.{.{ .name = "J", .code = j.bytes() }});
    defer t.destroy();
    t.rec.cancel_connect = true;
    var out: std.Io.Writer.Allocating = .init(a);
    const e = try t.host.runJob(&t.m, t.job("J"), .{ .trace = &out.writer });
    try testing.expectEqual(run.Outcome.cancelled, e.outcome);
    try testing.expectEqual(errors.err_none, t.m.error_last);
    try testing.expect(std.mem.indexOf(u8, out.written(), "SetError") == null);
    try testing.expect(std.mem.endsWith(u8, out.written(), ": xconnect\n"));
    // Set 0 is built (the finally runs for an abort too); the open set, BEFORE, is lost.
    try testing.expectEqual(1, e.sets.?.len);
    try testing.expectEqual(null, t.props.get("BipEcuFile", .operation));
}

fn cancelledWait(io: std.Io) !run.Outcome {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var j = code(arena.allocator());
    _ = j.op("waitex", .{ .imm32 = clock.max_wait_ms }, .none)
        .op("ergb", str("AFTER"), .{ .imm8 = 1 })
        .op("eoj", .none, .none);
    const t = try Rig.create(&.{.{ .name = "J", .code = j.bytes() }});
    defer t.destroy();
    t.system = .{ .io = io };
    t.host.options.clock = t.system.clock();
    // No Run.io: the cancel is checked on the clock's own Io, so it cannot be left out.
    return (try t.run("J")).outcome;
}

test "R-clockhost: a cancel that arrives during a wait ends the job as cancelled at the next instruction" {
    // clock.System re-arms the cancel the sleep took (Io.recancel); the run loop's check before
    // the next instruction, on the clock's Io (Clock.io), sees it. The cancel may arrive before
    // the wait or during it; either way the job ends cancelled at once (a lost cancel would
    // wait 60 s and end the job done).
    var f = try testing.io.concurrent(cancelledWait, .{testing.io});
    try testing.expectEqual(run.Outcome.cancelled, try f.cancel(testing.io));
}

test "a host's memory does not grow from job to job: a job's results live until the next job begins" {
    // Upstream keeps across jobs only the results request (ResultsRequests) and _requestInit;
    // _resultSets is dropped at the next job's start (:5768). The host's own arena (here
    // `own`) holds the request; each job's results, set 0 and failure message live in the job
    // arena, reset at each start. 200 jobs, each with its request set again as Program.cs sets
    // it, 40 results, a set closed and a failure, take no more than the first 20 did.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var j = code(a);
    _ = j.op("move", .{ .reg_l = reg.L0 }, .{ .imm32 = 40 });
    var body = code(a);
    const back: i32 = -@as(i32, @intCast(storeAndClose(&body).bytes().len + 6));
    _ = storeAndClose(&j)
        .op("jnz", .{ .imm32 = @bitCast(back) }, .none)
        .op("ergs", str("TEXT"), str("some text to keep"))
        .op("waitex", .{ .imm32 = 0x80000000 }, .none) // fails: a kept message (R-failmsg)
        .op("eoj", .none, .none);
    const t = try Rig.create(&.{.{ .name = "J", .code = j.bytes() }});
    defer t.destroy();
    var own = std.heap.ArenaAllocator.init(testing.allocator);
    defer own.deinit();
    t.host = .init(own.allocator(), t.host.options);
    var after_20: usize = 0;
    for (0..200) |i| {
        try t.host.store.setRequests("X;TEXT;OTHER");
        const e = try t.run("J");
        try testing.expect(e.outcome == .failed);
        try testing.expectEqual(41, e.sets.?.len);
        if (i == 19) after_20 = own.queryCapacity();
    }
    try testing.expectEqual(after_20, own.queryCapacity());
}

test "setInterface: Interface and IfhVersion are the interface's names" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var p: props.Props = try .init(arena.allocator(), "/ecu");
    var o: iface_offline.Offline = .{};
    try setInterface(&p, o.interface());
    try testing.expectEqualStrings("OFFLINE", p.get("Interface", .operation).?);
    try testing.expectEqualStrings("offline interface (no IFH)", p.get("IfhVersion", .operation).?);
}
