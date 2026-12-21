//! The run-time screen: before a job that the policy allows only by a name pattern may run, its
//! description and, when it is called with arguments, its argument texts are read and checked
//! against the policy's screen terms and the owner's pinned approvals. A port of
//! reference/engine/Core/EdiabasService.cs `ScreenJob`, `CheckPin`,
//! `ReadDescription`, `ScreenArguments`, `ReadParameterRows` and
//! `AgentJob`, messages copied from there. policy/cases/golden/service-cases.json's `screen:`
//! cases (scripted texts) and policy/cases/golden/job-cases.json's (the fixture SGBDs, through `Files`;
//! src/testing/fixtures.zig's test) hold the reference's answers.
//!
//! The term matching and the pins are screen.zig's (`screen`, `descriptionHash`, `pinMatches`,
//! `ApprovalList.lookup`); this file only decides, in the reference's order, which text goes
//! through them and which refusal is answered.
//!
//! It fails closed: a read that fails is a refusal (its own failure, or no text where the
//! reference counts an EDIABAS error as no rows), and text that is not UTF-8 counts as no text,
//! which the screen refuses. Only an allocation failure is an error.
//!
//! Where the text comes from (`Source`): the Ecu folder's SGBD files (`Files`), which read
//! exactly what describe.zig reads for a job of that file, or a case's script in the tests.
//! `Files` reads the named file only, never a file it uses: the reference's `_JOBCOMMENTS` reads
//! the file's own descriptions, so a job inherited from a used file has no description and is
//! refused (P5-R11 a, P5-F20).

const std = @import("std");
const policy = @import("../policy.zig");
const screen = @import("../screen.zig");
const describe = @import("../describe.zig");
const sgbd = @import("../sgbd.zig");
const ecu_folder = @import("../ecu_folder.zig");
const win1252 = @import("../win1252.zig");
const error_map = @import("error_map.zig");
const Allocator = std.mem.Allocator;
const Value = std.json.Value;

/// RequestAudit.ScreenRule: the audit's rule for an answer of job_needs_review.
pub const screen_rule = "description_screen";

/// ApiErrors.JobNeedsReview and ApiErrors.EdiabasError.
const job_needs_review = "job_needs_review";
const ediabas_error = "ediabas_error";

/// What `_JOBCOMMENTS` gives for a job: its description lines, none (`absent`: the file does
/// not describe it, or does not hold it), none that can be checked (`differs`: sgbd.zig flags
/// the job, P5-R14: EdiabasLib reads its description otherwise), or a read that failed with the
/// failure to answer. Lines are UTF-8.
pub const Text = union(enum) { lines: []const []const u8, absent, differs, failed: describe.Failure };

/// The refusal of a job `Text.differs` answers (ruling P5-R41): no pin can match a description
/// this screen does not read, so the message offers no approval, and the details carry
/// `screenDiffers: true` (ruling P5-R44).
const differs_fmt = "{s}'s description is written in a form this engine and EdiabasLib read differently, so it cannot be shown to be a read, and no approval in the agent config can change that.";

/// One `_ARGUMENTS` row: `ARG` and its `ARGCOMMENT` lines joined by a line feed (UTF-8; null
/// for none).
pub const Argument = struct { name: ?[]const u8, comment: ?[]const u8 };
pub const Arguments = union(enum) { rows: []const Argument, failed: describe.Failure };

/// Where the screen's text comes from: the Ecu folder, or a case's script. Everything a call
/// returns is allocated in the arena it is given, or outlives it. A `Files` allocates in the
/// request's arena it was made with, not in the one a call passes: that arena must be the
/// request's, and no arena a caller passes may outlive it (P5-R15).
pub const Source = struct {
    ctx: *anyopaque,
    /// EcuFolder.Exists: ECU.prg or ECU.grp is in the Ecu folder (the service's ecu_not_found
    /// check, before the screen).
    existsFn: *const fn (ctx: *anyopaque, ecu: []const u8) bool,
    /// `_JOBCOMMENTS` with `job` as its argument, on `file`.
    descriptionFn: *const fn (ctx: *anyopaque, arena: Allocator, file: []const u8, job: []const u8) Allocator.Error!Text,
    /// `_ARGUMENTS` with `job` as its argument, on `file`.
    argumentsFn: *const fn (ctx: *anyopaque, arena: Allocator, file: []const u8, job: []const u8) Allocator.Error!Arguments,

    pub fn exists(self: Source, ecu: []const u8) bool {
        return self.existsFn(self.ctx, ecu);
    }

    pub fn description(self: Source, arena: Allocator, file: []const u8, job: []const u8) Allocator.Error!Text {
        return self.descriptionFn(self.ctx, arena, file, job);
    }

    pub fn arguments(self: Source, arena: Allocator, file: []const u8, job: []const u8) Allocator.Error!Arguments {
        return self.argumentsFn(self.ctx, arena, file, job);
    }
};

/// A maker of sources: the service asks it for a `Source` once per request, with that
/// request's arena, before the first item that needs one (P5-R16). A long-lived service holds
/// this, never a `Source`: what a source reads belongs to one request (P5-R15).
pub const Sources = struct {
    ctx: *anyopaque,
    makeFn: *const fn (ctx: *anyopaque, arena: Allocator) Allocator.Error!Source,

    pub fn make(self: Sources, arena: Allocator) Allocator.Error!Source {
        return self.makeFn(self.ctx, arena);
    }
};

pub const Verdict = union(enum) { pass, refuse: describe.Failure };

/// What the caller checks before each of the screen's reads, at the place the reference's
/// `Execute` checked it (after AgentJob's policy check, before the read): the job service's
/// request budget (P5-R17). `before` answers the failure that read is refused with, or null.
pub const Gate = struct {
    ctx: *anyopaque,
    beforeFn: *const fn (ctx: *anyopaque, arena: Allocator, info_job: []const u8) Allocator.Error!?describe.Failure,

    pub fn before(self: Gate, arena: Allocator, info_job: []const u8) Allocator.Error!?describe.Failure {
        return self.beforeFn(self.ctx, arena, info_job);
    }
};

/// EdiabasService.ScreenJob, CheckPin and ScreenArguments, for a job whose policy
/// verdict asks for the screen. `file` is the SGBD the text is read from: the ECU's own .prg,
/// or a group's variant. `ecu` and `job` are the verdict's (upper case), for messages and details.
///
/// The description is always read (its own reads pass the policy first, as AgentJob's do). A
/// pinned approval then stands in for the description screen only while the description still
/// hashes to the pin; an unapproved job goes through the description screen. Either way a call
/// with arguments (`args` neither null nor empty) then goes through the argument screen. Every
/// failure and message is allocated in `arena`.
pub fn screenJob(
    arena: Allocator,
    p: *const policy.Policy,
    approvals: *const screen.ApprovalList,
    source: Source,
    file: []const u8,
    ecu: []const u8,
    job: []const u8,
    args: ?[]const u8,
) Allocator.Error!Verdict {
    return screenJobGated(arena, p, approvals, source, file, ecu, job, args, null);
}

/// screenJob with a `Gate` asked before each read (`_JOBCOMMENTS`, `_ARGUMENTS`), after the
/// read's own policy check; a failure it answers is the read's, and the screen answers it as
/// the reference answers a read that failed.
pub fn screenJobGated(
    arena: Allocator,
    p: *const policy.Policy,
    approvals: *const screen.ApprovalList,
    source: Source,
    file: []const u8,
    ecu: []const u8,
    job: []const u8,
    args: ?[]const u8,
    gate: ?Gate,
) Allocator.Error!Verdict {
    const pins = approvals.lookup(ecu, job);
    const read = try readDescription(arena, p, source, file, ecu, job, gate);
    if (pins) |hashes| {
        if (try checkPin(arena, hashes, read, ecu, job)) |f| return .{ .refuse = f };
    } else {
        const description = switch (read) {
            .failed => |f| return .{ .refuse = f },
            .ok => |d| d,
        };
        const screened = try screen.screen(arena, p, description);
        if (!screened.passed) {
            const message = if (description == null)
                try std.fmt.allocPrint(arena, "{s} has no description, so it cannot be shown to be a read. The user can approve it in the agent config.", .{job})
            else
                try std.fmt.allocPrint(arena, "The description of {s} mentions: {s}. The user can approve it in the agent config.", .{ job, try std.mem.join(arena, ", ", screened.matched) });
            return .{ .refuse = try needsReview(arena, message, ecu, job, description, screened.matched) };
        }
    }

    const a = args orelse return .pass;
    if (a.len == 0) return .pass;
    return screenArguments(arena, p, source, file, ecu, job, gate);
}

/// A description as the screen receives it: the read's failure, or its text, null when blank.
const Description = union(enum) { ok: ?[]const u8, failed: describe.Failure };

