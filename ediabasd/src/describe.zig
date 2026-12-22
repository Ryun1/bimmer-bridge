//! The describe service: `ecus`, `describe` and `describeFile`, answered from the Ecu folder's
//! files alone. Nothing here runs a job, sends a telegram or opens the cable.
//!
//! - `ecus` is EdiabasService.ListEcus.
//! - `describeFile` is EdiabasService.DescribeListFromFile, DescribeJobFromFile and
//!   ReadTableFromFile, step for step (reference/engine/Core/EdiabasService.cs).
//! - `describe` gives the shapes of DescribeListResponse and DescribeJobResponse, built from the
//!   SGBD file rather than from EdiabasLib (D3). A group file (.grp) is described through the
//!   variant the .NET engine cached for it; with none, the car is needed (`needs_car`).
//!
//! Results are JSON values with the reference's camelCase field names in its order; a null
//! field is written as `null`, never left out (ApiJson.Options). Everything is allocated in the
//! arena given.

const std = @import("std");
const policy = @import("policy.zig");
const screen = @import("screen.zig");
const sgbd = @import("sgbd.zig");
const ecu_folder = @import("ecu_folder.zig");
const variants = @import("variants.zig");
const win1252 = @import("win1252.zig");
const error_map = @import("service/error_map.zig");
const Allocator = std.mem.Allocator;
const Value = std.json.Value;

/// An error answer: the code (docs/api.md "Errors"), the message, and the details object with
/// the reference's field names.
pub const Failure = struct { code: []const u8, message: []const u8, details: std.json.Value };

pub fn Outcome(comptime T: type) type {
    return union(enum) { ok: T, failure: Failure };
}

/// What the audit line needs; the service fills it as the reference's RequestAudit is filled.
pub const Audit = struct { ecu: ?[]const u8 = null, job: ?[]const u8 = null, rule: ?[]const u8 = null };

/// Most table rows one answer carries (EdiabasService.MaxTableRows).
pub const max_table_rows = 500;

/// `source` of a describeFile answer (EdiabasService.SourceFile).
pub const source_file = "file";

