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
//! ResultSets would give: the last job's, whatever ran since. They are valid until the next call
//! that runs a job (call, executeJob, close, resolveSgbd of a group file, which runs
//! IDENTIFIKATION). A failure message the engine returns is its own copy (ruling R-failmsg),
//! valid until the next call into the engine.
//!
//! The Ecu folder (README D24): the engine serves the folder it is made with
//! (Options.ecu_path: the loader's and the user files' folder). Upstream reads EcuPath at each
//! open, so an EcuPath the API sets to another folder would open SGBDs and user files there.
//! Here one byte-equal comparison decides (ruling R-ecupathone): while _ecuPath or the config's
//! EcuPath (one the API set, or a refused cfgis left) is not exactly the folder's path, the
//! open SGBD closes, no SGBD resolves or opens, and so no job runs and no user file opens
//! (host.Options.ecu_folder checks the same for each job's user files).

const std = @import("std");
const trace_mod = @import("trace.zig");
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
const vjobs = @import("vjobs.zig");
const ops_results = @import("ops_results.zig");
const win1252 = @import("../win1252.zig");
const Allocator = std.mem.Allocator;
const Machine = machine.Machine;

/// A job's arguments as the API sets them: ArgString (text, encoded as Windows-1252 bytes; ""
/// is none) or ArgBinary (the bytes as they are).
pub const Args = union(enum) { text: []const u8, binary: []const u8 };

/// How a job failed. `raised`: an EDIABAS error ended it (errorLast() names it too). `failed`:
/// any other exception, with a message (the engine's copy, valid until the next call into the
/// engine). `cancelled`: Options.cancel was set, or the task's cancel request arrived, before an
/// instruction or inside an opcode that waits (AbortJobFunc's "executeJob aborted"). `step_limit`:
/// Options.max_steps instructions ran without the job ending (a bound upstream lacks; ruling
/// F14 gives it its own variant; README D25).
pub const Failure = union(enum) { raised: errors.Code, failed: []const u8, cancelled, step_limit };

/// What executeJob gives: the result sets (set 0 first, as ResultSets holds them) or the
/// failure. The sets are valid until the next call that runs a job. After a failure,
/// resultSets() gives what upstream's ResultSets would (ruling F8).
pub const JobResult = union(enum) { ok: []const results.Set, failure: Failure };

/// Each job the engine runs, in order: the job line and the end line of a steps file
/// (reference/harness/coverage/TraceSteps.cs). `beginFn` is called as the job is handed to the JobHost, with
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
/// WriteFailed. Neither function, nor the writer, may call back into the engine: a job is
/// running, and a call from inside it could reset the open SGBD's memory the running job uses.
pub const JobSink = struct {
    ctx: *anyopaque,
    /// `.quiet` for a trace of a live job, which must run as it would untraced; `.upstream` for
    /// one held to upstream's own trace. No default: whoever makes a sink says which it is.
    reads: trace_mod.Reads,
    beginFn: *const fn (ctx: *anyopaque, file: []const u8, job: []const u8, kind: machine.JobKind, args: []const u8) anyerror!?*std.Io.Writer,
    endFn: *const fn (ctx: *anyopaque, outcome: run.Outcome) anyerror!void,
};