/// CheckPin: a pinned approval holds only for the description the user read. One that changed
/// or is empty is job_needs_review; a description that cannot be read keeps its own failure. A
/// matching pin skips the description screen only. Null when the pin holds.
fn checkPin(arena: Allocator, hashes: []const [screen.hash_length]u8, read: Description, ecu: []const u8, job: []const u8) Allocator.Error!?describe.Failure {
    const description = switch (read) {
        .failed => |f| return f,
        .ok => |d| d,
    };
    if (screen.pinMatches(hashes, description)) return null;
    const message = if (description) |d|
        try std.fmt.allocPrint(arena, "The description of {s} has changed since it was approved (now {s}). The user can approve it again in the agent config.", .{ job, &screen.descriptionHash(d) })
    else
        try std.fmt.allocPrint(arena, "{s} has no description now, so its approval cannot be checked. The user can approve it again in the agent config.", .{job});
    return try needsReview(arena, message, ecu, job, description, &.{});
}

/// ReadDescription, through AgentJob: the policy for `_JOBCOMMENTS` with the job as its
/// argument, then the read; the lines that are not empty joined by a line feed, null when blank
/// (NullIfBlank of TextList.Text). Lines that are not UTF-8 count as no description.
fn readDescription(arena: Allocator, p: *const policy.Policy, source: Source, file: []const u8, ecu: []const u8, job: []const u8, gate: ?Gate) Allocator.Error!Description {
    if (try agentJobRefusal(arena, p, ecu, "_JOBCOMMENTS", job)) |f| return .{ .failed = f };
    if (gate) |g| if (try g.before(arena, "_JOBCOMMENTS")) |f| return .{ .failed = f };
    const lines = switch (try source.description(arena, file, job)) {
        .failed => |f| return .{ .failed = try variantRead(arena, f, file, ecu) },
        .absent => return .{ .ok = null },
        // Refused before any pin is looked at: the same answer pinned or not (P5-R41).
        .differs => {
            const f = try needsReview(arena, try std.fmt.allocPrint(arena, differs_fmt, .{job}), ecu, job, null, &.{});
            // P5-R44: the details say so too, so a client can word it without offering an
            // approval; the reference never sends the key, and no other refusal carries it.
            var details = f.details.object;
            try details.put(arena, "screenDiffers", .{ .bool = true });
            return .{ .failed = .{ .code = f.code, .message = f.message, .details = .{ .object = details } } };
        },
        .lines => |l| l,
    };
    var kept: std.ArrayList([]const u8) = .empty;
    try kept.ensureTotalCapacity(arena, lines.len);
    for (lines) |line| {
        if (!std.unicode.utf8ValidateSlice(line)) return .{ .ok = null };
        // Every value that is not empty (ReadDescription's `t.Length > 0`).
        if (line.len > 0) kept.appendAssumeCapacity(line);
    }
    return .{ .ok = try joinedOrNull(arena, kept.items) };
}

/// A read of a group's variant (`file` is not `ecu`) that found no file fails as the
/// reference's read fails: `_JOBCOMMENTS` and `_ARGUMENTS` are offline jobs on the cached
/// variant, which NativeEdiabasApi.Run opens as upstream opens a group's variant, and with no
/// `<variant>.prg` Run's catch answers SYS-0000 (`describe.variantNotOpened`). The group itself
/// is in the folder, so ecu_not_found would name a file the caller never asked for. Any other
/// failure is kept.
fn variantRead(arena: Allocator, f: describe.Failure, file: []const u8, ecu: []const u8) Allocator.Error!describe.Failure {
    if (std.ascii.eqlIgnoreCase(file, ecu) or !std.mem.eql(u8, f.code, "ecu_not_found")) return f;
    return describe.variantNotOpened(arena);
}

/// ScreenArguments: every ARG name and ARGCOMMENT goes through the same screen. A failed read
/// is its own failure, except an EDIABAS error, which counts as no rows; no rows at all is
/// job_needs_review, because nothing then shows the arguments are harmless.
fn screenArguments(arena: Allocator, p: *const policy.Policy, source: Source, file: []const u8, ecu: []const u8, job: []const u8, gate: ?Gate) Allocator.Error!Verdict {
    const text: ?[]const u8 = text: {
        if (try agentJobRefusal(arena, p, ecu, "_ARGUMENTS", job)) |f| return .{ .refuse = f };
        // Not an EDIABAS error: the screen answers it as it is (ScreenArguments :1000).
        if (gate) |g| if (try g.before(arena, "_ARGUMENTS")) |f| return .{ .refuse = f };
        const rows = switch (try source.arguments(arena, file, job)) {
            .failed => |read_failure| {
                const f = try variantRead(arena, read_failure, file, ecu);
                if (!std.mem.eql(u8, f.code, ediabas_error)) return .{ .refuse = f };
                break :text null;
            },
            .rows => |r| r,
        };
        break :text try argumentText(arena, rows);
    };
    const screened = try screen.screen(arena, p, text);
    if (screened.passed) return .pass;
    const message = if (screened.matched.len > 0)
        try std.fmt.allocPrint(arena, "The argument description of {s} mentions: {s}. The user can approve it in the agent config.", .{ job, try std.mem.join(arena, ", ", screened.matched) })
    else
        try std.fmt.allocPrint(arena, "{s} takes arguments but they are not described, so the call cannot be shown to be a read. The user can approve it in the agent config.", .{job});
    return .{ .refuse = try needsReview(arena, message, ecu, job, text, screened.matched) };
}

/// Each row's name, then its comment (NullIfBlank, as ReadParameterRows makes it), the ones
/// that are not empty joined by a line feed, null when blank. Text that is not UTF-8 counts as
/// no text.
fn argumentText(arena: Allocator, rows: []const Argument) Allocator.Error!?[]const u8 {
    var parts: std.ArrayList([]const u8) = .empty;
    try parts.ensureTotalCapacity(arena, rows.len * 2);
    for (rows) |row| {
        if (row.name) |n| {
            if (!std.unicode.utf8ValidateSlice(n)) return null;
            if (n.len > 0) parts.appendAssumeCapacity(n);
        }
        if (row.comment) |c| {
            if (!std.unicode.utf8ValidateSlice(c)) return null;
            if (!win1252.isBlank(c)) parts.appendAssumeCapacity(c);
        }
    }
    return joinedOrNull(arena, parts.items);
}

fn joinedOrNull(arena: Allocator, parts: []const []const u8) Allocator.Error!?[]const u8 {
    return describe.joinedOrNull(arena, parts);
}

/// AgentJob's policy check: the info job with the job name as its argument passes the policy
/// like any other job; null when allowed, else the reference's Refused. The service makes the
/// same check before it resolves a group at the car for the screen (AgentJob runs it before
/// `_JOBCOMMENTS`, the read that resolved the group on the reference).
pub fn agentJobRefusal(arena: Allocator, p: *const policy.Policy, ecu: []const u8, info_job: []const u8, job: []const u8) Allocator.Error!?describe.Failure {
    const verdict = try p.evaluate(arena, ecu, info_job, job, null);
    if (verdict.allowed) return null;
    return try describe.refused(arena, verdict.ecu orelse ecu, info_job, verdict.rule);
}

/// job_needs_review with JobReviewDetails: {ecu, job, description, matched}.
fn needsReview(arena: Allocator, message: []const u8, ecu: []const u8, job: []const u8, description: ?[]const u8, matched: []const []const u8) Allocator.Error!describe.Failure {
    var terms = std.json.Array.init(arena);
    try terms.ensureTotalCapacity(matched.len);
    for (matched) |m| terms.appendAssumeCapacity(.{ .string = m });
    var details: std.json.ObjectMap = .empty;
    try details.ensureTotalCapacity(arena, 4);
    details.putAssumeCapacity("ecu", .{ .string = ecu });
    details.putAssumeCapacity("job", .{ .string = job });
    details.putAssumeCapacity("description", if (description) |d| .{ .string = d } else .null);
    details.putAssumeCapacity("matched", .{ .array = terms });
    return .{ .code = job_needs_review, .message = message, .details = .{ .object = details } };
}

