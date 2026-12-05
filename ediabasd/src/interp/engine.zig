//! The engine: EdiabasNet's job-level state above the job host (host.zig), ported 1:1 from
//! EdiabasNet.cs. It names an SGBD (ResolveSgbdFile, Net:5321), opens it when a job needs it
//! (OpenSgbdFs, Net:3926: the file, the files it uses, its table list), runs a job
//! (ExecuteJob, Net:5716, and ExecuteJobPrivate(jobName, recursive), Net:5604) with
//! INITIALISIERUNG before the first one (ExecuteInitJob, Net:5463, while _requestInit is set),
//! and ENDE when the SGBD closes (CloseSgbdFs, Net:3960, and ExecuteExitJob, Net:5507): when a
//! job finds the SGBD changed or a config property asked for a close, and at close().
//!
//! The job itself, from TransmitCancel(false) to set 0 (ExecuteJobPrivate(fs, jobInfo,
//! recursive), Net:5750), is JobHost.runJob's; the engine calls it and does not port it again
//! (ruling R-enginehost).
//!
//! Upstream's instance state, and where it lives here:
//! - _sgbdFs, _usesInfos, _versionInfos, _jobInfos, _tableInfos: `open` (an Open: the program,
//!   its table cache, made at the open as ReadAllTables runs there (ruling R-tabcache), and the
//!   JobHost, which holds _requestInit, the results and the user files' handles for its jobs).
//! - _sgbdFileName, _groupName, _familyName, _sgbdFileResolveLast: `sgbd_file_name`,
//!   `group_name`, `family_name`, `resolve_last`. Machine.error_set tells the engine that
//!   SetError emptied _sgbdFileResolveLast (Net:4156).
//! - _closeSgbdFs: Props.close_sgbd (the config properties set it too); ClearGroupMapping asked
//!   for by EcuPath: Props.clear_groups, acted on before the next resolve (ruling R-propflags).
//! - _argInfo, _argInfoStd: `args`, `std_args` (Windows-1252 bytes; ArgString's text is
//!   encoded as Encoding.GetBytes does). _jobStd is the kind a job runs as; _jobStdExit is
//!   `std_exit`.
//! - _resultSets: `result_sets`, what resultSets() gives (ruling F8).
//! - _configDict: `config` (props.zig); _userFilesArray: `user_files` (files.zig); the
//!   registers and the rest of the machine: `m`; EdInterfaceClass: Options.interface.
//!
//! Lifetimes (ruling R-resultlife): a job's results live in its JobHost's job arena until the
//! next job begins on that host. The engine reads INITIALISIERUNG's DONE before it runs the own
//! job, and when the open SGBD's memory is reused (the next open) it first copies the result
//! sets resultSets() still gives into memory of its own, so they stay what upstream's
//! ResultSets would give: the last job's, whatever ran since. A failure message the engine
//! returns is its own copy (ruling R-failmsg). Both are valid until the next call that runs a
//! job (executeJob, close, resolveSgbd of a group file once task 11 resolves them).
//!
//! The Ecu folder (README D24): the engine serves the folder it is made with
//! (Options.ecu_path: the loader's and the user files' folder). Upstream reads EcuPath at each
//! open, so an EcuPath the API sets to another folder would open SGBDs and user files there.
//! Here one byte-equal comparison decides (ruling R-ecupathone): while _ecuPath or the config's
//! EcuPath (one the API set, or a refused cfgis left) is not exactly the folder's path, the
//! open SGBD closes, no SGBD resolves or opens, and so no job runs and no user file opens
//! (host.Options.ecu_folder checks the same for each job's user files).

const std = @import("std");
const machine = @import("machine.zig");
const container = @import("container.zig");
const errors = @import("errors.zig");
const results = @import("results.zig");
const props_mod = @import("props.zig");
const files = @import("files.zig");
const clock = @import("clock.zig");
const iface = @import("iface.zig");
const run = @import("run.zig");
const host = @import("host.zig");
const ops_tables = @import("ops_tables.zig");
const win1252 = @import("../win1252.zig");
const Allocator = std.mem.Allocator;
const Machine = machine.Machine;

/// A job's arguments as the API sets them: ArgString (text, encoded as Windows-1252 bytes; ""
/// is none) or ArgBinary (the bytes as they are).
pub const Args = union(enum) { text: []const u8, binary: []const u8 };

/// How a job failed. `raised`: an EDIABAS error ended it (errorLast() names it too). `failed`:
/// any other exception, with a message (the engine's copy, valid until the next call that runs
/// a job). `cancelled`: Options.cancel was set, or the task's cancel request arrived, before an
/// instruction or inside an opcode that waits (AbortJobFunc's "executeJob aborted"). `step_limit`:
/// Options.max_steps instructions ran without the job ending (a bound upstream lacks; ruling
/// F14 gives it its own variant; README D25).
pub const Failure = union(enum) { raised: errors.Code, failed: []const u8, cancelled, step_limit };

/// What executeJob gives: the result sets (set 0 first, as ResultSets holds them) or the
/// failure. The sets are valid until the next call that runs a job. After a failure,
/// resultSets() gives what upstream's ResultSets would (ruling F8).
pub const JobResult = union(enum) { ok: []const results.Set, failure: Failure };

/// Each job the engine runs, in order: the job line and the end line of a steps file
/// (dev/coverage/TraceSteps.cs). `beginFn` is called as the job is handed to the JobHost, with
/// FILE, its name, its kind and the argument bytes it reads; the writer it gives (or null) gets
/// the job's trace lines. FILE is the open SGBD's file (`units[0]`), as TraceSteps.cs takes it
/// from upstream's `executeJob('SgbdFileName')` line: for a used file's job too, not the used
/// file the code is in; for an ENDE run as the SGBD closes, the file being closed (not yet the
/// new SgbdFileName). `file`, `job` and `args` point into the open SGBD's memory and the
/// engine's own lists: valid only during the call, so a sink that keeps them copies them. `endFn`
/// gets how the job ended. A job that fails before its first instruction (ArrayMaxBufSize) is
/// begun and ended with no line written: the steps file has no line for it. A job the engine
/// never hands over (INITIALISIERUNG missing, a version too new, an open that fails) is not
/// begun. An error from either function ends the call: OutOfMemory as it is, any other as
/// WriteFailed.
pub const JobSink = struct {
    ctx: *anyopaque,
    beginFn: *const fn (ctx: *anyopaque, file: []const u8, job: []const u8, kind: machine.JobKind, args: []const u8) anyerror!?*std.Io.Writer,
    endFn: *const fn (ctx: *anyopaque, outcome: run.Outcome) anyerror!void,
};

pub const Options = struct {
    /// The user files' bytes (files.zig frees each when it is closed, so it needs an allocator
    /// that frees).
    gpa: Allocator,
    /// The Ecu folder's SGBDs. A container.DirLoader with a cache lists the folder at most
    /// once per open (ruling F16).
    loader: container.Loader,
    /// The Ecu folder: EcuPath's default (the constructor's EcuPath), and the one folder the
    /// engine serves (README D24).
    ecu_path: []const u8,
    /// The Io the user files are read through (and the cancel request is taken on), and the
    /// Ecu folder open for iteration.
    files_io: std.Io,
    files_dir: std.Io.Dir,
    interface: iface.Interface,
    /// Null: clock.System on files_io, made by the engine and living as long as it (ruling
    /// R-clockhost: a cancel that arrives during a wait ends the job cancelled). Tests give
    /// clock.Fixed.
    clock: ?clock.Clock = null,
    /// SharedDataDict, one per process (the caller's).
    shared: *machine.SharedMemory,
    /// NoInitForVJobs (Net:5889): the virtual jobs (plan 3, task 11) run without
    /// INITIALISIERUNG.
    no_init_for_vjobs: bool = false,
    sink: ?JobSink = null,
    /// AbortJobFunc: set, the running job ends cancelled before its next instruction. Not read
    /// while close() runs ENDE (Dispose drops AbortJobFunc first, Net:3384).
    cancel: ?*const std.atomic.Value(bool) = null,
    /// The most instructions one job may run (Failure.step_limit); null: no limit.
    max_steps: ?u64 = null,
};

/// EdiabasVersion (0x773, Net:595) as ExecuteJobPrivate compares a file's BipVersion with it
/// (Net:5645): one nibble a byte, 0x070703.
pub const ediabas_bip_version: u32 = ((0x773 >> 8) & 0xF) << 16 | ((0x773 >> 4) & 0xF) << 8 | (0x773 & 0xF);

const job_init = "INITIALISIERUNG";
const job_exit = "ENDE";

/// ExecuteJobPrivate's exception when OpenSgbdFs fails (Net:5642).
pub const open_failed_message = "ExecuteJobPrivate: Open SGBD failed";
/// GetFileType's exceptions (Net:5431, :5458): no .prg or .grp of the name, or one that cannot
/// be read (shorter than its file type field, too large or ambiguous: D16).
pub const file_not_found_message = "GetFileType: File not found";
pub const unreadable_message = "GetFileType: Unable to read file";
/// The ObjectDisposedException a job meets when INITIALISIERUNG failed with SYS-0010 trapped:
/// upstream goes on to run the job on the SGBD stream ExecuteInitJob just closed.
pub const closed_stream_message = "Cannot access a closed Stream.";
/// executeNamed's guard: never reached while the construction holds (Engine.nesting).
const max_nesting = 8;
pub const nesting_message = "engine: jobs nested more than 8 deep (an engine fault)";
/// ExecuteExitJob's wrapper of an exception that is not an EDIABAS error (Net:5526).
pub const exit_wrapper_message = "ExecuteExitJob";
/// .NET's NullReferenceException.
pub const null_reference_message = "Object reference not set to an instance of an object.";
/// Until plan 3, task 11 resolves group files.
pub const group_message = "ResolveSgbdFile: group files are not resolved yet (plan 3, task 11)";

/// An open SGBD (OpenSgbdFs): its program, its tables, the host its jobs run on. Lives in the
/// engine's SGBD arena until the next open reuses it.
const Open = struct { program: container.Program, cache: ops_tables.Cache, host: host.JobHost };

const Error = error{ OutOfMemory, WriteFailed };