/// One job for Engine.call, as a job list's job string gives it (reference/harness/coverage's JobString).
pub const Call = struct {
    /// The SGBD or group, as ResolveSgbdFile is given it.
    sgbd: []const u8,
    job: []const u8,
    /// ArgString (text) or ArgBinary; null: none.
    args: ?Args = null,
    /// ArgStringStd or ArgBinaryStd; null: none.
    std_args: ?Args = null,
    /// ResultsRequests, "" for none.
    results: []const u8 = "",

    /// The call a job list's job string makes (ruling F9 and R-f9home: the one mapping the
    /// follower, trace_follow.followJobs, and the dev runner share). `spec` is a
    /// coverage_model.JobSpec (job, args, args_binary, std_args, std_args_binary, results,
    /// sgbd), taken by its fields so that the engine does not import the job-list model; its
    /// `sgbd`, when not null, is the job's own SGBD, else the run's `run_sgbd`. A binary
    /// argument wins over a text one, as Program.cs sets ArgBinary after ArgString.
    pub fn of(spec: anytype, run_sgbd: []const u8) Call {
        return .{
            .sgbd = spec.sgbd orelse run_sgbd,
            .job = spec.job,
            .args = if (spec.args_binary) |b| .{ .binary = b } else if (spec.args) |t| .{ .text = t } else null,
            .std_args = if (spec.std_args_binary) |b| .{ .binary = b } else if (spec.std_args) |t| .{ .text = t } else null,
            .results = spec.results,
        };
    }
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
    /// NoInitForVJobs (Net:5889): the virtual jobs (`vjobs.zig`) run without
    /// INITIALISIERUNG.
    no_init_for_vjobs: bool = false,
    /// `_JOBCOMMENTS` finds its job's block in any case, as the .NET service's
    /// JobDescriptions.IgnoreCase makes it (vjobs.CommentsLookup; plan 5 preflight P5-F16).
    /// False: upstream's lookup.
    job_comments_ignore_case: bool = false,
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
/// ResolveSgbdFile's exception when a group's IDENTIFIKATION gives no VARIANTE text (Net:5361;
/// the ArgumentOutOfRangeException's parameter name left out, as elsewhere in this port).
pub const no_variant_message = "ResolveSgbdFile: No variant found";
/// ExecuteIdentJob's wrapper of an exception that is not an EDIABAS error (Net:5559).
pub const ident_wrapper_message = "executeIdentJob";
/// ExecuteVJob's wrapper of the delegate's exception (Net:5904).
pub const vjob_wrapper_message = "executeVJob";
/// The ResultsRequests setter's Dictionary.Add of a word given twice (an ArgumentException).
pub const duplicate_request_message = "An item with the same key has already been added.";
const job_ident = "IDENTIFIKATION";

/// An open SGBD (OpenSgbdFs): its program, its tables, the host its jobs run on, and whether
/// a virtual job has read its info section since the open (_descriptionInfos, which OpenSgbdFs
/// empties and ReadDescriptions fills). Lives in the engine's SGBD arena until the next open
/// reuses it.
const Open = struct { program: container.Program, cache: ops_tables.Cache, host: host.JobHost, descriptions_read: bool = false };

/// One entry of _groupMappingDict (VariantInfo, Net:2288): the variant IDENTIFIKATION gave, and
/// as its family the name ResolveSgbdFile was given (the quirk, Net:5368), both as resolved.
const Variant = struct { variant: []const u8, family: []const u8 };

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
    /// _resultSysDict (ruling R-vjobsys): engine-wide, cleared only as a job (not a virtual
    /// one) begins (Net:5771). It is the store of `sys_host`, the host the last job ran on,
    /// while that host's memory lives; when the SGBD memory is reused (the next open), its
    /// entries are first copied into sys_arena (`sys_kept`), as keepResultSets does for the
    /// sets (ruling R-resultlife).
    sys_host: ?*host.JobHost = null,
    sys_kept: []const results.Entry = &.{},
    sys_arena: *std.heap.ArenaAllocator,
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
    /// _groupMappingDict: a group file's name (lower case, no extension) to its variant. One
    /// entry per group file of the folder resolved since the last ClearGroupMapping, in
    /// group_arena, which ClearGroupMapping resets.
    groups: std.StringHashMapUnmanaged(Variant) = .empty,
    group_arena: *std.heap.ArenaAllocator,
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
    /// `.retain_capacity` (the room is reused, R-hostgrowth). The R-resultlife tests put
    /// sgbd_arena over the tests' Poisoning allocator and set `.free_all`, so that anything still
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
        const e: Engine = .{
            .arena = arena,
            .options = options,
            .m = try .init(arena, options.shared),
            .config = config,
            .user_files = user_files,
            .clock = clk,
            .sgbd_arena = try childArena(arena),
            .kept_arena = try childArena(arena),
            .sys_arena = try childArena(arena),
            .scratch = try childArena(arena),
            .group_arena = try childArena(arena),
        };
        // The constructor's _instanceCount++ (Net:3176), once nothing can fail; deinit is
        // Dispose's decrement.
        options.shared.attach();
        return e;
    }

    /// The user files closed (their bytes are Options.gpa's). The rest is the arena's. No ENDE:
    /// close() runs it. The end of Dispose (Net:3409): the last engine on the shared memory
    /// disposed empties it.
    pub fn deinit(self: *Engine) void {
        self.user_files.deinit();
        self.options.shared.detach();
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

    /// Path.GetFileNameWithoutExtension(SgbdFileName) (NativeEdiabasApi.StoreVariant): the file
    /// resolveSgbd settled on, lower case without its extension: the name asked for, or a group's
    /// variant. Null before any resolve, and after one failed. Valid until the next resolve.
    pub fn sgbdName(self: *const Engine) ?[]const u8 {
        const name = self.sgbd_file_name.items;
        if (name.len == 0) return null;
        const dot = std.mem.lastIndexOfScalar(u8, name, '.') orelse return name;
        return name[0..dot];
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
    /// (type 0) names its variant: the one the group map holds for it, else the one its
    /// IDENTIFIKATION gives (resolveGroup), which runs here, a job like any other (ENDE of the
    /// SGBD open before it, the group's INITIALISIERUNG, each through the sink). A failure
    /// empties SgbdFileName, GroupName, FamilyName and the last name (without asking for a
    /// close, as upstream writes the field), and is the result; null is success.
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
            if (file_type == 0) {
                if (try self.resolveGroup(sa, base, name)) |f| break :failure f;
                return null;
            }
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

    /// One job as a client of the API runs it: what reference/harness/coverage/Program.cs does for each job
    /// of a job list (RunOne: both argument sets cleared, ResultsRequests, ArgString or
    /// ArgBinary, ArgStringStd or ArgBinaryStd, ResolveSgbdFile, ExecuteJob), written once for
    /// every runner of a job list (ruling F9: trace_follow.followJobs and the dev runner's
    /// `run`). The first exception ends it, as Program.cs's catch takes it: a word the request
    /// names twice (`failed`, duplicate_request_message, the setter's ArgumentException), the
    /// resolve's failure, or the job's. Its sets are valid until the next call that runs a job,
    /// a failure message until the next call into the engine.
    pub fn call(self: *Engine, c: Call) Error!JobResult {
        self.args.clearRetainingCapacity();
        self.std_args.clearRetainingCapacity();
        self.setResultsRequest(c.results) catch |e| switch (e) {
            error.OutOfMemory => return error.OutOfMemory,
            error.DuplicateName => return .{ .failure = try self.keep(.{ .failed = duplicate_request_message }) },
        };
        if (c.args) |a| try self.setArgs(a);
        if (c.std_args) |a| try self.setStdArgs(a);
        if (try self.resolveSgbd(c.sgbd)) |f| return .{ .failure = f };
        return self.executeJob(c.job);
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
    /// version (BIP-0009), the job (a virtual job when the SGBD has none of the name, else
    /// SYS-0008), then the job itself. Not recursive, BIP-0009 and SYS-0008 fail the call
    /// whatever the last job masked (README D76): upstream's trapped SetError ends it with no
    /// job run and nothing failed, so the caller would take the last job's sets for this one's.
    /// INITIALISIERUNG's own call (recursive) keeps upstream's trap.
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
        if (o.program.units[0].bip_version > ediabas_bip_version) return self.notRun(errors.bip_0009, recursive);
        const job = o.program.job(name) orelse {
            // VJobList (Net:5658): the three ported; the other four are SYS-0008 with no
            // INITIALISIERUNG run, its request left set (README D29, ruling R-vjobnoinit).
            if (vjobs.find(name)) |which| return self.executeVJob(o, which);
            return self.notRun(errors.sys_0008, recursive);
        };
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
        self.sys_host = &o.host; // _resultSysDict.Clear() (Net:5771): this job's from now on
        const ended = try o.host.runJob(&self.m, job, .{
            // RaiseError reads _jobStdExit, not the job's name: exit exactly while
            // ExecuteExitJob runs. The ENDE upstream's re-entered close runs after the inner
            // ExecuteExitJob's finally cleared it (Net:5536) raises its own code; it is a std
            // job still (its arguments are the std ones), so the machine sees it as `init`, the
            // kind that raises as is.
            .kind = if (self.std_exit) .exit else if (kind == .exit) .init else kind,
            .args = args,
            .trace = trace,
            .trace_reads = if (self.options.sink) |k| k.reads else .upstream,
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

    /// ResolveSgbdFile's group route (Net:5339): the variant the group map holds for `base`,
    /// else the one IDENTIFIKATION gives, run with SgbdFileName `base.grp` (so the SGBD open
    /// before closes first, ENDE and all, and the group opens with its INITIALISIERUNG). A new
    /// variant goes into the map with `name`, as given, as its family: the quirk of Net:5368,
    /// so the group resolved again (after another SGBD; the same name again is the short cut)
    /// has as FamilyName the name it was asked for by, not IDENTIFIKATION's FAMILIE. Then
    /// GroupName is `base`, FamilyName the family, SgbdFileName `<variant>.prg` (the group
    /// closes before the next job).
    ///
    /// The variant comes from an SGBD's result, so it is input. It is never joined to a path:
    /// SgbdFileName is opened by the loader's lookup (container.openFile), with the folder's
    /// name rules (a plain file name; one with a separator, `..`, or a second dot opens
    /// nothing), its letter-case rule (D16) and the size cap. A variant naming a group (itself,
    /// or another that names it back) gives `<group>.prg`, which opens nothing: no resolve is
    /// entered again, so nothing recurses, as upstream's (it appends ".prg" and opens that).
    fn resolveGroup(self: *Engine, sa: Allocator, base: []const u8, name: []const u8) Error!?Failure {
        var variant: []const u8 = "";
        var family: []const u8 = "";
        if (self.groups.get(base)) |v| {
            variant = v.variant;
            family = v.family;
        }
        if (variant.len == 0) {
            try self.setSgbdFileName(base, ".grp");
            const found = switch (try self.executeIdentJob(sa)) {
                .failure => |f| return f,
                .found => |x| x,
            };
            variant = try container.lowerAlloc(sa, found.variant);
            if (found.family.len > 0) family = try container.lowerAlloc(sa, found.family);
            if (variant.len == 0) return try self.keep(.{ .failed = no_variant_message });
            const ga = self.group_arena.allocator();
            try self.groups.put(ga, try ga.dupe(u8, base), .{ .variant = try ga.dupe(u8, variant), .family = try ga.dupe(u8, name) });
        }
        try replace(self.arena, &self.group_name, base);
        try replace(self.arena, &self.family_name, family);
        try self.setSgbdFileName(variant, ".prg");
        try replace(self.arena, &self.resolve_last, base);
        return null;
    }

    const Ident = union(enum) { found: struct { variant: []const u8, family: []const u8 }, failure: Failure };

    /// ExecuteIdentJob (Net:5542): IDENTIFIKATION as ExecuteJobPrivate(JobNameIdent) (not
    /// recursive: INITIALISIERUNG first while _requestInit is set), with the standard
    /// arguments; its failure as ExecuteIdentJob's catch passes it on (an EDIABAS error as it
    /// is, any other exception as "executeIdentJob"; a cancel and the step bound as they are,
    /// README D27). Then set 1's FAMILIE and VARIANTE when each is a text (`OpData is
    /// string`), "" otherwise: read from the last result sets (a missing IDENTIFIKATION has
    /// failed by then, README D76, where upstream may read the last job's; none at all is .NET's
    /// NullReferenceException, thrown outside the catch, so not wrapped). Both are decoded from
    /// Windows-1252 and copied into `sa` before anything else runs (ruling R-resultlife).
    fn executeIdentJob(self: *Engine, sa: Allocator) Error!Ident {
        if (try self.executeNamed(job_ident, .ident, false)) |f| return .{ .failure = switch (f) {
            .failed => try self.keep(.{ .failed = ident_wrapper_message }),
            .raised, .cancelled, .step_limit => f,
        } };
        const sets = self.result_sets orelse return .{ .failure = try self.keep(.{ .failed = null_reference_message }) };
        var variant: []const u8 = "";
        var family: []const u8 = "";
        if (sets.len > 1) {
            if (sets[1].get("FAMILIE")) |e| switch (e.value) {
                .text => |t| family = try win1252.decodeAlloc(sa, t),
                .integer, .real, .binary => {},
            };
            if (sets[1].get("VARIANTE")) |e| switch (e.value) {
                .text => |t| variant = try win1252.decodeAlloc(sa, t),
                .integer, .real, .binary => {},
            };
        }
        return .{ .found = .{ .variant = variant, .family = family } };
    }

    /// ExecuteVJob (Net:5887): INITIALISIERUNG first while _requestInit is set, unless
    /// NoInitForVJobs; then the virtual job (vjobs.zig) with the own arguments, its sets after
    /// a new set 0 (JOBNAME its listed name, OBJECT SgbdFileName's), whatever it did; BipEcuFile
    /// set around it. Nothing goes to the sink: it runs no instruction. Its exception is
    /// "executeVJob" (a cap's is the cap's message). After a SYS-0010 that INITIALISIERUNG left
    /// trapped, the SGBD's stream is closed: a virtual job that would read the info section
    /// from it then fails as upstream's read of the closed stream does, unless it was read
    /// since the open (upstream keeps _descriptionInfos); `_JOBS` reads the job list kept in
    /// memory and runs.
    fn executeVJob(self: *Engine, o: *Open, which: usize) Error!?Failure {
        if (o.host.request_init and !self.options.no_init_for_vjobs) {
            if (try self.executeInitJob(o)) |f| return f;
        }
        const closed = self.open != o;
        self.result_sets = null;
        self.sets_kept = false;
        const h = &o.host;
        h.sgbd_file_name = self.sgbd_file_name.items;
        const carried = self.systemResults();
        self.sys_host = h; // the carried entries live in h's store from here on
        if (try h.beginVirtualJob(carried)) |message| return try self.keep(.{ .failed = message });
        const a = h.store.arena;
        const args = try vjobs.splitArgs(a, self.args.items);
        const reads = vjobs.readsDescriptions(which, args);
        var failure: ?Failure = null;
        if (closed and reads and !o.descriptions_read) {
            failure = .{ .failed = vjob_wrapper_message };
        } else if (vjobs.runWith(a, which, &o.program, args, &h.store, if (self.options.job_comments_ignore_case) .ignore_case else .exact)) {
            if (reads) o.descriptions_read = true;
        } else |e| failure = switch (e) {
            error.OutOfMemory => return error.OutOfMemory,
            error.Failed => .{ .failed = vjob_wrapper_message },
            error.TooManySets => .{ .failed = ops_results.sets_cap_message },
            error.TooLarge => .{ .failed = ops_results.bytes_cap_message },
        };
        self.result_sets = try h.finishVirtualJob(&self.m, vjobs.names[which], self.group_name.items, self.family_name.items);
        return if (failure) |f| try self.keep(f) else null;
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
        try self.keepSystemResults();
        _ = self.sgbd_arena.reset(self.sgbd_reset);
        const a = self.sgbd_arena.allocator();
        const o = try a.create(Open);
        var diag: container.Diagnostic = .{};
        o.program = container.openFile(a, self.options.loader, self.sgbd_file_name.items, &diag) catch |e| return switch (e) {
            error.OutOfMemory => error.OutOfMemory,
            error.Canceled => .{ .failure = .cancelled },
            error.FileNotFound => .{ .failure = try self.keep(.{ .failed = open_failed_message }) },
            error.NotSgbd, error.Ambiguous => .{ .failure = try self.keep(.{ .failed = diag.message }) },
        };
        // README D71: a `.prg` whose header says group (a group's variant, as IDENTIFIKATION
        // named it, or a file the SGBD uses) is refused as GetFileType refuses one asked for by
        // name: nothing of it runs. A used file too short to hold a type was left out already.
        for (o.program.units) |unit| {
            if (std.ascii.endsWithIgnoreCase(unit.name, ".prg") and unit.file_type == 0)
                return .{ .failure = try self.keep(.{ .failed = unreadable_message }) };
        }
        o.descriptions_read = false;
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
    /// `name.grp`. A `name.prg` of type 0 (a group) is unreadable, not a group (README D71):
    /// no path resolves a group through a `.prg` name.
    fn fileType(self: *Engine, sa: Allocator, name: []const u8) Error!union(enum) { file_type: u32, failure: Failure } {
        if (!self.servesEcuPath()) return .{ .failure = .{ .failed = file_not_found_message } };
        const loader = self.options.loader;
        const prg = try std.mem.concat(sa, u8, &.{ name, ".prg" });
        const grp = try std.mem.concat(sa, u8, &.{ name, ".grp" });
        var from_prg = true;
        // The header up to the type field: the file is found and refused as a whole read
        // would, and read no further (the open after this reads it whole).
        var buf: [0x14]u8 = undefined;
        const data = loader.head(sa, prg, &buf) catch |e| switch (e) {
            error.FileNotFound => grp: {
                from_prg = false;
                break :grp loader.head(sa, grp, &buf) catch |e2| switch (e2) {
                    error.FileNotFound => return .{ .failure = .{ .failed = file_not_found_message } },
                    error.OutOfMemory => return error.OutOfMemory,
                    error.Canceled => return .{ .failure = .cancelled },
                    error.NotSgbd, error.Ambiguous => return .{ .failure = .{ .failed = unreadable_message } },
                };
            },
            error.OutOfMemory => return error.OutOfMemory,
            error.Canceled => return .{ .failure = .cancelled },
            error.NotSgbd, error.Ambiguous => return .{ .failure = .{ .failed = unreadable_message } },
        };
        if (data.len < 0x14) return .{ .failure = .{ .failed = unreadable_message } };
        const file_type = std.mem.readInt(u32, data[0x10..0x14], .little);
        if (from_prg and file_type == 0) return .{ .failure = .{ .failed = unreadable_message } };
        return .{ .file_type = file_type };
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

    /// SetError for a job that was not run (executeNamed): unless the call is recursive, the mask
    /// the last job left does not count for it, so it is always raised. That includes the ENDE of a
    /// re-entered close() (closeSgbdFs) when the SGBD opened again has none: the close then fails
    /// where upstream's trapped error is passed over, with no effect on an answer.
    fn notRun(self: *Engine, code: errors.Code, recursive: bool) Error!?Failure {
        const mask = self.m.trap_mask;
        defer self.m.trap_mask = mask;
        if (!recursive) self.m.trap_mask = 0;
        return self.setError(code);
    }

    /// SetError empties _sgbdFileResolveLast (Net:4156).
    fn noteErrors(self: *Engine) void {
        if (!self.m.error_set) return;
        self.m.error_set = false;
        self.resolve_last.clearRetainingCapacity();
    }

    /// ClearGroupMapping (Net:3424): the last name resolved and the group map forgotten.
    fn clearGroupMapping(self: *Engine) void {
        self.resolve_last.clearRetainingCapacity();
        self.groups = .empty;
        _ = self.group_arena.reset(.retain_capacity);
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

    /// Before the open SGBD's memory is reused: the system results of the last job, if they
    /// live there, copied into sys_arena (R-vjobsys, R-resultlife).
    fn keepSystemResults(self: *Engine) error{OutOfMemory}!void {
        const h = self.sys_host orelse return;
        // A host's store holds its own copies (beginVirtualJob copies what it carries), never
        // sys_arena's: the reset frees nothing the copy reads. Nothing points into sys_arena
        // while it is rewritten, and the host stays the source until its copy is whole, so an
        // OutOfMemory halfway leaves the system results as they were.
        self.sys_kept = &.{};
        _ = self.sys_arena.reset(.retain_capacity);
        self.sys_kept = try host.copyEntries(self.sys_arena.allocator(), h.store.system.values());
        self.sys_host = null;
    }

    /// _resultSysDict as it stands (R-vjobsys).
    fn systemResults(self: *const Engine) []const results.Entry {
        if (self.sys_host) |h| return h.store.system.values();
        return self.sys_kept;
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
const iface_capture = @import("iface_capture.zig");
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
    /// The info section's text before the first JOBNAME line (the file's own comments).
    info: []const u8 = "",
    /// Each job's description lines after its JOBNAME line, by job name.
    described: []const struct { []const u8, []const u8 } = &.{},
    /// The rest of the version info, written with `bip` (Revision's two int16s at 0x04 and
    /// 0x06, Author at 0x08, From at 0x48, Package at 0x68).
    version: ?struct { author: []const u8 = "", from: []const u8 = "", minor: i16 = 0, major: i16 = 0, package: i32 = 0 } = null,
};

fn build(a: Allocator, spec: Spec) ![]const u8 {
    if (spec.raw) |r| return r;
    var b: SgbdBuilder = .init(a);
    _ = b.info(spec.info);
    for (spec.jobs) |j| {
        var description: []const u8 = "";
        for (spec.described) |d| {
            if (std.mem.eql(u8, d[0], j[0])) description = d[1];
        }
        _ = b.job(j[0], description, j[1]);
    }
    _ = b.uses(spec.uses).stringSize(spec.string_size).fileType(spec.file_type);
    for (spec.tables) |name| _ = b.table(name, &.{ &.{"A"}, &.{"1"} });
    const data = b.build();
    if (spec.bip == 0 and spec.version == null) return data;
    // ReadVersionInfos (Net:4749): 0x6C bytes at the offset 0x94 gives, XORed; the first three
    // are BipVersion, low byte first.
    var info = [_]u8{0} ** 0x6C;
    info[0] = @truncate(spec.bip);
    info[1] = @truncate(spec.bip >> 8);
    info[2] = @truncate(spec.bip >> 16);
    if (spec.version) |v| {
        std.mem.writeInt(i16, info[4..6], v.minor, .little);
        std.mem.writeInt(i16, info[6..8], v.major, .little);
        @memcpy(info[0x08..][0..v.author.len], v.author);
        @memcpy(info[0x48..][0..v.from.len], v.from);
        std.mem.writeInt(i32, info[0x68..0x6C], v.package, .little);
    }
    const out = try a.alloc(u8, data.len + 0x6C);
    @memcpy(out[0..data.len], data);
    for (out[data.len..], info) |*o, i| o.* = i ^ sgbd.xor;
    std.mem.writeInt(i32, out[0x94..][0..4], @intCast(data.len), .little);
    return out;
}

/// The jobs' steps as a steps file names them ("job FILE NAME KIND" and "end ok", "end error
/// NAME", "end failed", "end cancelled", "end steps"), one string each.
const Steps = struct {
    arena: Allocator,
    lines: std.ArrayList([]const u8) = .empty,

    fn sink(self: *Steps) JobSink {
        return .{ .ctx = self, .reads = .upstream, .beginFn = begin, .endFn = end };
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
    /// The lookups of a name ending in .grp (any case).
    grp_loads: usize = 0,
    /// Every lookup answers error.Canceled, as one does when the task's cancel request reaches
    /// the loader's Io.
    cancel: bool = false,

    fn loader(self: *Counting) container.Loader {
        return .{ .ctx = self, .loadFn = load };
    }

    fn load(ctx: *anyopaque, a: Allocator, name: []const u8) container.Error![]const u8 {
        const self: *Counting = @ptrCast(@alignCast(ctx));
        self.loads += 1;
        if (std.ascii.endsWithIgnoreCase(name, ".grp")) self.grp_loads += 1;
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
        return createOn(specs, null);
    }

    /// As create, on `interface` instead of the offline one whose connect sets a flag.
    fn createOn(specs: []const Spec, interface: ?iface.Interface) !*Rig {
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
            .interface = interface orelse t.flag_iface.interface(),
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
    // ExecuteJobPrivate (Net:5645, :5654), whatever the last job masked (README D76).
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
    // A mask the last job left does not trap either: upstream would end the call with no job
    // run, nothing failed, and the last job's sets.
    try t.resolve("t");
    try testing.expectEqualStrings("ok", try t.job("MASK"));
    try testing.expectEqualStrings("EDIABAS_SYS_0008", try t.job("NONE"));
    try testing.expectEqual(errors.sys_0008, t.e.errorLast());
    try testing.expectEqualStrings("ok", try t.job("MASK"));
    try t.resolve("new");
    try testing.expectEqualStrings("EDIABAS_BIP_0009", try t.job("J"));
    try testing.expectEqual(errors.bip_0009, t.e.errorLast());
    try testing.expectEqualStrings("job t.prg INITIALISIERUNG init; end ok; job t.prg MASK own; end ok; job t.prg MASK own; end ok", try t.steps.take());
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

test "resolveSgbd: the same name is taken at once; no file or one too short fails and empties the names" {
    // ResolveSgbdFile (Net:5321) and GetFileType (Net:5408). The catch (Net:5397) writes
    // _sgbdFileName itself: no close is asked for, so the SGBD open stays open and the next
    // job runs on it, as upstream's does.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const t = try Rig.create(&.{
        .{ .name = "t.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "J", plain(a) } } },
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
    // reused, the config's paths reuse their room (props.zig), and nothing else grows. These jobs
    // touch neither the interface's arrays nor the progress text: "R-hostgrowth: a connected
    // interface's parameters ..." holds those.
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
    // is here freed at each open (`.free_all`) through Poisoning, which overwrites it with
    // 0xAA first (the testing allocator alone leaves a freed small slot's bytes as they were),
    // so a result still pointing there cannot read right by luck.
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
    t.e.sgbd_arena.* = .init(Poisoning.allocator());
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

// ---- task 11: groups and the virtual jobs ------------------------------------------------

/// IDENTIFIKATION writing VARIANTE (and FAMILIE when not null) as texts.
fn ident(a: Allocator, variant: []const u8, family: ?[]const u8) []const u8 {
    var x = asm_(a);
    _ = x.op("ergs", str("VARIANTE"), .{ .imm_str = std.mem.concat(a, u8, &.{ variant, "\x00" }) catch @panic("oom") });
    if (family) |f| _ = x.op("ergs", str("FAMILIE"), .{ .imm_str = std.mem.concat(a, u8, &.{ f, "\x00" }) catch @panic("oom") });
    return eoj(&x);
}

const numbers = @import("numbers.zig");
// std.meta.Child, not @typeInfo: root.zig's closure check reads this test helper as live (its
// wide mask counts the field `.group = …` as a use of `group`), and refuses @typeInfo there.
const JobEntry = std.meta.Child(@FieldType(Spec, "jobs"));

/// An SGBD with INITIALISIERUNG (DONE 1) and a job J that does nothing.
fn prgSpec(a: Allocator, name: []const u8) Spec {
    return .{ .name = name, .jobs = a.dupe(JobEntry, &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "J", plain(a) } }) catch @panic("oom") };
}

/// A group file (type 0) with INITIALISIERUNG and the given IDENTIFIKATION.
fn group(a: Allocator, name: []const u8, ident_code: ?[]const u8) Spec {
    const jobs = a.alloc(JobEntry, if (ident_code == null) 1 else 2) catch @panic("oom");
    jobs[0] = .{ "INITIALISIERUNG", initDone(a, 1) };
    if (ident_code) |c| jobs[1] = .{ "IDENTIFIKATION", c };
    return .{ .name = name, .jobs = jobs, .file_type = 0 };
}

test "resolve: a group runs IDENTIFIKATION with the standard arguments and takes VARIANTE and FAMILIE from set 1" {
    // ResolveSgbdFile's group route (Net:5339): SgbdFileName `g.grp`, so the SGBD open before
    // closes first (its ENDE), the group opens and runs INITIALISIERUNG, then
    // ExecuteIdentJob (Net:5542) runs IDENTIFIKATION as a std job (the standard arguments,
    // kind ident). Set 1's VARIANTE, lower-cased, is the variant: SgbdFileName `v_one.prg`;
    // FAMILIE, lower-cased, is FamilyName; GroupName is the group's name. The group closes at
    // the next job (its ENDE), then the variant opens. The engine's own jobs nest no deeper
    // than 2 (the rule executeJob's doc states: only the top level forces a close).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var g = group(a, "g.grp", ident(a, "V_ONE", "Fam"));
    g.jobs = &.{ g.jobs[0], g.jobs[1], .{ "ENDE", plain(a) } };
    var get = asm_(a);
    _ = get.op("ergs", str("X"), str("x"));
    const t = try Rig.create(&.{
        .{ .name = "t.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "ENDE", plain(a) }, .{ "J", plain(a) } } },
        g,
        .{ .name = "v_one.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "J", eoj(&get) } } },
    });
    defer t.destroy();
    try t.resolve("t");
    try testing.expectEqualStrings("ok", try t.job("J"));
    try testing.expectEqualStrings("job t.prg INITIALISIERUNG init; end ok; job t.prg J own; end ok", try t.steps.take());
    try t.e.setStdArgs(.{ .text = "S" });
    try t.e.setArgs(.{ .text = "OWN" });
    t.e.deepest = 0;
    try t.resolve("G");
    try testing.expectEqualStrings("job t.prg ENDE exit S; end ok; job g.grp INITIALISIERUNG init S; end ok; job g.grp IDENTIFIKATION ident S; end ok", try t.steps.take());
    try testing.expectEqual(2, t.e.deepest);
    try testing.expectEqualStrings("v_one.prg", t.e.sgbd_file_name.items);
    try testing.expectEqualStrings("g", t.e.group_name.items);
    try testing.expectEqualStrings("fam", t.e.family_name.items);
    try testing.expectEqualStrings("g", t.e.resolve_last.items);
    try testing.expect(t.e.config.close_sgbd);
    // The own arguments wait for the own job.
    try testing.expectEqualStrings("ok", try t.job("J"));
    try testing.expectEqualStrings("job g.grp ENDE exit S; end ok; job v_one.prg INITIALISIERUNG init S; end ok; job v_one.prg J own OWN; end ok", try t.steps.take());
    const zero = t.e.resultSets().?[0];
    try testing.expectEqualStrings("V_ONE", zero.get("VARIANTE").?.value.text);
    try testing.expectEqualStrings("g", zero.get("GRUPPE").?.value.text);
    try testing.expectEqualStrings("fam", zero.get("FAMILIE").?.value.text);
    try testing.expectEqualStrings("v_one", zero.get("OBJECT").?.value.text);
    try testing.expectEqualStrings("x", t.e.resultSets().?[1].get("X").?.value.text);
    // No FAMILIE: FamilyName is "".
    const u = try Rig.create(&.{ group(a, "h.grp", ident(a, "v_one", null)), prgSpec(a, "v_one.prg") });
    defer u.destroy();
    try u.resolve("h");
    try testing.expectEqualStrings("", u.e.family_name.items);
    try testing.expectEqualStrings("h", u.e.group_name.items);
}

test "sgbdName is the resolved file's name without its extension: the .prg asked for, or a group's variant" {
    // NativeEdiabasApi.StoreVariant (:433): Path.GetFileNameWithoutExtension(SgbdFileName), the
    // variant the job service stores for a group, lower case as SgbdFileName is.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const t = try Rig.create(&.{ group(a, "g.grp", ident(a, "V_One", null)), prgSpec(a, "v_one.prg"), prgSpec(a, "t.prg") });
    defer t.destroy();
    try testing.expectEqual(null, t.e.sgbdName());
    try t.resolve("T.PRG");
    try testing.expectEqualStrings("t", t.e.sgbdName().?);
    try t.resolve("G");
    try testing.expectEqualStrings("v_one", t.e.sgbdName().?);
    // A resolve that fails empties SgbdFileName: no name.
    try testing.expect(try t.e.resolveSgbd("nothere") != null);
    try testing.expectEqual(null, t.e.sgbdName());
}

test "resolve: the same name again runs nothing" {
    // Net:5328: _sgbdFileResolveLast is the group's name: no lookup, no IDENTIFIKATION. In any
    // case, with an extension or a folder (only the name without its extension counts).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const t = try Rig.create(&.{ group(a, "g.grp", ident(a, "v", "f")), prgSpec(a, "v.prg") });
    defer t.destroy();
    try t.resolve("g");
    _ = try t.steps.take();
    const loads = t.folder.loads;
    for ([_][]const u8{ "g", "g.grp", "/x/g.GRP" }) |n| try t.resolve(n);
    try testing.expectEqual(loads, t.folder.loads);
    try testing.expectEqualStrings("", try t.steps.take());
    try testing.expectEqualStrings("v.prg", t.e.sgbd_file_name.items);
}

test "resolve: a group resolved a second time, after another SGBD, has the name it was asked for by as the family" {
    // The quirk of Net:5368: _groupMappingDict.Add(key, new VariantInfo(variantName, fileName))
    // keeps, as the family, the name ResolveSgbdFile was given the first time (as given: case,
    // extension and all), not FAMILIE. Resolved again after another SGBD (no short cut), the
    // map answers: no IDENTIFIKATION, and FamilyName is that name; set 0's FAMILIE its lower
    // case. tail-jobs.json's group_twice does this on upstream's cmd_ident (its third record).
    // ClearGroupMapping (EcuPath set, ruling R-propflags) empties the map: IDENTIFIKATION again.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const t = try Rig.create(&.{
        group(a, "g.grp", ident(a, "v", "Fam")),
        prgSpec(a, "v.prg"),
        prgSpec(a, "t.prg"),
    });
    defer t.destroy();
    try t.resolve("G.GRP");
    try testing.expectEqualStrings("fam", t.e.family_name.items);
    try testing.expectEqualStrings("ok", try t.job("J"));
    try testing.expectEqualStrings("fam", t.e.resultSets().?[0].get("FAMILIE").?.value.text);
    try t.resolve("t");
    try testing.expectEqualStrings("", t.e.family_name.items);
    try testing.expectEqualStrings("", t.e.group_name.items);
    try testing.expectEqualStrings("ok", try t.job("J"));
    _ = try t.steps.take();
    try t.resolve("/elsewhere/g");
    try testing.expectEqualStrings("", try t.steps.take()); // no IDENTIFIKATION
    try testing.expectEqualStrings("G.GRP", t.e.family_name.items);
    try testing.expectEqualStrings("g", t.e.group_name.items);
    try testing.expectEqualStrings("v.prg", t.e.sgbd_file_name.items);
    try testing.expectEqualStrings("ok", try t.job("J"));
    const zero = t.e.resultSets().?[0];
    try testing.expectEqualStrings("g.grp", zero.get("FAMILIE").?.value.text);
    try testing.expectEqualStrings("g", zero.get("GRUPPE").?.value.text);
    try testing.expectEqualStrings("V", zero.get("VARIANTE").?.value.text);
    // EcuPath changed (away and back to the folder, which then serves again) clears the map.
    try t.resolve("t");
    try t.e.props().set("EcuPath", "/other", false);
    try t.e.props().set("EcuPath", "/ecu", false);
    _ = try t.steps.take();
    try t.resolve("g");
    try testing.expectEqualStrings("job g.grp INITIALISIERUNG init; end ok; job g.grp IDENTIFIKATION ident; end ok", try t.steps.take());
    try testing.expectEqualStrings("fam", t.e.family_name.items);
}

test "resolve: IDENTIFIKATION without VARIANTE, or naming a missing file, fails as upstream does" {
    // Review Focus 4. ExecuteIdentJob gives "" unless set 1's VARIANTE is a text (`OpData is
    // string`); "" is "ResolveSgbdFile: No variant found" (Net:5361). An EDIABAS error in
    // IDENTIFIKATION (or SYS-0008, none at all) is passed on as it is; any other exception is
    // "executeIdentJob" (Net:5559). Every failure empties SgbdFileName, GroupName, FamilyName
    // and the last name (the catch, Net:5390), without a close: the group stays open, as
    // upstream's _sgbdFs. A variant that names a missing file resolves (no file is looked up:
    // `variantName + ".prg"`), and the next job's open fails, after the group's close.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var number = asm_(a);
    _ = number.op("move", .{ .reg_l = reg.L0 }, .{ .imm32 = 5 }).op("ergl", str("VARIANTE"), .{ .reg_l = reg.L0 });
    var only_family = asm_(a);
    _ = only_family.op("ergs", str("FAMILIE"), str("f"));
    var brk = asm_(a);
    _ = brk.op("break", .none, .none);
    var long_wait = asm_(a);
    _ = long_wait.op("waitex", .{ .imm32 = 0xFFFFFFFF }, .none); // README D21: fails, sleeps nothing
    var other_set = asm_(a);
    _ = other_set.op("ergs", str("A"), str("a")).op("enewset", .none, .none).op("ergs", str("VARIANTE"), str("t"));
    const t = try Rig.create(&.{
        group(a, "nov.grp", eoj(&only_family)),
        group(a, "empty.grp", ident(a, "", "f")),
        group(a, "num.grp", eoj(&number)),
        group(a, "set2.grp", eoj(&other_set)),
        group(a, "none.grp", null),
        group(a, "brk.grp", eoj(&brk)),
        group(a, "wait.grp", eoj(&long_wait)),
        group(a, "absent.grp", ident(a, "nothere", null)),
        prgSpec(a, "t.prg"),
    });
    defer t.destroy();
    const cases = [_]struct { []const u8, []const u8 }{
        .{ "nov", no_variant_message },
        .{ "empty", no_variant_message },
        .{ "num", no_variant_message },
        .{ "set2", no_variant_message }, // VARIANTE in set 2: only set 1 is read
        .{ "none", "EDIABAS_SYS_0008" },
        .{ "brk", "EDIABAS_BIP_0008" },
        .{ "wait", ident_wrapper_message },
    };
    for (cases) |c| {
        try t.resolve("t");
        try testing.expectEqualStrings("ok", try t.job("J"));
        const f = (try t.e.resolveSgbd(c[0])) orelse return error.TestUnexpectedResult;
        const got = switch (f) {
            .raised => |code| errors.name(code).?,
            .failed => |text| text,
            .cancelled, .step_limit => return error.TestUnexpectedResult,
        };
        try testing.expectEqualStrings(c[1], got);
        try testing.expectEqualStrings("", t.e.sgbd_file_name.items);
        try testing.expectEqualStrings("", t.e.group_name.items);
        try testing.expectEqualStrings("", t.e.family_name.items);
        try testing.expectEqualStrings("", t.e.resolve_last.items);
        try testing.expect(!t.e.config.close_sgbd);
        // The group is still the open SGBD.
        const name = try std.mem.concat(a, u8, &.{ c[0], ".grp" });
        try testing.expectEqualStrings(name, t.e.open.?.program.units[0].name);
        try testing.expect(t.e.groups.get(c[0]) == null);
    }
    // A variant that names a missing file: resolved; the open after the group's close fails.
    try t.resolve("absent");
    try testing.expectEqualStrings("nothere.prg", t.e.sgbd_file_name.items);
    _ = try t.steps.take();
    try testing.expectEqualStrings(open_failed_message, try t.job("J"));
    try testing.expectEqual(null, t.e.open);
}

test "resolve: a group without IDENTIFIKATION is SYS-0008 also after a job that masked every error, never that job's VARIANTE (README D76)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var stale = asm_(a);
    _ = stale.op("settmr", .{ .imm32 = 0xFFFFFFFF }, .none).op("ergs", str("VARIANTE"), str("t"));
    const t = try Rig.create(&.{
        .{ .name = "t.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "STALE", eoj(&stale) } } },
        group(a, "none.grp", null),
    });
    defer t.destroy();
    try t.resolve("t");
    try testing.expectEqualStrings("ok", try t.job("STALE"));
    const f = (try t.e.resolveSgbd("none")) orelse return error.TestUnexpectedResult;
    try testing.expectEqual(errors.sys_0008, f.raised);
    try testing.expect(t.e.groups.get("none") == null);
}

test "resolve: a name with no .prg and no .grp fails as upstream's GetFileType does" {
    // GetFileType (Net:5408) looks for `name.prg`, then `name.grp`, whatever extension the name
    // had: neither is "GetFileType: File not found". The file type decides, not the extension:
    // a `.grp` of type 1 resolves to `name.prg`, which OpenSgbdFs opens as named (no `.grp`
    // tried), so the job fails "Open SGBD failed"; a group asked for as `g.prg` is the group.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const t = try Rig.create(&.{
        .{ .name = "odd.grp", .jobs = &.{.{ "J", plain(a) }}, .file_type = 1 },
        group(a, "g.grp", ident(a, "v", null)),
        prgSpec(a, "v.prg"),
    });
    defer t.destroy();
    for ([_][]const u8{ "missing", "missing.prg", "missing.grp" }) |n| {
        const f = (try t.e.resolveSgbd(n)) orelse return error.TestUnexpectedResult;
        try testing.expectEqualStrings(file_not_found_message, f.failed);
        try testing.expectEqualStrings("", t.e.sgbd_file_name.items);
    }
    try t.resolve("odd");
    try testing.expectEqualStrings("odd.prg", t.e.sgbd_file_name.items);
    try testing.expectEqualStrings(open_failed_message, try t.job("J"));
    try t.resolve("g.prg");
    try testing.expectEqualStrings("v.prg", t.e.sgbd_file_name.items);
    try testing.expectEqualStrings("g", t.e.group_name.items);
}

test "resolve: a .prg whose header says group fails as unreadable; nothing resolves the group through the .prg name" {
    // Upstream's GetFileType reads the type wherever the file came from, so a group's bytes
    // under x.prg would run x.grp's identification (README D71). Here a .prg of type 0 is
    // refused: no IDENTIFIKATION, no lookup of x.grp.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const t = try Rig.create(&.{ group(a, "x.prg", ident(a, "T", null)), prgSpec(a, "t.prg") });
    defer t.destroy();
    for ([_][]const u8{ "X", "x.prg", "x.grp" }) |n| {
        const f = (try t.e.resolveSgbd(n)) orelse return error.TestUnexpectedResult;
        try testing.expectEqualStrings(unreadable_message, f.failed);
        try testing.expectEqualStrings("", t.e.sgbd_file_name.items);
        try testing.expectEqualStrings("", t.e.group_name.items);
    }
    try testing.expectEqual(0, t.folder.grp_loads);
    try testing.expectEqualStrings("", try t.steps.take());
}

test "resolve: a variant that names a group (itself, or two that name each other), a folder or a second extension opens nothing; nothing recurses" {
    // The variant is input (an SGBD's result). Upstream appends ".prg" and opens
    // Path.Combine(EcuPath, that) at the next job (Net:5380); it never resolves the variant
    // again, so a group naming itself or another group ends there. Here SgbdFileName goes
    // through the folder's lookup with its name rules: `sub/t.prg`, `../t.prg` and
    // `t.grp.prg` are not plain file names of the folder, so nothing opens, even where a file
    // of that path exists (sub/t.prg); upstream would open sub/t.prg.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const t = try DiskRig.create(&.{
        group(a, "self.grp", ident(a, "SELF", null)),
        group(a, "ga.grp", ident(a, "gb", null)),
        group(a, "gb.grp", ident(a, "ga", null)),
        group(a, "dir.grp", ident(a, "sub/t", null)),
        group(a, "up.grp", ident(a, "../t", null)),
        group(a, "twice.grp", ident(a, "t.grp", null)),
        prgSpec(a, "t.prg"),
    });
    defer t.destroy();
    try t.tmp.dir.createDir(testing.io, "sub", .default_dir);
    try t.tmp.dir.writeFile(testing.io, .{ .sub_path = "sub/t.prg", .data = try build(a, prgSpec(a, "t.prg")) });
    try t.tmp.dir.writeFile(testing.io, .{ .sub_path = "t.grp.prg", .data = try build(a, prgSpec(a, "t.prg")) });
    const cases = [_]struct { []const u8, []const u8 }{
        .{ "self", "self.prg" },
        .{ "ga", "gb.prg" },
        .{ "gb", "ga.prg" },
        .{ "dir", "sub/t.prg" },
        .{ "up", "../t.prg" },
        .{ "twice", "t.grp.prg" },
    };
    for (cases) |c| {
        t.e.deepest = 0;
        try testing.expectEqual(null, try t.e.resolveSgbd(c[0]));
        try testing.expectEqualStrings(c[1], t.e.sgbd_file_name.items);
        try testing.expectEqualStrings(open_failed_message, try t.job("J"));
        try testing.expectEqual(null, t.e.open);
        try testing.expect(t.e.deepest <= 2);
    }
    // The plain name opens.
    try testing.expectEqual(null, try t.e.resolveSgbd("t"));
    try testing.expectEqualStrings("ok", try t.job("J"));
}

test "R-basecancel: a cancel during IDENTIFIKATION ends the resolve cancelled, never as No variant found" {
    // Upstream's abort is a plain exception, which ExecuteIdentJob wraps as "executeIdentJob"
    // (README D27). Here the resolve ends cancelled; the catch's part is as for any failed
    // resolve (the names emptied), since the SGBD open before the group may already be closed.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var conn = asm_(a);
    _ = conn.op("xconnect", .none, .none).op("ergs", str("VARIANTE"), str("t"));
    const t = try Rig.create(&.{ group(a, "g.grp", eoj(&conn)), prgSpec(a, "t.prg") });
    defer t.destroy();
    t.flag_iface.flag = &t.cancel;
    const f = (try t.e.resolveSgbd("g")) orelse return error.TestUnexpectedResult;
    try testing.expect(f == .cancelled);
    try testing.expectEqualStrings("job g.grp INITIALISIERUNG init; end ok; job g.grp IDENTIFIKATION ident; end cancelled", try t.steps.take());
    try testing.expectEqualStrings("", t.e.sgbd_file_name.items);
    try testing.expectEqualStrings("", t.e.resolve_last.items);
    t.cancel.store(false, .release);
    t.flag_iface.flag = null;
    try testing.expectEqual(null, try t.e.resolveSgbd("g")); // looks again
    try testing.expectEqualStrings("t.prg", t.e.sgbd_file_name.items);
}

/// The JOBNAME values of each set after set 0.
fn jobNamesOf(a: Allocator, sets: []const results.Set) ![]const u8 {
    var out: std.ArrayList(u8) = .empty;
    for (sets[1..], 0..) |s, i| {
        if (i > 0) try out.append(a, ' ');
        try testing.expectEqual(1, s.entries.len);
        try out.appendSlice(a, s.get("JOBNAME").?.value.text);
    }
    return out.items;
}

test "_JOBS lists a file's own jobs, and with ALL the base file's too, each name once" {
    // VJobJobs (Net:5927) over _jobInfos.JobInfoArray (own jobs, then each used file's, every
    // entry). Without ALL: the own jobs. With ALL (any case): a used file's job whose name (any
    // case) is not listed yet joins, its INITIALISIERUNG and ENDE included when the SGBD has
    // none of its own. The name is found in any case (VJobList, OrdinalIgnoreCase). Set 0's
    // JOBNAME is "_JOBS", OBJECT the SGBD. An SGBD with two own jobs of one name (any case)
    // throws at Dictionary.Add: "executeVJob", set 0 and the sets before it kept.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const t = try Rig.create(&.{
        .{ .name = "t.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "A", plain(a) }, .{ "B", plain(a) } }, .uses = &.{ "base", "base" } },
        .{ .name = "base.prg", .jobs = &.{ .{ "INITIALISIERUNG", plain(a) }, .{ "ENDE", plain(a) }, .{ "b", plain(a) }, .{ "C", plain(a) } } },
        .{ .name = "dup.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "X", plain(a) }, .{ "x", plain(a) } } },
    });
    defer t.destroy();
    try t.resolve("t");
    try testing.expectEqualStrings("ok", try t.job("_JOBS"));
    var sets = t.e.resultSets().?;
    try testing.expectEqualStrings("INITIALISIERUNG A B", try jobNamesOf(a, sets));
    try testing.expectEqualStrings("_JOBS", sets[0].get("JOBNAME").?.value.text);
    try testing.expectEqualStrings("t", sets[0].get("OBJECT").?.value.text);
    try testing.expectEqualStrings("T", sets[0].get("VARIANTE").?.value.text);
    try testing.expectEqual(3, sets[0].get("SAETZE").?.value.integer);
    try t.e.setArgs(.{ .text = "all;more" });
    try testing.expectEqualStrings("ok", try t.job("_jobs"));
    sets = t.e.resultSets().?;
    try testing.expectEqualStrings("INITIALISIERUNG A B ENDE C", try jobNamesOf(a, sets));
    try testing.expectEqualStrings("_JOBS", sets[0].get("JOBNAME").?.value.text);
    try t.resolve("dup");
    try testing.expectEqualStrings(vjob_wrapper_message, try t.job("_JOBS"));
    sets = t.e.resultSets().?;
    try testing.expectEqualStrings("INITIALISIERUNG X", try jobNamesOf(a, sets));
}

test "_JOBCOMMENTS of a job, of a missing job, and with no argument" {
    // VJobJobComments (Net:5953), the three shapes results13 and results14 call. The comments
    // of the job the first argument names (its upper case, against the text after "JOBNAME:"
    // as written): each JOBCOMMENT line, any case, as "<key as written><n>", empty values
    // kept, a name already in the set left out. A job named in lower case after JOBNAME: is
    // never found (the dictionary key is not upper-cased); of two descriptions of one name the
    // first counts. A missing job, or no argument, gives set 0 only.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const t = try Rig.create(&.{.{
        .name = "t.prg",
        .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "A", plain(a) }, .{ "low", plain(a) } },
        .described = &.{
            .{ "A", "JOBCOMMENT:first\nJOBCOMMENT:\nARG:X\njobcomment:third\nJOBCOMMENT0:not numbered\nRESULT:R\nJOBCOMMENT:last\n" },
            .{ "low", "JOBCOMMENT:never\n" },
        },
        .info = "ECU:t\n",
    }});
    defer t.destroy();
    try t.resolve("t");
    try t.e.setArgs(.{ .text = "a" });
    try testing.expectEqualStrings("ok", try t.job("_JOBCOMMENTS"));
    const sets = t.e.resultSets().?;
    try testing.expectEqual(2, sets.len);
    try testing.expectEqualStrings("_JOBCOMMENTS", sets[0].get("JOBNAME").?.value.text);
    try testing.expectEqual(1, sets[0].get("SAETZE").?.value.integer);
    const want = [_]struct { []const u8, []const u8 }{
        .{ "JOBCOMMENT0", "first" },
        .{ "JOBCOMMENT1", "" },
        .{ "jobcomment2", "third" },
        .{ "JOBCOMMENT3", "last" },
    };
    try testing.expectEqual(want.len, sets[1].entries.len);
    for (want, sets[1].entries) |w, e| {
        try testing.expectEqualStrings(w[0], e.name);
        try testing.expectEqualStrings(w[1], e.value.text);
        try testing.expectEqual(numbers.ResultType.S, e.type);
    }
    for ([_]?[]const u8{ "MISSING", "low", "LOW", null }) |arg| {
        if (arg) |x| try t.e.setArgs(.{ .text = x });
        try testing.expectEqualStrings("ok", try t.job("_JOBCOMMENTS"));
        try testing.expectEqual(1, t.e.resultSets().?.len);
        try testing.expectEqual(0, t.e.resultSets().?[0].get("SAETZE").?.value.integer);
    }
}

test "_JOBCOMMENTS with job_comments_ignore_case: the block of a job written in any case, the upper-case one of a fold first, else the first in the file (P5-F16)" {
    // reference/engine/EdiabasLib.Native/JobDescriptions.cs IgnoreCase, which the .NET service runs before
    // every underscore job: the descriptions rekeyed OrdinalIgnoreCase, a name in upper case
    // kept over the others of its fold, else the first in the file.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const t = try Rig.create(&.{.{
        .name = "t.prg",
        .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "A", plain(a) } },
        // The blocks written straight into the info section (the job table need not hold them).
        .info = "ECU:t\n" ++
            "JOBNAME:low\nJOBCOMMENT:found\n" ++
            "JOBNAME:Mix\nJOBCOMMENT:mixed\n" ++
            "JOBNAME:MIX\nJOBCOMMENT:upper\n" ++
            "JOBNAME:Two\nJOBCOMMENT:first\n" ++
            "JOBNAME:tWO\nJOBCOMMENT:second\n" ++
            "JOBNAME:low\nJOBCOMMENT:not the first of its name\n" ++
            "JOBNAME:\u{B5}S\nJOBCOMMENT:micro\n", // µ: the builder writes it as Windows-1252 0xB5
    }});
    defer t.destroy();
    try t.resolve("t");
    t.e.options.job_comments_ignore_case = true;
    for ([_]struct { []const u8, ?[]const u8 }{
        .{ "low", "found" }, .{ "LOW", "found" },   .{ "lOw", "found" },
        .{ "mix", "upper" }, .{ "Mix", "upper" },   .{ "two", "first" },
        .{ "TWO", "first" }, .{ "\xB5s", "micro" }, .{ "missing", null },
    }) |c| {
        try t.e.setArgs(.{ .text = c[0] });
        try testing.expectEqualStrings("ok", try t.job("_JOBCOMMENTS"));
        const sets = t.e.resultSets().?;
        if (c[1]) |want| {
            testing.expectEqual(2, sets.len) catch |e| {
                std.debug.print("_JOBCOMMENTS {s}: no block\n", .{c[0]});
                return e;
            };
            try testing.expectEqual(1, sets[1].entries.len);
            try testing.expectEqualStrings("JOBCOMMENT0", sets[1].entries[0].name);
            try testing.expectEqualStrings(want, sets[1].entries[0].value.text);
        } else try testing.expectEqual(1, sets.len);
    }
    // Off, upstream's lookup: the lower-case block is not found.
    t.e.options.job_comments_ignore_case = false;
    try t.e.setArgs(.{ .text = "low" });
    try testing.expectEqualStrings("ok", try t.job("_JOBCOMMENTS"));
    try testing.expectEqual(1, t.e.resultSets().?.len);
}