/// The screen's text from the SGBD files of the Ecu folder at `ecu_path`, read as describe.zig
/// reads them (describe.readSgbd, describe.parseFile, the job's sgbd.Job record; parsed
/// `.screened`, which adds each job's screen_differs to what describe's own parse reads): the
/// description `describe` shows and hashes for a job is the text this screens, for every job
/// the file itself holds. The named file only: a job the file does not hold (one it inherits
/// from a file it uses included) has no description and no argument rows. A .grp is never read
/// as an SGBD (the caller gives a group's variant). Each file is read and parsed once per
/// request (the cache below), within sgbd.zig's caps: at most sgbd.max_file_bytes, so no
/// description or argument text is longer, and nothing here is more than linear in it.
/// The screen's reading of the Ecu folder's files for one request. Lifetime (P5-R15): made per
/// request with that request's arena, it dies with that arena and is never kept for another.
pub const Files = struct {
    io: std.Io,
    ecu_path: []const u8,
    /// The request's arena: every file read and parsed, and the cache, live in it.
    arena: Allocator,
    /// How many files this Files has parsed.
    parses: usize = 0,
    /// What reading each file gave, by its name in upper case, so the request parses each file
    /// it screens once however many of its items name it: at most one parse per distinct file
    /// (a batch has at most max_batch_items), each of at most sgbd.max_file_bytes, held until
    /// the request ends.
    cache: std.StringHashMapUnmanaged(describe.Outcome(sgbd.File)) = .empty,

    pub fn init(arena: Allocator, io: std.Io, ecu_path: []const u8) Files {
        return .{ .io = io, .ecu_path = ecu_path, .arena = arena };
    }

    pub fn source(self: *Files) Source {
        return .{ .ctx = self, .existsFn = exists, .descriptionFn = description, .argumentsFn = arguments };
    }

    /// EcuFolder.Exists, with a symbolic link not there, as the interpreter's loader judges it
    /// (ruling P5-R25: the screen and the engine judge the same file; the reference follows
    /// links).
    fn exists(ctx: *anyopaque, ecu: []const u8) bool {
        const self: *Files = @ptrCast(@alignCast(ctx));
        return ecu_folder.existsLinks(self.io, self.ecu_path, ecu, .missing);
    }

    /// The job's JOBCOMMENT lines; none for a job the file does not hold; `differs` for a job
    /// whose description EdiabasLib reads otherwise than sgbd.zig (P5-R14, P5-R41: refused,
    /// whatever is pinned).
    // Source passes the caller's arena; a Files allocates only in the request's arena it was
    // made with, so it ignores that one.
    fn description(ctx: *anyopaque, _: Allocator, file: []const u8, job: []const u8) Allocator.Error!Text {
        const self: *Files = @ptrCast(@alignCast(ctx));
        const f = switch (try self.open(file)) {
            .ok => |f| f,
            .failure => |x| return .{ .failed = x },
        };
        const found = f.job(job) orelse return .absent;
        if (found.screen_differs orelse true) return .differs;
        return .{ .lines = found.comment };
    }

    /// The job's argument rows; none for a job the file does not hold or one sgbd.zig flags
    /// (P5-R14).
    fn arguments(ctx: *anyopaque, _: Allocator, file: []const u8, job: []const u8) Allocator.Error!Arguments {
        const self: *Files = @ptrCast(@alignCast(ctx));
        const f = switch (try self.open(file)) {
            .ok => |f| f,
            .failure => |x| return .{ .failed = x },
        };
        const found = f.job(job) orelse return .{ .rows = &.{} };
        if (found.screen_differs orelse true) return .{ .rows = &.{} };
        const rows = try self.arena.alloc(Argument, found.arguments.len);
        for (rows, found.arguments) |*row, a| row.* = .{ .name = a.name, .comment = try describe.joinedOrNull(self.arena, a.comment) };
        return .{ .rows = rows };
    }

    /// `file`.prg parsed, as describeFile opens one: a file that cannot be read or parsed, or
    /// two whose names differ only by case, is sgbd_unreadable; none is ecu_not_found; a .grp
    /// is the reference's SYS-0000 (a group's variant that is no SGBD). Read and parsed once
    /// per file (the cache), in the request's arena.
    fn open(self: *Files, file: []const u8) Allocator.Error!describe.Outcome(sgbd.File) {
        const slot = try self.cache.getOrPut(self.arena, try std.ascii.allocUpperString(self.arena, file));
        if (!slot.found_existing) slot.value_ptr.* = try self.read(self.arena, file);
        return slot.value_ptr.*;
    }

    /// The maker of a request's `Files` (P5-R16): each source it makes is a new `Files` in the
    /// arena it is given, the request's, so nothing one request read reaches the next.
    pub const Maker = struct {
        io: std.Io,
        ecu_path: []const u8,

        pub fn sources(self: *Maker) Sources {
            return .{ .ctx = self, .makeFn = make };
        }

        fn make(ctx: *anyopaque, arena: Allocator) Allocator.Error!Source {
            const self: *Maker = @ptrCast(@alignCast(ctx));
            const files = try arena.create(Files);
            files.* = .init(arena, self.io, self.ecu_path);
            return files.source();
        }
    };

    fn read(self: *Files, arena: Allocator, file: []const u8) Allocator.Error!describe.Outcome(sgbd.File) {
        const bytes = switch (try describe.readSgbdLinks(self.io, arena, self.ecu_path, file, file, .unreadable, .missing)) {
            .ok => |b| b orelse return .{ .failure = try describe.ecuNotFound(arena, file) },
            .failure => |x| return .{ .failure = x },
        };
        self.parses += 1;
        // The screen reads a group only through its cached variant (the service fails a group
        // with none closed before the screen), and upstream opens a group's variant as
        // `<variant>.prg`, never as a group again (EdiabasNet.cs:5378): a .grp of that name is
        // no SGBD, and the reference's read fails SYS-0000, even when the variant is the
        // group's own name.
        if (!std.mem.eql(u8, bytes.type, "prg")) return .{ .failure = try describe.variantNotOpened(arena) };
        return switch (try describe.parseFile(arena, file, file, bytes, .screened)) {
            .ok => |o| .{ .ok = o.file },
            .failure => |x| .{ .failure = x },
        };
    }
};

// ---- tests -----------------------------------------------------------------------------------

const testing = std.testing;
const shaping = @import("shaping.zig");
const SgbdBuilder = @import("../testing/sgbd_builder.zig").SgbdBuilder;
const test_ecu = @import("../testing/ecu.zig");

fn field(v: Value, key: []const u8) !Value {
    if (v != .object) return error.NotAnObject;
    return v.object.get(key) orelse error.MissingField;
}

fn string(v: Value) ![]const u8 {
    if (v != .string) return error.NotAString;
    return v.string;
}

fn list(v: Value) ![]const Value {
    if (v != .array) return error.NotAnArray;
    return v.array.items;
}

fn integer(v: Value) !i64 {
    if (v != .number_string) return error.NotANumber;
    return std.fmt.parseInt(i64, v.number_string, 10);
}

/// A case's script as a Source (policy/cases/golden/README.md, "A script entry"): `ECU JOB`'s
/// `description` and `arguments`, and `G _JOBCOMMENTS` / `G _ARGUMENTS`' `error` for that read
/// of every job of the group. Their timing is the service's (task 7), not the screen's. Counts
/// the reads it answers.
const Scripted = struct {
    script: std.json.ObjectMap,
    ecus: []const Value = &.{},
    description_reads: usize = 0,
    argument_reads: usize = 0,

    fn source(self: *Scripted) Source {
        return .{ .ctx = self, .existsFn = exists, .descriptionFn = description, .argumentsFn = arguments };
    }

    fn exists(ctx: *anyopaque, ecu: []const u8) bool {
        const self: *Scripted = @ptrCast(@alignCast(ctx));
        for (self.ecus) |e| {
            const name = if (e == .string) e.string else continue;
            const base = if (std.ascii.endsWithIgnoreCase(name, ".grp")) name[0 .. name.len - 4] else name;
            if (std.ascii.eqlIgnoreCase(base, ecu)) return true;
        }
        return false;
    }

    /// The read's own error, from `FILE INFOJOB`.
    fn readError(self: *Scripted, arena: Allocator, file: []const u8, info_job: []const u8) !?describe.Failure {
        const read = self.script.get(try std.fmt.allocPrint(arena, "{s} {s}", .{ file, info_job })) orelse return null;
        const e = read.object.get("error") orelse return null;
        if (e == .null) return null;
        const code = std.math.cast(u32, integer(e.object.get("code") orelse return error.OutOfMemory) catch return error.OutOfMemory) orelse return error.OutOfMemory;
        const text = string(e.object.get("text") orelse return error.OutOfMemory) catch return error.OutOfMemory;
        return try error_map.failure(arena, .{ .code = code, .text = text });
    }

    fn entry(self: *Scripted, arena: Allocator, file: []const u8, job: []const u8, key: []const u8) !?Value {
        const e = self.script.get(try std.fmt.allocPrint(arena, "{s} {s}", .{ file, job })) orelse return null;
        const v = e.object.get(key) orelse return null;
        return if (v == .null) null else v;
    }

    // A script that is not as the README says is a fixture error; it is reported as an
    // allocation failure, which fails the test.
    fn description(ctx: *anyopaque, arena: Allocator, file: []const u8, job: []const u8) Allocator.Error!Text {
        const self: *Scripted = @ptrCast(@alignCast(ctx));
        self.description_reads += 1;
        if (self.readError(arena, file, "_JOBCOMMENTS") catch return error.OutOfMemory) |f| return .{ .failed = f };
        const lines = (self.entry(arena, file, job, "description") catch return error.OutOfMemory) orelse return .absent;
        const items = list(lines) catch return error.OutOfMemory;
        const out = try arena.alloc([]const u8, items.len);
        for (items, out) |l, *o| o.* = string(l) catch return error.OutOfMemory;
        return .{ .lines = out };
    }

    fn arguments(ctx: *anyopaque, arena: Allocator, file: []const u8, job: []const u8) Allocator.Error!Arguments {
        const self: *Scripted = @ptrCast(@alignCast(ctx));
        self.argument_reads += 1;
        if (self.readError(arena, file, "_ARGUMENTS") catch return error.OutOfMemory) |f| return .{ .failed = f };
        const rows = (self.entry(arena, file, job, "arguments") catch return error.OutOfMemory) orelse return .{ .rows = &.{} };
        const items = list(rows) catch return error.OutOfMemory;
        const out = try arena.alloc(Argument, items.len);
        for (items, out) |r, *o| {
            const name = r.object.get("name") orelse return error.OutOfMemory;
            const comment = r.object.get("comment") orelse Value.null;
            o.* = .{
                .name = if (name == .string) name.string else null,
                .comment = if (comment == .string) comment.string else null,
            };
        }
        return .{ .rows = out };
    }
};