pub const Service = struct {
    io: std.Io,
    policy: *const policy.Policy,
    approvals: *const screen.ApprovalList,
    ecu_path: []const u8,
    variants_path: []const u8,

    // ---- ecus ----------------------------------------------------------------------------

    /// The .prg and .grp files of the Ecu folder whose name contains `filter`.
    pub fn ecus(self: *const Service, arena: Allocator, filter: ?[]const u8) !Outcome(Value) {
        const listing = try ecu_folder.list(self.io, arena, self.ecu_path, filter, ecu_folder.max_entries) orelse
            return .{ .failure = try fail(arena, "ediabas_unavailable", "The Ecu folder cannot be read.", &.{.{ "reason", str("Ecu folder cannot be read") }}) };
        var files = std.json.Array.init(arena);
        for (listing.files) |f| try files.append(try object(arena, &.{ .{ "name", str(f.name) }, .{ "type", str(f.type) } }));
        return .{ .ok = try object(arena, &.{
            .{ "ecuPath", str(listing.ecuPath) },
            .{ "count", int(listing.count) },
            .{ "truncated", .{ .bool = listing.truncated } },
            .{ "files", .{ .array = files } },
        }) };
    }

    // ---- describe ------------------------------------------------------------------------

    /// The job list (`job` null) or one job, as the .NET engine's describe gives them, read
    /// from the file. `comments` false leaves every description unread.
    pub fn describe(self: *const Service, arena: Allocator, ecu: ?[]const u8, job: ?[]const u8, filter: ?[]const u8, comments: bool, audit: *Audit) !Outcome(Value) {
        const name = job orelse return self.describeList(arena, ecu, filter, comments, audit);
        return self.describeJob(arena, ecu, name, audit);
    }

    /// DescribeList and DescribeListIn.
    fn describeList(self: *const Service, arena: Allocator, ecu: ?[]const u8, filter: ?[]const u8, comments: bool, audit: *Audit) !Outcome(Value) {
        const start = self.now();
        audit.ecu = ecu;
        const opened = switch (try self.readJobList(arena, ecu, audit)) {
            .ok => |o| o,
            .failure => |f| return .{ .failure = f },
        };

        var jobs = std.json.Array.init(arena);
        for (opened.file.jobs) |j| {
            if (!matchesFilter(j.name, filter)) continue;
            const verdict = try self.onVariant(arena, try self.policy.evaluate(arena, opened.ecu, j.name, null, null), opened.variant, j.name);
            const comment = if (comments) try joinedOrNull(arena, j.comment) else null;
            const fetch: screen.Fetch = if (comments) .read else .skipped;
            try jobs.append(try object(arena, &.{
                .{ "name", str(j.name) },
                .{ "comment", optStr(comment) },
                .{ "verdict", try self.verdictValue(arena, verdict, fetch, comment) },
            }));
        }
        return .{ .ok = try object(arena, &.{
            .{ "ecu", str(opened.ecu) },
            .{ "variant", str(opened.variant) },
            .{ "jobCount", int(jobs.items.len) },
            .{ "jobs", .{ .array = jobs } },
            .{ "durationMs", self.elapsedMs(start) },
            .{ "commentsCutOff", .null },
        }) };
    }

    /// DescribeJob and DescribeJobIn: describing a denied job is allowed, but its name must
    /// have the right shape.
    fn describeJob(self: *const Service, arena: Allocator, ecu: ?[]const u8, job: []const u8, audit: *Audit) !Outcome(Value) {
        const start = self.now();
        audit.ecu = ecu;
        audit.job = job;
        const verdict = try self.policy.evaluate(arena, ecu, job, null, null);
        const upper_ecu = verdict.ecu orelse return refuseShape(arena, ecu, job, verdict.rule, audit);
        const upper_job = verdict.job orelse return refuseShape(arena, ecu, job, verdict.rule, audit);
        audit.ecu = upper_ecu;
        audit.job = upper_job;

        const opened = switch (try self.readJobList(arena, upper_ecu, audit)) {
            .ok => |o| o,
            .failure => |f| return .{ .failure = f },
        };
        const found = opened.file.job(upper_job) orelse return .{ .failure = try jobNotFound(arena, opened.ecu, upper_job) };
        const comment = try joinedOrNull(arena, found.comment);
        return .{ .ok = try object(arena, &.{
            .{ "ecu", str(opened.ecu) },
            .{ "variant", str(opened.variant) },
            .{ "job", str(upper_job) },
            .{ "comment", optStr(comment) },
            .{ "descriptionHash", try hashOf(arena, comment) },
            .{ "verdict", try self.verdictValue(arena, try self.onVariant(arena, verdict, opened.variant, upper_job), .read, comment) },
            .{ "arguments", try parameters(arena, found.arguments) },
            .{ "results", try parameters(arena, found.results) },
            .{ "durationMs", self.elapsedMs(start) },
        }) };
    }

    /// `verdict`, or the refusal the ECU rules give `job` on the `variant` a group stands for:
    /// the check a run makes once it knows the variant (README D70, D78). For a .prg it is the
    /// name `verdict` was made for, and changes nothing.
    fn onVariant(self: *const Service, arena: Allocator, verdict: policy.Verdict, variant: []const u8, job: []const u8) Allocator.Error!policy.Verdict {
        if (!verdict.allowed) return verdict;
        const rule = try self.policy.ecuRule(arena, variant, job) orelse return verdict;
        var refusal = verdict;
        refusal.allowed = false;
        refusal.rule = rule;
        refusal.screen = false;
        return refusal;
    }

    /// ReadJobList: the policy for `_JOBS`, then the file. A .prg is read as it is; a .grp
    /// through the variant cached for it, keyed by the .grp file's SHA-256.
    fn readJobList(self: *const Service, arena: Allocator, ecu: ?[]const u8, audit: *Audit) !Outcome(Opened) {
        const verdict = try self.policy.evaluate(arena, ecu, "_JOBS", null, null);
        if (!verdict.allowed) {
            audit.rule = verdict.rule;
            return .{ .failure = try refused(arena, verdict.ecu orelse ecu, "_JOBS", verdict.rule) };
        }
        // An allowed verdict names the ECU; fail closed if one does not.
        const upper = verdict.ecu orelse return .{ .failure = try refused(arena, ecu, "_JOBS", verdict.rule) };
        audit.ecu = upper;

        const bytes = switch (try self.read(arena, upper, upper, .not_found)) {
            .ok => |b| b orelse return .{ .failure = try ecuNotFound(arena, upper) },
            .failure => |f| return .{ .failure = f },
        };
        if (std.mem.eql(u8, bytes.type, "prg")) return parseFile(arena, upper, upper, bytes, .described);

        const hash = sha256Hex(bytes.data);
        const variant = try variants.lookup(self.io, arena, self.variants_path, upper, &hash) orelse
            return .{ .failure = try needsCar(arena, upper) };
        const upper_variant = try std.ascii.allocUpperString(arena, variant);
        const prg = switch (try self.read(arena, variant, upper_variant, .not_found)) {
            .ok => |b| b orelse return .{ .failure = try variantNotOpened(arena) },
            .failure => |f| return .{ .failure = f },
        };
        // The variant must be an SGBD: upstream opens <variant>.prg and never resolves a .grp
        // of that name as a group again.
        if (!std.mem.eql(u8, prg.type, "prg")) return .{ .failure = try variantNotOpened(arena) };
        return parseFile(arena, upper, upper_variant, prg, .described);
    }

    // ---- describeFile --------------------------------------------------------------------

    /// One job (`job` given), one table (`table` given), else the job list, read from the SGBD
    /// file itself. `code` adds each job's code bytes as base64; `detail` adds each listed job's
    /// arguments and results (the front refuses it with a job or a table; here it applies to the
    /// list only).
    pub fn describeFile(self: *const Service, arena: Allocator, ecu: ?[]const u8, job: ?[]const u8, table: ?[]const u8, filter: ?[]const u8, code: bool, detail: bool, audit: *Audit) !Outcome(Value) {
        if (job) |j| return self.describeJobFromFile(arena, ecu, j, code, audit);
        if (table) |t| return self.readTableFromFile(arena, ecu, t, filter, audit);
        return self.describeListFromFile(arena, ecu, filter, code, detail, audit);
    }

    /// DescribeListFromFile: verdicts as a run would give them, every description read. With
    /// `detail` each job also has `arguments` and `results` after `code`, as one job's answer
    /// gives them; without, neither key is there.
    fn describeListFromFile(self: *const Service, arena: Allocator, ecu: ?[]const u8, filter: ?[]const u8, code: bool, detail: bool, audit: *Audit) !Outcome(Value) {
        const start = self.now();
        const opened = switch (try self.openSgbd(arena, ecu, "_JOBS", audit)) {
            .ok => |o| o,
            .failure => |f| return .{ .failure = f },
        };

        var jobs = std.json.Array.init(arena);
        for (opened.file.jobs) |j| {
            if (!matchesFilter(j.name, filter)) continue;
            const comment = try joinedOrNull(arena, j.comment);
            const verdict = try self.policy.evaluate(arena, opened.ecu, j.name, null, null);
            var listed = try object(arena, &.{
                .{ "name", str(j.name) },
                .{ "comment", optStr(comment) },
                .{ "verdict", try self.verdictValue(arena, verdict, .read, comment) },
                .{ "code", if (code) try codeOf(arena, &opened.file, j.name) else .null },
            });
            if (detail) {
                try listed.object.put(arena, "arguments", try parameters(arena, j.arguments));
                try listed.object.put(arena, "results", try parameters(arena, j.results));
            }
            try jobs.append(listed);
        }
        var tables = std.json.Array.init(arena);
        for (opened.file.table_names) |t| try tables.append(str(t));
        return .{ .ok = try object(arena, &.{
            .{ "ecu", str(opened.ecu) },
            .{ "variant", str(opened.variant) },
            .{ "file", str(opened.file_name) },
            .{ "source", str(source_file) },
            .{ "info", try infoOf(arena, &opened.file) },
            .{ "jobCount", int(jobs.items.len) },
            .{ "jobs", .{ .array = jobs } },
            .{ "tables", .{ .array = tables } },
            .{ "durationMs", self.elapsedMs(start) },
            .{ "commentsCutOff", .null },
        }) };
    }

    /// DescribeJobFromFile: the job name passes the shape rules only.
    fn describeJobFromFile(self: *const Service, arena: Allocator, ecu: ?[]const u8, job: []const u8, code: bool, audit: *Audit) !Outcome(Value) {
        const start = self.now();
        audit.job = job;
        const verdict = try self.policy.evaluate(arena, ecu, job, null, null);
        if (verdict.ecu == null) return refuseShape(arena, ecu, job, verdict.rule, audit);
        const upper_job = verdict.job orelse return refuseShape(arena, ecu, job, verdict.rule, audit);
        audit.job = upper_job;

        const opened = switch (try self.openSgbd(arena, ecu, "_JOBCOMMENTS", audit)) {
            .ok => |o| o,
            .failure => |f| return .{ .failure = f },
        };
        const found = opened.file.job(upper_job) orelse return .{ .failure = try jobNotFound(arena, opened.ecu, upper_job) };
        const comment = try joinedOrNull(arena, found.comment);
        return .{ .ok = try object(arena, &.{
            .{ "ecu", str(opened.ecu) },
            .{ "variant", str(opened.variant) },
            .{ "file", str(opened.file_name) },
            .{ "source", str(source_file) },
            .{ "job", str(upper_job) },
            .{ "comment", optStr(comment) },
            .{ "descriptionHash", try hashOf(arena, comment) },
            .{ "verdict", try self.verdictValue(arena, verdict, .read, comment) },
            .{ "arguments", try parameters(arena, found.arguments) },
            .{ "results", try parameters(arena, found.results) },
            .{ "durationMs", self.elapsedMs(start) },
            .{ "code", if (code) try codeOf(arena, &opened.file, found.name) else .null },
        }) };
    }

    /// ReadTableFromFile: the rows where any cell contains `filter` without case, at most
    /// max_table_rows of them.
    fn readTableFromFile(self: *const Service, arena: Allocator, ecu: ?[]const u8, table: []const u8, filter: ?[]const u8, audit: *Audit) !Outcome(Value) {
        const start = self.now();
        audit.job = "_TABLE";
        const opened = switch (try self.openSgbd(arena, ecu, "_TABLE", audit)) {
            .ok => |o| o,
            .failure => |f| return .{ .failure = f },
        };
        var diag: sgbd.Diagnostic = .{};
        const found = opened.file.table(arena, table, &diag) catch |e| switch (e) {
            error.OutOfMemory => return error.OutOfMemory,
            error.NotSgbd => return .{ .failure = try unreadable(arena, opened.ecu, try std.fmt.allocPrint(arena, "table {s}: {s}", .{ table, diag.message })) },
        };
        const t = found orelse return .{ .failure = try fail(
            arena,
            "table_not_found",
            try std.fmt.allocPrint(arena, "{s} has no table {s}. Its tables are listed by a describe of the file without job or table.", .{ opened.ecu, table }),
            &.{ .{ "ecu", str(opened.ecu) }, .{ "job", str(table) } },
        ) };

        var rows = std.json.Array.init(arena);
        var matched: usize = 0;
        for (t.rows) |row| {
            if (!rowMatches(row, filter)) continue;
            matched += 1;
            if (matched <= max_table_rows) try rows.append(try strings(arena, row));
        }
        return .{ .ok = try object(arena, &.{
            .{ "ecu", str(opened.ecu) },
            .{ "file", str(opened.file_name) },
            .{ "source", str(source_file) },
            .{ "table", str(t.name) },
            .{ "columns", try strings(arena, t.columns) },
            .{ "rowCount", int(t.rows.len) },
            .{ "matched", int(matched) },
            .{ "rows", .{ .array = rows } },
            .{ "truncated", .{ .bool = matched > max_table_rows } },
            .{ "durationMs", self.elapsedMs(start) },
        }) };
    }

    /// OpenSgbd: the policy for the info job this stands in for, then the file: a .prg parsed,
    /// a .grp refused (the car chooses which SGBD a group means).
    fn openSgbd(self: *const Service, arena: Allocator, ecu: ?[]const u8, info_job: []const u8, audit: *Audit) !Outcome(Opened) {
        audit.ecu = ecu;
        const verdict = try self.policy.evaluate(arena, ecu, info_job, null, null);
        if (!verdict.allowed) {
            audit.rule = verdict.rule;
            return .{ .failure = try refused(arena, verdict.ecu orelse ecu, info_job, verdict.rule) };
        }
        // An allowed verdict names the ECU; fail closed if one does not.
        const upper = verdict.ecu orelse return .{ .failure = try refused(arena, ecu, info_job, verdict.rule) };
        audit.ecu = upper;

        const bytes = switch (try self.read(arena, upper, upper, .unreadable)) {
            .ok => |b| b orelse return .{ .failure = try ecuNotFound(arena, upper) },
            .failure => |f| return .{ .failure = f },
        };
        if (std.mem.eql(u8, bytes.type, "grp")) {
            return .{ .failure = try fail(
                arena,
                "sgbd_unreadable",
                try std.fmt.allocPrint(arena, "{s} is a group file: which SGBD it stands for is chosen by the car when EDIABAS runs it. Describe the SGBD itself (find it with ediabas_list_ecus).", .{upper}),
                &.{ .{ "ecu", str(upper) }, .{ "reason", str("group_file") } },
            ) };
        }
        return parseFile(arena, upper, upper, bytes, .described);
    }

    // ---- shared --------------------------------------------------------------------------

    fn read(self: *const Service, arena: Allocator, name: []const u8, shown: []const u8, folder: FolderUnreadable) !Outcome(?ecu_folder.SgbdBytes) {
        return readSgbd(self.io, arena, self.ecu_path, name, shown, folder);
    }

    /// ToJobVerdict: `{ allowed, rule, review }`.
    fn verdictValue(self: *const Service, arena: Allocator, verdict: policy.Verdict, fetch: screen.Fetch, comment: ?[]const u8) !Value {
        return object(arena, &.{
            .{ "allowed", .{ .bool = verdict.allowed } },
            .{ "rule", str(verdict.rule) },
            .{ "review", str(try screen.review(arena, self.policy, self.approvals, verdict, fetch, comment)) },
        });
    }

    fn now(self: *const Service) std.Io.Timestamp {
        return std.Io.Timestamp.now(self.io, .awake);
    }

    /// Whole milliseconds since `start`, never negative.
    fn elapsedMs(self: *const Service, start: std.Io.Timestamp) Value {
        const ns = start.untilNow(self.io, .awake).nanoseconds;
        const ms = @divTrunc(@max(ns, 0), std.time.ns_per_ms);
        return .{ .integer = std.math.cast(i64, ms) orelse std.math.maxInt(i64) };
    }
};