test "_VERSIONINFO: BIP_VERSION as a.b.c, AUTHOR, REVISION, FROM, PACKAGE, then the file's comments with ECUCOMMENT and USES numbered" {
    // VJobVerInfos (Net:6159) and ReadVersionInfos (Net:4724): REVISION is the int16 at 0x06,
    // a dot, the int16 at 0x04; the texts trimmed of trailing NULs. Then each comment line
    // before the first JOBNAME line that has a ':', key as written: ECUCOMMENT and USES (any
    // case) numbered from 0 each, a key already present (byte-equal: AUTHOR, but not author)
    // left out, a line without ':' skipped. Without version info (its offset negative) the
    // defaults: "0.0.0", texts and REVISION "", PACKAGE 0.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const t = try Rig.create(&.{
        .{
            .name = "t.prg",
            .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "A", plain(a) } },
            .info = "ECU:Test\nECUCOMMENT:one\nUSES:base\necucomment:two\nAUTHOR:dup\nauthor:kept\nNO COLON\nUses:x\n",
            .described = &.{.{ "A", "ECUCOMMENT:of a job\n" }},
            .bip = 0x070100,
            .version = .{ .author = "me", .from = "Mon Dec  1", .major = 1, .minor = -3, .package = 7 },
        },
        prgSpec(a, "bare.prg"),
    });
    defer t.destroy();
    try t.resolve("t");
    try testing.expectEqualStrings("ok", try t.job("_VERSIONINFO"));
    const sets = t.e.resultSets().?;
    try testing.expectEqualStrings("_VERSIONINFO", sets[0].get("JOBNAME").?.value.text);
    const want = [_]struct { []const u8, []const u8 }{
        .{ "BIP_VERSION", "7.1.0" }, .{ "AUTHOR", "me" },  .{ "REVISION", "1.-3" },
        .{ "FROM", "Mon Dec  1" },   .{ "PACKAGE", "" },   .{ "ECU", "Test" },
        .{ "ECUCOMMENT0", "one" },   .{ "USES0", "base" }, .{ "ecucomment1", "two" },
        .{ "author", "kept" },       .{ "Uses1", "x" },
    };
    try testing.expectEqual(want.len, sets[1].entries.len);
    for (want, sets[1].entries) |w, e| {
        try testing.expectEqualStrings(w[0], e.name);
        if (std.mem.eql(u8, w[0], "PACKAGE")) {
            try testing.expectEqual(numbers.ResultType.L, e.type);
            try testing.expectEqual(7, e.value.integer);
        } else try testing.expectEqualStrings(w[1], e.value.text);
    }
    try t.resolve("bare");
    try testing.expectEqualStrings("ok", try t.job("_versioninfo"));
    const bare = t.e.resultSets().?[1];
    try testing.expectEqual(5, bare.entries.len);
    try testing.expectEqualStrings("0.0.0", bare.get("BIP_VERSION").?.value.text);
    try testing.expectEqualStrings("", bare.get("REVISION").?.value.text);
    try testing.expectEqual(0, bare.get("PACKAGE").?.value.integer);
}