/// The policy built in, its JSON text changed by `from` → `to` first.
fn policyWith(a: Allocator, from: []const u8, to: []const u8) !policy.Policy {
    const text = @embedFile("policy_json");
    const at = std.mem.indexOf(u8, text, from) orelse return error.NotInPolicy;
    const changed = try std.mem.concat(a, u8, &.{ text[0..at], to, text[at + from.len ..] });
    const p = try policy.parse(a, changed);
    try testing.expect(p.loaded());
    return p;
}

fn expectFailure(want: Value, got: describe.Failure) !void {
    try testing.expectEqualStrings(try string(try field(want, "code")), got.code);
    try testing.expectEqualStrings(try string(try field(want, "message")), got.message);
    try shaping.expectSameJson(try field(want, "details"), got.details);
}

fn expectRefused(code: []const u8, message: []const u8, v: Verdict) !describe.Failure {
    switch (v) {
        .pass => return error.TestExpectedRefusal,
        .refuse => |f| {
            try testing.expectEqualStrings(code, f.code);
            try testing.expectEqualStrings(message, f.message);
            return f;
        },
    }
}

/// P5-R44: a flagged job's refusal carries `details.screenDiffers` true.
fn expectFlagged(f: describe.Failure) !void {
    const v = try field(f.details, "screenDiffers");
    try testing.expect(v == .bool and v.bool);
}

fn detailString(f: describe.Failure, key: []const u8) !?[]const u8 {
    const v = try field(f.details, key);
    return if (v == .null) null else try string(v);
}

test "screenJob: every screen: case of service-cases.json, from its script" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const root = try shaping.readServiceCases(a);
    const p = try policy.embedded(a);
    var seen: usize = 0;
    var refusals: usize = 0;
    for (try list(try field(root, "cases"))) |c| {
        const name = try string(try field(c, "name"));
        if (!std.mem.startsWith(u8, name, "screen:")) continue;
        seen += 1;
        const given = try field(c, "given");
        const expect = try field(c, "expect");
        if (given.object.get("policy") != null) return error.UnexpectedPolicy;
        var reviewed: std.ArrayList([]const u8) = .empty;
        for (try list(try field(given, "reviewedJobs"))) |r| try reviewed.append(a, try string(r));
        const approvals = try screen.ApprovalList.init(a, reviewed.items);
        var scripted: Scripted = .{ .script = (try field(given, "script")).object, .ecus = try list(try field(given, "ecus")) };

        const method = try string(try field(given, "method"));
        const request = try field(given, "request");
        const items: []const Value = if (std.mem.eql(u8, method, "job")) &.{request} else try list(try field(request, "items"));
        const response = try field(expect, "response");
        const ok = (try field(response, "ok")).bool;
        const started = try list(try field(expect, "started"));

        for (items, 0..) |item, index| {
            const args: ?[]const u8 = if (item.object.get("args")) |x| try string(x) else null;
            const verdict = try p.evaluate(a, try string(try field(item, "ecu")), try string(try field(item, "job")), args, null);
            try testing.expect(verdict.allowed);
            const key = try std.fmt.allocPrint(a, "{s} {s}", .{ verdict.ecu.?, verdict.job.? });
            const was_started = for (started) |s| {
                if (std.mem.eql(u8, try string(s), key)) break true;
            } else false;
            if (!verdict.screen) {
                // An exact name: the screen is not asked.
                try testing.expect(was_started);
                continue;
            }
            const got = try screenJob(a, &p, &approvals, scripted.source(), verdict.ecu.?, verdict.ecu.?, verdict.job.?, args);
            switch (got) {
                .pass => {
                    // Passed: the reference started it.
                    testing.expect(was_started) catch |e| return report(name, e);
                },
                .refuse => |f| {
                    refusals += 1;
                    // Refused: never started, and the answer is the refusal (a frame refusal
                    // fails the whole batch; a needs_review refuses the job, or the item).
                    testing.expect(!was_started) catch |e| return report(name, e);
                    const want = if (!ok) try field(response, "error") else try field((try list(try field(try field(response, "result"), "items")))[index], "error");
                    expectFailure(want, f) catch |e| return report(name, e);
                    if (!ok) break;
                },
            }
        }
    }
    try testing.expectEqual(17, seen);
    // Every screen: case but the four that pass (passes, ignored words, empty args, an exact
    // name): twelve job_needs_review and one frame_refused.
    try testing.expectEqual(13, refusals);
}

fn report(name: []const u8, e: anyerror) anyerror {
    std.debug.print("case: {s}\n", .{name});
    return e;
}

/// A scripted source from JSON text (keys as policy/cases/golden/README.md's script).
fn scriptOf(a: Allocator, json: []const u8) !Scripted {
    const v = try std.json.parseFromSliceLeaky(Value, a, json, .{ .parse_numbers = false });
    return .{ .script = v.object };
}

test "the screen's own reads pass the policy first: _JOBCOMMENTS and _ARGUMENTS with the job as argument" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const none = try screen.ApprovalList.init(a, &.{});
    const pinned = try screen.ApprovalList.init(a, &.{try pin(a, "E1:STATUS_X", "Status lesen")});
    var s = try scriptOf(a,
        \\{"E1 STATUS_X": {"description": ["Status lesen"], "arguments": [{"name": "KANAL", "comment": "Kanal"}]},
        \\ "E2 STATUS_X": {"description": ["Status lesen"], "arguments": [{"name": "KANAL", "comment": "Kanal"}]}}
    );

    // _JOBCOMMENTS refused for E1: the job is refused with the info job's refusal, the file is
    // not read, and a pin does not change that (CheckPin keeps the read's failure).
    const p = try policyWith(a, "\"ecuJobs\": {", "\"ecuJobs\": {\"E1\": [\"_JOBCOMMENTS\"], \"E2\": [\"_ARGUMENTS\"],");
    for ([_]*const screen.ApprovalList{ &none, &pinned }) |approvals| {
        const f = try expectRefused("job_not_allowed", "The job policy refuses this job (rule deny.ecuJob).", try screenJob(a, &p, approvals, s.source(), "E1", "E1", "STATUS_X", null));
        try testing.expectEqualStrings("E1", (try detailString(f, "ecu")).?);
        try testing.expectEqualStrings("_JOBCOMMENTS", (try detailString(f, "job")).?);
        try testing.expectEqualStrings("deny.ecuJob", (try detailString(f, "rule")).?);
    }
    try testing.expectEqual(0, s.description_reads);

    // _ARGUMENTS refused for E2: a call with arguments is refused with it, one without passes.
    const f = try expectRefused("job_not_allowed", "The job policy refuses this job (rule deny.ecuJob).", try screenJob(a, &p, &none, s.source(), "E2", "E2", "STATUS_X", "1"));
    try testing.expectEqualStrings("_ARGUMENTS", (try detailString(f, "job")).?);
    try testing.expectEqual(0, s.argument_reads);
    try testing.expect(try screenJob(a, &p, &none, s.source(), "E2", "E2", "STATUS_X", null) == .pass);
    try testing.expect(try screenJob(a, &p, &none, s.source(), "E2", "E2", "STATUS_X", "") == .pass);

    // The job's name is the info job's argument: a policy whose arguments may be 3 characters
    // long refuses _JOBCOMMENTS STATUS_X by the argument's shape.
    const short = try policyWith(a, "\"maxArgLength\": 200", "\"maxArgLength\": 3");
    const shaped = try expectRefused("job_not_allowed", "The job policy refuses this job (rule shape.args).", try screenJob(a, &short, &none, s.source(), "E1", "E1", "STATUS_X", null));
    try testing.expectEqualStrings("_JOBCOMMENTS", (try detailString(shaped, "job")).?);

    // A policy that did not load refuses them as it refuses everything.
    const unloaded: policy.Policy = .{};
    _ = try expectRefused("job_not_allowed", "The job policy refuses this job (rule policy_unavailable).", try screenJob(a, &unloaded, &none, s.source(), "E1", "E1", "STATUS_X", null));
}