pub const Engine = struct {
    arena: Allocator,
    options: Options,
    m: Machine,
    config: *props_mod.Props,
    user_files: *files.Files,
    clock: clock.Clock,
    /// The open SGBD's memory (program, tables, host, the host's jobs' results): reset at each
    /// open, its room kept.
    sgbd_arena: *std.heap.ArenaAllocator,
    /// The result sets resultSets() still gives when the SGBD memory they lived in is reused.
    kept_arena: *std.heap.ArenaAllocator,
    /// GetFileType's read and the names a resolve works with: reset at each resolve.
    scratch: *std.heap.ArenaAllocator,
    /// _sgbdFs: the open SGBD, null when none is open.
    open: ?*Open = null,
    /// SgbdFileName (lower case, with its extension; "" before a resolve or after one failed).
    sgbd_file_name: std.ArrayList(u8) = .empty,
    /// GroupName and FamilyName: set 0's GRUPPE and FAMILIE.
    group_name: std.ArrayList(u8) = .empty,
    family_name: std.ArrayList(u8) = .empty,
    /// _sgbdFileResolveLast: the last name resolved, lower case, without its extension.
    resolve_last: std.ArrayList(u8) = .empty,
    /// The loader's listing was taken afresh by the resolve just made: the open that follows
    /// uses it (one listing per open, ruling F16).
    listing_fresh: bool = false,
    /// ArgBinary and ArgBinaryStd (ArgString and ArgStringStd encoded).
    args: std.ArrayList(u8) = .empty,
    std_args: std.ArrayList(u8) = .empty,
    /// ResultsRequests, given to each SGBD's host as it opens.
    request: std.ArrayList(u8) = .empty,
    /// _resultSets.
    result_sets: ?[]const results.Set = null,
    /// result_sets lives in kept_arena (else in the open SGBD's memory).
    sets_kept: bool = false,
    /// _jobStdExit: set while ExecuteExitJob runs (an error raised then is SYS-0018).
    std_exit: bool = false,
    /// close() runs: Dispose has dropped AbortJobFunc.
    disposing: bool = false,
    /// The last failure message returned.
    message: std.ArrayList(u8) = .empty,
    /// How many executeNamed calls are running, one inside another, and the most there have
    /// been (tests read `deepest`). The bound is by construction (see executeJob): a top-level
    /// job is 1, and the ENDE of the close it makes or its INITIALISIERUNG 2; close()'s ENDE is
    /// 1, and in upstream's re-entered close the ENDE and INITIALISIERUNG inside it 2. Nothing
    /// deeper: none of those sees a close pending. max_nesting only turns a mistake in that
    /// construction into a failure instead of a stack overflow.
    nesting: u8 = 0,
    deepest: u8 = 0,
    /// How the open SGBD's memory is reset at the next open. For tests only: production keeps
    /// `.retain_capacity` (the room is reused, R-hostgrowth). The R-resultlife test puts
    /// sgbd_arena over the testing allocator and sets `.free_all`, so that anything still
    /// pointing into the old SGBD's memory reads freed, poisoned memory instead of old bytes
    /// that happen to survive, and the copy keepResultSets makes is proven. Any mode is safe.
    sgbd_reset: std.heap.ArenaAllocator.ResetMode = .retain_capacity,

    /// A fresh EdiabasNet on `options.interface` (EdiabasFactory.Create: the constructor's
    /// config, the interface's names as Interface and IfhVersion, EcuPath the Ecu folder). No
    /// SGBD is named. Everything lives in `arena` but the user files' bytes (Options.gpa).
    pub fn init(arena: Allocator, options: Options) error{OutOfMemory}!Engine {
        const config = try arena.create(props_mod.Props);
        config.* = try .init(arena, options.ecu_path);
        // Two short names into a config of 18: only memory can fail.
        host.setInterface(config, options.interface) catch return error.OutOfMemory;
        const user_files = try arena.create(files.Files);
        user_files.* = .init(options.gpa, options.files_io, options.files_dir, "");
        const clk = options.clock orelse system: {
            const s = try arena.create(clock.System);
            s.* = .{ .io = options.files_io };
            break :system s.clock();
        };
        return .{
            .arena = arena,
            .options = options,
            .m = try .init(arena, options.shared),
            .config = config,
            .user_files = user_files,
            .clock = clk,
            .sgbd_arena = try childArena(arena),
            .kept_arena = try childArena(arena),
            .scratch = try childArena(arena),
        };
    }

    /// The user files closed (their bytes are Options.gpa's). The rest is the arena's. No ENDE:
    /// close() runs it.
    pub fn deinit(self: *Engine) void {
        self.user_files.deinit();
    }

    fn childArena(arena: Allocator) error{OutOfMemory}!*std.heap.ArenaAllocator {
        const a = try arena.create(std.heap.ArenaAllocator);
        a.* = .init(arena);
        return a;
    }

    /// The config properties (GetConfigProperty, SetConfigProperty): set them between jobs,
    /// with job_running false.
    pub fn props(self: *Engine) *props_mod.Props {
        return self.config;
    }

    /// ArgString or ArgBinary (Net:2596, :2626): the own job's arguments, until it has run
    /// (ExecuteJob's finally clears them, Net:5739).
    pub fn setArgs(self: *Engine, args: Args) error{OutOfMemory}!void {
        return setBytes(self.arena, &self.args, args);
    }

    /// ArgStringStd or ArgBinaryStd (Net:2656, :2686): the arguments INITIALISIERUNG and ENDE
    /// read, until the next own job has run.
    pub fn setStdArgs(self: *Engine, args: Args) error{OutOfMemory}!void {
        return setBytes(self.arena, &self.std_args, args);
    }

    /// ResultsRequests (Net:2786): kept from job to job and from SGBD to SGBD. DuplicateName:
    /// a word given twice (Dictionary.Add's ArgumentException); the words before it are kept,
    /// as upstream's dictionary keeps them.
    pub fn setResultsRequest(self: *Engine, text: []const u8) error{ OutOfMemory, DuplicateName }!void {
        self.request.clearRetainingCapacity();
        try self.request.appendSlice(self.arena, text);
        if (self.open) |o| return o.host.store.setRequests(self.request.items);
        // No host yet: checked here, set on each host as its SGBD opens.
        _ = self.scratch.reset(.retain_capacity);
        var check: results.Store = .init(self.scratch.allocator());
        return check.setRequests(self.request.items);
    }

    /// ErrorCodeLast (Net:3093).
    pub fn errorLast(self: *const Engine) errors.Code {
        return self.m.error_last;
    }

    /// ResultSets (ruling F8): set 0 and the sets of the last job whose loop began, however it
    /// ended; null before any, or after a job that failed before its loop. Valid until the
    /// next call that runs a job.
    pub fn resultSets(self: *const Engine) ?[]const results.Set {
        return self.result_sets;
    }

    /// ResolveSgbdFile (Net:5321): `name` (an extension and a folder are dropped, the rest
    /// lower-cased) becomes SgbdFileName, `name.prg`, when the folder's `name.prg` (else
    /// `name.grp`) has file type 1; the SGBD closes at the next job when the name changed. The
    /// name resolved last is taken again at once (Net:5328) until an error is set. A group file
    /// (type 0) fails until task 11. A failure empties SgbdFileName, GroupName, FamilyName and
    /// the last name (without asking for a close, as upstream writes the field), and is the
    /// result; null is success.
    pub fn resolveSgbd(self: *Engine, name: []const u8) Error!?Failure {
        if (self.config.clear_groups) {
            self.config.clear_groups = false;
            self.clearGroupMapping();
        }
        self.noteErrors();
        _ = self.scratch.reset(.retain_capacity);
        const sa = self.scratch.allocator();
        const base = try container.lowerAlloc(sa, stem(baseName(name)));
        // Not while EcuPath is not the folder (README D24): the name is refused as any is.
        if (self.servesEcuPath() and std.mem.eql(u8, self.resolve_last.items, base)) return null;

        // This resolve and the open after it are one open: one listing of the folder.
        self.options.loader.forget();
        self.listing_fresh = true;
        const failure: Failure = failure: {
            const file_type = switch (try self.fileType(sa, stem(baseName(name)))) {
                // A cancel is not an error (no SetError, R-cancelhost) and upstream has none
                // here (AbortJobFunc is read only between a job's instructions): the resolve
                // did not happen, so nothing it would change is changed. SgbdFileName, the
                // group, the family and the last name stay as they were, so the SGBD named
                // before is still the one the next job runs, and a resolve of the same name
                // looks the file up again.
                .failure => |f| if (f == .cancelled) return .cancelled else break :failure f,
                .file_type => |t| t,
            };
            if (file_type == 0) break :failure .{ .failed = group_message };
            self.group_name.clearRetainingCapacity();
            self.family_name.clearRetainingCapacity();
            try self.setSgbdFileName(base, ".prg");
            try replace(self.arena, &self.resolve_last, base);
            return null;
        };
        self.group_name.clearRetainingCapacity();
        self.family_name.clearRetainingCapacity();
        self.sgbd_file_name.clearRetainingCapacity();
        self.resolve_last.clearRetainingCapacity();
        return try self.keep(failure);
    }

    /// ExecuteJob (Net:5716): the job `name` of SgbdFileName (opened if it is not open; the
    /// SGBD closed first, ENDE and all, when it changed), INITIALISIERUNG before it while
    /// _requestInit is set. The arguments are cleared afterwards, as ExecuteJob's finally does.
    pub fn executeJob(self: *Engine, name: []const u8) Error!JobResult {
        defer {
            self.args.clearRetainingCapacity();
            self.std_args.clearRetainingCapacity();
            // A listing a resolve took serves the open this job made, if any; never a later one.
            self.listing_fresh = false;
        }
        // README D24: an EcuPath that is not byte-equal to the folder closes the open SGBD as an
        // EcuPath change does (one that differs only by case asks for no close upstream, which
        // would leave the SGBD open and its jobs' cfgsg naming another spelling); the open after
        // it fails. Here, at the top level only: executeNamed's pending close is a flag that
        // is cleared before the close it causes runs, and nothing below this line sets it (a
        // job cannot: Props refuses EcuPath, Simulation and SimulationPath while one runs), so
        // the ENDE of that close, and every job the engine runs on its own behalf, sees no
        // close pending (but upstream's one re-entry in close(), see the quirk test).
        if (self.open != null and !self.servesEcuPath()) self.config.close_sgbd = true;
        if (try self.executeNamed(name, .own, false)) |f| return .{ .failure = f };
        return .{ .ok = self.result_sets orelse &.{} };
    }

    /// Dispose's CloseSgbdFs (Net:3383): ENDE of the open SGBD if its INITIALISIERUNG was done,
    /// neither the cancel flag nor the task's cancel request able to stop it (Dispose drops
    /// AbortJobFunc first), its failure ignored as Dispose ignores it (errorLast() and
    /// resultSets() show it); then every user file closed. The engine can run jobs again: the
    /// next one opens SgbdFileName afresh.
    pub fn close(self: *Engine) Error!void {
        self.disposing = true;
        defer self.disposing = false;
        const old = self.options.files_io.swapCancelProtection(.blocked);
        defer _ = self.options.files_io.swapCancelProtection(old);
        _ = try self.closeSgbdFs();
        self.user_files.closeAll();
    }

    // ---- ExecuteJobPrivate and what it calls ----------------------------------------------

    /// ExecuteJobPrivate(jobName, recursive) (Net:5604): the pending close, the open, the BIP
    /// version (BIP-0009), the job (SYS-0008; the virtual jobs are task 11's), then the job
    /// itself. A SetError trapped by the mask the last job left goes on as upstream's does:
    /// the call ends with no job run and nothing failed.
    fn executeNamed(self: *Engine, name: []const u8, kind: machine.JobKind, recursive: bool) Error!?Failure {
        // A guard, not the bound: see `nesting`.
        if (self.nesting >= max_nesting) return try self.keep(.{ .failed = nesting_message });
        self.nesting += 1;
        defer self.nesting -= 1;
        self.deepest = @max(self.deepest, self.nesting);
        if (self.config.close_sgbd) {
            self.config.close_sgbd = false;
            if (try self.closeSgbdFs()) |f| return f;
        }
        const o = switch (try self.openSgbdFs()) {
            .open => |o| o,
            .failure => |f| return f,
        };
        if (o.program.units.len == 0) return try self.keep(.{ .failed = open_failed_message });
        if (o.program.units[0].bip_version > ediabas_bip_version) return self.setError(errors.bip_0009);
        const job = o.program.job(name) orelse return self.setError(errors.sys_0008);
        return self.executeJobInfo(o, job, kind, recursive);
    }

    /// ExecuteJobPrivate(fs, jobInfo, recursive) (Net:5750) up to the job host: INITIALISIERUNG
    /// first while _requestInit is set (not for INITIALISIERUNG itself), then the job.
    fn executeJobInfo(self: *Engine, o: *Open, job: *const container.Job, kind: machine.JobKind, recursive: bool) Error!?Failure {
        const failure = try self.executeOn(o, job, kind, recursive) orelse return null;
        if (job.unit == 0 or job.unit >= o.program.units.len) return failure;
        // A used file's job (Net:5672): an exception that is not an EDIABAS error, its
        // INITIALISIERUNG's included, comes out as ArgumentOutOfRangeException("fileName",
        // "ExecuteJobPrivate: SGBD not found: " + Path.Combine(EcuPath, name + ".prg")) (the
        // parameter name left out of the message, as elsewhere in this port). A cancel (README
        // D27, ruling R-basecancel: upstream's abort, "executeJob aborted", would be wrapped
        // too) and the step bound (D25) stay what they are.
        return switch (failure) {
            .failed => try self.keepFmt("ExecuteJobPrivate: SGBD not found: {s}{s}{s}", .{
                self.config.ecu_path,
                if (std.mem.endsWith(u8, self.config.ecu_path, "/")) "" else "/",
                o.program.units[job.unit].name,
            }),
            .raised, .cancelled, .step_limit => failure,
        };
    }

    fn executeOn(self: *Engine, o: *Open, job: *const container.Job, kind: machine.JobKind, recursive: bool) Error!?Failure {
        if (o.host.request_init and !recursive) {
            if (try self.executeInitJob(o)) |f| return f;
            // SYS-0010 trapped: ExecuteInitJob closed the SGBD and returned. Upstream goes on
            // with the stream it holds: the SGBD's own, disposed (its first read throws), or a
            // base file's, open on its own (the job runs). Its memory is still `o`'s here.
            if (self.open == null and job.unit == 0) return try self.keep(.{ .failed = closed_stream_message });
        }
        return self.runOn(o, job, kind);
    }

    /// The job on the open SGBD's host (JobHost.runJob: ExecuteJobPrivate's body), its kind
    /// as the machine sees it exit while ExecuteExitJob runs (_jobStdExit), the arguments its
    /// kind reads (GetActiveArgBinary), and SgbdFileName for BipEcuFile and set 0.
    fn runOn(self: *Engine, o: *Open, job: *const container.Job, kind: machine.JobKind) Error!?Failure {
        const args = if (kind == .own) self.args.items else self.std_args.items;
        o.host.sgbd_file_name = self.sgbd_file_name.items;
        const file = if (o.program.units.len > 0) o.program.units[0].name else "";
        const trace = if (self.options.sink) |k| (k.beginFn(k.ctx, file, job.name, kind, args) catch |e| return sinkError(e)) else null;
        const ended = try o.host.runJob(&self.m, job, .{
            // RaiseError reads _jobStdExit, not the job's name: exit exactly while
            // ExecuteExitJob runs. The ENDE upstream's re-entered close runs after the inner
            // ExecuteExitJob's finally cleared it (Net:5536) raises its own code; it is a std
            // job still (its arguments are the std ones), so the machine sees it as `init`, the
            // kind that raises as is.
            .kind = if (self.std_exit) .exit else if (kind == .exit) .init else kind,
            .args = args,
            .trace = trace,
            .max_steps = self.options.max_steps,
            .cancel = if (self.disposing) null else self.options.cancel,
            .group = self.group_name.items,
            .family = self.family_name.items,
        });
        if (self.options.sink) |k| k.endFn(k.ctx, ended.outcome) catch |e| return sinkError(e);
        self.noteErrors();
        self.result_sets = ended.sets;
        self.sets_kept = false;
        return switch (ended.outcome) {
            .done => null,
            .raised => |code| .{ .raised = code },
            .failed => |message| try self.keep(.{ .failed = message }),
            .cancelled => .cancelled,
            .step_limit => .step_limit,
            // Not with a JobHost, which runs all 71 host opcodes.
            .not_ported => |np| try self.keepFmt("executeJob: opcode 0x{X:0>2} at 0x{X:0>8} is not ported", .{ np.opcode, np.addr }),
        };
    }

    /// ExecuteInitJob (Net:5463): INITIALISIERUNG as ExecuteJobPrivate(JobNameInit, true). If
    /// it fails, the SGBD is closed (no ENDE: _requestInit is still set) and its failure is
    /// the job's. Otherwise set 1's DONE must be an integer 1 (`OpData as Int64? == 1`: ergb,
    /// ergw, ergd, ergi, ergl and ergc store Int64; text or a real is not one): then
    /// _requestInit is cleared; else the SGBD is closed and SYS-0010 set. Its results are read
    /// here, before the own job begins on the host (ruling R-resultlife).
    fn executeInitJob(self: *Engine, o: *Open) Error!?Failure {
        if (try self.executeNamed(job_init, .init, true)) |f| {
            _ = try self.closeSgbdFs();
            return f;
        }
        // `_resultSets.Count` on a null _resultSets (Net:5482): INITIALISIERUNG missing, its
        // SYS-0008 trapped, before any job's loop began. Not reached in practice: _resultSets
        // is null only before the first job or after one that failed at its start, and either
        // way the trap mask is 0 (each job's start clears it), so SYS-0008 throws.
        const sets = self.result_sets orelse return try self.keep(.{ .failed = null_reference_message });
        {
            if (sets.len > 1) {
                if (sets[1].get("DONE")) |done| switch (done.value) {
                    .integer => |v| if (v == 1) {
                        o.host.request_init = false;
                        return null;
                    },
                    .real, .text, .binary => {},
                };
            }
        }
        _ = try self.closeSgbdFs();
        return self.setError(errors.sys_0010);
    }

    /// CloseSgbdFs (Net:3960): ENDE of the open SGBD when its INITIALISIERUNG was done (not
    /// _requestInit), then the SGBD dropped, whatever ENDE did. ENDE's failure is the result
    /// (an error it raises is SYS-0018: Machine.raise in an exit job).
    fn closeSgbdFs(self: *Engine) Error!?Failure {
        const o = self.open orelse return null;
        // The finally: whatever is open when ENDE is over is disposed (ENDE may have reopened
        // the SGBD when a close was pending, as upstream's does).
        defer self.open = null;
        if (o.host.request_init) return null;
        return self.executeExitJob(o);
    }

    /// ExecuteExitJob (Net:5507): ENDE, if the SGBD has one of its own (IsJobExisting; a used
    /// file's ENDE never joins), as ExecuteJobPrivate(JobNameExit), with _jobStdExit set.
    /// Its catch (Net:5521): an EDIABAS error stays itself; any other exception is
    /// `new Exception("ExecuteExitJob", ex)`, whose message is "ExecuteExitJob". A cancel is
    /// not wrapped and ends cancelled (README D27; upstream's abort, "executeJob aborted", would
    /// come out as "ExecuteExitJob"); nor is the step bound, which upstream lacks.
    fn executeExitJob(self: *Engine, o: *Open) Error!?Failure {
        self.std_exit = true;
        defer self.std_exit = false;
        if (o.program.job(job_exit) == null) return null;
        const failure = try self.executeNamed(job_exit, .exit, false) orelse return null;
        return switch (failure) {
            .failed => try self.keep(.{ .failed = exit_wrapper_message }),
            .raised, .cancelled, .step_limit => failure,
        };
    }

    const Opened = union(enum) { open: *Open, failure: Failure };

    /// OpenSgbdFs (Net:3926): the open SGBD, or SgbdFileName opened (the files it uses, its
    /// version, its jobs, its tables: R-tabcache) with _requestInit set (a new JobHost). The
    /// last results upstream would still give are copied out of the memory the open reuses.
    ///
    /// A failed open leaves nothing open, whatever failed (the file, a file it uses, its
    /// version or job list, its table list: README D26, ruling R-tabfail): the next job opens
    /// again and fails the same way. Upstream assigns _sgbdFs before it reads the rest
    /// (Net:3937), so after ReadAllTables or ReadAllJobs throws it keeps the half-read SGBD
    /// open, with the last SGBD's _requestInit and tables, and its next job may run without
    /// INITIALISIERUNG against stale tables: not copied.
    fn openSgbdFs(self: *Engine) Error!Opened {
        if (self.open) |o| return .{ .open = o };
        if (!self.listing_fresh) self.options.loader.forget();
        self.listing_fresh = false;
        if (!self.servesEcuPath()) return .{ .failure = try self.keep(.{ .failed = open_failed_message }) };
        try self.keepResultSets();
        _ = self.sgbd_arena.reset(self.sgbd_reset);
        const a = self.sgbd_arena.allocator();
        const o = try a.create(Open);
        var diag: container.Diagnostic = .{};
        o.program = container.open(a, self.options.loader, self.sgbd_file_name.items, &diag) catch |e| return switch (e) {
            error.OutOfMemory => error.OutOfMemory,
            error.Canceled => .{ .failure = .cancelled },
            error.FileNotFound => .{ .failure = try self.keep(.{ .failed = open_failed_message }) },
            error.NotSgbd, error.Ambiguous => .{ .failure = try self.keep(.{ .failed = diag.message }) },
        };
        o.cache = ops_tables.Cache.init(a, &o.program) catch |e| return switch (e) {
            error.OutOfMemory => error.OutOfMemory,
            error.Corrupt => .{ .failure = try self.keep(.{ .failed = ops_tables.list_message }) },
        };
        o.host = .init(a, .{
            .program = &o.program,
            .loader = self.options.loader,
            .cache = &o.cache,
            .props = self.config,
            .files = self.user_files,
            .clock = self.clock,
            .interface = self.options.interface,
            .ecu_folder = self.options.ecu_path,
        });
        // Checked when it was set: a duplicate leaves the words before it, as upstream's does.
        o.host.store.setRequests(self.request.items) catch |e| switch (e) {
            error.OutOfMemory => return error.OutOfMemory,
            error.DuplicateName => {},
        };
        self.open = o;
        return .{ .open = o };
    }

    /// GetFileType (Net:5408): the type field (0x10) of the folder's `name.prg`, else
    /// `name.grp`.
    fn fileType(self: *Engine, sa: Allocator, name: []const u8) Error!union(enum) { file_type: u32, failure: Failure } {
        if (!self.servesEcuPath()) return .{ .failure = .{ .failed = file_not_found_message } };
        const loader = self.options.loader;
        const prg = try std.mem.concat(sa, u8, &.{ name, ".prg" });
        const grp = try std.mem.concat(sa, u8, &.{ name, ".grp" });
        const data = loader.loadFn(loader.ctx, sa, prg) catch |e| switch (e) {
            error.FileNotFound => loader.loadFn(loader.ctx, sa, grp) catch |e2| switch (e2) {
                error.FileNotFound => return .{ .failure = .{ .failed = file_not_found_message } },
                error.OutOfMemory => return error.OutOfMemory,
                error.Canceled => return .{ .failure = .cancelled },
                error.NotSgbd, error.Ambiguous => return .{ .failure = .{ .failed = unreadable_message } },
            },
            error.OutOfMemory => return error.OutOfMemory,
            error.Canceled => return .{ .failure = .cancelled },
            error.NotSgbd, error.Ambiguous => return .{ .failure = .{ .failed = unreadable_message } },
        };
        if (data.len < 0x14) return .{ .failure = .{ .failed = unreadable_message } };
        return .{ .file_type = std.mem.readInt(u32, data[0x10..0x14], .little) };
    }

    // ---- small parts ----------------------------------------------------------------------

    /// SetError outside a job (Net:4140), raised as SYS-0018 while ExecuteExitJob runs: null
    /// when the trap mask the last job left holds its bit.
    fn setError(self: *Engine, code: errors.Code) Error!?Failure {
        self.m.kind = if (self.std_exit) .exit else .own;
        const raised = self.m.setError(code);
        self.noteErrors();
        raised catch |e| return switch (e) {
            error.Raised => .{ .raised = self.m.raised },
            error.OutOfMemory => error.OutOfMemory,
            error.WriteFailed => error.WriteFailed,
            error.Failed, error.NotPorted => try self.keep(.{ .failed = self.m.failure }),
        };
        return null;
    }

    /// SetError empties _sgbdFileResolveLast (Net:4156).
    fn noteErrors(self: *Engine) void {
        if (!self.m.error_set) return;
        self.m.error_set = false;
        self.resolve_last.clearRetainingCapacity();
    }

    /// ClearGroupMapping (Net:3424): the last name resolved forgotten (the group map is task
    /// 11's).
    fn clearGroupMapping(self: *Engine) void {
        self.resolve_last.clearRetainingCapacity();
    }

    /// SgbdFileName's setter (Net:2981): a name that differs, ignoring case, asks for the SGBD
    /// to close before the next job.
    fn setSgbdFileName(self: *Engine, base: []const u8, ext: []const u8) error{OutOfMemory}!void {
        const old = self.sgbd_file_name.items;
        const same = old.len == base.len + ext.len and win1252.eqlIgnoreCase(old[0..base.len], base) and
            win1252.eqlIgnoreCase(old[base.len..], ext);
        if (same) return;
        self.config.close_sgbd = true;
        self.sgbd_file_name.clearRetainingCapacity();
        try self.sgbd_file_name.appendSlice(self.arena, base);
        try self.sgbd_file_name.appendSlice(self.arena, ext);
    }

    /// EcuPath is still the engine's folder (README D24): byte-equal, both _ecuPath and the
    /// config's EcuPath that a job's cfgsg reads (absent is the default, the folder).
    fn servesEcuPath(self: *const Engine) bool {
        if (!std.mem.eql(u8, self.config.ecu_path, self.options.ecu_path)) return false;
        const value = self.config.get("EcuPath", .api) orelse return true;
        return std.mem.eql(u8, value, self.options.ecu_path);
    }

    /// A failure as the engine returns it: a `failed` message copied into the engine's room.
    fn keep(self: *Engine, f: Failure) error{OutOfMemory}!Failure {
        return switch (f) {
            .failed => |text| .{ .failed = try self.keepText(text) },
            else => f,
        };
    }

    fn keepFmt(self: *Engine, comptime fmt: []const u8, args: anytype) error{OutOfMemory}!Failure {
        self.message.clearRetainingCapacity();
        try self.message.print(self.arena, fmt, args);
        return .{ .failed = self.message.items };
    }

    fn keepText(self: *Engine, text: []const u8) error{OutOfMemory}![]const u8 {
        const room = self.message.allocatedSlice();
        if (text.len > 0 and @intFromPtr(text.ptr) >= @intFromPtr(room.ptr) and @intFromPtr(text.ptr) < @intFromPtr(room.ptr) + room.len) return text;
        self.message.clearRetainingCapacity();
        try self.message.appendSlice(self.arena, text);
        return self.message.items;
    }

    /// Before the open SGBD's memory is reused: the result sets resultSets() gives, if they
    /// live there, copied into the engine's own (kept_arena, whose last copy nothing else
    /// points to).
    fn keepResultSets(self: *Engine) error{OutOfMemory}!void {
        const sets = self.result_sets orelse return;
        if (self.sets_kept) return;
        _ = self.kept_arena.reset(.retain_capacity);
        self.result_sets = try copySets(self.kept_arena.allocator(), sets);
        self.sets_kept = true;
    }
};

