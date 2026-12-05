//! `ediabasd-run init-census DIR --out FILE`: corpus c. Every `.prg` of DIR (extension in any
//! case) has its INITIALISIERUNG run on the capture interface (no cable, no device: it records
//! what a job asks of it and stops the job at the first call that would reach a car), and one
//! JSON line per file goes to FILE, byte for byte as `census concepts DIR --rows FILE`
//! (dev/census/ConceptCensus.cs) writes the .NET engine's, so that the two files can be compared
//! with `cmp`.
//!
//! As ConceptCensus.RunOne: per file a fresh engine (EdiabasFactory.Create: a fresh capture
//! interface, EcuPath DIR's real path, NoInitForVJobs set), the file's name without its extension
//! resolved and INITIALISIERUNG run, both through `Engine.call` (ruling F9: the one per-job
//! sequence), its result sets read, then the engine closed (Dispose: ENDE, when INITIALISIERUNG
//! succeeded; its calls are the row's too). One shared memory serves the process, as upstream's.
//!
//! The row: `{"file","status","concept","params","calls","error","sets"}`.
//! - `file`: the name as on disk (a name that is not UTF-8 is written as .NET decodes it, each
//!   bad sequence U+FFFD). Rows are sorted by that text's bytes; two names that are not UTF-8
//!   and decode to one text (Linux only: a Mac's volume holds only UTF-8 names) are ordered by
//!   their bytes on disk here, by the folder listing's order in .NET, which sorts the text only
//!   (its OrderBy is stable, and the bytes are gone once decoded). .NET cannot open such a name
//!   either (it opens the decoded text), so the rows differ there anyway.
//! - `status`: the census's. `error` when the name did not resolve, or the job failed with no
//!   EDIABAS error and no stop before it called the interface or set parameters (the file did
//!   not parse); else `ok` when the parameters were set at all (ENDE included), `job_error` when
//!   an EDIABAS error or another failure ended it, `no_xsetpar` when it ran or stopped without
//!   setting them (ruling F11: all four).
//! - `concept`: the first of the last parameters set, null when none; `params` all of them.
//! - `calls`: the capture interface's calls.
//! - `error`: null; `"stopped: MEMBER"` when the capture interface stopped the job at MEMBER
//!   (its CaptureStopException anywhere in .NET's chain: the job's own failure, or one ENDE,
//!   IDENTIFIKATION or a virtual job wrapped, but not a used file's job, whose wrapper drops it);
//!   the EDIABAS error's name (ErrorCodeLast when one is set, else the raised one); or `"failed"`.
//! - `sets`: the job's result sets as `coverage run` writes them (run_jobs.record), [] after a
//!   failure, the Ecu folder as `<ECU>`.
//!
//! An entry that is not a regular file of at least one byte (a folder named `x.prg`, a FIFO, a
//! device, an empty file) or that is a symbolic link, wherever it points, is never opened: its
//! row is status `error`, error `failed`, nothing else. That is the row EdiabasLib gives an empty
//! file, and a link to a file (GetFileType reads the link's own length, FileInfo.Length, and
//! throws "Unable to read file", which is no EDIABAS error); the engine itself loads no link
//! either (README D31). One bad file never ends the run.
//!
//! Names that differ only by letter case (`x.prg` beside `X.PRG`; only a case-sensitive folder,
//! Linux, holds both) each have a row. Here each is the engine's lookup refusing both (README
//! D16: Ambiguous, the open fails), so each row is status `error`, error `failed`. EdiabasLib on
//! Linux reads the file type through the name as spelled and opens the lower-cased name when it
//! exists, so its rows differ there (both rows can be the lower-case file's).
//!
//! FILE must be outside DIR: real paths compared (links resolved, a path that does not exist yet
//! as its folder's real path and its name, a link to nothing as itself), without ASCII case. The
//! file is made, written and renamed at that real path, the one compared (ruling R-outreal): a
//! FILE that is a link is replaced at the link's target, and the new file is made beside the
//! target, never beside the link. So nothing in DIR is written, renamed or deleted, through a link
//! or a hard link either.

const std = @import("std");
const engine = @import("../interp/engine.zig");
const errors = @import("../interp/errors.zig");
const machine = @import("../interp/machine.zig");
const container = @import("../interp/container.zig");
const iface_capture = @import("../interp/iface_capture.zig");
const run_jobs = @import("run_jobs.zig");
const coverage_model = @import("../testing/coverage_model.zig");
const Allocator = std.mem.Allocator;