/// What an Ecu folder that cannot be listed answers: `describe` finds no file in it
/// (ReadJobList's _ecus.Exists is false), `describeFile` cannot read the file (OpenSgbd's
/// IOException).
pub const FolderUnreadable = enum { not_found, unreadable };

/// The bytes of `name`.prg, else `name`.grp, in the Ecu folder `ecu_path`; null when neither is
/// there. A file too large or unreadable, two that differ only by letter case, or a .prg whose
/// header says it is a group (README D71) is sgbd_unreadable, named `shown`; a folder that
/// cannot be listed is as `folder` says. The describe service's reading, shared with the job
/// service's run-time screen (service/job_screen.zig), so both read a file by one rule.
pub fn readSgbd(io: std.Io, arena: Allocator, ecu_path: []const u8, name: []const u8, shown: []const u8, folder: FolderUnreadable) !Outcome(?ecu_folder.SgbdBytes) {
    return readSgbdLinks(io, arena, ecu_path, name, shown, folder, .follow);
}

/// readSgbd, with symbolic links judged as `links` says (ecu_folder.readSgbdLinks): the job
/// service's screen judges them as the interpreter's loader does (ruling P5-R25).
pub fn readSgbdLinks(io: std.Io, arena: Allocator, ecu_path: []const u8, name: []const u8, shown: []const u8, folder: FolderUnreadable, links: ecu_folder.Links) !Outcome(?ecu_folder.SgbdBytes) {
    const bytes = ecu_folder.readSgbdLinks(io, arena, ecu_path, name, links) catch |e| switch (e) {
        error.OutOfMemory => return error.OutOfMemory,
        error.TooLarge => return .{ .failure = try unreadable(arena, shown, std.fmt.comptimePrint("the file is larger than {d} bytes", .{sgbd.max_file_bytes})) },
        error.Unreadable => return .{ .failure = try unreadable(arena, shown, "the file could not be read") },
        error.GroupAsPrg => return .{ .failure = try unreadable(arena, shown, "its header says it is a group file, but it is named .prg; rename it to .grp") },
        error.Ambiguous => return .{ .failure = try unreadable(arena, shown, "two files in the Ecu folder have this name in different letter case") },
        error.FolderUnreadable => return .{ .failure = switch (folder) {
            .not_found => try ecuNotFound(arena, shown),
            .unreadable => try unreadable(arena, shown, "the file could not be read"),
        } },
    };
    return .{ .ok = bytes };
}

/// A parsed SGBD file: `ecu` the name asked for, upper-cased; `variant` the SGBD's own name,
/// upper-cased; `file_name` its name on disk with `.prg`.
pub const Opened = struct { ecu: []const u8, variant: []const u8, file_name: []const u8, file: sgbd.File };

/// Parses a .prg's bytes; a file that does not parse is sgbd_unreadable, named `shown`. `reading`:
/// `.described` for describe's own answers, `.screened` for the job service's run-time screen.
pub fn parseFile(arena: Allocator, ecu: []const u8, shown: []const u8, bytes: ecu_folder.SgbdBytes, reading: sgbd.Reading) !Outcome(Opened) {
    var diag: sgbd.Diagnostic = .{};
    const file = sgbd.parseAs(arena, bytes.data, &diag, reading) catch |e| switch (e) {
        error.OutOfMemory => return error.OutOfMemory,
        error.NotSgbd => return .{ .failure = try unreadable(arena, shown, diag.message) },
    };
    return .{ .ok = .{
        .ecu = ecu,
        .variant = try std.ascii.allocUpperString(arena, bytes.name),
        .file_name = try std.mem.concat(arena, u8, &.{ bytes.name, ".prg" }),
        .file = file,
    } };
}

// ---- failures --------------------------------------------------------------------------------

fn fail(arena: Allocator, code: []const u8, message: []const u8, details: []const Field) Allocator.Error!Failure {
    return .{ .code = code, .message = message, .details = try object(arena, details) };
}

/// EdiabasService.Refused.
pub fn refused(arena: Allocator, ecu: ?[]const u8, job: ?[]const u8, rule: []const u8) Allocator.Error!Failure {
    return fail(
        arena,
        "job_not_allowed",
        try std.fmt.allocPrint(arena, "The job policy refuses this job (rule {s}).", .{rule}),
        &.{ .{ "ecu", str(ecu orelse "") }, .{ "job", str(job orelse "") }, .{ "rule", str(rule) } },
    );
}

/// A job name or ECU name of the wrong shape: refused with the names as given.
fn refuseShape(arena: Allocator, ecu: ?[]const u8, job: []const u8, rule: []const u8, audit: *Audit) Allocator.Error!Outcome(Value) {
    audit.rule = rule;
    return .{ .failure = try refused(arena, ecu, job, rule) };
}

/// EdiabasService.Unreadable.
pub fn unreadable(arena: Allocator, ecu: []const u8, why: []const u8) Allocator.Error!Failure {
    return fail(
        arena,
        "sgbd_unreadable",
        try std.fmt.allocPrint(arena, "{s}'s SGBD file could not be read as one ({s}). Nothing was sent.", .{ ecu, why }),
        &.{ .{ "ecu", str(ecu) }, .{ "reason", str(why) } },
    );
}

/// The answer for an ECU with neither a .prg nor a .grp in the Ecu folder.
pub fn ecuNotFound(arena: Allocator, ecu: []const u8) Allocator.Error!Failure {
    return fail(
        arena,
        "ecu_not_found",
        try std.fmt.allocPrint(arena, "There is no {s}.prg or {s}.grp in the Ecu folder.", .{ ecu, ecu }),
        &.{.{ "ecu", str(ecu) }},
    );
}

fn jobNotFound(arena: Allocator, ecu: []const u8, job: []const u8) Allocator.Error!Failure {
    return fail(
        arena,
        "job_not_found",
        try std.fmt.allocPrint(arena, "{s} has no job {s}.", .{ ecu, job }),
        &.{ .{ "ecu", str(ecu) }, .{ "job", str(job) } },
    );
}

/// What the .NET engine answers when a group's cached variant has no .prg in the Ecu folder
/// (none at all, or only a .grp of that name): upstream never resolves a group's variant again,
/// it opens <variant>.prg (EdiabasNet.cs:5378) and the job fails, and NativeEdiabasApi.Run
/// answers SYS-0000 (EDIABAS_SYS_0000, 90, with GetErrorDescription's text, as
/// interp/errors.zig holds them; this file does not reach the interpreter, ruling R-nointerp).
/// The reference's describe and screen read through those offline jobs; the group itself is in
/// the folder, so ecu_not_found would name a file the caller never asked for.
pub fn variantNotOpened(arena: Allocator) Allocator.Error!Failure {
    return error_map.failure(arena, .{ .code = 90, .text = "SYS-0000: INTERNAL ERROR" });
}