/// A deep copy of `sets`.
fn copySets(a: Allocator, sets: []const results.Set) error{OutOfMemory}![]const results.Set {
    const out = try a.alloc(results.Set, sets.len);
    for (sets, out) |s, *o| {
        const entries = try a.alloc(results.Entry, s.entries.len);
        for (s.entries, entries) |e, *c| {
            c.* = .{ .name = try a.dupe(u8, e.name), .type = e.type, .value = switch (e.value) {
                .integer, .real => e.value,
                .text => |t| .{ .text = try a.dupe(u8, t) },
                .binary => |b| .{ .binary = try a.dupe(u8, b) },
            } };
        }
        o.* = .{ .entries = entries };
    }
    return out;
}

/// The sink's error as the engine's: memory as it is, anything else a write that failed.
fn sinkError(e: anyerror) Error {
    return if (e == error.OutOfMemory) error.OutOfMemory else error.WriteFailed;
}

/// `list` replaced by `bytes`, its room reused.
fn replace(a: Allocator, list: *std.ArrayList(u8), bytes: []const u8) error{OutOfMemory}!void {
    list.clearRetainingCapacity();
    try list.appendSlice(a, bytes);
}

/// The argument setters: text as Encoding.GetBytes writes it (Windows-1252; a character it
/// lacks is `?`; text that is not UTF-8 is taken as its bytes), binary as it is.
fn setBytes(a: Allocator, list: *std.ArrayList(u8), args: Args) error{OutOfMemory}!void {
    list.clearRetainingCapacity();
    switch (args) {
        .binary => |b| try list.appendSlice(a, b),
        .text => |t| {
            const view = std.unicode.Utf8View.init(t) catch return list.appendSlice(a, t);
            var it = view.iterator();
            while (it.nextCodepoint()) |cp| try list.append(a, encodeByte(cp));
        },
    }
}