pub const exit_ok = 0;
pub const exit_error = 1;
pub const exit_usage = 2;

pub const Status = enum { ok, no_xsetpar, job_error, @"error" };

/// One row, every slice in the caller's arena.
pub const Row = struct {
    file: []const u8,
    status: Status,
    concept: ?u32 = null,
    params: []const u32 = &.{},
    calls: []const []const u8 = &.{},
    @"error": ?[]const u8 = null,
    sets: []const []const coverage_model.ResultValue = &.{},
};

const job_init = "INITIALISIERUNG";

/// Runs the census of `dir` and writes its rows to `out`: 0 written, 1 an I/O error, 2 usage
/// (`out` inside `dir`). The reason goes to `err`, and a summary line at the end.
pub fn census(io: std.Io, gpa: Allocator, dir: []const u8, out: []const u8, err: *std.Io.Writer) !u8 {
    return censusJob(io, gpa, dir, out, job_init, err);
}

/// census with another job than INITIALISIERUNG (for the tests, as ConceptCensus.Run's jobName).
pub fn censusJob(io: std.Io, gpa: Allocator, dir: []const u8, out: []const u8, job: []const u8, err: *std.Io.Writer) !u8 {
    var arena_state = std.heap.ArenaAllocator.init(gpa);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    const cwd = std.Io.Dir.cwd();

    var ecu = cwd.openDir(io, dir, .{ .iterate = true }) catch return fail(err, "no such folder: {s}", .{dir});
    defer ecu.close(io);
    // What <ECU> stands for, and the engine's one folder (README D24).
    const ecu_real = ecu.realPathFileAlloc(io, ".", arena) catch |e| return fail(err, "{s}: {s}", .{ dir, @errorName(e) });

    // Before any file is made: FILE outside DIR, through any spelling.
    const out_real = try run_jobs.wouldBe(io, arena, out) orelse return fail(err, "no folder for --out: {s}", .{out});
    if (isInside(ecu_real, out_real)) {
        try err.print("ediabasd-run: --out must be outside the folder it reads: {s}\n", .{out_real});
        try err.flush();
        return exit_usage;
    }
    // From here on the file is reached by out_real only (R-outreal): what was checked is what is
    // written.
    if (cwd.statFile(io, out_real, .{})) |st| {
        if (st.kind == .directory) return fail(err, "cannot write {s}: IsDir", .{out});
    } else |_| {}

    const names = try listPrg(io, arena, ecu);

    var af = cwd.createFileAtomic(io, out_real, .{ .replace = true }) catch |e| return fail(err, "cannot write {s}: {s}", .{ out, @errorName(e) });
    defer af.deinit(io);
    var buf: [64 * 1024]u8 = undefined;
    var fw = af.file.writerStreaming(io, &buf);
    const w = &fw.interface;

    var shared: machine.SharedMemory = .init(gpa);
    defer shared.deinit();
    var counts = std.enums.EnumArray(Status, usize).initFill(0);
    var written: usize = 0;
    for (names) |n| {
        var file_arena = std.heap.ArenaAllocator.init(gpa);
        defer file_arena.deinit();
        const row = censusOne(io, file_arena.allocator(), gpa, &shared, ecu, ecu_real, n, job) catch |e| {
            // Out of memory: the rows before it are kept, and FILE says so.
            fw.interface.flush() catch return fail(err, "{s}: {s}; cannot write {s}: nothing written", .{ n.text, @errorName(e), out });
            af.replace(io) catch return fail(err, "{s}: {s}; cannot write {s}: nothing written", .{ n.text, @errorName(e), out });
            return fail(err, "{s}: {s}; {s} is INCOMPLETE: it holds {d} rows, the files before it", .{ n.text, @errorName(e), out, written });
        };
        writeRow(w, row) catch return fail(err, "cannot write {s}: nothing written", .{out});
        counts.getPtr(row.status).* += 1;
        written += 1;
    }
    w.flush() catch return fail(err, "cannot write {s}: nothing written", .{out});
    af.replace(io) catch |e| return fail(err, "cannot write {s}: {s}; nothing written", .{ out, @errorName(e) });
    try err.print("ediabasd-run: {d} rows written to {s}: ok {d}, no_xsetpar {d}, job_error {d}, error {d}\n", .{
        written,
        out,
        counts.get(.ok),
        counts.get(.no_xsetpar),
        counts.get(.job_error),
        counts.get(.@"error"),
    });
    try err.flush();
    return exit_ok;
}