/// A pinned approval `KEY@hash` of `description`.
fn pin(a: Allocator, key: []const u8, description: []const u8) ![]const u8 {
    return std.fmt.allocPrint(a, "{s}@{s}", .{ key, &screen.descriptionHash(description) });
}

test "the description is the job's comment lines joined by a line feed; blank is none" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const p = try policy.embedded(a);
    const none = try screen.ApprovalList.init(a, &.{});
    var s = try scriptOf(a,
        \\{"E1 STATUS_A": {"description": ["Wert lesen", "", "dann schreiben"]},
        \\ "E1 STATUS_B": {"description": ["   ", "\t"]},
        \\ "E1 STATUS_C": {"description": []},
        \\ "E1 STATUS_D": {"description": ["Status lesen", "  "]}}
    );

    // Empty lines are dropped before the join; the text is shown as the screen read it.
    const a_refused = try expectRefused(job_needs_review, "The description of STATUS_A mentions: schreib. The user can approve it in the agent config.", try screenJob(a, &p, &none, s.source(), "E1", "E1", "STATUS_A", null));
    try testing.expectEqualStrings("Wert lesen\ndann schreiben", (try detailString(a_refused, "description")).?);

    // Blank lines, no lines, a job with no entry: no description.
    const no_description = "{s} has no description, so it cannot be shown to be a read. The user can approve it in the agent config.";
    for ([_][]const u8{ "STATUS_B", "STATUS_C", "STATUS_NONE" }) |job| {
        const f = try expectRefused(job_needs_review, try std.fmt.allocPrint(a, no_description, .{job}), try screenJob(a, &p, &none, s.source(), "E1", "E1", job, null));
        try testing.expectEqual(null, try detailString(f, "description"));
        try testing.expectEqual(0, (try field(f.details, "matched")).array.items.len);
    }

    // A blank line that is not empty is kept: the text is "Status lesen\n  ", and its pin is
    // the hash of the text trimmed.
    try testing.expect(try screenJob(a, &p, &none, s.source(), "E1", "E1", "STATUS_D", null) == .pass);
    const pinned = try screen.ApprovalList.init(a, &.{try pin(a, "E1:STATUS_D", "Status lesen")});
    try testing.expect(try screenJob(a, &p, &pinned, s.source(), "E1", "E1", "STATUS_D", null) == .pass);

    // Lines that are not UTF-8 count as none: refused, and not shown.
    var ctx: u8 = 0;
    const Bad = struct {
        fn description(_: *anyopaque, _: Allocator, _: []const u8, _: []const u8) Allocator.Error!Text {
            return .{ .lines = &.{ "Status lesen", "\xff" } };
        }
        fn arguments(_: *anyopaque, _: Allocator, _: []const u8, _: []const u8) Allocator.Error!Arguments {
            return .{ .rows = &.{.{ .name = "WERT", .comment = "\xc3" }} };
        }
        fn exists(_: *anyopaque, _: []const u8) bool {
            return true;
        }
    };
    const bad_source: Source = .{ .ctx = &ctx, .existsFn = Bad.exists, .descriptionFn = Bad.description, .argumentsFn = Bad.arguments };
    _ = try expectRefused(job_needs_review, "STATUS_X has no description, so it cannot be shown to be a read. The user can approve it in the agent config.", try screenJob(a, &p, &none, bad_source, "E1", "E1", "STATUS_X", null));
    // An argument text that is not UTF-8 counts as none: not described.
    const Good = struct {
        fn description(_: *anyopaque, _: Allocator, _: []const u8, _: []const u8) Allocator.Error!Text {
            return .{ .lines = &.{"Status lesen"} };
        }
    };
    const args_source: Source = .{ .ctx = &ctx, .existsFn = Bad.exists, .descriptionFn = Good.description, .argumentsFn = Bad.arguments };
    _ = try expectRefused(job_needs_review, "STATUS_X takes arguments but they are not described, so the call cannot be shown to be a read. The user can approve it in the agent config.", try screenJob(a, &p, &none, args_source, "E1", "E1", "STATUS_X", "1"));
}

test "the argument text is each row's name, then its comment, joined by a line feed, empty ones dropped" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const p = try policy.embedded(a);
    const none = try screen.ApprovalList.init(a, &.{});
    var s = try scriptOf(a,
        \\{"E1 STATUS_A": {"description": ["Status lesen"], "arguments": [{"name": "KANAL", "comment": null}, {"name": "", "comment": "Wert setzen"}, {"name": "MODUS", "comment": "  "}]},
        \\ "E1 STATUS_B": {"description": ["Status lesen"], "arguments": [{"name": "KANAL", "comment": "Kanalnummer"}]},
        \\ "E1 STATUS_C": {"description": ["Status lesen"], "arguments": [{"name": "", "comment": " "}]},
        \\ "E1 STATUS_D": {"description": ["Status lesen"], "arguments": []}}
    );
    const f = try expectRefused(job_needs_review, "The argument description of STATUS_A mentions: setz. The user can approve it in the agent config.", try screenJob(a, &p, &none, s.source(), "E1", "E1", "STATUS_A", "1"));
    try testing.expectEqualStrings("KANAL\nWert setzen\nMODUS", (try detailString(f, "description")).?);

    try testing.expect(try screenJob(a, &p, &none, s.source(), "E1", "E1", "STATUS_B", "1") == .pass);

    const not_described = "{s} takes arguments but they are not described, so the call cannot be shown to be a read. The user can approve it in the agent config.";
    for ([_][]const u8{ "STATUS_C", "STATUS_D" }) |job| {
        const g = try expectRefused(job_needs_review, try std.fmt.allocPrint(a, not_described, .{job}), try screenJob(a, &p, &none, s.source(), "E1", "E1", job, "1"));
        try testing.expectEqual(null, try detailString(g, "description"));
    }

    // A failed read keeps its own failure unless it is an EDIABAS error, which is no rows.
    var g1 = try scriptOf(a,
        \\{"G1 _ARGUMENTS": {"error": {"code": 9001, "text": "no device"}},
        \\ "G1 STATUS_B": {"description": ["Status lesen"], "arguments": [{"name": "KANAL", "comment": "Kanal"}]},
        \\ "G2 _ARGUMENTS": {"error": {"code": 100, "text": "SYS-0000"}},
        \\ "G2 STATUS_B": {"description": ["Status lesen"], "arguments": [{"name": "KANAL", "comment": "Kanal"}]}}
    );
    _ = try expectRefused("cable_not_found", "No K+DCAN cable was found. Plug it in (on a Mac, detach it from the VM first). (EDIABAS error 9001: no device)", try screenJob(a, &p, &none, g1.source(), "G1", "G1", "STATUS_B", "1"));
    _ = try expectRefused(job_needs_review, try std.fmt.allocPrint(a, not_described, .{"STATUS_B"}), try screenJob(a, &p, &none, g1.source(), "G2", "G2", "STATUS_B", "1"));
}