/// What the .NET engine answers for a group file whose variant it has not cached: its error
/// 9006 through EdiabasErrorMap.Failure (service/error_map.zig, the one copy of its message).
fn needsCar(arena: Allocator, ecu: []const u8) Allocator.Error!Failure {
    const text = try std.fmt.allocPrint(arena, "{s} is a group file and its variant is not known yet (needs the car)", .{ecu});
    return error_map.failure(arena, .{ .code = error_map.native.needs_car, .text = text });
}

// ---- values ----------------------------------------------------------------------------------

const Field = struct { []const u8, Value };

/// A JSON object with `fields` in order.
fn object(arena: Allocator, fields: []const Field) Allocator.Error!Value {
    var map: std.json.ObjectMap = .empty;
    try map.ensureTotalCapacity(arena, fields.len);
    for (fields) |f| map.putAssumeCapacity(f[0], f[1]);
    return .{ .object = map };
}

fn str(s: []const u8) Value {
    return .{ .string = s };
}

fn optStr(s: ?[]const u8) Value {
    return if (s) |x| .{ .string = x } else .null;
}

fn int(n: usize) Value {
    return .{ .integer = std.math.cast(i64, n) orelse std.math.maxInt(i64) };
}

fn strings(arena: Allocator, list: []const []const u8) Allocator.Error!Value {
    var array = std.json.Array.init(arena);
    try array.ensureTotalCapacity(list.len);
    for (list) |s| array.appendAssumeCapacity(str(s));
    return .{ .array = array };
}

/// Lines joined by newlines, null when blank (NullIfBlank of string.Join("\n", ...)).
pub fn joinedOrNull(arena: Allocator, lines: []const []const u8) Allocator.Error!?[]const u8 {
    const text = try std.mem.join(arena, "\n", lines);
    return if (win1252.isBlank(text)) null else text;
}

/// CommentScreen.DescriptionHash of the comment; null with a null comment.
fn hashOf(arena: Allocator, comment: ?[]const u8) Allocator.Error!Value {
    const c = comment orelse return .null;
    const hash = screen.descriptionHash(c);
    return str(try arena.dupe(u8, &hash));
}

/// Arguments or results: `{ name, type, comment }`.
fn parameters(arena: Allocator, list: []const sgbd.Parameter) Allocator.Error!Value {
    var array = std.json.Array.init(arena);
    for (list) |p| {
        try array.append(try object(arena, &.{
            .{ "name", str(p.name) },
            .{ "type", optStr(p.type) },
            .{ "comment", optStr(try joinedOrNull(arena, p.comment)) },
        }));
    }
    return .{ .array = array };
}

/// A job's code bytes as base64, standard alphabet, padded (Convert.ToBase64String).
fn codeOf(arena: Allocator, file: *const sgbd.File, job: []const u8) Allocator.Error!Value {
    const bytes = try file.jobCode(arena, job);
    const encoder = std.base64.standard.Encoder;
    const out = try arena.alloc(u8, encoder.calcSize(bytes.len));
    return str(encoder.encode(out, bytes));
}

/// InfoOf: the file's own lines, the first of each key, values trimmed.
fn infoOf(arena: Allocator, file: *const sgbd.File) Allocator.Error!Value {
    var map: std.json.ObjectMap = .empty;
    for (file.info) |line| {
        const slot = try map.getOrPut(arena, line.key);
        if (!slot.found_existing) slot.value_ptr.* = str(win1252.trim(line.value));
    }
    return .{ .object = map };
}

/// A name passes when there is no filter, or it contains the filter without case.
fn matchesFilter(name: []const u8, filter: ?[]const u8) bool {
    const f = filter orelse return true;
    return f.len == 0 or win1252.containsIgnoreCase(name, f);
}

/// A row passes when there is no filter, or any cell contains it without case.
fn rowMatches(row: []const []const u8, filter: ?[]const u8) bool {
    const f = filter orelse return true;
    if (f.len == 0) return true;
    for (row) |cell| {
        if (win1252.containsIgnoreCase(cell, f)) return true;
    }
    return false;
}

fn sha256Hex(data: []const u8) [64]u8 {
    var digest: [std.crypto.hash.sha2.Sha256.digest_length]u8 = undefined;
    std.crypto.hash.sha2.Sha256.hash(data, &digest, .{});
    return std.fmt.bytesToHex(digest, .lower);
}

// ---- tests ---------------------------------------------------------------------------------

const testing = std.testing;
const SgbdBuilder = @import("testing/sgbd_builder.zig").SgbdBuilder;
const caseSensitive = @import("testing/ecu.zig").caseSensitive;

const status_aktiv_comment = "Aktiviert die Pumpe";

/// A temp Ecu folder, a state folder for the variant cache, the built-in policy and approvals.
const Fixture = struct {
    tmp: testing.TmpDir,
    arena: std.heap.ArenaAllocator,
    root: []const u8,
    ecu_path: []const u8,
    variants_path: []const u8,
    policy: policy.Policy,
    approvals: screen.ApprovalList,

    fn init() !*Fixture {
        const f = try testing.allocator.create(Fixture);
        errdefer testing.allocator.destroy(f);
        f.tmp = testing.tmpDir(.{ .iterate = true });
        f.arena = std.heap.ArenaAllocator.init(testing.allocator);
        const arena = f.arena.allocator();
        f.root = try f.tmp.dir.realPathFileAlloc(testing.io, ".", arena);
        try f.tmp.dir.createDir(testing.io, "ecu", .default_dir);
        f.ecu_path = try std.fs.path.join(arena, &.{ f.root, "ecu" });
        f.variants_path = try std.fs.path.join(arena, &.{ f.root, "variants.json" });
        f.policy = try policy.embedded(arena);
        try testing.expect(f.policy.loaded());
        f.approvals = try screen.ApprovalList.init(arena, &.{});
        try f.file("TESTECU.prg", sample(arena));
        return f;
    }

    fn deinit(f: *Fixture) void {
        f.tmp.cleanup();
        f.arena.deinit();
        testing.allocator.destroy(f);
    }

    fn a(f: *Fixture) Allocator {
        return f.arena.allocator();
    }

    fn service(f: *Fixture) Service {
        return .{ .io = testing.io, .policy = &f.policy, .approvals = &f.approvals, .ecu_path = f.ecu_path, .variants_path = f.variants_path };
    }

    fn file(f: *Fixture, name: []const u8, data: []const u8) !void {
        const sub = try std.fs.path.join(f.a(), &.{ "ecu", name });
        try f.tmp.dir.writeFile(testing.io, .{ .sub_path = sub, .data = data });
    }

    fn approve(f: *Fixture, entries: []const []const u8) !void {
        f.approvals = try screen.ApprovalList.init(f.a(), entries);
    }

    fn cache(f: *Fixture, group: []const u8, sha256: []const u8, variant: []const u8) !void {
        const text = try std.fmt.allocPrint(f.a(), "{{\"{s}\": {{\"sha256\": \"{s}\", \"variant\": \"{s}\"}}}}", .{ group, sha256, variant });
        try f.tmp.dir.writeFile(testing.io, .{ .sub_path = "variants.json", .data = text });
    }
};

fn sample(a: Allocator) []u8 {
    var b: SgbdBuilder = .init(a);
    return b.info("ECU:Test ECU \nREVISION:1.0\nECU:second\n")
        .job("INFO", "JOBCOMMENT:Information SGBD\nRESULT:ECU\nRESULTTYPE:string\nRESULTCOMMENT:Steuergerät\n", &.{ 1, 2, 3 })
        .job("IDENT", "JOBCOMMENT:Identdaten\n", null)
        .job(
            "STATUS_LESEN",
            "JOBCOMMENT:Status lesen\nJOBCOMMENT:zweite Zeile\nARG:KANAL\nARGTYPE:int\nARGCOMMENT:Kanal\nARGCOMMENT:0 bis 3\n" ++
                "RESULT:WERT\nRESULTTYPE:real\n",
            null,
        )
        .job("STATUS_AKTIV", "JOBCOMMENT:" ++ status_aktiv_comment ++ "\n", null)
        .bareJob("STEUERN_X")
        .table("TEXTE", &.{ &.{ "NR", "TEXT" }, &.{ "1", "Eins" }, &.{ "2", "Zwei" }, &.{ "3", "drei und zwei" } })
        .build();
}