test "a virtual job runs INITIALISIERUNG first unless no_init_for_vjobs" {
    // ExecuteVJob (Net:5889): ExecuteInitJob while _requestInit, unless NoInitForVJobs. The
    // virtual job itself runs no instruction: no line. With NoInitForVJobs, INITIALISIERUNG is
    // still asked for and runs before the next real job.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const specs = [_]Spec{.{ .name = "t.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "J", plain(a) } } }};
    const t = try Rig.create(&specs);
    defer t.destroy();
    try t.resolve("t");
    try testing.expectEqualStrings("ok", try t.job("_JOBS"));
    try testing.expectEqualStrings("job t.prg INITIALISIERUNG init; end ok", try t.steps.take());
    try testing.expectEqualStrings("ok", try t.job("_JOBS"));
    try testing.expectEqualStrings("ok", try t.job("J"));
    try testing.expectEqualStrings("job t.prg J own; end ok", try t.steps.take());
    const u = try Rig.create(&specs);
    defer u.destroy();
    u.e.options.no_init_for_vjobs = true;
    try u.resolve("t");
    try testing.expectEqualStrings("ok", try u.job("_VERSIONINFO"));
    try testing.expectEqualStrings("", try u.steps.take());
    try testing.expectEqualStrings("ok", try u.job("J"));
    try testing.expectEqualStrings("job t.prg INITIALISIERUNG init; end ok; job t.prg J own; end ok", try u.steps.take());
    // A failed INITIALISIERUNG is the virtual job's failure, with no set 0 of its own.
    const v = try Rig.create(&.{.{ .name = "t.prg", .jobs = &.{.{ "INITIALISIERUNG", plain(a) }} }});
    defer v.destroy();
    try v.resolve("t");
    try testing.expectEqualStrings("EDIABAS_SYS_0010", try v.job("_JOBS"));
    try testing.expectEqualStrings("INITIALISIERUNG", v.e.resultSets().?[0].get("JOBNAME").?.value.text);
}