fn fail(err: *std.Io.Writer, comptime fmt: []const u8, args: anytype) !u8 {
    try err.print("ediabasd-run: " ++ fmt ++ "\n", args);
    try err.flush();
    return exit_error;
}

/// Whether the real path `path` is the folder `dir` or inside it, without ASCII case (a Mac's
/// default volume ignores case; on Linux this refuses more, never less). `dir` ends in a
/// separator only when it is the root, which holds every path.
pub fn isInside(dir: []const u8, path: []const u8) bool {
    if (path.len < dir.len or !std.ascii.eqlIgnoreCase(path[0..dir.len], dir)) return false;
    if (path.len == dir.len) return true;
    if (dir.len > 0 and dir[dir.len - 1] == '/') return true;
    return path[dir.len] == '/';
}

/// A folder entry the census has a row for: its name as on disk, and as the row writes it.
pub const Name = struct { raw: []const u8, text: []const u8 };

/// The entries of `dir` (any kind) whose name's extension, from the last dot, is `.prg` in any
/// case (Path.GetExtension), sorted by their text's bytes, then by the bytes on disk (two names
/// that are not UTF-8 can give one text).
pub fn listPrg(io: std.Io, arena: Allocator, dir: std.Io.Dir) ![]const Name {
    var names: std.ArrayList(Name) = .empty;
    var it = dir.iterate();
    while (try it.next(io)) |entry| {
        if (!isPrg(entry.name)) continue;
        const raw = try arena.dupe(u8, entry.name);
        try names.append(arena, .{ .raw = raw, .text = try textOf(arena, raw) });
    }
    std.mem.sort(Name, names.items, {}, nameBefore);
    return names.items;
}

fn isPrg(name: []const u8) bool {
    const dot = std.mem.lastIndexOfScalar(u8, name, '.') orelse return false;
    return std.ascii.eqlIgnoreCase(name[dot..], ".prg");
}

fn nameBefore(_: void, a: Name, b: Name) bool {
    return switch (std.mem.order(u8, a.text, b.text)) {
        .lt => true,
        .gt => false,
        .eq => std.mem.order(u8, a.raw, b.raw) == .lt,
    };
}

/// A name as .NET reads it from the folder: UTF-8, each ill-formed sequence U+FFFD (maximal
/// subparts, as .NET's and WHATWG's decoders). A Mac's volume holds no other name.
pub fn textOf(arena: Allocator, raw: []const u8) ![]const u8 {
    if (std.unicode.utf8ValidateSlice(raw)) return raw;
    return std.fmt.allocPrint(arena, "{f}", .{std.unicode.fmtUtf8(raw)});
}

/// The members the capture interface stops a job at (CaptureInterface.cs's Stop).
const stop_members = [_][]const u8{ "InterfaceReset", "InterfaceBoot", "TransmitData", "TransmitFrequent", "ReceiveFrequent", "RawData", "LoopTest", "GetPort", "SetPort", "SetProgramVoltage", "SwitchSiRelais" };

const stop_prefix = "capture interface: stopped at '";