fn ok(o: Outcome(Value)) !Value {
    return switch (o) {
        .ok => |v| v,
        .failure => |f| {
            std.debug.print("unexpected failure {s}: {s}\n", .{ f.code, f.message });
            return error.UnexpectedFailure;
        },
    };
}

fn failed(o: Outcome(Value)) !Failure {
    return switch (o) {
        .ok => error.UnexpectedSuccess,
        .failure => |f| f,
    };
}

fn get(v: Value, key: []const u8) !Value {
    if (v != .object) return error.NotAnObject;
    return v.object.get(key) orelse error.MissingKey;
}

fn expectString(want: []const u8, v: Value, key: []const u8) !void {
    const got = try get(v, key);
    if (got != .string) return error.NotAString;
    try testing.expectEqualStrings(want, got.string);
}

fn expectNull(v: Value, key: []const u8) !void {
    try testing.expect(try get(v, key) == .null);
}

fn expectInt(want: i64, v: Value, key: []const u8) !void {
    const got = try get(v, key);
    if (got != .integer) return error.NotAnInteger;
    try testing.expectEqual(want, got.integer);
}

fn expectBool(want: bool, v: Value, key: []const u8) !void {
    const got = try get(v, key);
    if (got != .bool) return error.NotABool;
    try testing.expectEqual(want, got.bool);
}

fn items(v: Value, key: []const u8) ![]const Value {
    const got = try get(v, key);
    if (got != .array) return error.NotAnArray;
    return got.array.items;
}

/// The object's keys, in order, are exactly `want`.
fn expectKeys(want: []const []const u8, v: Value) !void {
    if (v != .object) return error.NotAnObject;
    const keys = v.object.keys();
    try testing.expectEqual(want.len, keys.len);
    for (want, keys) |w, k| try testing.expectEqualStrings(w, k);
}

/// `want` and `got` serialise to the same JSON text.
fn expectSameJson(arena: Allocator, want: Value, got: Value) !void {
    const w = try std.json.Stringify.valueAlloc(arena, want, .{});
    const g = try std.json.Stringify.valueAlloc(arena, got, .{});
    try testing.expectEqualStrings(w, g);
}

fn entry(list: []const Value, name: []const u8) !Value {
    for (list) |e| {
        const n = try get(e, "name");
        if (n == .string and std.mem.eql(u8, n.string, name)) return e;
    }
    return error.NoSuchEntry;
}

fn expectVerdict(allowed: bool, rule: []const u8, review: []const u8, job: Value) !void {
    const v = try get(job, "verdict");
    try expectKeys(&.{ "allowed", "rule", "review" }, v);
    try expectBool(allowed, v, "allowed");
    try expectString(rule, v, "rule");
    try expectString(review, v, "review");
}

fn expectFailure(code: []const u8, message: []const u8, f: Failure) !void {
    try testing.expectEqualStrings(code, f.code);
    try testing.expectEqualStrings(message, f.message);
}

test "ecus lists the folder" {
    const f = try Fixture.init();
    defer f.deinit();
    try f.file("G.grp", "group");
    const s = f.service();
    const r = try ok(try s.ecus(f.a(), null));
    try expectKeys(&.{ "ecuPath", "count", "truncated", "files" }, r);
    try expectString(f.ecu_path, r, "ecuPath");
    try expectInt(2, r, "count");
    try expectBool(false, r, "truncated");
    const files = try items(r, "files");
    try expectKeys(&.{ "name", "type" }, files[0]);
    try expectString("G", files[0], "name");
    try expectString("grp", files[0], "type");
    try expectString("TESTECU", files[1], "name");
    try expectString("prg", files[1], "type");

    const t = try ok(try s.ecus(f.a(), "test"));
    try expectInt(1, t, "count");
}

test "ecus: a folder that cannot be read is ediabas_unavailable" {
    const f = try Fixture.init();
    defer f.deinit();
    var s = f.service();
    s.ecu_path = try std.fs.path.join(f.a(), &.{ f.root, "missing" });
    const refusal = try failed(try s.ecus(f.a(), null));
    try expectFailure("ediabas_unavailable", "The Ecu folder cannot be read.", refusal);
    try expectKeys(&.{"reason"}, refusal.details);
    try expectString("Ecu folder cannot be read", refusal.details, "reason");
}

test "describe: the job list with verdicts from the file" {
    const f = try Fixture.init();
    defer f.deinit();
    const s = f.service();
    var audit: Audit = .{};
    const r = try ok(try s.describe(f.a(), "testecu", null, null, true, &audit));
    try expectKeys(&.{ "ecu", "variant", "jobCount", "jobs", "durationMs", "commentsCutOff" }, r);
    try expectString("TESTECU", r, "ecu");
    try expectString("TESTECU", r, "variant");
    try expectInt(5, r, "jobCount");
    try expectNull(r, "commentsCutOff");
    try testing.expect((try get(r, "durationMs")).integer >= 0);
    const jobs = try items(r, "jobs");
    try testing.expectEqual(5, jobs.len);
    for ([_][]const u8{ "INFO", "IDENT", "STATUS_LESEN", "STATUS_AKTIV", "STEUERN_X" }, jobs) |name, j| {
        try expectKeys(&.{ "name", "comment", "verdict" }, j);
        try expectString(name, j, "name");
    }
    try expectVerdict(true, "allow.global", "not_required", jobs[0]);
    try expectString("Information SGBD", jobs[0], "comment");
    try expectVerdict(true, "allow.pattern", "passed", jobs[2]);
    try expectString("Status lesen\nzweite Zeile", jobs[2], "comment");
    try expectVerdict(true, "allow.pattern", "needs_review", jobs[3]);
    try expectVerdict(false, "deny.substring:STEUER", "not_required", jobs[4]);
    try expectNull(jobs[4], "comment");
    try testing.expectEqualStrings("TESTECU", audit.ecu.?);
    try testing.expectEqual(null, audit.rule);
}

test "describe: without comments every comment is null and screened jobs are not_checked" {
    const f = try Fixture.init();
    defer f.deinit();
    const s = f.service();
    var audit: Audit = .{};
    const r = try ok(try s.describe(f.a(), "TESTECU", null, null, false, &audit));
    const jobs = try items(r, "jobs");
    for (jobs) |j| try expectNull(j, "comment");
    try expectVerdict(true, "allow.pattern", "not_checked", try entry(jobs, "STATUS_LESEN"));
    try expectVerdict(true, "allow.global", "not_required", try entry(jobs, "INFO"));
}

test "describe: the filter keeps names containing it without case" {
    const f = try Fixture.init();
    defer f.deinit();
    const s = f.service();
    var audit: Audit = .{};
    const r = try ok(try s.describe(f.a(), "TESTECU", null, "status", true, &audit));
    try expectInt(2, r, "jobCount");
    const jobs = try items(r, "jobs");
    try expectString("STATUS_LESEN", jobs[0], "name");
    try expectString("STATUS_AKTIV", jobs[1], "name");
    try expectInt(5, try ok(try s.describe(f.a(), "TESTECU", null, "", true, &audit)), "jobCount");
}

test "describe: an approval pinned at the description's hash is reviewed, at another hash needs_review" {
    const f = try Fixture.init();
    defer f.deinit();
    const hash = screen.descriptionHash(status_aktiv_comment);
    try f.approve(&.{try std.mem.concat(f.a(), u8, &.{ "TESTECU:STATUS_AKTIV@", &hash })});
    var audit: Audit = .{};
    var s = f.service();
    var jobs = try items(try ok(try s.describe(f.a(), "TESTECU", null, null, true, &audit)), "jobs");
    try expectVerdict(true, "allow.pattern", "reviewed", try entry(jobs, "STATUS_AKTIV"));

    try f.approve(&.{"TESTECU:STATUS_AKTIV@0123456789ab"});
    s = f.service();
    jobs = try items(try ok(try s.describe(f.a(), "TESTECU", null, null, true, &audit)), "jobs");
    try expectVerdict(true, "allow.pattern", "needs_review", try entry(jobs, "STATUS_AKTIV"));
}