/// The Windows-1252 byte of a code point, `?` for one it lacks.
fn encodeByte(cp: u21) u8 {
    for (0..256) |i| {
        const b: u8 = @intCast(i);
        if (win1252.decodeByte(b) == cp) return b;
    }
    return '?';
}

/// Path.GetFileName: the part after the last `/` (Linux and the Mac's only separator).
fn baseName(path: []const u8) []const u8 {
    return path[if (std.mem.lastIndexOfScalar(u8, path, '/')) |i| i + 1 else 0..];
}

/// Path.GetFileNameWithoutExtension's last step: the name up to its last dot.
fn stem(name: []const u8) []const u8 {
    return name[0 .. std.mem.lastIndexOfScalar(u8, name, '.') orelse name.len];
}

// ---- tests ---------------------------------------------------------------------------------

const testing = std.testing;
const best_asm = @import("../testing/best_asm.zig");
const SgbdBuilder = @import("../testing/sgbd_builder.zig").SgbdBuilder;
const FilesLoader = @import("../testing/trace_follow.zig").FilesLoader;
const iface_offline = @import("iface_offline.zig");
const sgbd = @import("../sgbd.zig");
const reg = best_asm.reg;

fn str(comptime s: []const u8) best_asm.Arg {
    return .{ .imm_str = s ++ "\x00" };
}

/// A file for the rig: built from its jobs (name and code), with its uses list and string size.
const Spec = struct {
    name: []const u8,
    jobs: []const struct { []const u8, []const u8 },
    uses: []const []const u8 = &.{},
    string_size: u32 = 0,
    file_type: u32 = 1,
    /// BipVersion, written as version info when not 0.
    bip: u32 = 0,
    /// The file's bytes as they are, instead of built.
    raw: ?[]const u8 = null,
    /// Tables of one cell each, by name.
    tables: []const []const u8 = &.{},
};

fn build(a: Allocator, spec: Spec) ![]const u8 {
    if (spec.raw) |r| return r;
    var b: SgbdBuilder = .init(a);
    for (spec.jobs) |j| _ = b.job(j[0], "", j[1]);
    _ = b.uses(spec.uses).stringSize(spec.string_size).fileType(spec.file_type);
    for (spec.tables) |name| _ = b.table(name, &.{ &.{"A"}, &.{"1"} });
    const data = b.build();
    if (spec.bip == 0) return data;
    // ReadVersionInfos (Net:4749): 0x6C bytes at the offset 0x94 gives, XORed; the first three
    // are BipVersion, low byte first.
    const out = try a.alloc(u8, data.len + 0x6C);
    @memcpy(out[0..data.len], data);
    @memset(out[data.len..], sgbd.xor);
    out[data.len] = @as(u8, @truncate(spec.bip)) ^ sgbd.xor;
    out[data.len + 1] = @as(u8, @truncate(spec.bip >> 8)) ^ sgbd.xor;
    out[data.len + 2] = @as(u8, @truncate(spec.bip >> 16)) ^ sgbd.xor;
    std.mem.writeInt(i32, out[0x94..][0..4], @intCast(data.len), .little);
    return out;
}

/// The jobs' steps as a steps file names them ("job FILE NAME KIND" and "end ok", "end error
/// NAME", "end failed", "end cancelled", "end steps"), one string each.
const Steps = struct {
    arena: Allocator,
    lines: std.ArrayList([]const u8) = .empty,

    fn sink(self: *Steps) JobSink {
        return .{ .ctx = self, .beginFn = begin, .endFn = end };
    }

    fn begin(ctx: *anyopaque, file: []const u8, job: []const u8, kind: machine.JobKind, args: []const u8) anyerror!?*std.Io.Writer {
        const self: *Steps = @ptrCast(@alignCast(ctx));
        const line = if (args.len == 0)
            try std.fmt.allocPrint(self.arena, "job {s} {s} {t}", .{ file, job, kind })
        else
            try std.fmt.allocPrint(self.arena, "job {s} {s} {t} {s}", .{ file, job, kind, args });
        try self.lines.append(self.arena, line);
        return null;
    }

    fn end(ctx: *anyopaque, outcome: run.Outcome) anyerror!void {
        const self: *Steps = @ptrCast(@alignCast(ctx));
        const line = switch (outcome) {
            .done => "end ok",
            .raised => |c| try std.fmt.allocPrint(self.arena, "end error {s}", .{errors.name(c) orelse "?"}),
            .failed => "end failed",
            .cancelled => "end cancelled",
            .step_limit => "end steps",
            .not_ported => "end not_ported",
        };
        try self.lines.append(self.arena, line);
    }

    /// The lines since the last take, joined by "; ".
    fn take(self: *Steps) ![]const u8 {
        defer self.lines.clearRetainingCapacity();
        return std.mem.join(self.arena, "; ", self.lines.items);
    }
};

/// The offline interface whose connect sets `flag` (when given) and answers true: AbortJobFunc
/// turning true while a job talks to the cable.
const FlagInterface = struct {
    vtable: iface.VTable,
    flag: ?*std.atomic.Value(bool) = null,

    fn init() FlagInterface {
        var o: iface_offline.Offline = .{};
        var v = o.interface().vtable.*;
        v.connect = connect;
        return .{ .vtable = v };
    }

    fn interface(self: *FlagInterface) iface.Interface {
        return .{ .ctx = self, .vtable = &self.vtable };
    }

    fn connect(ctx: *anyopaque, m: *Machine) iface.Error!bool {
        _ = m;
        const self: *FlagInterface = @ptrCast(@alignCast(ctx));
        if (self.flag) |f| f.store(true, .release);
        return true;
    }
};

/// A FilesLoader that counts its lookups.
const Counting = struct {
    files: FilesLoader,
    loads: usize = 0,
    /// Every lookup answers error.Canceled, as one does when the task's cancel request reaches
    /// the loader's Io.
    cancel: bool = false,

    fn loader(self: *Counting) container.Loader {
        return .{ .ctx = self, .loadFn = load };
    }

    fn load(ctx: *anyopaque, a: Allocator, name: []const u8) container.Error![]const u8 {
        const self: *Counting = @ptrCast(@alignCast(ctx));
        self.loads += 1;
        if (self.cancel) return error.Canceled;
        const l = self.files.loader();
        return l.loadFn(l.ctx, a, name);
    }
};

/// An engine on `specs`' files (an in-memory folder whose path is "/ecu"), an offline interface,
/// a fixed clock and a steps recorder.
const Rig = struct {
    arena: std.heap.ArenaAllocator,
    engine_arena: std.heap.ArenaAllocator,
    shared: machine.SharedMemory,
    fixed: clock.Fixed,
    flag_iface: FlagInterface,
    folder: Counting,
    steps: Steps,
    cancel: std.atomic.Value(bool) = .init(false),
    e: Engine,

    fn create(specs: []const Spec) !*Rig {
        const t = try testing.allocator.create(Rig);
        errdefer testing.allocator.destroy(t);
        t.* = undefined;
        t.arena = .init(testing.allocator);
        errdefer t.arena.deinit();
        t.engine_arena = .init(testing.allocator);
        errdefer t.engine_arena.deinit();
        const a = t.arena.allocator();
        const list = try a.alloc(FilesLoader.File, specs.len);
        for (specs, list) |s, *f| f.* = .{ .name = s.name, .data = try build(a, s) };
        t.folder = .{ .files = .{ .files = list } };
        t.fixed = .{ .gpa = a, .local = .{ .year = 2026, .month = 12, .day = 5, .hour = 12, .minute = 0, .second = 0, .ticks_ms = 0 } };
        t.flag_iface = .init();
        t.shared = .init(a);
        t.steps = .{ .arena = a };
        t.cancel = .init(false);
        t.e = try .init(t.engine_arena.allocator(), .{
            .gpa = testing.allocator,
            .loader = t.folder.loader(),
            .ecu_path = "/ecu",
            .files_io = testing.io,
            .files_dir = std.Io.Dir.cwd(),
            .interface = t.flag_iface.interface(),
            .clock = t.fixed.clock(),
            .shared = &t.shared,
            .sink = t.steps.sink(),
            .cancel = &t.cancel,
        });
        return t;
    }

    fn destroy(t: *Rig) void {
        t.e.deinit();
        t.engine_arena.deinit();
        t.arena.deinit();
        testing.allocator.destroy(t);
    }

    fn resolve(t: *Rig, name: []const u8) !void {
        if (try t.e.resolveSgbd(name)) |f| {
            std.debug.print("resolve {s}: {any}\n", .{ name, f });
            return error.TestUnexpectedResult;
        }
    }

    /// The job's result: "ok" or the failure, as text.
    fn job(t: *Rig, name: []const u8) ![]const u8 {
        return switch (try t.e.executeJob(name)) {
            .ok => "ok",
            .failure => |f| switch (f) {
                .raised => |c| errors.name(c) orelse "?",
                .failed => |text| try t.arena.allocator().dupe(u8, text),
                .cancelled => "cancelled",
                .step_limit => "step_limit",
            },
        };
    }
};

/// Job code built in `a`: its instructions then eoj.
fn asm_(a: Allocator) best_asm.Asm {
    return .init(a);
}

fn eoj(x: *best_asm.Asm) []const u8 {
    return x.op("eoj", .none, .none).bytes();
}

/// INITIALISIERUNG writing DONE as the long `value`.
fn initDone(a: Allocator, value: u32) []const u8 {
    var x = asm_(a);
    _ = x.op("move", .{ .reg_l = reg.L0 }, .{ .imm32 = value }).op("ergl", str("DONE"), .{ .reg_l = reg.L0 });
    return eoj(&x);
}

/// Every trap bit masked (settmr): the mask outlives the job, so the engine's next SetError is
/// trapped.
fn maskAll(a: Allocator) []const u8 {
    var x = asm_(a);
    _ = x.op("settmr", .{ .imm32 = 0xFFFFFFFF }, .none);
    return eoj(&x);
}

fn plain(a: Allocator) []const u8 {
    var x = asm_(a);
    return eoj(&x);
}