/// One file's row (ConceptCensus.RunOne). `gpa` serves the user files' bytes; everything the row
/// holds is in `arena`.
pub fn censusOne(io: std.Io, arena: Allocator, gpa: Allocator, shared: *machine.SharedMemory, ecu: std.Io.Dir, ecu_real: []const u8, name: Name, job: []const u8) !Row {
    // The entry itself, not followed: a link is never opened (README D31).
    const st = ecu.statFile(io, name.raw, .{ .follow_symlinks = false }) catch return notAFile(name);
    if (st.kind != .file or st.size == 0) return notAFile(name);

    const capture = try arena.create(iface_capture.Capture);
    capture.* = .init(arena);
    var cache = std.heap.ArenaAllocator.init(gpa);
    defer cache.deinit();
    var loader: container.DirLoader = .{ .io = io, .dir = ecu, .cache = &cache };
    var engine_arena = std.heap.ArenaAllocator.init(gpa);
    defer engine_arena.deinit();
    var e: engine.Engine = try .init(engine_arena.allocator(), .{
        .gpa = gpa,
        .loader = .dir(&loader),
        .ecu_path = ecu_real,
        .files_io = io,
        .files_dir = ecu,
        .interface = capture.interface(),
        .shared = shared,
        .no_init_for_vjobs = true,
    });
    defer e.deinit();

    // Path.GetFileNameWithoutExtension of the name as on disk.
    const stem = name.raw[0 .. std.mem.lastIndexOfScalar(u8, name.raw, '.') orelse name.raw.len];
    const result = e.call(.{ .sgbd = stem, .job = job }) catch |x| return switch (x) {
        error.OutOfMemory => error.OutOfMemory,
        // No sink is given: nothing writes.
        error.WriteFailed => error.Unexpected,
    };
    // ResolveSgbdFile returned (`parsed`): a failed resolve empties SgbdFileName, and nothing
    // after it does.
    var parsed = result == .ok or e.sgbd_file_name.items.len > 0;
    var row: Row = .{ .file = name.text, .status = .@"error" };
    var stopped = false;
    switch (result) {
        // Read before ENDE runs (R-resultlife): the record's sets, as coverage run's.
        .ok => row.sets = (try run_jobs.record(arena, "", 0, "", "", result, e.errorLast(), &.{}, &.{}, ecu_real)).sets,
        .failure => |f| {
            stopped = isStop(f, capture);
            row.@"error" = if (stopped)
                try std.fmt.allocPrint(arena, "stopped: {s}", .{capture.calls.items[capture.calls.items.len - 1]})
            else switch (f) {
                .raised => |code| try errorName(arena, if (e.errorLast() != .none) e.errorLast() else code),
                .failed, .cancelled, .step_limit => "failed",
            };
            const job_level = stopped or f == .raised;
            if (parsed and !job_level and capture.calls.items.len == 0 and capture.parameter_sets == 0) parsed = false;
        },
    }
    // Dispose: ENDE of the SGBD still open, its failure ignored.
    e.close() catch |x| return switch (x) {
        error.OutOfMemory => error.OutOfMemory,
        error.WriteFailed => error.Unexpected,
    };

    const params = capture.lastCommParameter();
    row.status = if (!parsed)
        .@"error"
    else if (capture.parameter_sets > 0)
        .ok
    else if (result == .failure and !stopped)
        .job_error
    else
        .no_xsetpar;
    if (params) |p| {
        row.params = try arena.dupe(u32, p);
        if (p.len > 0) row.concept = p[0];
    }
    row.calls = try arena.dupe([]const u8, capture.calls.items);
    return row;
}

fn notAFile(name: Name) Row {
    return .{ .file = name.text, .status = .@"error", .@"error" = "failed" };
}

/// Whether .NET's exception chain for this failure holds the capture interface's
/// CaptureStopException: the stop's own failure, or a wrapper that keeps it as its inner
/// exception (ExecuteExitJob, executeIdentJob, executeVJob), after the interface's last call was a
/// stop. A used file's job's wrapper ("SGBD not found") drops it.
fn isStop(f: engine.Failure, capture: *const iface_capture.Capture) bool {
    const message = switch (f) {
        .failed => |m| m,
        .raised, .cancelled, .step_limit => return false,
    };
    if (std.mem.startsWith(u8, message, stop_prefix)) return capture.calls.items.len > 0;
    const wrapper = std.mem.eql(u8, message, engine.exit_wrapper_message) or
        std.mem.eql(u8, message, engine.ident_wrapper_message) or
        std.mem.eql(u8, message, engine.vjob_wrapper_message);
    if (!wrapper or capture.calls.items.len == 0) return false;
    const last = capture.calls.items[capture.calls.items.len - 1];
    for (stop_members) |s| {
        if (std.mem.eql(u8, s, last)) return true;
    }
    return false;
}

/// ErrorCodes.ToString(): the member's name, or the number's digits when it has none.
fn errorName(arena: Allocator, code: errors.Code) ![]const u8 {
    return errors.name(code) orelse try std.fmt.allocPrint(arena, "{d}", .{@intFromEnum(code)});
}

/// One row as `census concepts --rows` writes it (ConceptCensus.RowsText: the records' serializer,
/// camel case, the relaxed encoder), with its newline.
pub fn writeRow(w: *std.Io.Writer, r: Row) !void {
    try w.writeAll("{\"file\":");
    try writeString(w, r.file);
    try w.writeAll(",\"status\":");
    try writeString(w, @tagName(r.status));
    try w.writeAll(",\"concept\":");
    if (r.concept) |c| try w.print("{d}", .{c}) else try w.writeAll("null");
    try w.writeAll(",\"params\":[");
    for (r.params, 0..) |p, i| {
        if (i > 0) try w.writeByte(',');
        try w.print("{d}", .{p});
    }
    try w.writeAll("],\"calls\":[");
    for (r.calls, 0..) |c, i| {
        if (i > 0) try w.writeByte(',');
        try writeString(w, c);
    }
    try w.writeAll("],\"error\":");
    if (r.@"error") |e| try writeString(w, e) else try w.writeAll("null");
    try w.writeAll(",\"sets\":");
    try coverage_model.writeSets(w, r.sets);
    try w.writeAll("}\n");
}