test "describe: one job" {
    const f = try Fixture.init();
    defer f.deinit();
    const s = f.service();
    var audit: Audit = .{};
    const r = try ok(try s.describe(f.a(), "testecu", "status_lesen", null, true, &audit));
    try expectKeys(&.{ "ecu", "variant", "job", "comment", "descriptionHash", "verdict", "arguments", "results", "durationMs" }, r);
    try expectString("TESTECU", r, "ecu");
    try expectString("TESTECU", r, "variant");
    try expectString("STATUS_LESEN", r, "job");
    try expectString("Status lesen\nzweite Zeile", r, "comment");
    const hash = screen.descriptionHash("Status lesen\nzweite Zeile");
    try expectString(&hash, r, "descriptionHash");
    try expectVerdict(true, "allow.pattern", "passed", r);
    const args = try items(r, "arguments");
    try testing.expectEqual(1, args.len);
    try expectKeys(&.{ "name", "type", "comment" }, args[0]);
    try expectString("KANAL", args[0], "name");
    try expectString("int", args[0], "type");
    try expectString("Kanal\n0 bis 3", args[0], "comment");
    const results = try items(r, "results");
    try testing.expectEqual(1, results.len);
    try expectString("WERT", results[0], "name");
    try expectString("real", results[0], "type");
    try expectNull(results[0], "comment");
    try testing.expectEqualStrings("TESTECU", audit.ecu.?);
    try testing.expectEqualStrings("STATUS_LESEN", audit.job.?);

    // Describing a denied job of the right shape is allowed; it has no description.
    const d = try ok(try s.describe(f.a(), "TESTECU", "STEUERN_X", null, true, &audit));
    try expectNull(d, "comment");
    try expectNull(d, "descriptionHash");
    try expectVerdict(false, "deny.substring:STEUER", "not_required", d);
}

test "describe: one job not in the file, or of the wrong shape" {
    const f = try Fixture.init();
    defer f.deinit();
    const s = f.service();
    var audit: Audit = .{};
    const nope = try failed(try s.describe(f.a(), "TESTECU", "nope", null, true, &audit));
    try expectFailure("job_not_found", "TESTECU has no job NOPE.", nope);
    try expectKeys(&.{ "ecu", "job" }, nope.details);
    try expectString("NOPE", nope.details, "job");

    audit = .{};
    const shape = try failed(try s.describe(f.a(), "testecu", "FS LESEN", null, true, &audit));
    try expectFailure("job_not_allowed", "The job policy refuses this job (rule shape.job).", shape);
    try expectKeys(&.{ "ecu", "job", "rule" }, shape.details);
    try expectString("testecu", shape.details, "ecu");
    try expectString("FS LESEN", shape.details, "job");
    try expectString("shape.job", shape.details, "rule");
    try testing.expectEqualStrings("shape.job", audit.rule.?);
    try testing.expectEqualStrings("testecu", audit.ecu.?);
}

test "describe: an ecu name of the wrong shape, or with no file" {
    const f = try Fixture.init();
    defer f.deinit();
    const s = f.service();
    for ([_]?[]const u8{ null, "../x" }) |ecu| {
        for ([_]?[]const u8{ null, "INFO" }) |job| {
            var audit: Audit = .{};
            const refusal = try failed(try s.describe(f.a(), ecu, job, null, true, &audit));
            try expectFailure("job_not_allowed", "The job policy refuses this job (rule shape.ecu).", refusal);
            try expectString(ecu orelse "", refusal.details, "ecu");
            try expectString(job orelse "_JOBS", refusal.details, "job");
            try testing.expectEqualStrings("shape.ecu", audit.rule.?);
            try testing.expectEqual(ecu, audit.ecu);
        }
    }
    var audit: Audit = .{};
    const missing = try failed(try s.describe(f.a(), "nope", null, null, true, &audit));
    try expectFailure("ecu_not_found", "There is no NOPE.prg or NOPE.grp in the Ecu folder.", missing);
    try expectKeys(&.{"ecu"}, missing.details);
    try expectString("NOPE", missing.details, "ecu");
    try testing.expectEqualStrings("NOPE", audit.ecu.?);
    try expectFailure("ecu_not_found", "There is no NOPE.prg or NOPE.grp in the Ecu folder.", try failed(try s.describe(f.a(), "nope", "INFO", null, true, &audit)));
}

test "describe: a group file is described through the variant cache, else needs the car" {
    const f = try Fixture.init();
    defer f.deinit();
    const s = f.service();
    const group = "group file bytes";
    try f.file("G.grp", group);
    var audit: Audit = .{};

    const needs = try failed(try s.describe(f.a(), "g", null, null, true, &audit));
    try expectFailure(
        "needs_car",
        "This is a group file: which variant it means is found only by asking the car. Run a job on it first, then describe it. (EDIABAS error 9006: G is a group file and its variant is not known yet (needs the car))",
        needs,
    );
    try expectKeys(&.{ "errorCode", "errorText" }, needs.details);
    try expectInt(9006, needs.details, "errorCode");
    try expectString("G is a group file and its variant is not known yet (needs the car)", needs.details, "errorText");

    // Cached, but the variant's .prg is not there: the reference's offline job on the variant
    // fails SYS-0000 (policy/cases/golden/job-cases.json, "group: a cached variant with no file,
    // describe"). Only a .grp of the variant's name is no .prg either: upstream never resolves
    // a group's variant again ("... exists only as a .grp, describe").
    try f.cache("G", &sha256Hex(group), "V");
    for ([_]?[]const u8{ null, "INFO" }) |job| {
        const missing = try failed(try s.describe(f.a(), "G", job, null, true, &audit));
        try expectFailure("ediabas_error", "EDIABAS reported error 90: SYS-0000: INTERNAL ERROR", missing);
        try expectInt(90, missing.details, "errorCode");
        try expectString("SYS-0000: INTERNAL ERROR", missing.details, "errorText");
    }
    try f.file("V.grp", "a group named as the variant");
    try expectFailure("ediabas_error", "EDIABAS reported error 90: SYS-0000: INTERNAL ERROR", try failed(try s.describe(f.a(), "G", null, null, true, &audit)));
    try f.tmp.dir.deleteFile(testing.io, "ecu/V.grp");

    try f.file("V.prg", sample(f.a()));
    const r = try ok(try s.describe(f.a(), "G", null, null, true, &audit));
    try expectString("G", r, "ecu");
    try expectString("V", r, "variant");
    try expectInt(5, r, "jobCount");
    const one = try ok(try s.describe(f.a(), "G", "INFO", null, true, &audit));
    try expectString("G", one, "ecu");
    try expectString("V", one, "variant");

    // The group changed by one byte: the cached entry no longer applies.
    try f.file("G.grp", "group file bytez");
    try expectFailure("needs_car", needs.message, try failed(try s.describe(f.a(), "G", null, null, true, &audit)));
}

test "describe: a group whose cached variant has a hyphen in its name is described through it" {
    // The variant cache names the .prg as EdiabasLib resolved it (README D30, D32).
    const f = try Fixture.init();
    defer f.deinit();
    const s = f.service();
    const group = "group file bytes";
    try f.file("G.grp", group);
    try f.file("A-V.prg", sample(f.a()));
    try f.cache("G", &sha256Hex(group), "A-V");
    var audit: Audit = .{};
    const r = try ok(try s.describe(f.a(), "G", null, null, true, &audit));
    try expectString("A-V", r, "variant");
    try expectInt(5, r, "jobCount");
    const one = try ok(try s.describe(f.a(), "G", "INFO", null, true, &audit));
    try expectString("A-V", one, "variant");
}

test "describe: a group's job is judged by the ECU rules of the variant it stands for, as a run judges it (README D78)" {
    const f = try Fixture.init();
    defer f.deinit();
    const s = f.service();
    const group = "group file bytes";
    try f.file("D_X.grp", group);
    var b: SgbdBuilder = .init(f.a());
    try f.file("NVE_65.prg", b.info("ECU:NVE\n")
        .job("STATUS_PAIRING", "JOBCOMMENT:Status lesen\n", null)
        .job("STATUS_LESEN", "JOBCOMMENT:Status lesen\n", null)
        .job("FS_LOESCHEN", "JOBCOMMENT:Fehler\n", null)
        .build());
    try f.cache("D_X", &sha256Hex(group), "NVE_65");
    var audit: Audit = .{};

    const list = try items(try ok(try s.describe(f.a(), "D_X", null, null, true, &audit)), "jobs");
    try expectVerdict(false, "deny.ecuJob", "not_required", try entry(list, "STATUS_PAIRING"));
    try expectVerdict(true, "allow.pattern", "passed", try entry(list, "STATUS_LESEN"));
    // What the group's own name refuses keeps its rule.
    try expectVerdict(false, "deny.substring:LOESCH", "not_required", try entry(list, "FS_LOESCHEN"));

    const one = try ok(try s.describe(f.a(), "D_X", "STATUS_PAIRING", null, true, &audit));
    try expectVerdict(false, "deny.ecuJob", "not_required", one);
    try expectVerdict(true, "allow.pattern", "passed", try ok(try s.describe(f.a(), "D_X", "STATUS_LESEN", null, true, &audit)));
}