test "_ARGUMENTS, _RESULTS, _TABLES and _TABLE are SYS-0008: not ported" {
    // Decision D (README D29): upstream answers these four from the info section and the
    // tables; this engine does not know them.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const t = try Rig.create(&.{.{ .name = "t.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "J", plain(a) } }, .tables = &.{"T"} }});
    defer t.destroy();
    try t.resolve("t");
    for (vjobs.unported) |name| {
        try t.e.setArgs(.{ .text = "J" });
        try testing.expectEqualStrings("EDIABAS_SYS_0008", try t.job(name));
    }
    // Ruling R-vjobnoinit: no INITIALISIERUNG ran (upstream's ExecuteVJob runs it first); the
    // request for it stays, so it runs before the next job that runs.
    try testing.expectEqualStrings("", try t.steps.take());
    try testing.expectEqualStrings("ok", try t.job("J"));
    try testing.expectEqualStrings("job t.prg INITIALISIERUNG init; end ok; job t.prg J own; end ok", try t.steps.take());
}

test "the virtual jobs on upstream's test SGBDs give the golden records' sets (results13, results14)" {
    // policy/cases/golden/coverage-offline.jsonl is the .NET engine's: every job of results13 and
    // results14 (corpus a's _VERSIONINFO, _JOBS and _JOBCOMMENTS calls, results14 with
    // SystemResults 0, and its last, real job) run here through Engine.call on
    // upstream's cmd_test1 and cmd_test2: each set, each result's name, type and value equal.
    const coverage_model = @import("../testing/coverage_model.zig");
    const test_ecu = @import("../testing/ecu.zig");
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const io = testing.io;
    var dir = try test_ecu.openTestEcu(io);
    defer dir.close(io);
    var loader: container.DirLoader = .{ .io = io, .dir = dir };
    const path = try dir.realPathFileAlloc(io, ".", a);
    const runs = try coverage_model.readJobList(a, @embedFile("coverage_jobs"));
    var golden: std.ArrayList(coverage_model.JobRecord) = .empty;
    var lines = std.mem.splitScalar(u8, @embedFile("coverage_offline"), '\n');
    while (lines.next()) |l| {
        if (l.len == 0) continue;
        const r = try coverage_model.readRecord(a, l);
        if (std.mem.eql(u8, r.run, "results13") or std.mem.eql(u8, r.run, "results14")) try golden.append(a, r);
    }
    try testing.expectEqual(9, golden.items.len);
    var compared: usize = 0;
    var shared: machine.SharedMemory = .init(a);
    for (runs) |r| {
        if (!std.mem.eql(u8, r.run, "results13") and !std.mem.eql(u8, r.run, "results14")) continue;
        var off: iface_offline.Offline = .{};
        var fixed: clock.Fixed = .{ .gpa = a, .local = .{ .year = 2026, .month = 1, .day = 1, .hour = 0, .minute = 0, .second = 0, .ticks_ms = 0 } };
        var e: Engine = try .init(a, .{ .gpa = a, .loader = .dir(&loader), .ecu_path = path, .files_io = io, .files_dir = dir, .interface = off.interface(), .clock = fixed.clock(), .shared = &shared });
        defer e.deinit();
        for (r.config) |c| try e.props().set(c.name, c.value, false);
        for (r.jobs, 0..) |s, i| {
            const want = for (golden.items) |g| {
                if (std.mem.eql(u8, g.run, r.run) and g.index == i) break g;
            } else return error.TestUnexpectedResult;
            const sets = switch (try e.call(.of(try coverage_model.parseJobString(a, s), r.sgbd))) {
                .ok => |sets| sets,
                .failure => return error.TestUnexpectedResult,
            };
            try testing.expect(want.ok);
            try testing.expectEqual(want.sets.len, sets.len);
            for (want.sets, sets) |ws, zs| {
                try testing.expectEqual(ws.len, zs.entries.len);
                for (ws, zs.entries) |w, z| {
                    try testing.expectEqualStrings(w.name, z.name);
                    const type_name = switch (z.type) {
                        .S => "text",
                        .L => "long",
                        .W => "word",
                        .I => "integer",
                        else => "other",
                    };
                    try testing.expectEqualStrings(w.type, type_name);
                    switch (z.value) {
                        .text => |t| try testing.expectEqualStrings(w.value.text, try win1252.decodeAlloc(a, t)),
                        .integer => |n| try testing.expectEqual(w.value.integer, n),
                        .real, .binary => return error.TestUnexpectedResult,
                    }
                }
            }
            compared += 1;
        }
        try e.close();
    }
    try testing.expectEqual(9, compared);
}