test "INITIALISIERUNG runs before the first job only; the integer and float registers are kept from job to job" {
    // ExecuteJobPrivate (Net:5750): ExecuteInitJob while _requestInit, which DONE = 1 clears
    // (Net:5489). The registers are the machine's, kept across jobs (only a new EdiabasNet
    // clears them).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var set = asm_(a);
    _ = set.op("move", .{ .reg_l = reg.L0 }, .{ .imm32 = 42 }).op("fix2flt", .{ .reg_s = reg.F0 }, .{ .reg_l = reg.L0 });
    var get = asm_(a);
    _ = get.op("ergl", str("L"), .{ .reg_l = reg.L0 }).op("ergr", str("F"), .{ .reg_s = reg.F0 });
    const t = try Rig.create(&.{.{ .name = "t.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "SET", eoj(&set) }, .{ "GET", eoj(&get) } } }});
    defer t.destroy();
    try t.resolve("T");
    try testing.expectEqualStrings("t.prg", t.e.sgbd_file_name.items);
    try testing.expectEqualStrings("ok", try t.job("SET"));
    try testing.expectEqualStrings("job t.prg INITIALISIERUNG init; end ok; job t.prg SET own; end ok", try t.steps.take());
    try testing.expectEqualStrings("ok", try t.job("GET"));
    try testing.expectEqualStrings("job t.prg GET own; end ok", try t.steps.take());
    const sets = t.e.resultSets().?;
    try testing.expectEqual(42, sets[1].get("L").?.value.integer);
    try testing.expectEqual(42.0, sets[1].get("F").?.value.real);
    try testing.expectEqualStrings("T", sets[0].get("VARIANTE").?.value.text);
}

test "DONE missing, 0, text or a real: SYS-0010, the SGBD closed without ENDE, INITIALISIERUNG again at the next job" {
    // ExecuteInitJob (Net:5480): `OpData as Int64?` must be 1; else CloseSgbdFs (no ENDE: the
    // init was not done) and SYS-0010.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var text = asm_(a);
    _ = text.op("ergs", str("DONE"), str("1"));
    var real = asm_(a);
    _ = real.op("move", .{ .reg_l = reg.L0 }, .{ .imm32 = 1 }).op("fix2flt", .{ .reg_s = reg.F0 }, .{ .reg_l = reg.L0 })
        .op("ergr", str("DONE"), .{ .reg_s = reg.F0 });
    var other = asm_(a);
    _ = other.op("move", .{ .reg_l = reg.L0 }, .{ .imm32 = 1 }).op("ergl", str("NOT_DONE"), .{ .reg_l = reg.L0 });
    const inits = [_][]const u8{ plain(a), initDone(a, 0), initDone(a, 2), eoj(&text), eoj(&real), eoj(&other) };
    for (inits) |init_code| {
        const t = try Rig.create(&.{.{ .name = "t.prg", .jobs = &.{ .{ "INITIALISIERUNG", init_code }, .{ "ENDE", plain(a) }, .{ "J", plain(a) } } }});
        defer t.destroy();
        try t.resolve("t");
        try testing.expectEqualStrings("EDIABAS_SYS_0010", try t.job("J"));
        try testing.expectEqual(errors.sys_0010, t.e.errorLast());
        try testing.expectEqual(null, t.e.open);
        try testing.expectEqualStrings("job t.prg INITIALISIERUNG init; end ok", try t.steps.take());
        try testing.expectEqualStrings("EDIABAS_SYS_0010", try t.job("J"));
        try testing.expectEqualStrings("job t.prg INITIALISIERUNG init; end ok", try t.steps.take());
        try t.e.close();
        try testing.expectEqualStrings("", try t.steps.take());
    }
}

test "SYS-0010 trapped: the job meets the closed SGBD's stream, a base-file job runs" {
    // INITIALISIERUNG masks every trap bit (settmr) and writes no DONE: the mask outlives the
    // job, so SetError(SYS_0010) does not throw and ExecuteJobPrivate goes on with the SGBD
    // stream ExecuteInitJob closed. A job of the SGBD's own reads it and fails; a used file's
    // job reads its own stream and runs. Either way the SGBD is closed, so the next job runs
    // INITIALISIERUNG again.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const t = try Rig.create(&.{
        .{ .name = "t.prg", .jobs = &.{ .{ "INITIALISIERUNG", maskAll(a) }, .{ "J", plain(a) } }, .uses = &.{"base"} },
        .{ .name = "base.prg", .jobs = &.{.{ "B", plain(a) }} },
    });
    defer t.destroy();
    try t.resolve("t");
    try testing.expectEqualStrings(closed_stream_message, try t.job("J"));
    // Trapped, SetError leaves ErrorCodeLast alone (only RaiseError sets it) and notes the trap
    // bit; it still forgets the last name resolved (Net:4156).
    try testing.expectEqual(errors.err_none, t.e.errorLast());
    try testing.expectEqual(errors.trapBit(errors.sys_0010), t.e.m.trap_bit);
    try testing.expectEqualStrings("", t.e.resolve_last.items);
    try testing.expectEqualStrings("job t.prg INITIALISIERUNG init; end ok", try t.steps.take());
    try testing.expectEqualStrings("ok", try t.job("B"));
    try testing.expectEqualStrings("job t.prg INITIALISIERUNG init; end ok; job t.prg B own; end ok", try t.steps.take());
}

test "an INITIALISIERUNG that raises ends the job with its error, and the next job runs it again" {
    // ExecuteInitJob's catch (Net:5470): CloseSgbdFs, rethrow.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var brk = asm_(a);
    _ = brk.op("break", .none, .none);
    const t = try Rig.create(&.{.{ .name = "t.prg", .jobs = &.{ .{ "INITIALISIERUNG", eoj(&brk) }, .{ "ENDE", plain(a) }, .{ "J", plain(a) } } }});
    defer t.destroy();
    try t.resolve("t");
    for (0..2) |_| {
        try testing.expectEqualStrings("EDIABAS_BIP_0008", try t.job("J"));
        try testing.expectEqualStrings("job t.prg INITIALISIERUNG init; end error EDIABAS_BIP_0008", try t.steps.take());
        try testing.expectEqual(null, t.e.open);
    }
}

test "ergsysi !INITIALISIERUNG asks for INITIALISIERUNG before the next job" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var again = asm_(a);
    _ = again.op("ergsysi", str("!INITIALISIERUNG"), .{ .imm16 = 1 });
    const t = try Rig.create(&.{.{ .name = "t.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "AGAIN", eoj(&again) }, .{ "J", plain(a) } } }});
    defer t.destroy();
    try t.resolve("t");
    try testing.expectEqualStrings("ok", try t.job("J"));
    try testing.expectEqualStrings("ok", try t.job("J"));
    try testing.expectEqualStrings("ok", try t.job("AGAIN"));
    try testing.expectEqualStrings("ok", try t.job("J"));
    try testing.expectEqualStrings("job t.prg INITIALISIERUNG init; end ok; job t.prg J own; end ok; job t.prg J own; end ok; " ++
        "job t.prg AGAIN own; end ok; job t.prg INITIALISIERUNG init; end ok; job t.prg J own; end ok", try t.steps.take());
}

test "close runs ENDE only when INITIALISIERUNG was done, with the std arguments; an error ENDE raises is SYS-0018" {
    // CloseSgbdFs (Net:3960) and ExecuteExitJob (Net:5507). Dispose ignores ENDE's failure.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var brk = asm_(a);
    _ = brk.op("break", .none, .none);
    {
        const t = try Rig.create(&.{.{ .name = "t.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "ENDE", eoj(&brk) }, .{ "J", plain(a) } } }});
        defer t.destroy();
        try t.e.close(); // nothing open
        try t.resolve("t");
        try testing.expectEqualStrings("ok", try t.job("J"));
        _ = try t.steps.take();
        try t.e.setStdArgs(.{ .text = "a;b" });
        try t.e.close();
        try testing.expectEqualStrings("job t.prg ENDE exit a;b; end error EDIABAS_SYS_0018", try t.steps.take());
        try testing.expectEqual(errors.sys_0018, t.e.errorLast());
        try testing.expectEqual(null, t.e.open);
        // The engine runs jobs again: the SGBD opens afresh, INITIALISIERUNG and all.
        try testing.expectEqualStrings("ok", try t.job("J"));
        // ArgStringStd is cleared by ExecuteJob's finally, not by Dispose.
        try testing.expectEqualStrings("job t.prg INITIALISIERUNG init a;b; end ok; job t.prg J own; end ok", try t.steps.take());
        try testing.expectEqualStrings("ok", try t.job("J"));
        try t.e.close();
        try testing.expectEqualStrings("job t.prg J own; end ok; job t.prg ENDE exit; end error EDIABAS_SYS_0018", try t.steps.take());
    }
    {
        // INITIALISIERUNG not done (DONE 0): no ENDE.
        const t = try Rig.create(&.{.{ .name = "t.prg", .jobs = &.{ .{ "INITIALISIERUNG", maskAll(a) }, .{ "ENDE", plain(a) }, .{ "J", plain(a) } } }});
        defer t.destroy();
        try t.resolve("t");
        // SYS-0010 trapped: the job meets the closed stream; then the SGBD opens again.
        try testing.expectEqualStrings(closed_stream_message, try t.job("J"));
        try testing.expectEqualStrings(closed_stream_message, try t.job("J"));
        _ = try t.steps.take();
        try t.e.close();
        try testing.expectEqualStrings("", try t.steps.take());
    }
}

test "a resolve that names another SGBD runs the old one's ENDE inside the next job, under the new name" {
    // SgbdFileName's setter sets _closeSgbdFs (Net:2981); ExecuteJobPrivate closes first
    // (Net:5634), and CloseSgbdFs's ENDE runs with SgbdFileName already the new name: its set 0
    // names the new SGBD (host.JobHost.sgbd_file_name). The steps file names the file closed.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var ende = asm_(a);
    _ = ende.op("ergs", str("CLOSED"), str("yes"));
    const t = try Rig.create(&.{
        .{ .name = "a.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "ENDE", eoj(&ende) }, .{ "J", plain(a) } } },
        .{ .name = "b.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "J", plain(a) } } },
    });
    defer t.destroy();
    try t.resolve("a");
    try testing.expectEqualStrings("ok", try t.job("J"));
    _ = try t.steps.take();
    try t.resolve("A.PRG"); // the same name: nothing closes
    try testing.expectEqualStrings("ok", try t.job("J"));
    try testing.expectEqualStrings("job a.prg J own; end ok", try t.steps.take());
    try t.resolve("/somewhere/b.prg");
    try testing.expectEqualStrings("b.prg", t.e.sgbd_file_name.items);
    // Seen from ENDE's results before the next job drops them: the close ExecuteJobPrivate
    // makes (Net:5634), the flag cleared first.
    t.e.options.sink = null;
    try testing.expect(t.e.config.close_sgbd);
    t.e.config.close_sgbd = false;
    try testing.expectEqual(null, try t.e.closeSgbdFs());
    const sets = t.e.resultSets().?;
    try testing.expectEqualStrings("yes", sets[1].get("CLOSED").?.value.text);
    try testing.expectEqualStrings("B", sets[0].get("VARIANTE").?.value.text);
    try testing.expectEqualStrings("b", sets[0].get("OBJECT").?.value.text);
    t.e.options.sink = t.steps.sink();
    try t.resolve("a");
    try testing.expectEqualStrings("ok", try t.job("J"));
    _ = try t.steps.take();
    try t.resolve("b");
    try testing.expectEqualStrings("ok", try t.job("J"));
    try testing.expectEqualStrings("job a.prg ENDE exit; end ok; job b.prg INITIALISIERUNG init; end ok; job b.prg J own; end ok", try t.steps.take());
    try testing.expectEqualStrings("b", t.e.resultSets().?[0].get("OBJECT").?.value.text);
}

test "a base-file job runs with the base file's string size; set 0's OBJECT is the base file's name" {
    // ExecuteJobPrivate (Net:5687): a job of a used file runs on that file's stream, with its
    // ArraySize (ArrayMaxBufSize); OBJECT is jobInfo.UsesInfo.Name, as the uses list writes it.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var size = asm_(a);
    _ = size.op("ssize", .{ .reg_l = reg.L0 }, .none).op("ergl", str("SIZE"), .{ .reg_l = reg.L0 });
    const size_code = eoj(&size);
    var fail = asm_(a);
    _ = fail.op("waitex", .{ .imm32 = 0x80000000 }, .none);
    var brk = asm_(a);
    _ = brk.op("break", .none, .none);
    const t = try Rig.create(&.{
        .{ .name = "t.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "OWN", size_code }, .{ "OWNFAIL", eoj(&fail) } }, .uses = &.{"Base"} },
        .{ .name = "base.prg", .jobs = &.{ .{ "INITIALISIERUNG", plain(a) }, .{ "B", size_code }, .{ "BFAIL", eoj(&fail) }, .{ "BRAISE", eoj(&brk) } }, .string_size = 16 },
    });
    defer t.destroy();
    try t.resolve("t");
    try testing.expectEqualStrings("ok", try t.job("OWN"));
    try testing.expectEqual(1024, t.e.resultSets().?[1].get("SIZE").?.value.integer);
    try testing.expectEqualStrings("t", t.e.resultSets().?[0].get("OBJECT").?.value.text);
    try testing.expectEqualStrings("ok", try t.job("B"));
    try testing.expectEqual(16, t.e.resultSets().?[1].get("SIZE").?.value.integer);
    try testing.expectEqualStrings("Base", t.e.resultSets().?[0].get("OBJECT").?.value.text);
    try testing.expectEqualStrings("T", t.e.resultSets().?[0].get("VARIANTE").?.value.text);
    // FILE is the open SGBD's file (t.prg), for B too, whose code is base.prg's: TraceSteps.cs
    // takes it from upstream's executeJob('SgbdFileName') line.
    try testing.expectEqualStrings("job t.prg INITIALISIERUNG init; end ok; job t.prg OWN own; end ok; job t.prg B own; end ok", try t.steps.take());
    // A used file's job that fails with an exception that is not an EDIABAS error (Net:5701):
    // the message names the file; an EDIABAS error stays itself.
    try testing.expectEqualStrings("ExecuteJobPrivate: SGBD not found: /ecu/base.prg", try t.job("BFAIL"));
    try testing.expectEqualStrings("EDIABAS_BIP_0008", try t.job("BRAISE"));
    try testing.expect(!std.mem.startsWith(u8, try t.job("OWNFAIL"), "ExecuteJobPrivate"));
}

test "a missing job is SYS-0008; a file newer than EDIABAS 7.7.3 is BIP-0009; neither runs INITIALISIERUNG" {
    // ExecuteJobPrivate (Net:5645, :5654). Trapped, the call ends with no job run.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const t = try Rig.create(&.{
        .{ .name = "t.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "J", plain(a) }, .{ "MASK", maskAll(a) } }, .bip = 0x070703 },
        .{ .name = "new.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "J", plain(a) } }, .bip = 0x070704 },
    });
    defer t.destroy();
    try t.resolve("t");
    try testing.expectEqualStrings("EDIABAS_SYS_0008", try t.job("NONE"));
    try testing.expectEqual(errors.sys_0008, t.e.errorLast());
    try testing.expectEqualStrings("ok", try t.job("j"));
    try t.resolve("new");
    try testing.expectEqualStrings("EDIABAS_BIP_0009", try t.job("J"));
    try testing.expectEqualStrings("job t.prg INITIALISIERUNG init; end ok; job t.prg J own; end ok", try t.steps.take());
    // A mask the last job left traps it: the call ends with no job run, nothing failed.
    try t.resolve("t");
    try testing.expectEqualStrings("ok", try t.job("MASK"));
    try t.resolve("new");
    try testing.expectEqualStrings("ok", try t.job("J"));
    try testing.expectEqual(errors.trapBit(errors.bip_0009), t.e.m.trap_bit);
    try testing.expectEqualStrings("job t.prg INITIALISIERUNG init; end ok; job t.prg MASK own; end ok", try t.steps.take());
}

test "set 0 is kept after a raise and given by resultSets; a job that fails before its loop leaves none" {
    // Ruling F8: JobResult keeps its shape; resultSets() gives _resultSets.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var brk = asm_(a);
    _ = brk.op("ergs", str("BEFORE"), str("x")).op("enewset", .none, .none).op("ergs", str("OPEN"), str("y")).op("break", .none, .none);
    const t = try Rig.create(&.{.{ .name = "t.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "J", eoj(&brk) } } }});
    defer t.destroy();
    try testing.expectEqual(null, t.e.resultSets());
    try t.resolve("t");
    try testing.expectEqualStrings("EDIABAS_BIP_0008", try t.job("J"));
    const sets = t.e.resultSets().?;
    try testing.expectEqual(2, sets.len);
    try testing.expectEqualStrings("T", sets[0].get("VARIANTE").?.value.text);
    // The set the job closed is kept; the set still open when it raised is not (Net:5873).
    try testing.expectEqualStrings("x", sets[1].get("BEFORE").?.value.text);
    try testing.expectEqual(errors.bip_0008, t.e.errorLast());
}

test "the cancel flag set during a job ends it cancelled; close's ENDE does not read it" {
    // AbortJobFunc (Net:5815) is read before each instruction; Dispose drops it before
    // CloseSgbdFs (Net:3384).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var conn = asm_(a);
    _ = conn.op("ergs", str("BEFORE"), str("x")).op("enewset", .none, .none).op("xconnect", .none, .none).op("ergs", str("AFTER"), str("x"));
    const t = try Rig.create(&.{.{ .name = "t.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "ENDE", eoj(&conn) }, .{ "J", eoj(&conn) } } }});
    defer t.destroy();
    t.flag_iface.flag = &t.cancel;
    try t.resolve("t");
    try testing.expectEqualStrings("cancelled", try t.job("J"));
    try testing.expectEqualStrings("job t.prg INITIALISIERUNG init; end ok; job t.prg J own; end cancelled", try t.steps.take());
    try testing.expectEqual(2, t.e.resultSets().?.len);
    try testing.expect(t.e.resultSets().?[1].get("AFTER") == null);
    try t.e.close();
    try testing.expectEqualStrings("job t.prg ENDE exit; end ok", try t.steps.take());
    try testing.expectEqualStrings("x", t.e.resultSets().?[2].get("AFTER").?.value.text);
    // Set before a job, the job ends before its first instruction; INITIALISIERUNG is cancelled
    // too, and the SGBD closes without ENDE.
    try testing.expectEqualStrings("cancelled", try t.job("J"));
    try testing.expectEqualStrings("job t.prg INITIALISIERUNG init; end cancelled", try t.steps.take());
    try testing.expectEqual(null, t.e.open);
}

test "max_steps: a job that loops for ever ends with step_limit" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var loop = asm_(a);
    _ = loop.op("jump", .{ .imm32 = @bitCast(@as(i32, -6)) }, .none);
    const t = try Rig.create(&.{.{ .name = "t.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "LOOP", eoj(&loop) } } }});
    defer t.destroy();
    t.e.options.max_steps = 1000;
    try t.resolve("t");
    try testing.expectEqualStrings("step_limit", try t.job("LOOP"));
}

test "resolveSgbd: the same name is taken at once; no file, a group file or one too short fails and empties the names" {
    // ResolveSgbdFile (Net:5321) and GetFileType (Net:5408). The catch (Net:5397) writes
    // _sgbdFileName itself: no close is asked for, so the SGBD open stays open and the next
    // job runs on it, as upstream's does.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const t = try Rig.create(&.{
        .{ .name = "t.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "J", plain(a) } } },
        .{ .name = "g.grp", .jobs = &.{.{ "J", plain(a) }}, .file_type = 0 },
        .{ .name = "short.prg", .jobs = &.{}, .raw = "BEST/short" },
    });
    defer t.destroy();
    try t.resolve("T.PRG");
    const loads = t.folder.loads;
    try t.resolve("t"); // _sgbdFileResolveLast: no lookup
    try t.resolve("/elsewhere/T.grp");
    try testing.expectEqual(loads, t.folder.loads);
    try testing.expectEqualStrings("ok", try t.job("J"));
    const cases = [_]struct { []const u8, []const u8 }{
        .{ "missing", file_not_found_message },
        .{ "g", group_message },
        .{ "short", unreadable_message },
    };
    for (cases) |c| {
        try t.resolve("t");
        try testing.expectEqualStrings("ok", try t.job("J"));
        try testing.expect(!t.e.config.close_sgbd);
        const f = (try t.e.resolveSgbd(c[0])).?;
        try testing.expectEqualStrings(c[1], f.failed);
        try testing.expectEqualStrings("", t.e.sgbd_file_name.items);
        try testing.expectEqualStrings("", t.e.resolve_last.items);
        try testing.expect(!t.e.config.close_sgbd);
        // The SGBD still open runs the job.
        try testing.expectEqualStrings("ok", try t.job("J"));
    }
    _ = try t.steps.take();
    // Closed, nothing is named: the open fails.
    try t.e.close();
    try testing.expectEqualStrings(open_failed_message, try t.job("J"));
    try testing.expectEqualStrings("", try t.steps.take());
}

test "ArgString is encoded as Windows-1252; ExecuteJob clears both argument sets after the job" {
    // ArgString (Net:2596): Encoding.GetBytes, a character Windows-1252 lacks is `?`.
    // INITIALISIERUNG and ENDE read the std arguments, the own job its own (GetActiveArgBinary).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const t = try Rig.create(&.{.{ .name = "t.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "J", plain(a) } } }});
    defer t.destroy();
    try t.resolve("t");
    try t.e.setArgs(.{ .text = "\u{E4}\u{20AC}\u{2713};x" });
    try t.e.setStdArgs(.{ .binary = "\x00\x01" });
    try testing.expectEqualStrings("ok", try t.job("J"));
    try testing.expectEqualStrings("job t.prg INITIALISIERUNG init \x00\x01; end ok; job t.prg J own \xE4\x80?;x; end ok", try t.steps.take());
    try testing.expectEqualStrings("ok", try t.job("J"));
    try testing.expectEqualStrings("job t.prg J own; end ok", try t.steps.take());
}

test "ResultsRequests: a duplicate is refused; the request is kept from job to job and from SGBD to SGBD" {
    // Upstream reads the request only in etag (Net:994); here, Store.requested.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var two = asm_(a);
    _ = two.op("ergs", str("A"), str("a")).op("ergs", str("B"), str("b"));
    const t = try Rig.create(&.{
        .{ .name = "t.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "J", eoj(&two) } } },
        .{ .name = "u.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "J", eoj(&two) } } },
    });
    defer t.destroy();
    try testing.expectError(error.DuplicateName, t.e.setResultsRequest("a;A"));
    try t.e.setResultsRequest("b");
    try t.resolve("t");
    for (0..2) |_| {
        try testing.expectEqualStrings("ok", try t.job("J"));
        try testing.expect(!t.e.open.?.host.store.requested("A"));
        try testing.expect(t.e.open.?.host.store.requested("B"));
    }
    try t.resolve("u");
    try testing.expectEqualStrings("ok", try t.job("J"));
    try testing.expectEqualStrings("u.prg", t.e.open.?.program.units[0].name);
    try testing.expect(!t.e.open.?.host.store.requested("A"));
    try t.e.setResultsRequest("");
    try testing.expectEqualStrings("ok", try t.job("J"));
    try testing.expect(t.e.open.?.host.store.requested("A"));
}

test "R-resultlife: the results resultSets gives outlive the open SGBD's memory; a failure message is the engine's copy" {
    // A job that ends before its loop (SYS-0008) leaves _resultSets as the last job made them,
    // though the SGBD they came from was closed and another opened in its memory.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var x = asm_(a);
    _ = x.op("ergs", str("X"), str("kept text"));
    var fail = asm_(a);
    _ = fail.op("waitex", .{ .imm32 = 0x80000000 }, .none);
    const t = try Rig.create(&.{
        .{ .name = "t.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "J", eoj(&x) }, .{ "FAIL", eoj(&fail) } } },
        .{ .name = "u.prg", .jobs = &.{.{ "INITIALISIERUNG", initDone(a, 1) }} },
    });
    defer t.destroy();
    try t.resolve("t");
    try testing.expectEqualStrings("ok", try t.job("J"));
    try t.resolve("u");
    try testing.expectEqualStrings("EDIABAS_SYS_0008", try t.job("J"));
    try testing.expectEqualStrings("kept text", t.e.resultSets().?[1].get("X").?.value.text);
    try testing.expectEqualStrings("t", t.e.resultSets().?[0].get("OBJECT").?.value.text);
    try t.resolve("t");
    const r = try t.e.executeJob("FAIL");
    const room = t.e.message.allocatedSlice();
    try testing.expect(r.failure.failed.ptr == room.ptr);
}

/// An engine on a real Ecu folder (a temporary one): container.DirLoader with its listing
/// cache, as production makes it, and the user files in the same folder.
const DiskRig = struct {
    arena: std.heap.ArenaAllocator,
    tmp: testing.TmpDir,
    path: []const u8,
    cache: std.heap.ArenaAllocator,
    dir_loader: container.DirLoader,
    shared: machine.SharedMemory,
    fixed: clock.Fixed,
    off: iface_offline.Offline,
    e: Engine,

    fn create(specs: []const Spec) !*DiskRig {
        const io = testing.io;
        const t = try testing.allocator.create(DiskRig);
        errdefer testing.allocator.destroy(t);
        t.* = undefined;
        t.arena = .init(testing.allocator);
        errdefer t.arena.deinit();
        const a = t.arena.allocator();
        t.tmp = testing.tmpDir(.{ .iterate = true });
        errdefer t.tmp.cleanup();
        for (specs) |s| try t.tmp.dir.writeFile(io, .{ .sub_path = s.name, .data = try build(a, s) });
        t.path = try t.tmp.dir.realPathFileAlloc(io, ".", a);
        t.cache = .init(testing.allocator);
        t.dir_loader = .{ .io = io, .dir = t.tmp.dir, .cache = &t.cache };
        t.fixed = .{ .gpa = a, .local = .{ .year = 2026, .month = 12, .day = 5, .hour = 12, .minute = 0, .second = 0, .ticks_ms = 0 } };
        t.off = .{};
        t.shared = .init(a);
        t.e = try .init(a, .{
            .gpa = testing.allocator,
            .loader = .dir(&t.dir_loader),
            .ecu_path = t.path,
            .files_io = io,
            .files_dir = t.tmp.dir,
            .interface = t.off.interface(),
            .clock = t.fixed.clock(),
            .shared = &t.shared,
        });
        return t;
    }

    fn destroy(t: *DiskRig) void {
        t.e.deinit();
        t.cache.deinit();
        t.tmp.cleanup();
        t.arena.deinit();
        testing.allocator.destroy(t);
    }

    fn job(t: *DiskRig, name: []const u8) ![]const u8 {
        return switch (try t.e.executeJob(name)) {
            .ok => "ok",
            .failure => |f| switch (f) {
                .raised => |c| errors.name(c) orelse "?",
                .failed => |text| try t.arena.allocator().dupe(u8, text),
                .cancelled => "cancelled",
                .step_limit => "step_limit",
            },
        };
    }
};

test "F16: an SGBD whose uses list names 300 files lists the Ecu folder once per open, for SGBD lookups only" {
    // Ruling F16 (amended): the resolve and the open after it share one listing; the uses
    // list's 300 lookups are answered from it; a job on the open SGBD lists nothing. A new
    // open (another name, or the same after close) lists again. User files (fopen) are looked
    // up by files.zig, not counted here.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var names: [300][]const u8 = undefined;
    for (&names, 0..) |*n, i| n.* = try std.fmt.allocPrint(a, "U{d}", .{i});
    var x = asm_(a);
    _ = x.op("ergs", str("FROM"), str("u7"));
    const t = try DiskRig.create(&.{
        .{ .name = "T.PRG", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "J", plain(a) } }, .uses = &names },
        .{ .name = "u7.prg", .jobs = &.{.{ "U7JOB", eoj(&x) }} },
        .{ .name = "other.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "J", plain(a) } } },
        .{ .name = "fixture.txt", .jobs = &.{}, .raw = "not an SGBD\n" },
    });
    defer t.destroy();
    try testing.expectEqual(null, try t.e.resolveSgbd("t"));
    try testing.expectEqual(1, t.dir_loader.listings);
    try testing.expectEqualStrings("ok", try t.job("J"));
    try testing.expectEqualStrings("ok", try t.job("U7JOB"));
    try testing.expectEqualStrings("u7", t.e.resultSets().?[1].get("FROM").?.value.text);
    try testing.expectEqualStrings("U7", t.e.resultSets().?[0].get("OBJECT").?.value.text);
    try testing.expectEqual(1, t.dir_loader.listings);
    try testing.expectEqual(null, try t.e.resolveSgbd("other"));
    try testing.expectEqualStrings("ok", try t.job("J"));
    try testing.expectEqual(2, t.dir_loader.listings);
    try t.e.close();
    try testing.expectEqualStrings("ok", try t.job("J")); // reopened without a resolve
    try testing.expectEqual(3, t.dir_loader.listings);
    try testing.expectEqual(null, try t.e.resolveSgbd("other")); // the last name: no lookup
    try testing.expectEqual(3, t.dir_loader.listings);
}

test "README D24: the engine serves its own Ecu folder: an EcuPath not byte-equal to it, set by the API or left by a refused cfgis, opens nothing" {
    // Upstream opens SGBDs and user files wherever EcuPath points. Here both _ecuPath and the
    // config's EcuPath (what a job's cfgsg reads) must be byte-equal to the engine's folder
    // (ruling R-ecupathone: one comparison, one outcome); else the open SGBD closes and no
    // SGBD resolves or opens, so no job runs and no user file opens. A cfgis of EcuPath stores
    // its number in the config before it is refused (props.zig): upstream would go on
    // running jobs from the folder and fail each fopen (a folder named "5"); here the next job
    // fails its open until EcuPath is the folder again.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var read = asm_(a);
    _ = read.op("cfgsg", .{ .reg_s = reg.S1 }, str("EcuPath"))
        .op("scat", .{ .reg_s = reg.S1 }, str("/fixture.txt"))
        .op("fopen", .{ .reg_i = reg.I0 }, .{ .reg_s = reg.S1 })
        .op("freadln", .{ .reg_s = reg.S2 }, .{ .reg_i = reg.I0 })
        .op("ergs", str("LINE1"), .{ .reg_s = reg.S2 });
    var spoil = asm_(a);
    _ = spoil.op("cfgis", str("EcuPath"), .{ .imm32 = 5 });
    const t = try DiskRig.create(&.{
        .{ .name = "t.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "ENDE", plain(a) }, .{ "READ", eoj(&read) }, .{ "SPOIL", eoj(&spoil) } } },
        .{ .name = "fixture.txt", .jobs = &.{}, .raw = "line one\nline two\n" },
    });
    defer t.destroy();
    const p = t.e.props();
    try testing.expectEqual(null, try t.e.resolveSgbd("t"));
    try testing.expectEqualStrings("ok", try t.job("READ"));
    try testing.expectEqualStrings("line one", t.e.resultSets().?[1].get("LINE1").?.value.text);
    try testing.expectEqualStrings(t.path, t.e.user_files.ecu_path);
    // A refused cfgis: the job fails, the config's EcuPath is "5", the engine's path unchanged.
    try testing.expect(!std.mem.eql(u8, "ok", try t.job("SPOIL")));
    try testing.expectEqualStrings("5", p.get("EcuPath", .api).?);
    try testing.expectEqualStrings(t.path, p.ecu_path);
    try testing.expectEqualStrings(open_failed_message, try t.job("READ"));
    try testing.expectEqual(null, t.e.open);
    // The folder's path again (the same path: nothing closes).
    try p.set("EcuPath", t.path, false);
    try testing.expect(!p.close_sgbd);
    try testing.expectEqualStrings("ok", try t.job("READ"));
    // The API's EcuPath elsewhere: the SGBD closes, and neither it nor any other opens.
    try p.set("EcuPath", "/elsewhere", false);
    try testing.expectEqualStrings(open_failed_message, try t.job("READ"));
    try testing.expectEqual(null, t.e.open);
    try testing.expectEqualStrings(file_not_found_message, (try t.e.resolveSgbd("t")).?.failed);
    // Back (empty is the constructor's path): the SGBD opens. EcuPath is removed from the
    // config, so the job reads none and its fopen opens nothing, as upstream's would.
    try p.set("EcuPath", "", false);
    try testing.expectEqual(null, try t.e.resolveSgbd("t"));
    try testing.expectEqualStrings("EDIABAS_BIP_0006", try t.job("READ"));
    try p.set("EcuPath", t.path, false);
    try testing.expectEqualStrings("ok", try t.job("READ"));
    // Ruling R-ecupathone: byte-equal or refused. A trailing separator and a case-only
    // difference (which upstream's setter, comparing without case, would not even close on)
    // are refused as any other folder: the open SGBD closes, nothing opens or resolves, and
    // no job runs whose cfgsg would name the other spelling.
    const variants = [_][]const u8{ try std.mem.concat(a, u8, &.{ t.path, "/" }), try std.ascii.allocUpperString(a, t.path) };
    for (variants) |v| {
        try testing.expect(t.e.open != null);
        try p.set("EcuPath", v, false);
        try testing.expectEqualStrings(open_failed_message, try t.job("READ"));
        try testing.expectEqual(null, t.e.open);
        try testing.expectEqualStrings(file_not_found_message, (try t.e.resolveSgbd("t")).?.failed);
        try p.set("EcuPath", t.path, false);
        try testing.expectEqual(null, try t.e.resolveSgbd("t"));
        try testing.expectEqualStrings("ok", try t.job("READ"));
    }
}

test "R-propflags: SimulationPath asks for a close, run before the next job; EcuPath also forgets the last name resolved" {
    // _closeSgbdFs and ClearGroupMapping (Net:3619 to :3667): the engine acts on
    // Props.close_sgbd before the next job (ExecuteJobPrivate, Net:5634) and on
    // Props.clear_groups before the next resolve, and clears each.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const t = try Rig.create(&.{.{ .name = "t.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "ENDE", plain(a) }, .{ "J", plain(a) } } }});
    defer t.destroy();
    const p = t.e.props();
    try t.resolve("t");
    try testing.expectEqualStrings("ok", try t.job("J"));
    _ = try t.steps.take();
    try p.set("SimulationPath", "/sim", false);
    try testing.expect(p.close_sgbd);
    try testing.expectEqualStrings("ok", try t.job("J"));
    try testing.expect(!p.close_sgbd);
    try testing.expectEqualStrings("job t.prg ENDE exit; end ok; job t.prg INITIALISIERUNG init; end ok; job t.prg J own; end ok", try t.steps.take());
    var loads = t.folder.loads;
    try t.resolve("t");
    try testing.expectEqual(loads, t.folder.loads); // the last name: taken at once
    try p.set("EcuPath", "/other", false);
    try p.set("EcuPath", "", false); // the folder again; both flags set
    try testing.expect(p.close_sgbd and p.clear_groups);
    loads = t.folder.loads;
    try t.resolve("t");
    try testing.expect(!p.clear_groups);
    try testing.expect(t.folder.loads > loads); // looked up again
    try testing.expectEqualStrings("ok", try t.job("J"));
    try testing.expect(!p.close_sgbd);
    try testing.expectEqualStrings("job t.prg ENDE exit; end ok; job t.prg INITIALISIERUNG init; end ok; job t.prg J own; end ok", try t.steps.take());
}

test "R-hostgrowth: the engine's memory after 200 jobs is what it was after 20" {
    // Two SGBDs in turn (each job closes one, ENDE and all, and opens the other, INITIALISIERUNG
    // and all), arguments, a results request and a config path set each time, results kept
    // across an open, and a failure message: the open SGBD's memory and the kept results are
    // reused, the config's paths reuse their room (props.zig), and nothing else grows.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var x = asm_(a);
    _ = x.op("ergs", str("X"), str("some text to keep")).op("enewset", .none, .none).op("ergs", str("Y"), str("more"));
    var fail = asm_(a);
    _ = fail.op("ergs", str("X"), str("y")).op("waitex", .{ .imm32 = 0x80000000 }, .none);
    const jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "ENDE", eoj(&x) }, .{ "J", eoj(&x) }, .{ "FAIL", eoj(&fail) } };
    const t = try Rig.create(&.{ .{ .name = "a.prg", .jobs = jobs }, .{ .name = "b.prg", .jobs = jobs } });
    defer t.destroy();
    t.e.options.sink = null;
    var after_20: usize = 0;
    for (0..200) |i| {
        try t.resolve(if (i % 2 == 0) "a" else "b");
        try t.e.setArgs(.{ .text = "one;two;three" });
        try t.e.setStdArgs(.{ .text = "std" });
        try t.e.setResultsRequest("X;Y;Z");
        try t.e.props().set("SimulationPath", if (i % 3 == 0) "/sim/one" else "/sim/two", false);
        try testing.expectEqualStrings("ok", try t.job("J"));
        try testing.expect(!std.mem.eql(u8, "ok", try t.job("FAIL")));
        try testing.expectEqualStrings("EDIABAS_SYS_0008", try t.job("NONE"));
        if (i == 19) after_20 = t.engine_arena.queryCapacity();
    }
    try testing.expectEqual(after_20, t.engine_arena.queryCapacity());
}

test "ExecuteExitJob: an ENDE that fails with an exception that is not an EDIABAS error fails the job as ExecuteExitJob" {
    // Net:5521-5528: an EdiabasNetException is rethrown, anything else wrapped as
    // Exception("ExecuteExitJob", ex). Here the ENDE runs inside the next job, which closes the
    // SGBD after a resolve to another name; the SGBD is dropped and the job after it opens the
    // new one.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var fail = asm_(a);
    _ = fail.op("waitex", .{ .imm32 = 0x80000000 }, .none);
    var brk = asm_(a);
    _ = brk.op("break", .none, .none);
    const t = try Rig.create(&.{
        .{ .name = "a.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "ENDE", eoj(&fail) }, .{ "J", plain(a) } } },
        .{ .name = "r.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "ENDE", eoj(&brk) }, .{ "J", plain(a) } } },
        .{ .name = "b.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "J", plain(a) } } },
    });
    defer t.destroy();
    try t.resolve("a");
    try testing.expectEqualStrings("ok", try t.job("J"));
    try t.resolve("b");
    try testing.expectEqualStrings(exit_wrapper_message, try t.job("J"));
    try testing.expectEqual(null, t.e.open);
    try testing.expectEqualStrings("ok", try t.job("J"));
    // An EDIABAS error ENDE raises stays itself (SYS-0018, as any error in an exit job).
    try t.resolve("r");
    try testing.expectEqualStrings("ok", try t.job("J"));
    try t.resolve("b");
    try testing.expectEqualStrings("EDIABAS_SYS_0018", try t.job("J"));
    _ = try t.steps.take();
}

test "quirk: close() with a close pending re-enters CloseSgbdFs one level deep, as upstream's does" {
    // Dispose's CloseSgbdFs runs ENDE through ExecuteJobPrivate, which finds _closeSgbdFs (a
    // resolve to another name, or a config change, with no job since), clears it and closes
    // the same SGBD again (its ENDE runs there), then opens SgbdFileName and runs ENDE of
    // that, INITIALISIERUNG first; the outer finally drops whatever is open. The inner call
    // cleared the flag and no job can set it (Props refuses EcuPath, Simulation and
    // SimulationPath while a job runs), so it goes one level deep only.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const full = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "ENDE", plain(a) }, .{ "J", plain(a) } };
    var brk = asm_(a);
    _ = brk.op("break", .none, .none);
    const t = try Rig.create(&.{
        .{ .name = "a.prg", .jobs = full },
        .{ .name = "b.prg", .jobs = full },
        .{ .name = "noende.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "J", plain(a) } } },
        .{ .name = "raise.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "ENDE", eoj(&brk) } } },
    });
    defer t.destroy();
    // Another name: a's ENDE, then b's INITIALISIERUNG and ENDE.
    try t.resolve("a");
    try testing.expectEqualStrings("ok", try t.job("J"));
    _ = try t.steps.take();
    try t.resolve("b");
    t.e.deepest = 0;
    try t.e.close();
    try testing.expectEqual(2, t.e.deepest); // close's ENDE, then a's ENDE or b's INITIALISIERUNG in it
    try testing.expectEqualStrings("job a.prg ENDE exit; end ok; job b.prg INITIALISIERUNG init; end ok; job b.prg ENDE exit; end ok", try t.steps.take());
    try testing.expectEqual(null, t.e.open);
    try testing.expect(!t.e.config.close_sgbd);
    try t.e.close(); // nothing pending, nothing open: nothing runs
    try testing.expectEqualStrings("", try t.steps.take());
    // A config change: the same SGBD's ENDE, INITIALISIERUNG and ENDE again.
    try testing.expectEqualStrings("ok", try t.job("J"));
    _ = try t.steps.take();
    try t.e.props().set("SimulationPath", "/sim", false);
    try t.e.close();
    try testing.expectEqualStrings("job b.prg ENDE exit; end ok; job b.prg INITIALISIERUNG init; end ok; job b.prg ENDE exit; end ok", try t.steps.take());
    try testing.expectEqual(null, t.e.open);
    // A file with no ENDE of its own: the missing-job check comes first (before
    // INITIALISIERUNG): SYS-0008, ignored by Dispose.
    try t.resolve("a");
    try testing.expectEqualStrings("ok", try t.job("J"));
    _ = try t.steps.take();
    try t.resolve("noende");
    try t.e.close();
    try testing.expectEqualStrings("job a.prg ENDE exit; end ok", try t.steps.take());
    // SYS-0008 itself, not SYS-0018: the inner ExecuteExitJob's finally set _jobStdExit to
    // false (Net:5536), so the outer one's missing-job SetError is raised as it is.
    try testing.expectEqual(errors.sys_0008, t.e.errorLast());
    try testing.expectEqual(null, t.e.open);
    // For the same reason the new file's ENDE runs with _jobStdExit false: an error it raises
    // stays itself (BIP-0008), not SYS-0018.
    try t.resolve("a");
    try testing.expectEqualStrings("ok", try t.job("J"));
    _ = try t.steps.take();
    try t.resolve("raise");
    try t.e.close();
    try testing.expectEqualStrings("job a.prg ENDE exit; end ok; job raise.prg INITIALISIERUNG init; end ok; job raise.prg ENDE exit; end error EDIABAS_BIP_0008", try t.steps.take());
    try testing.expectEqual(errors.bip_0008, t.e.errorLast());
    try testing.expectEqual(null, t.e.open);
}

test "R-tabfail (README D26): a failed open, its table list or its job list corrupt, leaves nothing open; the next job opens again and fails the same way" {
    // Ruling R-tabcache moved ReadAllTables to the open; upstream keeps the half-read _sgbdFs
    // after it throws (Net:3937), not copied. No INITIALISIERUNG runs.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "J", plain(a) } };
    const bad_jobs = try a.dupe(u8, try build(a, .{ .name = "", .jobs = jobs }));
    std.mem.writeInt(i32, bad_jobs[0x88..][0..4], 0x7FFFFFF0, .little);
    const t = try Rig.create(&.{
        .{ .name = "good.prg", .jobs = jobs },
        .{ .name = "tabs.prg", .jobs = jobs, .tables = &.{ "T", "T" } },
        .{ .name = "jobs.prg", .jobs = &.{}, .raw = bad_jobs },
    });
    defer t.destroy();
    for ([_][]const u8{ "tabs", "jobs" }) |name| {
        try t.resolve("good");
        try testing.expectEqualStrings("ok", try t.job("J"));
        _ = try t.steps.take();
        try t.resolve(name);
        const first = try t.job("J");
        if (std.mem.eql(u8, name, "tabs")) try testing.expectEqualStrings(ops_tables.list_message, first);
        try testing.expect(!std.mem.eql(u8, "ok", first));
        try testing.expectEqual(null, t.e.open);
        try testing.expectEqualStrings(first, try t.job("J"));
        try testing.expectEqual(null, t.e.open);
        try testing.expectEqualStrings("", try t.steps.take());
    }
}

test "R-resultlife: the results of the last job outlive the SGBD memory a reopen frees" {
    // Job J on t; resolve u; a job on u that ends before its loop (SYS-0008) leaves
    // _resultSets as J made them, though their SGBD's memory was reset for u. The SGBD memory
    // is here freed back to the testing allocator at each open (`.free_all`), which poisons
    // it, so a result still pointing there cannot read right by luck.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var x = asm_(a);
    _ = x.op("ergs", str("X"), str("a result that must outlive the memory of the SGBD it came from"));
    const t = try Rig.create(&.{
        .{ .name = "t.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "J", eoj(&x) } } },
        .{ .name = "u.prg", .jobs = &.{.{ "INITIALISIERUNG", initDone(a, 1) }} },
    });
    defer t.destroy();
    t.e.sgbd_arena.* = .init(testing.allocator);
    t.e.sgbd_reset = .free_all;
    defer t.e.sgbd_arena.deinit();
    try t.resolve("t");
    try testing.expectEqualStrings("ok", try t.job("J"));
    try t.resolve("u");
    try testing.expectEqualStrings("EDIABAS_SYS_0008", try t.job("J"));
    try testing.expect(t.e.sets_kept);
    try testing.expectEqualStrings("a result that must outlive the memory of the SGBD it came from", t.e.resultSets().?[1].get("X").?.value.text);
    try testing.expectEqualStrings("t", t.e.resultSets().?[0].get("OBJECT").?.value.text);
}

test "R-basecancel (README D27): a cancelled job of a used file, and a cancelled ENDE, end cancelled, never wrapped" {
    // Upstream's abort is Exception("executeJob aborted"), which a used file's job wraps as
    // "ExecuteJobPrivate: SGBD not found: ..." (Net:5701) and ExecuteExitJob as
    // "ExecuteExitJob" (Net:5526). Here a cancel is never a failure (R-cancelcable).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var conn = asm_(a);
    _ = conn.op("xconnect", .none, .none).op("ergs", str("AFTER"), str("x"));
    const t = try Rig.create(&.{
        .{ .name = "t.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "ENDE", eoj(&conn) }, .{ "J", plain(a) } }, .uses = &.{"base"} },
        .{ .name = "base.prg", .jobs = &.{.{ "B", eoj(&conn) }} },
        .{ .name = "u.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "J", plain(a) } } },
    });
    defer t.destroy();
    t.flag_iface.flag = &t.cancel;
    try t.resolve("t");
    try testing.expectEqualStrings("cancelled", try t.job("B"));
    t.cancel.store(false, .release);
    try testing.expectEqualStrings("ok", try t.job("J"));
    try t.resolve("u");
    try testing.expectEqualStrings("cancelled", try t.job("J"));
    try testing.expectEqualStrings("job t.prg INITIALISIERUNG init; end ok; job t.prg B own; end cancelled; job t.prg J own; end ok; " ++
        "job t.prg ENDE exit; end cancelled", try t.steps.take());
    try testing.expectEqual(null, t.e.open);
}

test "the engine's own cancel routes: a cancel in GetFileType's lookup or in the open ends the call cancelled" {
    // A cancel during resolveSgbd changes nothing: SgbdFileName and the last name stay (see
    // resolveSgbd). A cancel in the open leaves nothing open; the next job opens again.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "J", plain(a) } };
    const t = try Rig.create(&.{ .{ .name = "t.prg", .jobs = jobs }, .{ .name = "u.prg", .jobs = jobs } });
    defer t.destroy();
    try t.resolve("t");
    t.folder.cancel = true;
    try testing.expectEqual(Failure.cancelled, (try t.e.resolveSgbd("u")).?);
    try testing.expectEqualStrings("t.prg", t.e.sgbd_file_name.items);
    try testing.expectEqualStrings("t", t.e.resolve_last.items);
    try testing.expectEqualStrings("cancelled", try t.job("J")); // the open's lookup
    try testing.expectEqual(null, t.e.open);
    try testing.expectEqualStrings("", try t.steps.take());
    t.folder.cancel = false;
    try testing.expectEqualStrings("ok", try t.job("J"));
    try t.resolve("u"); // looked up again, now found
    try testing.expectEqualStrings("u.prg", t.e.sgbd_file_name.items);
}

test "SetError inside a job empties the last name resolved (Net:4156): the next resolve of it looks again" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var brk = asm_(a);
    _ = brk.op("break", .none, .none);
    const t = try Rig.create(&.{.{ .name = "t.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "J", plain(a) }, .{ "RAISE", eoj(&brk) } } }});
    defer t.destroy();
    try t.resolve("t");
    try testing.expectEqualStrings("ok", try t.job("J"));
    try testing.expectEqualStrings("t", t.e.resolve_last.items);
    var loads = t.folder.loads;
    try t.resolve("t");
    try testing.expectEqual(loads, t.folder.loads);
    try testing.expectEqualStrings("EDIABAS_BIP_0008", try t.job("RAISE"));
    try testing.expectEqualStrings("", t.e.resolve_last.items);
    loads = t.folder.loads;
    try t.resolve("t");
    try testing.expect(t.folder.loads > loads);
    try testing.expectEqualStrings("t", t.e.resolve_last.items);
}

test "README D24: the close an EcuPath not the folder forces runs ENDE once and ends, by the API's EcuPath or a job's cfgis" {
    // The forced close belongs to the top-level job only (executeJob): the ENDE it runs, and
    // any job the engine runs on its own behalf, never forces one again.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var spoil = asm_(a);
    _ = spoil.op("cfgis", str("EcuPath"), .{ .imm32 = 5 });
    const t = try Rig.create(&.{.{ .name = "t.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "ENDE", plain(a) }, .{ "J", plain(a) }, .{ "SPOIL", eoj(&spoil) } } }});
    defer t.destroy();
    const p = t.e.props();
    for (0..2) |route| {
        try t.resolve("t");
        try testing.expectEqualStrings("ok", try t.job("J"));
        if (route == 0) {
            try p.set("EcuPath", "/elsewhere", false);
        } else {
            try testing.expect(!std.mem.eql(u8, "ok", try t.job("SPOIL")));
            try testing.expectEqualStrings("5", p.get("EcuPath", .api).?);
        }
        _ = try t.steps.take();
        t.e.deepest = 0;
        try testing.expectEqualStrings(open_failed_message, try t.job("J"));
        try testing.expectEqualStrings("job t.prg ENDE exit; end ok", try t.steps.take());
        try testing.expectEqual(2, t.e.deepest);
        try testing.expectEqual(null, t.e.open);
        try testing.expectEqualStrings(open_failed_message, try t.job("J"));
        try testing.expectEqualStrings("", try t.steps.take());
        try p.set("EcuPath", "", false);
    }
}