test "describe: a file that does not parse is sgbd_unreadable" {
    const f = try Fixture.init();
    defer f.deinit();
    try f.file("TWO.prg", "@E");
    const s = f.service();
    var audit: Audit = .{};
    const refusal = try failed(try s.describe(f.a(), "TWO", null, null, true, &audit));
    try expectFailure("sgbd_unreadable", "TWO's SGBD file could not be read as one (not an EDIABAS object file). Nothing was sent.", refusal);
    try expectKeys(&.{ "ecu", "reason" }, refusal.details);
    try expectString("not an EDIABAS object file", refusal.details, "reason");
}

test "a file over the SGBD size limit is sgbd_unreadable" {
    const f = try Fixture.init();
    defer f.deinit();
    var big = try f.tmp.dir.createFile(testing.io, "ecu/BIG.prg", .{});
    defer big.close(testing.io);
    try big.setLength(testing.io, sgbd.max_file_bytes + 1);
    const s = f.service();
    var audit: Audit = .{};
    const message = "BIG's SGBD file could not be read as one (the file is larger than 33554432 bytes). Nothing was sent.";
    const r1 = try failed(try s.describeFile(f.a(), "big", null, null, null, false, false, &audit));
    try expectFailure("sgbd_unreadable", message, r1);
    try expectString("BIG", r1.details, "ecu");
    try expectString("the file is larger than 33554432 bytes", r1.details, "reason");
    try expectFailure("sgbd_unreadable", message, try failed(try s.describe(f.a(), "big", null, null, true, &audit)));
}

test "two files whose names differ only by letter case are sgbd_unreadable, neither one described" {
    const f = try Fixture.init();
    defer f.deinit();
    if (!try caseSensitive(testing.io, f.tmp.dir)) return error.SkipZigTest;
    try f.file("testecu.prg", sample(f.a()));
    const s = f.service();
    var audit: Audit = .{};
    const message = "TESTECU's SGBD file could not be read as one (two files in the Ecu folder have this name in different letter case). Nothing was sent.";
    const r = try failed(try s.describe(f.a(), "TESTECU", null, null, true, &audit));
    try expectFailure("sgbd_unreadable", message, r);
    try expectString("two files in the Ecu folder have this name in different letter case", r.details, "reason");
    try expectFailure("sgbd_unreadable", message, try failed(try s.describe(f.a(), "testecu", "INFO", null, true, &audit)));
    try expectFailure("sgbd_unreadable", message, try failed(try s.describeFile(f.a(), "TestEcu", null, null, null, false, false, &audit)));
    try expectFailure("sgbd_unreadable", message, try failed(try s.describeFile(f.a(), "TestEcu", null, null, null, false, true, &audit)));
}

test "an Ecu folder that cannot be listed: describe says ecu_not_found, describeFile sgbd_unreadable" {
    const f = try Fixture.init();
    defer f.deinit();
    var s = f.service();
    s.ecu_path = try std.fs.path.join(f.a(), &.{ f.root, "missing" });
    var audit: Audit = .{};
    // EdiabasService.ReadJobList: _ecus.Exists is false when the folder cannot be listed.
    const not_found = "There is no TESTECU.prg or TESTECU.grp in the Ecu folder.";
    const list = try failed(try s.describe(f.a(), "testecu", null, null, true, &audit));
    try expectFailure("ecu_not_found", not_found, list);
    try expectKeys(&.{"ecu"}, list.details);
    try expectString("TESTECU", list.details, "ecu");
    try expectFailure("ecu_not_found", not_found, try failed(try s.describe(f.a(), "testecu", "INFO", null, true, &audit)));
    // EdiabasService.OpenSgbd: an IOException is the file that could not be read.
    const unread = "TESTECU's SGBD file could not be read as one (the file could not be read). Nothing was sent.";
    const file = try failed(try s.describeFile(f.a(), "testecu", null, null, null, false, false, &audit));
    try expectFailure("sgbd_unreadable", unread, file);
    try expectKeys(&.{ "ecu", "reason" }, file.details);
    try expectString("the file could not be read", file.details, "reason");
    try expectFailure("sgbd_unreadable", unread, try failed(try s.describeFile(f.a(), "testecu", "INFO", null, null, false, false, &audit)));
    try expectFailure("sgbd_unreadable", unread, try failed(try s.describeFile(f.a(), "testecu", null, "TEXTE", null, false, false, &audit)));
}

test "a policy that did not load refuses describe and describeFile with policy_unavailable, and reads no file" {
    const f = try Fixture.init();
    defer f.deinit();
    const unloaded: policy.Policy = .{ .load_error = "policy.json: version must be a positive integer" };
    var s = f.service();
    s.policy = &unloaded;
    // Were a file read, a missing folder would answer ecu_not_found or sgbd_unreadable instead.
    s.ecu_path = try std.fs.path.join(f.a(), &.{ f.root, "missing" });
    const refusal = "The job policy refuses this job (rule policy_unavailable).";
    const cases = [_]struct { file: bool, job: ?[]const u8, table: ?[]const u8 }{
        .{ .file = false, .job = null, .table = null },
        .{ .file = false, .job = "INFO", .table = null },
        .{ .file = true, .job = null, .table = null },
        .{ .file = true, .job = "INFO", .table = null },
        .{ .file = true, .job = null, .table = "TEXTE" },
    };
    for (cases) |c| {
        var audit: Audit = .{};
        const o = if (c.file)
            try s.describeFile(f.a(), "TESTECU", c.job, c.table, null, false, false, &audit)
        else
            try s.describe(f.a(), "TESTECU", c.job, null, true, &audit);
        const r = try failed(o);
        try expectFailure("job_not_allowed", refusal, r);
        try expectString("policy_unavailable", r.details, "rule");
        try testing.expectEqualStrings("policy_unavailable", audit.rule.?);
    }
}

test "describeFile: the job list" {
    const f = try Fixture.init();
    defer f.deinit();
    const s = f.service();
    var audit: Audit = .{};
    const r = try ok(try s.describeFile(f.a(), "testecu", null, null, null, false, false, &audit));
    try expectKeys(&.{ "ecu", "variant", "file", "source", "info", "jobCount", "jobs", "tables", "durationMs", "commentsCutOff" }, r);
    try expectString("TESTECU", r, "ecu");
    try expectString("TESTECU", r, "variant");
    try expectString("TESTECU.prg", r, "file");
    try expectString("file", r, "source");
    const info = try get(r, "info");
    try expectKeys(&.{ "ECU", "REVISION" }, info);
    try expectString("Test ECU", info, "ECU");
    try expectString("1.0", info, "REVISION");
    try expectInt(5, r, "jobCount");
    const jobs = try items(r, "jobs");
    for (jobs) |j| {
        try expectKeys(&.{ "name", "comment", "verdict", "code" }, j);
        try expectNull(j, "code");
    }
    try expectVerdict(true, "allow.pattern", "passed", jobs[2]);
    try expectVerdict(true, "allow.pattern", "needs_review", jobs[3]);
    const tables = try items(r, "tables");
    try testing.expectEqual(1, tables.len);
    try testing.expectEqualStrings("TEXTE", tables[0].string);
    try expectNull(r, "commentsCutOff");
    try testing.expectEqualStrings("TESTECU", audit.ecu.?);

    try expectInt(2, try ok(try s.describeFile(f.a(), "TESTECU", null, null, "STATUS", false, false, &audit)), "jobCount");
}