test "R-hostgrowth: a connected interface's parameters and answer lengths and the progress text, over 200 opens, take no more of the engine's memory than over 20" {
    // Two SGBDs in turn on the capture interface (connected, so xsetpar and xawlen reach it):
    // each open makes a new host, and INITIALISIERUNG and the job set the parameters, the answer
    // lengths and the progress text again. They live with the host (the open SGBD's memory,
    // reused at each open), not in the engine's own arena.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const block = "\x00\xFF" ++ "\x01" ** 510;
    var io_job = asm_(a);
    _ = io_job.op("xconnect", .none, .none).op("xsetpar", .{ .imm_str = block }, .none).op("xawlen", .{ .imm_str = block }, .none)
        .op("iupdate", str("progress " ++ "p" ** 500), .none);
    var init_job = asm_(a);
    _ = init_job.op("xconnect", .none, .none).op("xsetpar", .{ .imm_str = block }, .none).op("xawlen", .{ .imm_str = block }, .none)
        .op("iupdate", str("init " ++ "i" ** 500), .none).op("move", .{ .reg_l = reg.L0 }, .{ .imm32 = 1 }).op("ergl", str("DONE"), .{ .reg_l = reg.L0 });
    const jobs = &.{ .{ "INITIALISIERUNG", eoj(&init_job) }, .{ "ENDE", plain(a) }, .{ "J", eoj(&io_job) } };
    var capture: iface_capture.Capture = .init(a);
    const t = try Rig.createOn(&.{ .{ .name = "a.prg", .jobs = jobs }, .{ .name = "b.prg", .jobs = jobs } }, capture.interface());
    defer t.destroy();
    t.e.options.sink = null;
    var after_20: usize = 0;
    for (0..200) |i| {
        try t.resolve(if (i % 2 == 0) "a" else "b");
        try testing.expectEqualStrings("ok", try t.job("J"));
        if (i == 19) after_20 = t.engine_arena.queryCapacity();
    }
    try testing.expectEqual(after_20, t.engine_arena.queryCapacity());
    try testing.expectEqual(@as(u32, 400), capture.parameter_sets);
    try testing.expectEqual(@as(usize, 256), capture.lastCommAnswerLen().?.len);
}