test "a pin is checked against the description read now; a matching pin still goes through the argument screen" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const p = try policy.embedded(a);
    // "Startet B" holds the term "start": only a pin lets it run.
    const pinned = try screen.ApprovalList.init(a, &.{try pin(a, "E1:STATUS_X", "Startet B")});
    var s = try scriptOf(a,
        \\{"E1 STATUS_X": {"description": ["Startet B"], "arguments": [{"name": "WERT", "comment": "Wert setzen"}]}}
    );
    try testing.expect(try screenJob(a, &p, &pinned, s.source(), "E1", "E1", "STATUS_X", null) == .pass);
    const f = try expectRefused(job_needs_review, "The argument description of STATUS_X mentions: setz. The user can approve it in the agent config.", try screenJob(a, &p, &pinned, s.source(), "E1", "E1", "STATUS_X", "1"));
    try testing.expectEqualStrings("WERT\nWert setzen", (try detailString(f, "description")).?);

    // The description changed since the pin: the answer names the new hash.
    var changed = try scriptOf(a,
        \\{"E1 STATUS_X": {"description": ["Startet B neu"]}}
    );
    const g = try expectRefused(
        job_needs_review,
        try std.fmt.allocPrint(a, "The description of STATUS_X has changed since it was approved (now {s}). The user can approve it again in the agent config.", .{&screen.descriptionHash("Startet B neu")}),
        try screenJob(a, &p, &pinned, changed.source(), "E1", "E1", "STATUS_X", null),
    );
    try testing.expectEqualStrings("Startet B neu", (try detailString(g, "description")).?);
    try testing.expectEqual(0, (try field(g.details, "matched")).array.items.len);

    // No description now; a failed read keeps its own failure.
    var gone = try scriptOf(a,
        \\{"E1 STATUS_X": {"description": null}, "E1 _JOBCOMMENTS": {"error": {"code": 9005, "text": "IFH-0003 (libkline: gate_refused)"}}}
    );
    _ = gone.script.swapRemove("E1 _JOBCOMMENTS");
    _ = try expectRefused(job_needs_review, "STATUS_X has no description now, so its approval cannot be checked. The user can approve it again in the agent config.", try screenJob(a, &p, &pinned, gone.source(), "E1", "E1", "STATUS_X", null));
    var refused = try scriptOf(a,
        \\{"E1 STATUS_X": {"description": ["Startet B"]}, "E1 _JOBCOMMENTS": {"error": {"code": 9005, "text": "IFH-0003 (libkline: gate_refused)"}}}
    );
    _ = try expectRefused("frame_refused", "The cable layer refused a telegram that could write to the car or reconfigure the cable; nothing more was sent in this request. (EDIABAS error 9005: IFH-0003 (libkline: gate_refused))", try screenJob(a, &p, &pinned, refused.source(), "E1", "E1", "STATUS_X", null));

    // A pin for another job, or another ECU, is no pin.
    const other = try screen.ApprovalList.init(a, &.{try pin(a, "E2:STATUS_X", "Startet B")});
    _ = try expectRefused(job_needs_review, "The description of STATUS_X mentions: start. The user can approve it in the agent config.", try screenJob(a, &p, &other, s.source(), "E1", "E1", "STATUS_X", null));
}

/// A temp Ecu folder holding SGBDs built here.
const Folder = struct {
    tmp: testing.TmpDir,
    path: []const u8,

    fn init(a: Allocator) !Folder {
        var tmp = testing.tmpDir(.{ .iterate = true });
        errdefer tmp.cleanup();
        return .{ .tmp = tmp, .path = try tmp.dir.realPathFileAlloc(testing.io, ".", a) };
    }

    fn file(self: *Folder, name: []const u8, data: []const u8) !void {
        try self.tmp.dir.writeFile(testing.io, .{ .sub_path = name, .data = data });
    }
};

/// For every job of `ecu`'s file: the description Files reads is the comment describe shows
/// and the text whose hash describe gives for a pin; the argument rows are describe's
/// arguments. How many jobs are described, and how many have argument rows.
fn expectSameAsDescribe(a: Allocator, p: *const policy.Policy, svc: *const describe.Service, src: Source, ecu: []const u8) !struct { described: usize, with_arguments: usize } {
    var audit: describe.Audit = .{};
    const listed = switch (try svc.describeFile(a, ecu, null, null, null, false, true, &audit)) {
        .ok => |v| v,
        .failure => |f| {
            std.debug.print("{s}: {s}\n", .{ f.code, f.message });
            return error.TestUnexpectedFailure;
        },
    };
    var described: usize = 0;
    var with_arguments: usize = 0;
    for ((try field(listed, "jobs")).array.items) |j| {
        const job = try string(try field(j, "name"));
        const comment = try field(j, "comment");
        const text = try readDescription(a, p, src, ecu, ecu, job, null);
        if (comment == .null) {
            try testing.expectEqual(null, text.ok);
        } else {
            try testing.expectEqualStrings(comment.string, text.ok.?);
            described += 1;
            const one = (try svc.describeFile(a, ecu, job, null, null, false, false, &audit)).ok;
            try testing.expectEqualStrings(try string(try field(one, "descriptionHash")), &screen.descriptionHash(text.ok.?));
        }
        const rows = (try src.arguments(a, ecu, job)).rows;
        const want = (try field(j, "arguments")).array.items;
        try testing.expectEqual(want.len, rows.len);
        for (want, rows) |w, r| {
            try testing.expectEqualStrings(try string(try field(w, "name")), r.name.?);
            const wc = try field(w, "comment");
            if (wc == .null) try testing.expectEqual(null, r.comment) else try testing.expectEqualStrings(wc.string, r.comment.?);
        }
        if (rows.len > 0) with_arguments += 1;
    }
    return .{ .described = described, .with_arguments = with_arguments };
}

test "Files: a job's comment and argument rows are what describe gives for it" {
    const io = testing.io;
    var dir = try test_ecu.openTestEcu(io);
    dir.close(io);
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const p = try policy.embedded(a);
    const none = try screen.ApprovalList.init(a, &.{});

    // cmd_test2.prg, the one upstream test file with an info section: 34 jobs, descriptions
    // and no argument rows.
    const ecu_path = @import("build_options").test_ecu_dir;
    const svc: describe.Service = .{ .io = io, .policy = &p, .approvals = &none, .ecu_path = ecu_path, .variants_path = "" };
    var files: Files = .init(a, io, ecu_path);
    try testing.expect(files.source().exists("CMD_TEST2"));
    try testing.expect(files.source().exists("cmd_ident"));
    try testing.expect(!files.source().exists("CMD_NONE"));
    const upstream = try expectSameAsDescribe(a, &p, &svc, files.source(), "CMD_TEST2");
    try testing.expect(upstream.described > 0);
    try testing.expectEqual(0, upstream.with_arguments);

    // Argument rows, a comment of several lines, an argument with none, a lower-case block.
    var folder = try Folder.init(a);
    defer folder.tmp.cleanup();
    var b: SgbdBuilder = .init(a);
    try folder.file("ARGS.prg", b.info("ECU:ARGS\n")
        .job("STATUS_A", "JOBCOMMENT:Erste Zeile\nJOBCOMMENT:\nJOBCOMMENT:Zweite Zeile\nARG:KANAL\nARGTYPE:int\nARGCOMMENT:Kanal\nARGCOMMENT:Nummer\nARG:MODUS\nRESULT:WERT\nRESULTCOMMENT:x\n", null)
        .job("STATUS_B", "", null)
        .bareJob("STATUS_C")
        .info("JOBNAME:status_c\nJOBCOMMENT:klein\nARG:X\nARGCOMMENT:  \n")
        .build());
    const built_svc: describe.Service = .{ .io = io, .policy = &p, .approvals = &none, .ecu_path = folder.path, .variants_path = "" };
    var built: Files = .init(a, io, folder.path);
    const own = try expectSameAsDescribe(a, &p, &built_svc, built.source(), "ARGS");
    try testing.expectEqual(2, own.described);
    try testing.expectEqual(2, own.with_arguments);
}

test "Files: a file that cannot be read, and a job the file does not hold, answer what the cases say" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var folder = try Folder.init(a);
    defer folder.tmp.cleanup();
    var b: SgbdBuilder = .init(a);
    try folder.file("E1.prg", b.info("ECU:E1\n").job("STATUS_X", "JOBCOMMENT:Status lesen\nARG:WERT\nARGCOMMENT:Kanal\n", null).build());
    try folder.file("BAD.prg", "not an SGBD");
    try folder.file("G1.grp", "a group");
    const p = try policy.embedded(a);
    const none = try screen.ApprovalList.init(a, &.{});
    var files: Files = .init(a, testing.io, folder.path);
    const src = files.source();

    try testing.expect(try screenJob(a, &p, &none, src, "E1", "E1", "STATUS_X", "1") == .pass);
    try testing.expect(src.exists("e1") and src.exists("G1") and src.exists("BAD") and !src.exists("E2") and !src.exists("../E1"));

    // 'screen: a job the file does not hold': no description.
    const absent = try expectRefused(job_needs_review, "STATUS_FEHLT has no description, so it cannot be shown to be a read. The user can approve it in the agent config.", try screenJob(a, &p, &none, src, "E1", "E1", "STATUS_FEHLT", null));
    try testing.expectEqual(null, try detailString(absent, "description"));
    // P5-R44: only a flagged job's refusal carries details.screenDiffers; this one is approvable.
    try testing.expectError(error.MissingField, field(absent.details, "screenDiffers"));

    // A file that does not parse keeps sgbd_unreadable: the screen refuses with it.
    const bad = try expectRefused("sgbd_unreadable", "BAD's SGBD file could not be read as one (not an EDIABAS object file). Nothing was sent.", try screenJob(a, &p, &none, src, "BAD", "BAD", "STATUS_X", null));
    try testing.expectEqualStrings("BAD", (try detailString(bad, "ecu")).?);
    // A group is never read as an SGBD: the screen reads one only as a group's cached variant,
    // which the reference opens as <variant>.prg (SYS-0000 with none), even when the variant is
    // the group's own name. A file that is gone is ecu_not_found.
    _ = try expectRefused(ediabas_error, "EDIABAS reported error 90: SYS-0000: INTERNAL ERROR", try screenJob(a, &p, &none, src, "G1", "G1", "STATUS_X", null));
    _ = try expectRefused("ecu_not_found", "There is no E2.prg or E2.grp in the Ecu folder.", try screenJob(a, &p, &none, src, "E2", "E2", "STATUS_X", null));
    // The same for the argument read alone (a description that passes, then the file changes).
    try testing.expectEqualStrings("sgbd_unreadable", (try src.arguments(a, "BAD", "STATUS_X")).failed.code);

    // A folder that cannot be listed: the read fails closed.
    var gone: Files = .init(a, testing.io, try std.fmt.allocPrint(a, "{s}/missing", .{folder.path}));
    _ = try expectRefused("sgbd_unreadable", "E1's SGBD file could not be read as one (the file could not be read). Nothing was sent.", try screenJob(a, &p, &none, gone.source(), "E1", "E1", "STATUS_X", null));
    try testing.expect(!gone.source().exists("E1"));
}