test "describeFile detail: every job of the list has its arguments and results" {
    const f = try Fixture.init();
    defer f.deinit();
    const s = f.service();
    var audit: Audit = .{};
    const jobs = try items(try ok(try s.describeFile(f.a(), "testecu", null, null, null, false, true, &audit)), "jobs");
    try testing.expectEqual(5, jobs.len);
    for (jobs) |j| {
        try expectKeys(&.{ "name", "comment", "verdict", "code", "arguments", "results" }, j);
        try expectNull(j, "code");
    }
    // STATUS_LESEN takes an argument: the list gives what describing that one job gives.
    const listed = try entry(jobs, "STATUS_LESEN");
    const one_job = try ok(try s.describeFile(f.a(), "testecu", "STATUS_LESEN", null, null, false, false, &audit));
    try testing.expectEqual(1, (try items(listed, "arguments")).len);
    try expectSameJson(f.a(), try get(one_job, "arguments"), try get(listed, "arguments"));
    try expectSameJson(f.a(), try get(one_job, "results"), try get(listed, "results"));
    // A job with neither has empty lists, not nulls.
    try testing.expectEqual(0, (try items(try entry(jobs, "STEUERN_X"), "arguments")).len);
    try testing.expectEqual(0, (try items(try entry(jobs, "STEUERN_X"), "results")).len);

    // With code too, code keeps its place before arguments.
    const coded = try items(try ok(try s.describeFile(f.a(), "TESTECU", null, null, null, true, true, &audit)), "jobs");
    try expectKeys(&.{ "name", "comment", "verdict", "code", "arguments", "results" }, coded[0]);
    try expectString("AQID", coded[0], "code");
}

test "describeFile: code gives each job's code as base64" {
    const f = try Fixture.init();
    defer f.deinit();
    const s = f.service();
    var audit: Audit = .{};
    const jobs = try items(try ok(try s.describeFile(f.a(), "TESTECU", null, null, null, true, false, &audit)), "jobs");
    try expectString("AQID", jobs[0], "code");
    try expectString("AA==", jobs[1], "code");

    const one = try ok(try s.describeFile(f.a(), "TESTECU", "info", null, null, true, false, &audit));
    try expectString("AQID", one, "code");
    try expectNull(try ok(try s.describeFile(f.a(), "TESTECU", "info", null, null, false, false, &audit)), "code");
}

test "describeFile: one job" {
    const f = try Fixture.init();
    defer f.deinit();
    const s = f.service();
    var audit: Audit = .{};
    const r = try ok(try s.describeFile(f.a(), "TESTECU", "status_aktiv", null, null, false, false, &audit));
    try expectKeys(&.{ "ecu", "variant", "file", "source", "job", "comment", "descriptionHash", "verdict", "arguments", "results", "durationMs", "code" }, r);
    try expectString("STATUS_AKTIV", r, "job");
    try expectString(status_aktiv_comment, r, "comment");
    try expectString(&screen.descriptionHash(status_aktiv_comment), r, "descriptionHash");
    try expectVerdict(true, "allow.pattern", "needs_review", r);
    try testing.expectEqualStrings("STATUS_AKTIV", audit.job.?);

    try expectFailure("job_not_found", "TESTECU has no job NOPE.", try failed(try s.describeFile(f.a(), "TESTECU", "nope", null, null, false, false, &audit)));
    audit = .{};
    const shape = try failed(try s.describeFile(f.a(), "TESTECU", "A-B", null, null, false, false, &audit));
    try expectFailure("job_not_allowed", "The job policy refuses this job (rule shape.job).", shape);
    try testing.expectEqualStrings("shape.job", audit.rule.?);
}

test "describeFile: a table" {
    const f = try Fixture.init();
    defer f.deinit();
    const s = f.service();
    var audit: Audit = .{};
    const r = try ok(try s.describeFile(f.a(), "TESTECU", null, "texte", null, false, false, &audit));
    try expectKeys(&.{ "ecu", "file", "source", "table", "columns", "rowCount", "matched", "rows", "truncated", "durationMs" }, r);
    try expectString("TESTECU", r, "ecu");
    try expectString("TESTECU.prg", r, "file");
    try expectString("TEXTE", r, "table");
    const columns = try items(r, "columns");
    try testing.expectEqualStrings("NR", columns[0].string);
    try testing.expectEqualStrings("TEXT", columns[1].string);
    try expectInt(3, r, "rowCount");
    try expectInt(3, r, "matched");
    try expectBool(false, r, "truncated");
    try testing.expectEqualStrings("Eins", (try items(r, "rows"))[0].array.items[1].string);
    try testing.expectEqualStrings("_TABLE", audit.job.?);

    const z = try ok(try s.describeFile(f.a(), "TESTECU", null, "TEXTE", "ZWEI", false, false, &audit));
    try expectInt(3, z, "rowCount");
    try expectInt(2, z, "matched");
    const rows = try items(z, "rows");
    try testing.expectEqualStrings("2", rows[0].array.items[0].string);
    try testing.expectEqualStrings("3", rows[1].array.items[0].string);

    const none = try failed(try s.describeFile(f.a(), "TESTECU", null, "NOPE", null, false, false, &audit));
    try expectFailure("table_not_found", "TESTECU has no table NOPE. Its tables are listed by a describe of the file without job or table.", none);
    try expectKeys(&.{ "ecu", "job" }, none.details);
    try expectString("NOPE", none.details, "job");
}

test "describeFile: a table of 501 rows gives 500 and truncated" {
    const f = try Fixture.init();
    defer f.deinit();
    const a = f.a();
    var cells: std.ArrayList([]const []const u8) = .empty;
    try cells.append(a, &.{"N"});
    for (0..501) |i| {
        const row = try a.alloc([]const u8, 1);
        row[0] = try std.fmt.allocPrint(a, "{d}", .{i});
        try cells.append(a, row);
    }
    var b: SgbdBuilder = .init(a);
    try f.file("BIG.prg", b.job("INFO", "", null).table("VIELE", cells.items).build());
    const s = f.service();
    var audit: Audit = .{};
    const r = try ok(try s.describeFile(a, "BIG", null, "VIELE", null, false, false, &audit));
    try expectInt(501, r, "rowCount");
    try expectInt(501, r, "matched");
    try testing.expectEqual(500, (try items(r, "rows")).len);
    try expectBool(true, r, "truncated");
}

test "describeFile: a group file and a file that is not an SGBD are sgbd_unreadable" {
    const f = try Fixture.init();
    defer f.deinit();
    try f.file("G.grp", "group");
    try f.file("TWO.prg", "@E");
    const s = f.service();
    var audit: Audit = .{};
    const group = try failed(try s.describeFile(f.a(), "g", null, null, null, false, false, &audit));
    try expectFailure(
        "sgbd_unreadable",
        "G is a group file: which SGBD it stands for is chosen by the car when EDIABAS runs it. Describe the SGBD itself (find it with ediabas_list_ecus).",
        group,
    );
    try expectKeys(&.{ "ecu", "reason" }, group.details);
    try expectString("G", group.details, "ecu");
    try expectString("group_file", group.details, "reason");

    const two = try failed(try s.describeFile(f.a(), "TWO", "INFO", null, null, false, false, &audit));
    try expectFailure("sgbd_unreadable", "TWO's SGBD file could not be read as one (not an EDIABAS object file). Nothing was sent.", two);
    try expectString("not an EDIABAS object file", two.details, "reason");

    try expectFailure("ecu_not_found", "There is no NOPE.prg or NOPE.grp in the Ecu folder.", try failed(try s.describeFile(f.a(), "nope", null, "T", null, false, false, &audit)));
}

test "describeFile: the audit names the ecu as given when refused and upper-cased when allowed" {
    const f = try Fixture.init();
    defer f.deinit();
    const s = f.service();
    var audit: Audit = .{};
    const refusal = try failed(try s.describeFile(f.a(), "e-60", null, "T", null, false, false, &audit));
    try expectFailure("job_not_allowed", "The job policy refuses this job (rule shape.ecu).", refusal);
    try expectString("e-60", refusal.details, "ecu");
    try expectString("_TABLE", refusal.details, "job");
    try testing.expectEqualStrings("e-60", audit.ecu.?);
    try testing.expectEqualStrings("shape.ecu", audit.rule.?);
    try testing.expectEqualStrings("_TABLE", audit.job.?);

    audit = .{};
    _ = try ok(try s.describeFile(f.a(), "testecu", null, null, null, false, false, &audit));
    try testing.expectEqualStrings("TESTECU", audit.ecu.?);
    try testing.expectEqual(null, audit.rule);
}

test "results serialise with explicit nulls" {
    const f = try Fixture.init();
    defer f.deinit();
    const s = f.service();
    var audit: Audit = .{};
    const r = try ok(try s.describe(f.a(), "TESTECU", "STEUERN_X", null, true, &audit));
    const json = try std.json.Stringify.valueAlloc(f.a(), r, .{});
    try testing.expect(std.mem.indexOf(u8, json, "\"comment\":null,\"descriptionHash\":null,") != null);
}