test "R-hostgrowth: groups, the group map and the virtual jobs: the engine's memory after 200 rounds is what it was after 20" {
    // Each round: a group resolved (every fifth round after EcuPath changed and back, which
    // empties the map: IDENTIFIKATION again), its variant's job, the three virtual jobs, and a
    // second SGBD. The map's room and the virtual jobs' sets are reused.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const t = try Rig.create(&.{
        group(a, "g.grp", ident(a, "v", "f")),
        .{ .name = "v.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "J", plain(a) } }, .described = &.{.{ "J", "JOBCOMMENT:one\nJOBCOMMENT:two\n" }}, .info = "ECU:v\nUSES:x\n", .bip = 0x010203 },
        prgSpec(a, "t.prg"),
    });
    defer t.destroy();
    t.e.options.sink = null;
    var after_20: usize = 0;
    for (0..200) |i| {
        if (i % 5 == 0) {
            try t.e.props().set("EcuPath", "/other", false);
            try t.e.props().set("EcuPath", "/ecu", false);
        }
        try t.resolve(if (i % 2 == 0) "g" else "G.GRP");
        try testing.expectEqualStrings("ok", try t.job("J"));
        try testing.expectEqualStrings("ok", try t.job("_JOBS"));
        try t.e.setArgs(.{ .text = "J" });
        try testing.expectEqualStrings("ok", try t.job("_JOBCOMMENTS"));
        try testing.expectEqualStrings("ok", try t.job("_VERSIONINFO"));
        try t.resolve("t");
        try testing.expectEqualStrings("ok", try t.job("J"));
        if (i == 19) after_20 = t.engine_arena.queryCapacity();
    }
    try testing.expectEqual(after_20, t.engine_arena.queryCapacity());
}

test "README D32: a caller's name with a space or 65 characters is not there (GetFileType: File not found), and no file is opened for it" {
    // Each file is in the folder, a valid SGBD under the name given. Upstream reads its type
    // through Path.Combine(EcuPath, name) and runs it. Here the name rule (ecu_folder's
    // plainName) refuses the name before any file is opened: every SGBD opened is stat'ed through
    // the loader's Io, which here cancels, so a name that reached a file would end cancelled,
    // as the control "t" does.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const long = "a" ** 65;
    const t = try DiskRig.create(&.{ prgSpec(a, "t.prg"), prgSpec(a, "t x.prg"), prgSpec(a, long ++ ".prg") });
    defer t.destroy();
    var vtable: std.Io.VTable = undefined;
    t.dir_loader.io = @import("../testing/ecu.zig").cancelingIo(&vtable, .file_stat);
    for ([_][]const u8{ "t x", long, long ++ ".prg" }) |name| {
        errdefer std.debug.print("name {s}\n", .{name});
        const f = (try t.e.resolveSgbd(name)) orelse return error.TestUnexpectedResult;
        try testing.expectEqualStrings(file_not_found_message, f.failed);
    }
    try testing.expectEqual(Failure.cancelled, (try t.e.resolveSgbd("t")).?);
}

test "README D30, D32: a caller's name or a group's variant with a hyphen opens its file and runs, as upstream" {
    // Upstream reads the type of Path.Combine(EcuPath, name) and opens the lower-cased name
    // with .prg; a variant is lower-cased with .prg appended (EdiabasNet.cs ResolveSgbdFile
    // :5328, :5337, :5378; OpenSgbdFs :3932). A hyphen is no path syntax: the file runs here too.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const t = try DiskRig.create(&.{prgSpec(a, "T-X.prg")});
    defer t.destroy();
    const io = testing.io;
    for ([_][]const u8{ "t-x", "T-X.PRG" }) |name| {
        try testing.expectEqual(null, try t.e.resolveSgbd(name));
        try testing.expectEqualStrings("t-x.prg", t.e.sgbd_file_name.items);
        try testing.expectEqualStrings("ok", try t.job("J"));
    }
    try t.tmp.dir.writeFile(io, .{ .sub_path = "g.grp", .data = try build(a, group(a, "g.grp", ident(a, "T-X", null))) });
    try testing.expectEqual(null, try t.e.resolveSgbd("g"));
    try testing.expectEqualStrings("t-x.prg", t.e.sgbd_file_name.items);
    try testing.expectEqualStrings("ok", try t.job("J"));
}

test "README D30: a variant opens only by the folder's name rule (D20's): an absolute path, a space, a non-ASCII letter or more than 64 bytes opens nothing; a NUL ends the text" {
    // Upstream lower-cases VARIANTE, appends ".prg" and opens Path.Combine(EcuPath, it): each of
    // these files, present in the folder (or the absolute path to it), would open there. Here
    // SgbdFileName is looked up by ecu_folder's plainName: 1 to 64 ASCII letters, digits, `_`
    // and `-`, one extension. A NUL ends the text as upstream's string register does: the rest
    // never reaches the name.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const t = try DiskRig.create(&.{prgSpec(a, "t.prg")});
    defer t.destroy();
    const io = testing.io;
    const long = "a" ** 65;
    const abs = try std.mem.concat(a, u8, &.{ t.path, "/t" });
    const Case = struct { variant: []const u8, file: ?[]const u8, name: []const u8 };
    const cases = [_]Case{
        .{ .variant = abs, .file = null, .name = try std.mem.concat(a, u8, &.{ try container.lowerAlloc(a, abs), ".prg" }) },
        .{ .variant = "t x", .file = "t x.prg", .name = "t x.prg" },
        .{ .variant = "t\xE4", .file = "t\u{E4}.prg", .name = "t\u{E4}.prg" },
        .{ .variant = long, .file = long ++ ".prg", .name = long ++ ".prg" },
    };
    for (cases, 0..) |c, i| {
        const g = try std.fmt.allocPrint(a, "g{d}.grp", .{i});
        try t.tmp.dir.writeFile(io, .{ .sub_path = g, .data = try build(a, group(a, g, ident(a, c.variant, null))) });
        if (c.file) |f| try t.tmp.dir.writeFile(io, .{ .sub_path = f, .data = try build(a, prgSpec(a, f)) });
        try testing.expectEqual(null, try t.e.resolveSgbd(g[0 .. g.len - 4]));
        try testing.expectEqualStrings(c.name, t.e.sgbd_file_name.items);
        try testing.expectEqualStrings(open_failed_message, try t.job("J"));
        try testing.expectEqual(null, t.e.open);
    }
    try t.tmp.dir.writeFile(io, .{ .sub_path = "gn.grp", .data = try build(a, group(a, "gn.grp", ident(a, "t\x00x", null))) });
    try testing.expectEqual(null, try t.e.resolveSgbd("gn"));
    try testing.expectEqualStrings("t.prg", t.e.sgbd_file_name.items);
    try testing.expectEqualStrings("ok", try t.job("J"));
}

test "README D24: no forced close inside a group's resolve; an EcuPath not the folder before the variant's open closes the group once" {
    // The forced close belongs to the top-level job (executeJob) only. (1) IDENTIFIKATION
    // leaves EcuPath not the folder (a refused cfgis, after VARIANTE): the identification job
    // fails ("executeIdentJob": the refusal is no EDIABAS error), with no ENDE run inside the
    // resolve, no deeper than 2, the group still open; the next job closes it (its ENDE once)
    // and opens nothing. (2) The API sets EcuPath elsewhere between a group's resolve and its
    // variant's open: the next job runs the group's ENDE once and opens nothing; EcuPath back,
    // the variant opens.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var spoil = asm_(a);
    _ = spoil.op("ergs", str("VARIANTE"), str("v")).op("cfgis", str("EcuPath"), .{ .imm32 = 5 });
    const t = try Rig.create(&.{
        .{ .name = "bad.grp", .file_type = 0, .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "ENDE", plain(a) }, .{ "IDENTIFIKATION", eoj(&spoil) } } },
        .{ .name = "g.grp", .file_type = 0, .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "ENDE", plain(a) }, .{ "IDENTIFIKATION", ident(a, "v", null) } } },
        prgSpec(a, "v.prg"),
    });
    defer t.destroy();
    const p = t.e.props();
    t.e.deepest = 0;
    const f = (try t.e.resolveSgbd("bad")) orelse return error.TestUnexpectedResult;
    try testing.expectEqualStrings(ident_wrapper_message, f.failed);
    try testing.expectEqualStrings("job bad.grp INITIALISIERUNG init; end ok; job bad.grp IDENTIFIKATION ident; end failed", try t.steps.take());
    try testing.expectEqual(2, t.e.deepest);
    try testing.expectEqualStrings("bad.grp", t.e.open.?.program.units[0].name);
    try testing.expectEqualStrings("5", p.get("EcuPath", .api).?);
    try testing.expectEqualStrings(open_failed_message, try t.job("J"));
    try testing.expectEqualStrings("job bad.grp ENDE exit; end ok", try t.steps.take());
    try testing.expectEqual(null, t.e.open);
    try p.set("EcuPath", "", false);

    try t.resolve("g");
    try testing.expectEqualStrings("job g.grp INITIALISIERUNG init; end ok; job g.grp IDENTIFIKATION ident; end ok", try t.steps.take());
    try p.set("EcuPath", "/elsewhere", false);
    t.e.deepest = 0;
    try testing.expectEqualStrings(open_failed_message, try t.job("J"));
    try testing.expectEqualStrings("job g.grp ENDE exit; end ok", try t.steps.take());
    try testing.expectEqual(2, t.e.deepest);
    try testing.expectEqual(null, t.e.open);
    try p.set("EcuPath", "", false);
    try t.resolve("g"); // the map was cleared by EcuPath: IDENTIFIKATION again
    _ = try t.steps.take();
    try testing.expectEqualStrings("ok", try t.job("J"));
    try testing.expectEqualStrings("job g.grp ENDE exit; end ok; job v.prg INITIALISIERUNG init; end ok; job v.prg J own; end ok", try t.steps.take());
}

/// testing.allocator, but memory freed (and the part a shrink gives back) is overwritten with
/// 0xAA first: the testing allocator leaves a freed small slot's bytes as they were, so a read
/// of freed SGBD memory could otherwise read right by luck.
const Poisoning = struct {
    fn allocator() Allocator {
        return .{ .ptr = undefined, .vtable = &.{ .alloc = alloc, .resize = resize, .remap = remap, .free = free } };
    }
    fn alloc(_: *anyopaque, len: usize, alignment: std.mem.Alignment, ra: usize) ?[*]u8 {
        return testing.allocator.rawAlloc(len, alignment, ra);
    }
    fn resize(_: *anyopaque, memory: []u8, alignment: std.mem.Alignment, new_len: usize, ra: usize) bool {
        if (!testing.allocator.rawResize(memory, alignment, new_len, ra)) return false;
        if (new_len < memory.len) @memset(memory[new_len..], 0xAA);
        return true;
    }
    fn remap(_: *anyopaque, _: []u8, _: std.mem.Alignment, _: usize, _: usize) ?[*]u8 {
        return null; // a move would leave the old bytes unpoisoned
    }
    fn free(_: *anyopaque, memory: []u8, alignment: std.mem.Alignment, ra: usize) void {
        @memset(memory, 0xAA);
        testing.allocator.rawFree(memory, alignment, ra);
    }
};