test "Files: a .prg whose header says group is sgbd_unreadable, never screened as an SGBD" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var folder = try Folder.init(a);
    defer folder.tmp.cleanup();
    var b: SgbdBuilder = .init(a);
    try folder.file("X.prg", b.info("ECU:X\n").job("STATUS_X", "JOBCOMMENT:Status lesen\n", null).fileType(0).build());
    const p = try policy.embedded(a);
    const none = try screen.ApprovalList.init(a, &.{});
    var files: Files = .init(a, testing.io, folder.path);
    const f = try expectRefused("sgbd_unreadable", "X's SGBD file could not be read as one (its header says it is a group file, but it is named .prg; rename it to .grp). Nothing was sent.", try screenJob(a, &p, &none, files.source(), "X", "X", "STATUS_X", null));
    try testing.expectEqualStrings("its header says it is a group file, but it is named .prg; rename it to .grp", (try detailString(f, "reason")).?);
}

test "Files: a group's job screened against variant V, whose V.prg header says group, is sgbd_unreadable, never screened as an SGBD" {
    // The same refusal as above, read through a group: the screen is given the group G1 and the
    // variant V (the one the service remembered), and reads V as V.prg, which holds a group's
    // bytes (type 0). Its job is not screened, pinned or not (the review of PR #92, test polish).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var folder = try Folder.init(a);
    defer folder.tmp.cleanup();
    var b: SgbdBuilder = .init(a);
    try folder.file("G1.grp", "a group");
    try folder.file("V.prg", b.info("ECU:V\n").job("STATUS_X", "JOBCOMMENT:Status lesen\n", null).fileType(0).build());
    const p = try policy.embedded(a);
    const none = try screen.ApprovalList.init(a, &.{});
    const pinned = try screen.ApprovalList.init(a, &.{try pin(a, "G1:STATUS_X", "Status lesen")});
    var files: Files = .init(a, testing.io, folder.path);
    for ([_]*const screen.ApprovalList{ &none, &pinned }) |approvals| {
        const f = try expectRefused("sgbd_unreadable", "V's SGBD file could not be read as one (its header says it is a group file, but it is named .prg; rename it to .grp). Nothing was sent.", try screenJob(a, &p, approvals, files.source(), "V", "G1", "STATUS_X", null));
        try testing.expectEqualStrings("its header says it is a group file, but it is named .prg; rename it to .grp", (try detailString(f, "reason")).?);
    }
}

test "Files: a group's variant that is not in the folder, or only as a .grp, fails the screen as the reference's _JOBCOMMENTS does, EDIABAS error 90" {
    // The reference reads the description by running _JOBCOMMENTS on the group (AgentJob), an
    // offline job: NativeEdiabasApi.Run opens the cached variant as upstream opens a group's
    // variant, as <variant>.prg (EdiabasNet.cs:5378), and with no such file answers SYS-0000
    // itself. So the screen refuses with that EDIABAS error, pinned or not, never ecu_not_found
    // (the group is there), whether the variant has no file or only a .grp.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var folder = try Folder.init(a);
    defer folder.tmp.cleanup();
    var b: SgbdBuilder = .init(a);
    try folder.file("G1.grp", "a group");
    try folder.file("GV.grp", "a group named as the variant");
    try folder.file("A-V.prg", b.info("ECU:A-V\n").job("STATUS_X", "JOBCOMMENT:Status lesen\n", null).build());
    const p = try policy.embedded(a);
    const none = try screen.ApprovalList.init(a, &.{});
    const pinned = try screen.ApprovalList.init(a, &.{try pin(a, "G1:STATUS_X", "Status lesen")});
    var files: Files = .init(a, testing.io, folder.path);
    const src = files.source();
    for ([_]*const screen.ApprovalList{ &none, &pinned }) |approvals| {
        const f = try expectRefused(ediabas_error, "EDIABAS reported error 90: SYS-0000: INTERNAL ERROR", try screenJob(a, &p, approvals, src, "gone_v", "G1", "STATUS_X", null));
        try testing.expectEqual(2, f.details.object.count());
        try testing.expectEqual(@as(i64, 90), (try field(f.details, "errorCode")).integer);
        try testing.expectEqualStrings("SYS-0000: INTERNAL ERROR", try string(try field(f.details, "errorText")));
        // A variant that exists only as a .grp is no SGBD either: upstream opens <variant>.prg
        // and never resolves the name as a group again (EdiabasNet.cs:5378).
        _ = try expectRefused(ediabas_error, "EDIABAS reported error 90: SYS-0000: INTERNAL ERROR", try screenJob(a, &p, approvals, src, "gv", "G1", "STATUS_X", null));
        _ = try expectRefused(ediabas_error, "EDIABAS reported error 90: SYS-0000: INTERNAL ERROR", try screenJob(a, &p, approvals, src, "gv", "G1", "STATUS_X", "1"));
        // A variant with a hyphen in its name is read (README D30, D32), its job screened.
        try testing.expect(try screenJob(a, &p, approvals, src, "a-v", "G1", "STATUS_X", null) == .pass);
    }
}

test "Files: a job with very many argument rows and a long comment is screened with bounded work, its file parsed once" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var folder = try Folder.init(a);
    defer folder.tmp.cleanup();

    // 200,000 argument rows and 4,096 comment lines of 1,024 bytes (a line past 1,097 bytes
    // would be flagged, P5-R14): about 8 MiB of info text, a quarter of sgbd.max_file_bytes,
    // the bound on any text read here.
    var info: std.ArrayList(u8) = .empty;
    for (0..4096) |_| {
        try info.appendSlice(a, "JOBCOMMENT:");
        try info.appendNTimes(a, 'a', 1024 - "JOBCOMMENT:".len);
        try info.append(a, '\n');
    }
    try info.appendSlice(a, "JOBCOMMENT:lesen\n");
    for (0..200_000) |i| try info.print(a, "ARG:A{d}\nARGCOMMENT:Kanal {d}\n", .{ i, i });
    try info.appendSlice(a, "ARG:LETZTER\nARGCOMMENT:Wert setzen\n");
    var b: SgbdBuilder = .init(a);
    const data = b.info("ECU:BIG\n").job("STATUS_X", info.items, null).build();
    try folder.file("BIG.prg", data);

    const p = try policy.embedded(a);
    const none = try screen.ApprovalList.init(a, &.{});
    // The work is bounded by what it allocates: a step that copied the text so far for each
    // line or row (quadratic) would allocate terabytes here; reading, parsing and screening
    // the file allocate a fixed multiple of it. The request's arena is the counted one.
    var counting = std.testing.FailingAllocator.init(a, .{});
    const ca = counting.allocator();
    var files: Files = .init(ca, testing.io, folder.path);
    try testing.expect(try screenJob(ca, &p, &none, files.source(), "BIG", "BIG", "STATUS_X", null) == .pass);
    const f = try expectRefused(job_needs_review, "The argument description of STATUS_X mentions: setz. The user can approve it in the agent config.", try screenJob(ca, &p, &none, files.source(), "BIG", "BIG", "STATUS_X", "1"));
    try testing.expect(std.mem.endsWith(u8, (try detailString(f, "description")).?, "\nLETZTER\nWert setzen"));
    try testing.expect(counting.allocated_bytes < 64 * data.len);
    // Two screens, three reads (a description, a description, the argument rows): one parse.
    try testing.expectEqual(1, files.parses);
}