fn writeString(w: *std.Io.Writer, s: []const u8) !void {
    return coverage_model.writeJsonString(w, s, coverage_model.relaxed);
}

// ---- tests ---------------------------------------------------------------------------------

const testing = std.testing;

test "init-census: names are sorted by their text's bytes; a name that is not UTF-8 is written as .NET decodes it" {
    const a = testing.allocator;
    var arena = std.heap.ArenaAllocator.init(a);
    defer arena.deinit();
    const aa = arena.allocator();
    // Maximal subparts: an invalid lead byte, a truncated sequence, and an overlong one.
    try testing.expectEqualStrings("bad\u{FFFD}.prg", try textOf(aa, "bad\xff.prg"));
    try testing.expectEqualStrings("x\u{FFFD}y.prg", try textOf(aa, "x\xe2\x82y.prg"));
    try testing.expectEqualStrings("\u{FFFD}\u{FFFD}.prg", try textOf(aa, "\xc0\xaf.prg"));
    const same = "ok_name.prg";
    try testing.expectEqual(same.ptr, (try textOf(aa, same)).ptr);
    var names = [_]Name{
        .{ .raw = "b.prg", .text = "b.prg" },
        .{ .raw = "B.prg", .text = "B.prg" },
        .{ .raw = "\xff.prg", .text = try textOf(aa, "\xff.prg") },
        .{ .raw = "\xfe.prg", .text = try textOf(aa, "\xfe.prg") },
        .{ .raw = "_.prg", .text = "_.prg" },
        .{ .raw = "\u{e4}.prg", .text = "\u{e4}.prg" },
    };
    std.mem.sort(Name, &names, {}, nameBefore);
    const want = [_][]const u8{ "B.prg", "_.prg", "b.prg", "\u{e4}.prg", "\xfe.prg", "\xff.prg" };
    for (names, want) |n, raw| try testing.expectEqualStrings(raw, n.raw);
    try testing.expect(isPrg("x.PRG") and isPrg(".prg") and isPrg("a.b.Prg"));
    try testing.expect(!isPrg("x.grp") and !isPrg("x.prg ") and !isPrg("prg"));
}

test "init-census: isInside compares without case, and a folder whose name only starts the same is outside" {
    try testing.expect(isInside("/a/Ecu", "/a/Ecu"));
    try testing.expect(isInside("/a/Ecu", "/A/ecu/x.jsonl"));
    try testing.expect(!isInside("/a/Ecu", "/a/Ecu2/x.jsonl"));
    try testing.expect(!isInside("/a/Ecu", "/a"));
    try testing.expect(isInside("/", "/x"));
}

test "init-census: a capture stop is \"stopped: MEMBER\", not the exception's text; an EDIABAS error is its name" {
    // ConceptCensusTests' A_capture_stop_is_stopped_with_the_member_not_the_exception_text and
    // An_EDIABAS_error_is_its_name: cmd_test2's TEST_IFACE_FLAGS sets the parameters, then stops
    // at its first send; cmd_test1 has no NO_SUCH_JOB.
    const io = testing.io;
    var src = try @import("../testing/ecu.zig").openTestEcu(io);
    defer src.close(io);
    const ecu_real = try src.realPathFileAlloc(io, ".", testing.allocator);
    defer testing.allocator.free(ecu_real);
    var shared: machine.SharedMemory = .init(testing.allocator);
    defer shared.deinit();
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();

    const stop = try censusOne(io, a, testing.allocator, &shared, src, ecu_real, .{ .raw = "cmd_test2.prg", .text = "cmd_test2.prg" }, "TEST_IFACE_FLAGS");
    try testing.expectEqual(Status.ok, stop.status);
    try testing.expectEqualStrings("stopped: TransmitData", stop.@"error".?);
    try testing.expectEqualStrings("TransmitData", stop.calls[stop.calls.len - 1]);
    try testing.expectEqual(@as(?u32, 0x010F), stop.concept);
    try testing.expectEqual(@as(usize, 0), stop.sets.len);

    const raised = try censusOne(io, a, testing.allocator, &shared, src, ecu_real, .{ .raw = "cmd_test1.prg", .text = "cmd_test1.prg" }, "NO_SUCH_JOB");
    try testing.expectEqual(Status.job_error, raised.status);
    try testing.expectEqualStrings("EDIABAS_SYS_0008", raised.@"error".?);
}