test "R-resultlife: a group's variant and family outlive the group SGBD's memory a reopen frees" {
    // VARIANTE and FAMILIE are read from the group's results, in its SGBD memory, and copied
    // before anything else runs; the map keeps its own copy. The SGBD memory is freed and
    // overwritten (Poisoning) at each open here: resolved again after the variant and another SGBD opened,
    // the map's answer must still read "v".
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const t = try Rig.create(&.{ group(a, "g.grp", ident(a, "v", "fam")), prgSpec(a, "v.prg"), prgSpec(a, "t.prg") });
    defer t.destroy();
    t.e.sgbd_arena.* = .init(Poisoning.allocator());
    t.e.sgbd_reset = .free_all;
    defer t.e.sgbd_arena.deinit();
    try t.resolve("g");
    try testing.expectEqualStrings("ok", try t.job("J")); // v opens: g's memory freed
    try testing.expectEqualStrings("fam", t.e.resultSets().?[0].get("FAMILIE").?.value.text);
    try t.resolve("t");
    try testing.expectEqualStrings("ok", try t.job("J"));
    try t.resolve("g");
    try testing.expectEqualStrings("v.prg", t.e.sgbd_file_name.items);
    try testing.expectEqualStrings("g", t.e.family_name.items);
    try testing.expectEqualStrings("ok", try t.job("J"));
    try testing.expectEqualStrings("V", t.e.resultSets().?[0].get("VARIANTE").?.value.text);
}

test "a cancel during a virtual job's INITIALISIERUNG, or during a variant's open after a group's resolve, ends the call cancelled" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var conn = asm_(a);
    _ = conn.op("xconnect", .none, .none).op("ergs", str("AFTER"), str("x"));
    const t = try Rig.create(&.{ .{ .name = "t.prg", .jobs = &.{ .{ "INITIALISIERUNG", eoj(&conn) }, .{ "J", plain(a) } } }, group(a, "g.grp", ident(a, "v", null)), prgSpec(a, "v.prg") });
    defer t.destroy();
    // (1) The virtual job runs no instruction: its INITIALISIERUNG is where a cancel lands.
    t.flag_iface.flag = &t.cancel;
    try t.resolve("t");
    try testing.expectEqualStrings("cancelled", try t.job("_JOBS"));
    try testing.expectEqualStrings("job t.prg INITIALISIERUNG init; end cancelled", try t.steps.take());
    try testing.expectEqual(null, t.e.open);
    t.flag_iface.flag = null;
    t.cancel.store(false, .release);
    // (2) The group resolved; the variant's open is cancelled (its lookup): nothing opens, the
    // names stay; the next job opens it.
    try t.resolve("g");
    _ = try t.steps.take();
    t.folder.cancel = true;
    try testing.expectEqualStrings("cancelled", try t.job("J"));
    try testing.expectEqual(null, t.e.open);
    try testing.expectEqualStrings("v.prg", t.e.sgbd_file_name.items);
    try testing.expectEqualStrings("g", t.e.group_name.items);
    t.folder.cancel = false;
    try testing.expectEqualStrings("ok", try t.job("J"));
    try testing.expectEqualStrings("job v.prg INITIALISIERUNG init; end ok; job v.prg J own; end ok", try t.steps.take());
}

test "R-vjobsys: with no_init_for_vjobs, a virtual job first on a newly opened SGBD carries the last job's system results, as upstream's engine-wide _resultSysDict" {
    // _resultSysDict is cleared only as a job begins (Net:5771); ExecuteVJob does not clear it.
    // So set 0 of a virtual job run first on a new SGBD (no INITIALISIERUNG before it) has
    // what ergsysi left in the last job run, on whichever SGBD: after an SGBD switch (the old
    // SGBD's ENDE), after a group's variant (the group's IDENTIFIKATION), after close() and a
    // reopen (the last job before close). The SGBD memory is freed and poisoned at each open:
    // what is carried across one is the engine's copy. A real job clears them.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var ende = asm_(a);
    _ = ende.op("ergsysi", str("FROM_ENDE"), .{ .imm16 = 7 });
    var id = asm_(a);
    _ = id.op("ergsysi", str("FROM_IDENT"), .{ .imm16 = 9 }).op("ergs", str("VARIANTE"), str("b"));
    var cj = asm_(a);
    _ = cj.op("ergsysi", str("FROM_C"), .{ .imm16 = 3 });
    const t = try Rig.create(&.{
        .{ .name = "a.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "ENDE", eoj(&ende) }, .{ "J", plain(a) } } },
        prgSpec(a, "b.prg"),
        .{ .name = "c.prg", .jobs = &.{ .{ "INITIALISIERUNG", initDone(a, 1) }, .{ "J", eoj(&cj) } } },
        group(a, "g.grp", eoj(&id)),
    });
    defer t.destroy();
    t.e.sgbd_arena.* = .init(Poisoning.allocator());
    t.e.sgbd_reset = .free_all;
    defer t.e.sgbd_arena.deinit();
    t.e.options.no_init_for_vjobs = true;
    try t.e.props().set("SystemResults", "1", false);
    const S = struct {
        fn sys(e: *Engine, name: []const u8) ?i64 {
            const entry = e.resultSets().?[0].get(name) orelse return null;
            return entry.value.integer;
        }
    };
    // After an SGBD switch: a's ENDE ran last.
    try t.resolve("a");
    try testing.expectEqualStrings("ok", try t.job("J"));
    try t.resolve("b");
    try testing.expectEqualStrings("ok", try t.job("_JOBS"));
    try testing.expectEqual(7, S.sys(&t.e, "FROM_ENDE").?);
    // Carried again by a second virtual job; a real job clears them.
    try testing.expectEqualStrings("ok", try t.job("_VERSIONINFO"));
    try testing.expectEqual(7, S.sys(&t.e, "FROM_ENDE").?);
    try testing.expectEqualStrings("ok", try t.job("J"));
    try testing.expectEqualStrings("ok", try t.job("_JOBS"));
    try testing.expectEqual(null, S.sys(&t.e, "FROM_ENDE"));
    // After a group's variant: the group's IDENTIFIKATION ran last (b closed without ENDE).
    try t.resolve("g");
    try testing.expectEqualStrings("ok", try t.job("_JOBS"));
    try testing.expectEqualStrings("b", t.e.resultSets().?[0].get("OBJECT").?.value.text);
    try testing.expectEqual(9, S.sys(&t.e, "FROM_IDENT").?);
    // After close() and a reopen: c's J ran last (c has no ENDE).
    try t.resolve("c");
    try testing.expectEqualStrings("ok", try t.job("J"));
    try t.e.close();
    try t.resolve("c");
    try testing.expectEqualStrings("ok", try t.job("_JOBS"));
    try testing.expectEqual(3, S.sys(&t.e, "FROM_C").?);
    try testing.expectEqual(null, S.sys(&t.e, "FROM_IDENT"));
}

test "the shared memory is emptied as the last engine on it is disposed, as upstream's last EdiabasNet instance empties SharedDataDict (Net:3409)" {
    // EdiabasNet counts its instances (_instanceCount, Net:3176 and :3411): while one is alive,
    // SharedDataDict is kept; the Dispose of the last one clears it. So a runner that makes one
    // engine at a time (coverage run's runs, the concept census's files) starts each with an
    // empty shared memory, and an SGBD whose INITIALISIERUNG reads shmget sees nothing the file
    // before it left there.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var set = asm_(a);
    _ = set.op("shmset", str("KEY"), str("V"));
    var get = asm_(a);
    _ = get.op("shmget", .{ .reg_s = reg.S0 }, str("KEY")).op("ergs", str("V"), .{ .reg_s = reg.S0 });
    const folder_files = [_]FilesLoader.File{.{ .name = "t.prg", .data = try build(a, .{ .name = "t.prg", .jobs = &.{
        .{ "INITIALISIERUNG", initDone(a, 1) },
        .{ "SET", eoj(&set) },
        .{ "GET", eoj(&get) },
    } }) }};
    var folder: FilesLoader = .{ .files = &folder_files };
    var fixed: clock.Fixed = .{ .gpa = a, .local = .{ .year = 2026, .month = 12, .day = 5, .hour = 12, .minute = 0, .second = 0, .ticks_ms = 0 } };
    var shared: machine.SharedMemory = .init(testing.allocator);
    defer shared.deinit();
    var offline: iface_offline.Offline = .{};
    const options: Options = .{
        .gpa = testing.allocator,
        .loader = folder.loader(),
        .ecu_path = "/ecu",
        .files_io = testing.io,
        .files_dir = std.Io.Dir.cwd(),
        .interface = offline.interface(),
        .clock = fixed.clock(),
        .shared = &shared,
    };
    const Run = struct {
        /// GET's V on `e`.
        fn value(e: *Engine) ![]const u8 {
            const sets = switch (try e.call(.{ .sgbd = "t", .job = "GET" })) {
                .ok => |s| s,
                .failure => return error.TestUnexpectedResult,
            };
            return sets[1].get("V").?.value.text;
        }
    };

    var first_arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer first_arena.deinit();
    var first: Engine = try .init(first_arena.allocator(), options);
    try testing.expect((try first.call(.{ .sgbd = "t", .job = "SET" })) == .ok);
    {
        // A second engine while the first lives: one store, the value seen.
        var second_arena = std.heap.ArenaAllocator.init(testing.allocator);
        defer second_arena.deinit();
        var second: Engine = try .init(second_arena.allocator(), options);
        try testing.expectEqualStrings("V", try Run.value(&second));
        try second.close();
        second.deinit();
    }
    // The first still lives: kept (the text with its terminator, as shmset stores it).
    try testing.expectEqualStrings("V\x00", shared.get("KEY").?);
    try first.close();
    first.deinit();
    // The last one disposed: empty, and an engine made after it sees nothing.
    try testing.expectEqual(null, shared.get("KEY"));
    var third_arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer third_arena.deinit();
    var third: Engine = try .init(third_arena.allocator(), options);
    defer third.deinit();
    try testing.expectEqualStrings("", try Run.value(&third));
}

test "README D31: an SGBD or group file whose folder entry is a symbolic link is not there, wherever the link points" {
    // Ruling R-sgbdlink: the reference reads the link's own length (MemoryStreamReader,
    // FileInfo.Length) and fails; for a short link in the folder reference/harness/census.Tests shows an
    // ArgumentOutOfRangeException. This engine answers as for a file that is not there.
    const io = testing.io;
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const t = try DiskRig.create(&.{
        prgSpec(a, "real.prg"),
        group(a, "g.grp", ident(a, "real", null)),
    });
    defer t.destroy();
    var outside = testing.tmpDir(.{});
    defer outside.cleanup();
    try outside.dir.writeFile(io, .{ .sub_path = "far.prg", .data = try build(a, prgSpec(a, "far.prg")) });
    const far = try outside.dir.realPathFileAlloc(io, "far.prg", a);
    try t.tmp.dir.createDirPath(io, "sub");
    try t.tmp.dir.symLink(io, "real.prg", "inside.prg", .{});
    try t.tmp.dir.symLink(io, far, "out.prg", .{});
    try t.tmp.dir.symLink(io, "sub", "dir.prg", .{ .is_directory = true });
    try t.tmp.dir.symLink(io, "/dev/null", "null.prg", .{});
    try t.tmp.dir.symLink(io, "nowhere.prg", "dangling.prg", .{});
    try t.tmp.dir.symLink(io, "g.grp", "lg.grp", .{});

    for ([_][]const u8{ "inside", "out", "dir", "null", "dangling", "lg", "missing" }) |n| {
        const f = (try t.e.resolveSgbd(n)) orelse return error.TestUnexpectedResult;
        try testing.expectEqualStrings(file_not_found_message, f.failed);
        try testing.expectEqualStrings("", t.e.sgbd_file_name.items);
    }
    // The files the links name are found by their own names.
    try testing.expectEqual(null, try t.e.resolveSgbd("real"));
    try testing.expectEqualStrings("real.prg", t.e.sgbd_file_name.items);
    try testing.expectEqual(null, try t.e.resolveSgbd("g"));
    try testing.expectEqualStrings("real.prg", t.e.sgbd_file_name.items);
}