test "Files: a job sgbd.zig flags has no description and no argument rows for the screen (P5-R14)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var folder = try Folder.init(a);
    defer folder.tmp.cleanup();
    var b: SgbdBuilder = .init(a);
    // STATUS_GROSS: EdiabasLib reads the upper-case block ("Wert schreiben"), sgbd.zig the
    // first. STATUS_NACH: EdiabasLib adds the ARGCOMMENT after RESULT to KANAL's row.
    try folder.file("SHAPES.prg", b.info("ECU:SHAPES\n")
        .job("STATUS_OK", "JOBCOMMENT:Status lesen\nARG:KANAL\nARGCOMMENT:Kanal\n", null)
        .job("STATUS_NACH", "JOBCOMMENT:Status lesen\nARG:KANAL\nARGCOMMENT:Kanal\nRESULT:WERT\nARGCOMMENT:Wert setzen\n", null)
        .codeJob("STATUS_GROSS", null)
        .info("JOBNAME:status_gross\nJOBCOMMENT:Status lesen\nARG:KANAL\nJOBNAME:STATUS_GROSS\nJOBCOMMENT:Wert schreiben\n")
        .build());
    const p = try policy.embedded(a);
    const none = try screen.ApprovalList.init(a, &.{});
    var files: Files = .init(a, testing.io, folder.path);
    const src = files.source();

    // sgbd.zig's own answers are unchanged: describe still shows them.
    try testing.expectEqualStrings("Status lesen", (try src.description(a, "SHAPES", "STATUS_OK")).lines[0]);
    try testing.expectEqual(1, (try src.arguments(a, "SHAPES", "STATUS_OK")).rows.len);
    for ([_][]const u8{ "STATUS_GROSS", "status_gross", "STATUS_NACH" }) |job| {
        try testing.expect(try src.description(a, "SHAPES", job) == .differs);
        try testing.expectEqual(0, (try src.arguments(a, "SHAPES", job)).rows.len);
    }
    try testing.expect(try screenJob(a, &p, &none, src, "SHAPES", "SHAPES", "STATUS_OK", "1") == .pass);
    // Ruling P5-R41: refused whatever is pinned, with a message that offers no approval.
    const gross = try expectRefused(job_needs_review, "STATUS_GROSS's description is written in a form this engine and EdiabasLib read differently, so it cannot be shown to be a read, and no approval in the agent config can change that.", try screenJob(a, &p, &none, src, "SHAPES", "SHAPES", "STATUS_GROSS", null));
    try testing.expect((try field(gross.details, "description")) == .null);
    try testing.expectEqual(0, (try field(gross.details, "matched")).array.items.len);
    // P5-R44: the details say the job is flagged, so a client can word it without an approval.
    try expectFlagged(gross);
    try testing.expectEqual(5, gross.details.object.count());
    const nach = try expectRefused(job_needs_review, "STATUS_NACH's description is written in a form this engine and EdiabasLib read differently, so it cannot be shown to be a read, and no approval in the agent config can change that.", try screenJob(a, &p, &none, src, "SHAPES", "SHAPES", "STATUS_NACH", "1"));
    try expectFlagged(nach);
    // A pin of the description describe shows (sgbd.zig's reading) does not let it run either,
    // and the answer is the same.
    const pin_gross = try std.fmt.allocPrint(a, "SHAPES:STATUS_GROSS@{s}", .{&screen.descriptionHash("Status lesen")});
    const pinned = try screen.ApprovalList.init(a, &.{pin_gross});
    const gross_pinned = try expectRefused(job_needs_review, "STATUS_GROSS's description is written in a form this engine and EdiabasLib read differently, so it cannot be shown to be a read, and no approval in the agent config can change that.", try screenJob(a, &p, &pinned, src, "SHAPES", "SHAPES", "STATUS_GROSS", null));
    try expectFlagged(gross_pinned);
}

test "Files: a job whose screen reading was not worked out is answered as one sgbd.zig flags" {
    // Files parses every file as `.screened`. Were a file ever to reach it parsed as describe
    // parses one (`.described`, screen_differs null), no job of it may pass as "read alike".
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b: SgbdBuilder = .init(a);
    const data = b.info("ECU:SHAPES\n").job("STATUS_OK", "JOBCOMMENT:Status lesen\nARG:KANAL\nARGCOMMENT:Kanal\n", null).build();
    var diag: sgbd.Diagnostic = .{};
    var files: Files = .init(a, testing.io, "/nonexistent");
    try files.cache.put(a, "SHAPES", .{ .ok = try sgbd.parseAs(a, data, &diag, .described) });
    const src = files.source();
    try testing.expect(try src.description(a, "SHAPES", "STATUS_OK") == .differs);
    try testing.expectEqual(0, (try src.arguments(a, "SHAPES", "STATUS_OK")).rows.len);
    try testing.expectEqual(0, files.parses);
    // The same bytes parsed as Files parses them: the description and the row are read.
    try files.cache.put(a, "SHAPES", .{ .ok = try sgbd.parseAs(a, data, &diag, .screened) });
    try testing.expectEqualStrings("Status lesen", (try src.description(a, "SHAPES", "STATUS_OK")).lines[0]);
    try testing.expectEqual(1, (try src.arguments(a, "SHAPES", "STATUS_OK")).rows.len);
}

test "Files: whitespace-only args are screened, as IsNullOrEmpty lets them through to ScreenArguments" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var folder = try Folder.init(a);
    defer folder.tmp.cleanup();
    var b: SgbdBuilder = .init(a);
    try folder.file("E1.prg", b.info("ECU:E1\n")
        .job("STATUS_X", "JOBCOMMENT:Status lesen\nARG:WERT\nARGCOMMENT:Kanal\n", null)
        .job("STATUS_OHNE", "JOBCOMMENT:Status lesen\n", null)
        .build());
    const p = try policy.embedded(a);
    const none = try screen.ApprovalList.init(a, &.{});
    var files: Files = .init(a, testing.io, folder.path);
    const src = files.source();
    for ([_][]const u8{ " ", "\t", "  \n " }) |args| {
        _ = try expectRefused(job_needs_review, "STATUS_OHNE takes arguments but they are not described, so the call cannot be shown to be a read. The user can approve it in the agent config.", try screenJob(a, &p, &none, src, "E1", "E1", "STATUS_OHNE", args));
        try testing.expect(try screenJob(a, &p, &none, src, "E1", "E1", "STATUS_X", args) == .pass);
    }
    // Empty and none are not screened.
    try testing.expect(try screenJob(a, &p, &none, src, "E1", "E1", "STATUS_OHNE", "") == .pass);
    try testing.expect(try screenJob(a, &p, &none, src, "E1", "E1", "STATUS_OHNE", null) == .pass);
}

test "Files: each request has its own Files, so a file replaced between two requests is read anew (P5-R15)" {
    var setup = std.heap.ArenaAllocator.init(testing.allocator);
    defer setup.deinit();
    const sa = setup.allocator();
    var folder = try Folder.init(sa);
    defer folder.tmp.cleanup();
    const p = try policy.embedded(sa);
    const none = try screen.ApprovalList.init(sa, &.{});
    var b1: SgbdBuilder = .init(sa);
    try folder.file("E1.prg", b1.info("ECU:E1\n").job("STATUS_X", "JOBCOMMENT:Status lesen\n", null).build());

    // One arena for both requests, reset between them, under the testing allocator: a read
    // of the first request's memory in the second would be a read of freed memory.
    var request = std.heap.ArenaAllocator.init(testing.allocator);
    defer request.deinit();
    {
        const ra = request.allocator();
        var files: Files = .init(ra, testing.io, folder.path);
        try testing.expect(try screenJob(ra, &p, &none, files.source(), "E1", "E1", "STATUS_X", null) == .pass);
        try testing.expect(try screenJob(ra, &p, &none, files.source(), "E1", "E1", "STATUS_X", "") == .pass);
        try testing.expectEqual(1, files.parses);
    }
    _ = request.reset(.free_all);

    // The owner replaces the SGBD between the requests.
    var b2: SgbdBuilder = .init(sa);
    try folder.file("E1.prg", b2.info("ECU:E1\n").job("STATUS_X", "JOBCOMMENT:Wert schreiben\n", null).build());
    {
        const ra = request.allocator();
        var files: Files = .init(ra, testing.io, folder.path);
        _ = try expectRefused(job_needs_review, "The description of STATUS_X mentions: schreib. The user can approve it in the agent config.", try screenJob(ra, &p, &none, files.source(), "E1", "E1", "STATUS_X", null));
        try testing.expectEqual(1, files.parses);
    }
}
