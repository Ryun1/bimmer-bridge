//! Reads an EDIABAS object file (BEST/2 SGBD, a `.prg` or a group `.grp`) without EDIABAS: the
//! job names, their descriptions, arguments and results, and the tables. Nothing here runs code
//! from the file or touches the cable; it only reads bytes. A port of
//! reference/engine/Core/SgbdFile.cs, with its limits, its order of checks and its messages.
//!
//! Layout (docs/api.md "Describe from the file"): the file starts with `@EDIABAS OBJECT`; the
//! header is plain, and from 0xA0 on every byte is XOR 0xF7. Three header fields hold offsets:
//! 0x84 the table index, 0x88 the job table, 0x90 the info section.
//!
//! - Job table: a plain int32 count, then 0x44-byte entries (name, NUL-padded to 0x40, then the
//!   int32 offset of the job's code).
//! - Info section (none when its header offset is negative, as EDIABAS reads it; the jobs then
//!   have no descriptions): a plain int32 length, then that many bytes of Windows-1252 text, one
//!   `KEY:value` per line: the file's own lines (`ECU:`, `REVISION:`, ...), then per job
//!   `JOBNAME:`, `JOBCOMMENT:`, `ARG:`/`ARGTYPE:`/`ARGCOMMENT:` and
//!   `RESULT:`/`RESULTTYPE:`/`RESULTCOMMENT:`.
//! - Table index: an int32 count (XORed, unlike the two above), then 0x50-byte entries (name,
//!   NUL-padded to 0x40; int32 offset of the cells; int32 unused; int32 columns; int32 rows).
//!   The cells are NUL-terminated strings, the column names first, then row by row.
//!
//! Empty comment lines are dropped, as the agent drops empty values of `_JOBCOMMENTS`,
//! `_ARGUMENTS` and `_RESULTS`, so a description reads exactly as EDIABAS gives it.
//! Names are compared as .NET's OrdinalIgnoreCase compares them, with win1252.zig's casing.

const std = @import("std");
const win1252 = @import("win1252.zig");
const test_ecu = @import("testing/ecu.zig");
const Allocator = std.mem.Allocator;

pub const xor: u8 = 0xF7;
pub const plain_header = 0xA0;
pub const magic = "@EDIABAS OBJECT";

/// Larger than any SGBD seen (the E61's largest is about 2.5 MB).
pub const max_file_bytes = 32 * 1024 * 1024;

const job_entry = 0x44;
const table_entry = 0x50;
const name_field = 0x40;

/// Plenty for any real file; a corrupt count must not allocate without bound.
const max_jobs = 20000;
const max_tables = 20000;
const max_cells = 4_000_000;

pub const Error = error{ NotSgbd, OutOfMemory };

/// Why parse() or table() gave NotSgbd, in the reference's words.
pub const Diagnostic = struct { message: []const u8 = "" };

/// An argument or a result of a job, as the file describes it.
pub const Parameter = struct { name: []const u8, type: ?[]const u8, comment: []const []const u8 };

/// One job: its name in the job table and its description (the `JOBCOMMENT` lines, arguments
/// and results) from the info section, read as the VM agent's SgbdFile.cs reads it.
pub const Job = struct {
    name: []const u8,
    comment: []const []const u8,
    arguments: []const Parameter,
    results: []const Parameter,
    /// P5-R14: EdiabasLib's own reading of the info section (EdiabasNet.ReadDescriptions,
    /// _JOBCOMMENTS and _ARGUMENTS, through JobDescriptions.IgnoreCase), which the reference's
    /// run-time screen reads, gives this job other description lines or other argument rows
    /// than `comment` and `arguments`. The run-time screen refuses such a job (job_screen.Files
    /// answers that it has no description); describe never reads this. Null when the file was
    /// parsed as `.described`, which does not make the comparison: the screen takes null as true.
    screen_differs: ?bool = null,
};

/// How much of a file `parseAs` reads.
pub const Reading = enum {
    /// The file as describe shows it. EdiabasLib's reading of the info section is not made,
    /// and every job's `screen_differs` is null.
    described,
    /// That, and each job's `screen_differs` (P5-R14), for the run-time screen: a second pass
    /// over the info section, about twice the work of the rest of the parse on a large file.
    screened,
};

pub const InfoLine = struct { key: []const u8, value: []const u8 };

/// One table: its column names and rows, every cell as text.
pub const Table = struct { name: []const u8, columns: []const []const u8, rows: []const []const []const u8 };

const CodeRange = struct { start: usize, end: usize };
const TableEntry = struct { name: []const u8, offset: usize, columns: usize, rows: usize };

pub const File = struct {
    /// The file's own lines before the first job (`ECU`, `ORIGIN`, `REVISION`, `AUTHOR`,
    /// `ECUCOMMENT`, ...), in file order.
    info: []const InfoLine,
    /// In job-table order, which is the order EDIABAS's `_JOBS` gives.
    jobs: []const Job,
    /// In file order; of names equal but for case, the first only.
    table_names: []const []const u8,

    // What jobCode() and table() read: the file, each job's code range (parallel to `jobs`)
    // and the table index (parallel to `table_names`).
    data: []const u8,
    code_ranges: []const CodeRange,
    table_index: []const TableEntry,

    /// A job by name, case-insensitively, else null.
    pub fn job(self: *const File, name: []const u8) ?*const Job {
        const i = self.jobIndex(name) orelse return null;
        return &self.jobs[i];
    }

    /// The first value of an info key such as `ECU` or `REVISION`, case-insensitively, else null.
    pub fn infoValue(self: *const File, key: []const u8) ?[]const u8 {
        for (self.info) |line| {
            if (win1252.eqlIgnoreCase(line.key, key)) return line.value;
        }
        return null;
    }

    /// The code of a job, decoded: the bytes from the job's code offset to the next greater
    /// distinct offset among all jobs, else to the job table. Jobs that share an offset share
    /// the bytes. Empty for an unknown name. parse() checked every offset, so the range fits
    /// the file. Only reads bytes; nothing is run.
    pub fn jobCode(self: *const File, arena: Allocator, name: []const u8) Allocator.Error![]u8 {
        const i = self.jobIndex(name) orelse return arena.alloc(u8, 0);
        const r = self.code_ranges[i];
        if (r.end <= r.start) return arena.alloc(u8, 0);
        var diag: Diagnostic = .{};
        const reader: Reader = .{ .data = self.data, .arena = arena, .diag = &diag };
        return reader.bytes(r.start, r.end - r.start) catch |e| switch (e) {
            error.OutOfMemory => error.OutOfMemory,
            error.NotSgbd => unreachable,
        };
    }

    /// A table by name, case-insensitively, else null. NotSgbd when its cells run past the end
    /// of the file.
    pub fn table(self: *const File, arena: Allocator, name: []const u8, diag: *Diagnostic) Error!?Table {
        const entry = for (self.table_index) |*e| {
            if (win1252.eqlIgnoreCase(e.name, name)) break e;
        } else return null;

        var cells: Cells = .{
            .reader = .{ .data = self.data, .arena = arena, .diag = diag },
            .table_name = entry.name,
            .pos = entry.offset,
        };
        // Every cell is at least its NUL, so cells that cannot fit in the bytes after the
        // offset run past the end of the file, as reading them would find; refused before
        // anything is allocated for them. readTableIndex bounded the count by max_cells.
        if (entry.columns * (entry.rows + 1) > self.data.len - entry.offset) {
            return cells.reader.fail("table {s} runs past the end of the file", .{entry.name});
        }
        // Grown as cells are read, so a corrupt count fails at the end of the file rather
        // than allocating up front.
        var columns: std.ArrayList([]const u8) = .empty;
        for (0..entry.columns) |_| try columns.append(arena, try cells.next());
        var rows: std.ArrayList([]const []const u8) = .empty;
        for (0..entry.rows) |_| {
            const row = try arena.alloc([]const u8, entry.columns);
            for (row) |*cell| cell.* = try cells.next();
            try rows.append(arena, row);
        }
        return .{ .name = entry.name, .columns = columns.items, .rows = rows.items };
    }

    fn jobIndex(self: *const File, name: []const u8) ?usize {
        // Job names are ASCII (the job table's check), so ASCII casing is .NET's here.
        for (self.jobs, 0..) |j, i| {
            if (std.ascii.eqlIgnoreCase(j.name, name)) return i;
        }
        return null;
    }
};

/// A table's NUL-terminated cells, read one after another.
const Cells = struct {
    reader: Reader,
    table_name: []const u8,
    pos: usize,

    fn next(c: *Cells) Error![]const u8 {
        var end = c.pos;
        while (c.reader.plainByte(end)) |b| : (end += 1) {
            if (b == 0) break;
        } else return c.reader.fail("table {s} runs past the end of the file", .{c.table_name});
        const s = try c.reader.text(c.pos, end - c.pos);
        c.pos = end + 1;
        return s;
    }
};

/// Parses the job table and the info section, and indexes the tables. NotSgbd, with the reason
/// in `diag`, on anything that is not an SGBD file of this layout. All text is UTF-8, decoded
/// from Windows-1252, and lives in `arena`. `data` must outlive the File. The `.screened`
/// reading: every job's `screen_differs` is worked out.
pub fn parse(arena: Allocator, data: []const u8, diag: *Diagnostic) Error!File {
    return parseAs(arena, data, diag, .screened);
}

/// parse, reading as much as `reading` says. A file is an SGBD, or is not, for both alike: the
/// pass `.described` leaves out only fails for want of memory.
pub fn parseAs(arena: Allocator, data: []const u8, diag: *Diagnostic, reading: Reading) Error!File {
    const r: Reader = .{ .data = data, .arena = arena, .diag = diag };
    if (data.len > max_file_bytes) return r.fail("the file is larger than {d} bytes", .{max_file_bytes});
    if (!r.isObjectFile()) return r.fail("not an EDIABAS object file", .{});

    const job_table = try readJobNames(r);
    const ranges = try codeRanges(arena, job_table.code_offsets, job_table.at);
    var described: Described = .{};
    var info_bytes: []const u8 = &.{};
    const info = try readInfo(r, &described, &info_bytes);
    const index = try readTableIndex(r);

    // Every job in the table, in table order, with its description; a job the info section
    // does not describe has none.
    const jobs = try arena.alloc(Job, job_table.names.len);
    for (jobs, job_table.names) |*j, name| {
        const key = try foldAlloc(arena, name);
        j.* = if (described.map.get(key)) |d|
            .{ .name = name, .comment = d.comment, .arguments = d.arguments, .results = d.results }
        else
            .{ .name = name, .comment = &.{}, .arguments = &.{}, .results = &.{} };
    }
    switch (reading) {
        .described => {},
        .screened => {
            var steps: usize = 0;
            try markScreenDiffers(arena, info_bytes, jobs, &steps);
        },
    }

    const table_names = try arena.alloc([]const u8, index.len);
    for (table_names, index) |*n, e| n.* = e.name;
    return .{
        .info = info,
        .jobs = jobs,
        .table_names = table_names,
        .data = data,
        .code_ranges = ranges,
        .table_index = index,
    };
}

const JobTable = struct { names: []const []const u8, code_offsets: []const usize, at: usize };

fn readJobNames(r: Reader) Error!JobTable {
    const at = try r.offset(0x88, "job table");
    const count = try r.plainInt(at, "job count");
    if (count < 0 or count > max_jobs or @as(i64, @intCast(at)) + 4 + @as(i64, count) * job_entry > r.data.len) {
        return r.fail("job count {d} does not fit the file", .{count});
    }

    const n: usize = @intCast(count);
    const names = try r.arena.alloc([]const u8, n);
    const offsets = try r.arena.alloc(usize, n);
    for (0..n) |i| {
        const e = at + 4 + i * job_entry;
        const name = try r.name(e);
        if (!plainName(name)) return r.fail("job table entry {d} is not a job name", .{i});
        names[i] = name;
        const offset = try r.xorInt(e + name_field, "job code offset");
        if (offset < plain_header or offset >= at) return r.fail("job table entry {d} is not a job", .{i});
        offsets[i] = @intCast(offset);
    }
    return .{ .names = names, .code_offsets = offsets, .at = at };
}

/// A job's code runs to the next greater distinct offset, else to the job table.
fn codeRanges(arena: Allocator, offsets: []const usize, job_table_at: usize) Allocator.Error![]CodeRange {
    const sorted = try arena.dupe(usize, offsets);
    std.mem.sort(usize, sorted, {}, std.sort.asc(usize));
    const ranges = try arena.alloc(CodeRange, offsets.len);
    for (ranges, offsets) |*range, o| {
        const next = std.sort.upperBound(usize, sorted, o, orderUsize);
        range.* = .{ .start = o, .end = if (next < sorted.len) sorted[next] else job_table_at };
    }
    return ranges;
}

fn orderUsize(a: usize, b: usize) std.math.Order {
    return std.math.order(a, b);
}

/// What EDIABAS takes as a job name; anything else means the offsets are wrong.
fn plainName(s: []const u8) bool {
    if (s.len == 0 or s.len > name_field) return false;
    for (s) |c| {
        if (!std.ascii.isAlphanumeric(c) and c != '_') return false;
    }
    return true;
}

const Description = struct { comment: []const []const u8, arguments: []const Parameter, results: []const Parameter };

/// The info section's job descriptions, keyed by the folded job name; the first of a name wins.
const Described = struct {
    map: std.StringHashMapUnmanaged(Description) = .empty,
};

const Row = struct { name: []const u8, type: ?[]const u8 = null, comment: std.ArrayList([]const u8) = .empty };

/// The description being read, from one `JOBNAME:` line to the next.
const Open = struct {
    name: []const u8,
    comment: std.ArrayList([]const u8) = .empty,
    args: std.ArrayList(Row) = .empty,
    results: std.ArrayList(Row) = .empty,
    current: enum { none, args, results } = .none,

    fn currentRows(o: *Open) ?*std.ArrayList(Row) {
        return switch (o.current) {
            .none => null,
            .args => &o.args,
            .results => &o.results,
        };
    }
};

/// `bytes` is set to the info section's bytes as stored (XOR undone, not yet decoded), for
/// markScreenDiffers.
fn readInfo(r: Reader, described: *Described, bytes: *[]const u8) Error![]const InfoLine {
    const a = r.arena;
    // No info section (EdiabasNet.ReadDescriptions does the same): no lines, and every job is
    // undescribed.
    if (r.headerInt(0x90) < 0) return &.{};
    const at = try r.offset(0x90, "info section");
    const length = try r.plainInt(at, "info length");
    if (length < 0 or @as(i64, @intCast(at)) + 4 + length > r.data.len) {
        return r.fail("info length {d} does not fit the file", .{length});
    }

    bytes.* = try r.bytes(at + 4, @intCast(length));
    const text = try win1252.decodeAlloc(a, bytes.*);
    var head: std.ArrayList(InfoLine) = .empty;
    var open: ?Open = null;
    var lines = std.mem.splitScalar(u8, text, '\n');
    while (lines.next()) |raw| {
        const line = std.mem.trimEnd(u8, raw, "\r\x00");
        const colon = std.mem.indexOfScalar(u8, line, ':') orelse continue;
        if (colon == 0) continue;

        const key = line[0..colon];
        const value = line[colon + 1 ..];
        if (std.mem.eql(u8, key, "JOBNAME")) {
            try close(a, described, open);
            open = .{ .name = win1252.trim(value) };
            continue;
        }

        const o = if (open) |*o| o else {
            try head.append(a, .{ .key = key, .value = value });
            continue;
        };

        if (std.mem.eql(u8, key, "JOBCOMMENT")) {
            try addLine(a, &o.comment, value);
        } else if (std.mem.eql(u8, key, "ARG")) {
            o.current = .args;
            try o.args.append(a, .{ .name = value });
        } else if (std.mem.eql(u8, key, "RESULT")) {
            o.current = .results;
            try o.results.append(a, .{ .name = value });
        } else if (std.mem.eql(u8, key, "ARGTYPE") or std.mem.eql(u8, key, "RESULTTYPE")) {
            if (lastRow(o, if (key[0] == 'A') .args else .results)) |row| row.type = value;
        } else if (std.mem.eql(u8, key, "ARGCOMMENT") or std.mem.eql(u8, key, "RESULTCOMMENT")) {
            if (lastRow(o, if (key[0] == 'A') .args else .results)) |row| try addLine(a, &row.comment, value);
        }
    }

    try close(a, described, open);
    return head.items;
}

/// The last row of `want`, when it is the list the last `ARG:`/`RESULT:` line added to.
fn lastRow(o: *Open, want: @FieldType(Open, "current")) ?*Row {
    if (o.current != want) return null;
    const rows = o.currentRows().?;
    if (rows.items.len == 0) return null;
    return &rows.items[rows.items.len - 1];
}

/// Files the open description; the first description of a name wins, as a repeated job name
/// would in EDIABAS.
fn close(a: Allocator, described: *Described, open: ?Open) Allocator.Error!void {
    const o = open orelse return;
    const gop = try described.map.getOrPut(a, try foldAlloc(a, o.name));
    if (gop.found_existing) return;
    gop.value_ptr.* = .{ .comment = o.comment.items, .arguments = try freeze(a, o.args.items), .results = try freeze(a, o.results.items) };
}

/// EdiabasNet.ReadDescriptions' record: a line ends at its newline or after 1,098 bytes.
const upstream_record = 1098;

/// A description block as EdiabasLib reads it: the name after `JOBNAME:` as written, and its
/// lines (the `JOBNAME:` line first) as written, CR and NUL kept.
const UpstreamBlock = struct { name: []const u8, lines: std.ArrayList([]const u8) = .empty };

/// What EdiabasLib's _JOBCOMMENTS and _ARGUMENTS give the reference's screen for one block: the
/// JOBCOMMENT values it can read, and per ARG row the name it can read ("" for none) and the
/// ARGCOMMENT values it can read; empty values dropped, as the screen drops them.
const UpstreamView = struct { comment: []const []const u8, rows: []const UpstreamRow };
const UpstreamRow = struct { name: []const u8, comment: std.ArrayList([]const u8) = .empty };

/// P5-R14: sets `screen_differs` on each job whose description lines or argument rows, as
/// EdiabasLib reads `bytes` (the info section), are not exactly `comment` and `arguments` (the
/// names and comment lines), as readInfo read them. EdiabasLib's reading, step by step:
///  - EdiabasNet.ReadDescriptions: a line ends at a newline (not kept) or after 1,098 bytes
///    (all kept, a newline among them included, and the rest of the line is a line of its
///    own); a last line without a newline is never read; CR and NUL stay in the line. Each line
///    is decoded from Windows-1252 on its own. A line starting `JOBNAME:` without case starts
///    a block, named by the rest of the line as written; the first block of a name wins.
///  - JobDescriptions.IgnoreCase: of names that differ only in case, the one in upper case
///    wins, else the first. A job is found by its name without case. Job names are ASCII (the
///    job table's check) and no Windows-1252 character upper-cases to ASCII, so only an ASCII
///    block name can match one, and ASCII casing is .NET's there.
///  - VJobJobComments and VJobJobArgs: a line's key is the text before its first `:`, matched
///    without case, but the result is named by the key as written, and the getters look a name
///    up in upper case (NativeEdiabasApi.Data), so only a key written in upper case is read.
///    `ARG` in any case starts a row; ARGCOMMENT joins the last row, whatever came between.
///  - EdiabasService.ReadDescription and ReadParameterRows drop empty values.
/// Linear: one pass over the bytes, one over the blocks, each block's lines read at most once
/// (a block is read once for all jobs that find it), one lookup per job. `steps` counts those
/// steps, for the tests.
fn markScreenDiffers(a: Allocator, bytes: []const u8, jobs: []Job, steps: *usize) Allocator.Error!void {
    var blocks: std.ArrayList(UpstreamBlock) = .empty;
    var start: usize = 0;
    for (bytes, 0..) |b, i| {
        const end = if (i + 1 - start >= upstream_record) i + 1 else if (b == '\n') i else continue;
        const line = try win1252.decodeAlloc(a, bytes[start..end]);
        start = i + 1;
        steps.* += 1;
        if (line.len >= "JOBNAME:".len and std.ascii.eqlIgnoreCase(line[0.."JOBNAME:".len], "JOBNAME:")) {
            try blocks.append(a, .{ .name = line["JOBNAME:".len..] });
        }
        if (blocks.items.len > 0) try blocks.items[blocks.items.len - 1].lines.append(a, line);
    }

    // JobComments (the first block of a name as written), then IgnoreCase: by the ASCII
    // upper-case name, the block whose name is in upper case, else the first.
    const Chosen = struct { first: usize, upper: ?usize = null };
    var written: std.StringHashMapUnmanaged(void) = .empty;
    var by_name: std.StringHashMapUnmanaged(Chosen) = .empty;
    for (blocks.items, 0..) |block, i| {
        steps.* += 1;
        if ((try written.getOrPut(a, block.name)).found_existing) continue;
        const slot = try by_name.getOrPut(a, try std.ascii.allocUpperString(a, block.name));
        if (!slot.found_existing) slot.value_ptr.* = .{ .first = i };
        if (!hasAsciiLower(block.name)) slot.value_ptr.upper = i;
    }

    const views = try a.alloc(?UpstreamView, blocks.items.len);
    @memset(views, null);
    for (jobs) |*j| {
        steps.* += 1;
        const chosen = by_name.get(try std.ascii.allocUpperString(a, j.name));
        const view: UpstreamView = if (chosen) |c| blk: {
            const i = c.upper orelse c.first;
            if (views[i] == null) views[i] = try upstreamView(a, blocks.items[i].lines.items, steps);
            break :blk views[i].?;
        } else .{ .comment = &.{}, .rows = &.{} };
        j.screen_differs = !sameLines(view.comment, j.comment) or !sameRows(view.rows, j.arguments);
    }
}

fn hasAsciiLower(s: []const u8) bool {
    for (s) |c| {
        if (std.ascii.isLower(c)) return true;
    }
    return false;
}

fn upstreamView(a: Allocator, lines: []const []const u8, steps: *usize) Allocator.Error!UpstreamView {
    var comment: std.ArrayList([]const u8) = .empty;
    var rows: std.ArrayList(UpstreamRow) = .empty;
    for (lines) |line| {
        steps.* += 1;
        const colon = std.mem.indexOfScalar(u8, line, ':') orelse continue;
        const key = line[0..colon];
        const value = line[colon + 1 ..];
        const readable = value.len > 0 and !hasAsciiLower(key);
        if (std.ascii.eqlIgnoreCase(key, "JOBCOMMENT")) {
            if (readable) try comment.append(a, value);
        } else if (std.ascii.eqlIgnoreCase(key, "ARG")) {
            try rows.append(a, .{ .name = if (readable) value else "" });
        } else if (std.ascii.eqlIgnoreCase(key, "ARGCOMMENT")) {
            if (readable and rows.items.len > 0) try rows.items[rows.items.len - 1].comment.append(a, value);
        }
    }
    return .{ .comment = comment.items, .rows = rows.items };
}

fn sameLines(x: []const []const u8, y: []const []const u8) bool {
    if (x.len != y.len) return false;
    for (x, y) |p, q| {
        if (!std.mem.eql(u8, p, q)) return false;
    }
    return true;
}

fn sameRows(upstream: []const UpstreamRow, own: []const Parameter) bool {
    if (upstream.len != own.len) return false;
    for (upstream, own) |u, o| {
        if (!std.mem.eql(u8, u.name, o.name) or !sameLines(u.comment.items, o.comment)) return false;
    }
    return true;
}

fn freeze(a: Allocator, rows: []const Row) Allocator.Error![]const Parameter {
    const out = try a.alloc(Parameter, rows.len);
    for (out, rows) |*p, row| p.* = .{ .name = row.name, .type = row.type, .comment = row.comment.items };
    return out;
}

fn addLine(a: Allocator, lines: *std.ArrayList([]const u8), value: []const u8) Allocator.Error!void {
    if (value.len > 0) try lines.append(a, value);
}

fn readTableIndex(r: Reader) Error![]const TableEntry {
    const at = try r.offset(0x84, "table index");
    const count = try r.xorInt(at, "table count");
    if (count < 0 or count > max_tables or @as(i64, @intCast(at)) + 4 + @as(i64, count) * table_entry > r.data.len) {
        return r.fail("table count {d} does not fit the file", .{count});
    }

    var index: std.ArrayList(TableEntry) = .empty;
    var seen: std.StringHashMapUnmanaged(void) = .empty;
    for (0..@intCast(count)) |i| {
        const e = at + 4 + i * table_entry;
        const name = try r.name(e);
        const offset = try r.xorInt(e + name_field, "table offset");
        const columns = try r.xorInt(e + name_field + 8, "table columns");
        const rows = try r.xorInt(e + name_field + 12, "table rows");
        // Rows without columns hold no cells, so their count is bounded by nothing in the file.
        if (name.len == 0 or offset < plain_header or offset >= r.data.len or columns < 0 or rows < 0 or
            columns > max_cells or rows > max_cells or @as(i64, columns) * (@as(i64, rows) + 1) > max_cells or
            (columns == 0 and rows > 0))
        {
            return r.fail("table index entry {d} is not a table", .{i});
        }

        const gop = try seen.getOrPut(r.arena, try foldAlloc(r.arena, name));
        if (gop.found_existing) continue;
        try index.append(r.arena, .{ .name = name, .offset = @intCast(offset), .columns = @intCast(columns), .rows = @intCast(rows) });
    }
    return index.items;
}

/// `utf8` with every code point upper-cased by win1252.zig's table (others kept): two names
/// fold to the same bytes exactly when win1252.eqlIgnoreCase holds between them.
fn foldAlloc(a: Allocator, utf8: []const u8) Allocator.Error![]u8 {
    var out: std.ArrayList(u8) = .empty;
    var it = std.unicode.Utf8View.initUnchecked(utf8).iterator();
    while (it.nextCodepoint()) |cp| {
        var buf: [4]u8 = undefined;
        const n = std.unicode.utf8Encode(win1252.upper(cp) orelse cp, &buf) catch unreachable;
        try out.appendSlice(a, buf[0..n]);
    }
    return out.items;
}

/// Bounds-checked reads of the file, decoding the XOR as it goes. Every read of the file's
/// bytes goes through here.
const Reader = struct {
    data: []const u8,
    arena: Allocator,
    diag: *Diagnostic,

    fn fail(r: Reader, comptime fmt: []const u8, args: anytype) Error {
        r.diag.message = std.fmt.allocPrint(r.arena, fmt, args) catch return error.OutOfMemory;
        return error.NotSgbd;
    }

    /// At least the plain header, starting with the magic.
    fn isObjectFile(r: Reader) bool {
        return r.data.len >= plain_header and std.mem.eql(u8, r.data[0..magic.len], magic);
    }

    /// The header field at `header_field` (inside the plain header) as an offset into the file
    /// with room for an int32 there.
    fn offset(r: Reader, comptime header_field: usize, what: []const u8) Error!usize {
        const v = r.headerInt(header_field);
        if (v < plain_header or @as(i64, v) + 4 > r.data.len) {
            return r.fail("the {s} offset {d} is outside the file", .{ what, v });
        }
        return @intCast(v);
    }

    /// The int32 at `header_field`, inside the plain header (isObjectFile checked its length).
    fn headerInt(r: Reader, comptime header_field: usize) i32 {
        comptime std.debug.assert(header_field + 4 <= plain_header);
        return std.mem.readInt(i32, r.data[header_field..][0..4], .little);
    }

    fn plainInt(r: Reader, at: usize, what: []const u8) Error!i32 {
        if (at + 4 > r.data.len) return r.fail("the {s} is outside the file", .{what});
        return std.mem.readInt(i32, r.data[at..][0..4], .little);
    }

    fn xorInt(r: Reader, at: usize, what: []const u8) Error!i32 {
        if (at < plain_header or at + 4 > r.data.len) return r.fail("the {s} is outside the file", .{what});
        var buf: [4]u8 = undefined;
        for (&buf, r.data[at..][0..4]) |*d, s| d.* = s ^ xor;
        return std.mem.readInt(i32, &buf, .little);
    }

    /// The byte at `i` with the XOR undone, or null past the end.
    fn plainByte(r: Reader, i: usize) ?u8 {
        if (i >= r.data.len) return null;
        return if (i < plain_header) r.data[i] else r.data[i] ^ xor;
    }

    /// A NUL-padded name field, up to its first NUL, decoded.
    fn name(r: Reader, at: usize) Error![]u8 {
        var buf: [name_field]u8 = undefined;
        try r.decodeInto(at, &buf);
        const n = std.mem.indexOfScalar(u8, &buf, 0) orelse buf.len;
        return win1252.decodeAlloc(r.arena, buf[0..n]);
    }

    fn text(r: Reader, at: usize, length: usize) Error![]u8 {
        return win1252.decodeAlloc(r.arena, try r.bytes(at, length));
    }

    fn bytes(r: Reader, at: usize, length: usize) Error![]u8 {
        try r.check(at, length);
        const out = try r.arena.alloc(u8, length);
        r.decodeInto(at, out) catch unreachable;
        return out;
    }

    fn decodeInto(r: Reader, at: usize, out: []u8) Error!void {
        try r.check(at, out.len);
        for (out, r.data[at..][0..out.len]) |*d, s| d.* = s ^ xor;
    }

    fn check(r: Reader, at: usize, length: usize) Error!void {
        if (at < plain_header or at + length > r.data.len) return r.fail("a field runs past the end of the file", .{});
    }
};

// Tests: a port of reference/engine/Core.Tests/SgbdFileTests.cs, and more.

const testing = std.testing;
const SgbdBuilder = @import("testing/sgbd_builder.zig").SgbdBuilder;

fn sample(a: std.mem.Allocator) []u8 {
    var b: SgbdBuilder = .init(a);
    return b.info("ECU:ME9.2.2 TUE fuer NG-Motoren \nREVISION:5.003\n")
        .job("INFO", "JOBCOMMENT:Information SGBD\nRESULT:ECU\nRESULTTYPE:string\nRESULTCOMMENT:Steuergerät im Klartext\n", null)
        .job(
            "FS_LESEN_DETAIL",
            "JOBCOMMENT:Fehlerspeicher lesen (ein Fehler / alle Details)\nJOBCOMMENT:\nJOBCOMMENT:KWP2000: $17\n" ++
                "ARG:F_CODE\nARGTYPE:int\nARGCOMMENT:gewaehlter Fehlercode\n" ++
                "RESULT:F_UW_ANZ\nRESULTTYPE:int\nRESULTCOMMENT:Anzahl der Umweltbedingungen\nRESULTCOMMENT:\nRESULTCOMMENT:(long) F_UWi_NR\n" ++
                "RESULT:JOB_STATUS\nRESULTTYPE:string\n",
            null,
        )
        .bareJob("STEUERN_X")
        .table("FORTTEXTE", &.{ &.{ "ORT", "ORTTEXT" }, &.{ "0x2DED", "CDKPMRUHV - Powermanagement, Ruhestromüberwachung" }, &.{ "0xFFFF", "unbekannter Fehlerort" } })
        .table("LEER", &.{&.{"A"}})
        .build();
}

fn expectStrings(expected: []const []const u8, actual: []const []const u8) !void {
    try testing.expectEqual(expected.len, actual.len);
    for (expected, actual) |e, a| try testing.expectEqualStrings(e, a);
}

fn expectNotSgbd(a: std.mem.Allocator, data: []const u8, message: []const u8) !void {
    var diag: Diagnostic = .{};
    try testing.expectError(error.NotSgbd, parse(a, data, &diag));
    try testing.expectEqualStrings(message, diag.message);
}

fn putInt(data: []u8, at: usize, v: i32) void {
    std.mem.writeInt(i32, data[at..][0..4], v, .little);
}

fn putXorInt(data: []u8, at: usize, v: i32) void {
    putInt(data, at, v ^ @as(i32, @bitCast(@as(u32, 0xF7F7F7F7))));
}

fn headerInt(data: []const u8, at: usize) usize {
    return @intCast(std.mem.readInt(i32, data[at..][0..4], .little));
}

test "reads the file lines jobs arguments and results" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var diag: Diagnostic = .{};
    const f = try parse(a, sample(a), &diag);

    try testing.expectEqualStrings("ME9.2.2 TUE fuer NG-Motoren ", f.infoValue("ecu").?);
    try testing.expectEqualStrings("5.003", f.infoValue("REVISION").?);
    try testing.expectEqual(3, f.jobs.len);
    for ([_][]const u8{ "INFO", "FS_LESEN_DETAIL", "STEUERN_X" }, f.jobs) |e, j| try testing.expectEqualStrings(e, j.name);

    const d = f.job("fs_lesen_detail").?;
    try expectStrings(&.{ "Fehlerspeicher lesen (ein Fehler / alle Details)", "KWP2000: $17" }, d.comment);
    try testing.expectEqual(1, d.arguments.len);
    const arg = d.arguments[0];
    try testing.expectEqualStrings("F_CODE", arg.name);
    try testing.expectEqualStrings("int", arg.type.?);
    try expectStrings(&.{"gewaehlter Fehlercode"}, arg.comment);
    try testing.expectEqual(2, d.results.len);
    try testing.expectEqualStrings("F_UW_ANZ", d.results[0].name);
    try testing.expectEqualStrings("JOB_STATUS", d.results[1].name);
    try expectStrings(&.{ "Anzahl der Umweltbedingungen", "(long) F_UWi_NR" }, d.results[0].comment);
    try testing.expectEqual(0, d.results[1].comment.len);
    try testing.expectEqualStrings("Steuergerät im Klartext", f.job("INFO").?.results[0].comment[0]);
}

test "job code runs to the next jobs offset" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const ca = [_]u8{ 1, 2, 3 };
    const cb = [_]u8{ 4, 5 };
    const cc = [_]u8{ 6, 7, 8, 9 };
    var b: SgbdBuilder = .init(a);
    var diag: Diagnostic = .{};
    const f = try parse(a, b.job("A", "", &ca).job("B", "", &cb).alias("A2", "A").job("C", "", &cc).build(), &diag);

    try testing.expectEqualSlices(u8, &ca, try f.jobCode(a, "A"));
    try testing.expectEqualSlices(u8, &cb, try f.jobCode(a, "b"));
    try testing.expectEqualSlices(u8, &ca, try f.jobCode(a, "A2"));
    try testing.expectEqualSlices(u8, &cc, try f.jobCode(a, "C"));
    try testing.expectEqual(0, (try f.jobCode(a, "NOPE")).len);
}

test "a job offset outside the code region is not an sgbd file" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    for ([_]i32{ 0, -5, 0x7FFFFFF0 }) |offset| {
        var b: SgbdBuilder = .init(a);
        const data = b.job("A", "", null).job("B", "", null).build();
        const at = headerInt(data, 0x88);
        putXorInt(data, at + 4 + 0x44 + 0x40, offset);
        try expectNotSgbd(a, data, "job table entry 1 is not a job");
    }
}

test "a job without a description has none" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var diag: Diagnostic = .{};
    const j = (try parse(a, sample(a), &diag)).job("STEUERN_X").?;
    try testing.expectEqual(0, j.comment.len);
    try testing.expectEqual(0, j.arguments.len);
    try testing.expectEqual(0, j.results.len);
}

test "reads tables" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var diag: Diagnostic = .{};
    const f = try parse(a, sample(a), &diag);
    try expectStrings(&.{ "FORTTEXTE", "LEER" }, f.table_names);

    const t = (try f.table(a, "forttexte", &diag)).?;
    try testing.expectEqualStrings("FORTTEXTE", t.name);
    try expectStrings(&.{ "ORT", "ORTTEXT" }, t.columns);
    try testing.expectEqual(2, t.rows.len);
    try expectStrings(&.{ "0x2DED", "CDKPMRUHV - Powermanagement, Ruhestromüberwachung" }, t.rows[0]);
    try testing.expectEqual(0, (try f.table(a, "LEER", &diag)).?.rows.len);
    try testing.expectEqual(null, try f.table(a, "NONE", &diag));
}

test "not an sgbd file is refused" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    try expectNotSgbd(a, &([_]u8{0} ** 10), "not an EDIABAS object file");
    try expectNotSgbd(a, &([_]u8{0} ** 0x200), "not an EDIABAS object file");
}

test "an offset outside the file is refused" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const cases = [_]struct { field: usize, what: []const u8 }{
        .{ .field = 0x84, .what = "table index" },
        .{ .field = 0x88, .what = "job table" },
        .{ .field = 0x90, .what = "info section" },
    };
    for (cases) |c| {
        const bytes = sample(a);
        const v: i32 = @intCast(bytes.len + 100);
        putInt(bytes, c.field, v);
        try expectNotSgbd(a, bytes, try std.fmt.allocPrint(a, "the {s} offset {d} is outside the file", .{ c.what, v }));
    }
}

test "a job count that does not fit is refused" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const bytes = sample(a);
    putInt(bytes, headerInt(bytes, 0x88), 1_000_000);
    try expectNotSgbd(a, bytes, "job count 1000000 does not fit the file");
}

test "a job name that is not a name is refused" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const bytes = sample(a);
    bytes[headerInt(bytes, 0x88) + 4] = '/' ^ 0xF7;
    try expectNotSgbd(a, bytes, "job table entry 0 is not a job name");
}

test "a table running past the end is refused when read" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b: SgbdBuilder = .init(a);
    const bytes = b.job("INFO", "", null).table("T", &.{ &.{"A"}, &.{"x"} }).build();
    putXorInt(bytes, headerInt(bytes, 0x84) + 4 + 0x40 + 12, 1_000_000);
    var diag: Diagnostic = .{};
    const f = try parse(a, bytes, &diag);
    try testing.expectError(error.NotSgbd, f.table(a, "T", &diag));
    try testing.expectEqualStrings("table T runs past the end of the file", diag.message);
}

// Real files, when copies are at hand (they cannot be committed): set SGBD_DIR to a folder of
// .prg/.grp files copied from C:\EDIABAS\ECU. Every file must parse, every job must have code,
// and every table must read.
test "real files when given" {
    const gpa = testing.allocator;
    const dir_path = testing.environ.getAlloc(gpa, "SGBD_DIR") catch |e| switch (e) {
        error.EnvironmentVariableMissing => return,
        else => return e,
    };
    defer gpa.free(dir_path);
    if (dir_path.len == 0) return;

    const io = testing.io;
    var dir = try std.Io.Dir.cwd().openDir(io, dir_path, .{ .iterate = true });
    defer dir.close(io);
    var seen: usize = 0;
    var it = dir.iterate();
    while (try it.next(io)) |entry| {
        const ext = std.fs.path.extension(entry.name);
        if (!std.ascii.eqlIgnoreCase(ext, ".prg") and !std.ascii.eqlIgnoreCase(ext, ".grp")) continue;
        seen += 1;
        var arena = std.heap.ArenaAllocator.init(gpa);
        defer arena.deinit();
        const a = arena.allocator();
        const data = try dir.readFileAlloc(io, entry.name, a, .limited(max_file_bytes + 1));
        var diag: Diagnostic = .{};
        const f = parse(a, data, &diag) catch |e| {
            std.debug.print("{s}: {s}\n", .{ entry.name, diag.message });
            return e;
        };
        try testing.expect(f.jobs.len > 0);
        try testing.expect(f.infoValue("ECU") != null);
        for (f.jobs) |j| try testing.expect((try f.jobCode(a, j.name)).len > 0);
        for (f.table_names) |t| try testing.expect((try f.table(a, t, &diag)) != null);
    }
    try testing.expect(seen > 0);
}

/// Parses every prefix of `data`: each parses or is NotSgbd with a message, and every table of a
/// prefix that parses is read (or is NotSgbd). Returns how many tables were read whole.
fn everyPrefix(data: []const u8) !usize {
    var tables_read: usize = 0;
    var n: usize = 0;
    while (n <= data.len) : (n += 1) {
        var arena = std.heap.ArenaAllocator.init(testing.allocator);
        defer arena.deinit();
        const a = arena.allocator();
        var diag: Diagnostic = .{};
        if (parse(a, data[0..n], &diag)) |f| {
            for (f.table_names) |t| {
                if (f.table(a, t, &diag)) |found| {
                    if (found != null) tables_read += 1;
                } else |e| {
                    try testing.expectEqual(error.NotSgbd, e);
                    try testing.expect(diag.message.len > 0);
                }
            }
        } else |e| {
            try testing.expectEqual(error.NotSgbd, e);
            try testing.expect(diag.message.len > 0);
        }
    }
    return tables_read;
}

test "every prefix of a built file parses or is NotSgbd" {
    var whole_arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer whole_arena.deinit();
    _ = try everyPrefix(sample(whole_arena.allocator()));
}

test "every prefix of a file with no info section, so the table index comes last" {
    var whole_arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer whole_arena.deinit();
    const a = whole_arena.allocator();
    var b: SgbdBuilder = .init(a);
    const data = b.job("INFO", "JOBCOMMENT:Information SGBD\nRESULT:ECU\n", &.{ 1, 2 }).bareJob("STEUERN_X")
        .table("FORTTEXTE", &.{ &.{ "ORT", "ORTTEXT" }, &.{ "0x2DED", "Ruhestromüberwachung" }, &.{ "0xFFFF", "unbekannt" } })
        .table("LEER", &.{&.{"A"}})
        .noInfo().build();
    // The whole file at least: both tables read through the index and their cells.
    try testing.expect(try everyPrefix(data) >= 2);
}

test "a count of 0x7FFFFFFF is refused" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const max: i32 = 0x7FFFFFFF;

    var bytes = sample(a);
    putInt(bytes, headerInt(bytes, 0x88), max);
    try expectNotSgbd(a, bytes, "job count 2147483647 does not fit the file");

    bytes = sample(a);
    putXorInt(bytes, headerInt(bytes, 0x84), max);
    try expectNotSgbd(a, bytes, "table count 2147483647 does not fit the file");

    bytes = sample(a);
    putXorInt(bytes, headerInt(bytes, 0x84) + 4 + 0x40 + 12, max);
    try expectNotSgbd(a, bytes, "table index entry 0 is not a table");
}

test "a 2-byte file" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    try expectNotSgbd(arena.allocator(), &.{ '@', 'E' }, "not an EDIABAS object file");
}

test "a file larger than the limit is refused before anything is read" {
    const big = try testing.allocator.alloc(u8, max_file_bytes + 1);
    defer testing.allocator.free(big);
    @memset(big, 0);
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    try expectNotSgbd(arena.allocator(), big, "the file is larger than 33554432 bytes");
}

test "upstream's test files parse" {
    const io = testing.io;
    var dir = try test_ecu.openTestEcu(io);
    defer dir.close(io);
    // Only cmd_test2.prg has an info section; the others' info offset is -1.
    const cases = [_]struct { file: []const u8, jobs: usize, tables: ?usize, info: bool }{
        .{ .file = "cmd_test1.prg", .jobs = 17, .tables = 1, .info = false },
        .{ .file = "cmd_test2.prg", .jobs = 34, .tables = null, .info = true },
        .{ .file = "base1.prg", .jobs = 5, .tables = null, .info = false },
        .{ .file = "base2.prg", .jobs = 5, .tables = null, .info = false },
        .{ .file = "cmd_ident.grp", .jobs = 2, .tables = 0, .info = false },
    };
    for (cases) |c| {
        var arena = std.heap.ArenaAllocator.init(testing.allocator);
        defer arena.deinit();
        const a = arena.allocator();
        const data = dir.readFileAlloc(io, c.file, a, .limited(max_file_bytes + 1)) catch |e| {
            std.debug.print("{s}: run: git submodule update --init third_party/ediabaslib\n", .{c.file});
            return e;
        };
        var diag: Diagnostic = .{};
        const f = parse(a, data, &diag) catch |e| {
            std.debug.print("{s}: {s}\n", .{ c.file, diag.message });
            return e;
        };
        try testing.expectEqual(c.jobs, f.jobs.len);
        if (c.tables) |n| try testing.expectEqual(n, f.table_names.len);
        try testing.expectEqual(c.info, f.info.len > 0);
        for (f.jobs) |j| {
            try testing.expect(j.name.len >= 1 and j.name.len <= 64);
            for (j.name) |ch| try testing.expect(std.ascii.isAlphanumeric(ch) or ch == '_');
        }
        for (f.table_names) |t| try testing.expect((try f.table(a, t, &diag)) != null);
        // cmd_test2.prg's info section is plain (LF lines, names as the table has them, no key
        // in another case): EdiabasLib reads each description as sgbd.zig does (P5-R14).
        for (f.jobs) |j| try testing.expect(!j.screen_differs.?);
    }
}

test "text is decoded from Windows-1252" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b: SgbdBuilder = .init(a);
    // The builder writes Latin-1: "ö" is byte 0xF6, U+0080 is byte 0x80 (the euro sign in
    // Windows-1252, a control character in Latin-1).
    const data = b.job("A", "JOBCOMMENT:schön\nJOBCOMMENT:\u{80}5\n", null).build();
    var diag: Diagnostic = .{};
    const f = try parse(a, data, &diag);
    try expectStrings(&.{ "schön", "€5" }, f.job("A").?.comment);
}

test "a described job is matched to the job table by its name, ignoring case" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b: SgbdBuilder = .init(a);
    const data = b.bareJob("STATUS").info("JOBNAME: status \r\nJOBCOMMENT:first\nJOBNAME:Status\nJOBCOMMENT:second\n").build();
    var diag: Diagnostic = .{};
    const f = try parse(a, data, &diag);
    try testing.expectEqualStrings("STATUS", f.jobs[0].name);
    try expectStrings(&.{"first"}, f.jobs[0].comment);
    // EdiabasLib keys the first block " status \r" untrimmed and finds only the second
    // ("second"): the run-time screen must not read "first" (P5-R14).
    try testing.expect(f.jobs[0].screen_differs.?);
}

test "parseAs .described reads what .screened reads, but for screen_differs, which it leaves null" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var differing: SgbdBuilder = .init(a);
    const files = [_][]u8{
        sample(a),
        // A job EdiabasLib reads otherwise (the test above), and one both read alike.
        differing.bareJob("STATUS").job("B", "JOBCOMMENT:b\nARG:N\nARGCOMMENT:n\n", null)
            .info("JOBNAME: status \r\nJOBCOMMENT:first\nJOBNAME:Status\nJOBCOMMENT:second\n").build(),
    };
    for (files) |data| {
        var diag: Diagnostic = .{};
        const described = try parseAs(a, data, &diag, .described);
        const screened = try parseAs(a, data, &diag, .screened);
        try testing.expectEqual(screened.info.len, described.info.len);
        for (screened.info, described.info) |s, d| {
            try testing.expectEqualStrings(s.key, d.key);
            try testing.expectEqualStrings(s.value, d.value);
        }
        try expectStrings(screened.table_names, described.table_names);
        try testing.expectEqual(screened.jobs.len, described.jobs.len);
        for (screened.jobs, described.jobs) |s, d| {
            try testing.expectEqualStrings(s.name, d.name);
            try expectStrings(s.comment, d.comment);
            inline for (.{ "arguments", "results" }) |field| {
                const sp: []const Parameter = @field(s, field);
                const dp: []const Parameter = @field(d, field);
                try testing.expectEqual(sp.len, dp.len);
                for (sp, dp) |x, y| {
                    try testing.expectEqualStrings(x.name, y.name);
                    try testing.expectEqualDeep(x.type, y.type);
                    try expectStrings(x.comment, y.comment);
                }
            }
            try testing.expectEqualStrings(try screened.jobCode(a, s.name), try described.jobCode(a, d.name));
            try testing.expect(s.screen_differs != null);
            try testing.expectEqual(null, d.screen_differs);
        }
    }
    // parse is the screened reading: the flag is worked out.
    var diag: Diagnostic = .{};
    const f = try parse(a, files[1], &diag);
    try testing.expectEqual(true, f.job("STATUS").?.screen_differs);
    try testing.expectEqual(false, f.job("B").?.screen_differs);
}

test "a negative info offset is a file with no info section" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b: SgbdBuilder = .init(a);
    const data = b.info("ECU:X\n").job("A", "JOBCOMMENT:a\nARG:N\n", null).bareJob("B")
        .table("T", &.{ &.{"C"}, &.{"v"} }).noInfo().build();
    var diag: Diagnostic = .{};
    const f = try parse(a, data, &diag);
    try testing.expectEqual(0, f.info.len);
    try testing.expectEqual(2, f.jobs.len);
    for ([_][]const u8{ "A", "B" }, f.jobs) |e, j| {
        try testing.expectEqualStrings(e, j.name);
        try testing.expectEqual(0, j.comment.len);
        try testing.expectEqual(0, j.arguments.len);
        try testing.expectEqual(0, j.results.len);
    }
    try expectStrings(&.{"v"}, (try f.table(a, "T", &diag)).?.rows[0]);
}

test "an info offset inside the header is still refused" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    for ([_]i32{ 0x40, 0x7F }) |offset| {
        const bytes = sample(a);
        putInt(bytes, 0x90, offset);
        try expectNotSgbd(a, bytes, try std.fmt.allocPrint(a, "the info section offset {d} is outside the file", .{offset}));
    }
}

test "a table with no columns and hugely many rows is refused" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b: SgbdBuilder = .init(a);
    const bytes = b.job("INFO", "", null).table("T", &.{ &.{"A"}, &.{"x"} }).build();
    const e = headerInt(bytes, 0x84) + 4 + 0x40;
    putXorInt(bytes, e + 8, 0);
    putXorInt(bytes, e + 12, 0x7FFFFFFF);
    try expectNotSgbd(a, bytes, "table index entry 0 is not a table");
}

test "a table with no columns and rows within the cell limit is refused" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b: SgbdBuilder = .init(a);
    const bytes = b.job("INFO", "", null).table("T", &.{ &.{"A"}, &.{"x"} }).build();
    const e = headerInt(bytes, 0x84) + 4 + 0x40;
    putXorInt(bytes, e + 8, 0);
    putXorInt(bytes, e + 12, max_cells);
    try expectNotSgbd(a, bytes, "table index entry 0 is not a table");
    // No columns and no rows is an empty table.
    putXorInt(bytes, e + 12, 0);
    var diag: Diagnostic = .{};
    const t = (try (try parse(a, bytes, &diag)).table(a, "T", &diag)).?;
    try testing.expectEqual(0, t.columns.len);
    try testing.expectEqual(0, t.rows.len);
}

test "a table claiming more cells than the file has bytes is refused before its rows are allocated" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b: SgbdBuilder = .init(a);
    const built = b.job("INFO", "", null).table("T", &.{ &.{"A"}, &.{"x"} }).build();
    // 100,000 empty cells (a NUL each, XORed) after the file: rows, but not 3,999,999 of them.
    const bytes = try std.mem.concat(a, u8, &.{ built, &([_]u8{0xF7} ** 100_000) });
    putXorInt(bytes, headerInt(bytes, 0x84) + 4 + 0x40 + 12, max_cells - 1);
    var diag: Diagnostic = .{};
    const f = try parse(a, bytes, &diag);
    var counting = std.testing.FailingAllocator.init(a, .{});
    try testing.expectError(error.NotSgbd, f.table(counting.allocator(), "T", &diag));
    try testing.expectEqualStrings("table T runs past the end of the file", diag.message);
    try testing.expect(counting.allocated_bytes < 4096);
}

/// The jobs of a file built from `info`, each named in the job table, with their flags.
fn flagsOf(a: Allocator, names: []const []const u8, info_text: []const u8) ![]const bool {
    var b: SgbdBuilder = .init(a);
    for (names) |n| _ = b.bareJob(n);
    var diag: Diagnostic = .{};
    const f = try parse(a, b.info(info_text).build(), &diag);
    const out = try a.alloc(bool, f.jobs.len);
    for (out, f.jobs) |*o, j| o.* = j.screen_differs.?;
    return out;
}

test "screen_differs: plain descriptions, an exact duplicate and a block named in lower case are read alike" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var diag: Diagnostic = .{};
    for ((try parse(a, sample(a), &diag)).jobs) |j| try testing.expect(!j.screen_differs.?);
    // The first block of an exact name wins on both sides.
    try testing.expectEqualSlices(bool, &.{false}, try flagsOf(a, &.{"A"}, "JOBNAME:A\nJOBCOMMENT:x\nJOBNAME:A\nJOBCOMMENT:y\n"));
    // One block, in lower case: JobDescriptions.IgnoreCase finds it as sgbd.zig does.
    try testing.expectEqualSlices(bool, &.{false}, try flagsOf(a, &.{"STATUS"}, "JOBNAME:status\nJOBCOMMENT:x\nARG:N\nARGCOMMENT:n\n"));
    // A key in lower case that neither reads, and empty values both drop.
    try testing.expectEqualSlices(bool, &.{false}, try flagsOf(a, &.{"A"}, "JOBNAME:A\nJOBCOMMENT:x\njobcomment:y\nJOBCOMMENT:\nARG:N\nargcomment:n\n"));
    // A job with no block, and lines before the first block.
    try testing.expectEqualSlices(bool, &.{ false, false }, try flagsOf(a, &.{ "A", "B" }, "ECU:E\nJOBCOMMENT:global\nJOBNAME:A\nJOBCOMMENT:x\n"));
}

test "screen_differs: a jobname line in lower case inside a block moves the lines after it, for EdiabasLib" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    // EdiabasLib: A has no argument, B has X. sgbd.zig: A has X, B has no description.
    try testing.expectEqualSlices(bool, &.{ true, true }, try flagsOf(a, &.{ "A", "B" }, "JOBNAME:A\nJOBCOMMENT:Status lesen\njobname:B\nARG:X\n"));
}

test "screen_differs: EdiabasLib's 1,098-byte records" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    // A line of 1,096 bytes and its newline fit one record. At 1,097 the newline is the
    // record's last byte and EdiabasLib's line keeps it. At 1,098 the record is the line, and
    // the newline ends an empty line of its own: no difference. Past that the line is cut and
    // its rest is a line of its own.
    for ([_]struct { len: usize, differs: bool }{ .{ .len = 1096, .differs = false }, .{ .len = 1097, .differs = true }, .{ .len = 1098, .differs = false }, .{ .len = 1099, .differs = true }, .{ .len = 5000, .differs = true } }) |c| {
        const line = try a.alloc(u8, c.len);
        @memcpy(line[0.."JOBCOMMENT:".len], "JOBCOMMENT:");
        @memset(line["JOBCOMMENT:".len..], 'x');
        const text = try std.mem.concat(a, u8, &.{ "JOBNAME:A\n", line, "\nJOBCOMMENT:y\n" });
        try testing.expectEqualSlices(bool, &.{c.differs}, try flagsOf(a, &.{"A"}, text));
    }
}

test "screen_differs: lines EdiabasLib reads with their CR or NUL, and a last line without a newline" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    try testing.expectEqualSlices(bool, &.{true}, try flagsOf(a, &.{"A"}, "JOBNAME:A\nJOBCOMMENT:x\r\n"));
    try testing.expectEqualSlices(bool, &.{true}, try flagsOf(a, &.{"A"}, "JOBNAME:A\nARG:N\x00\n"));
    try testing.expectEqualSlices(bool, &.{true}, try flagsOf(a, &.{"A"}, "JOBNAME:A\r\nJOBCOMMENT:x\n"));
    try testing.expectEqualSlices(bool, &.{true}, try flagsOf(a, &.{"A"}, "JOBNAME:A\nJOBCOMMENT:x\nARG:N"));
    // A last line EdiabasLib drops that sgbd.zig would not use either: no difference.
    try testing.expectEqualSlices(bool, &.{false}, try flagsOf(a, &.{"A"}, "JOBNAME:A\nJOBCOMMENT:x\nRESULT:R"));
}

test "screen_differs: the reading is linear in the info section" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    // 2,000 jobs, each with a block under its name in lower case and one in upper case, and
    // 2,000 blocks for names the table does not hold: 12,000 lines. The steps (a line read, a
    // block filed, a line of a chosen block read, a job looked up) stay within three per line
    // and job, where a lookup per job over every block would take 12,000,000; the bytes
    // allocated stay within a fixed multiple of the file.
    var b: SgbdBuilder = .init(a);
    var info: std.ArrayList(u8) = .empty;
    for (0..2000) |i| {
        _ = b.bareJob(try std.fmt.allocPrint(a, "STATUS_{d}", .{i}));
        try info.print(a, "JOBNAME:status_{d}\nJOBCOMMENT:a\nJOBNAME:STATUS_{d}\nJOBCOMMENT:b\nJOBNAME:X_{d}\nARG:N\n", .{ i, i, i });
    }
    const data = b.info(info.items).build();
    var counting = std.testing.FailingAllocator.init(a, .{});
    var diag: Diagnostic = .{};
    const f = try parse(counting.allocator(), data, &diag);
    for (f.jobs) |j| try testing.expect(j.screen_differs.?);
    try testing.expect(counting.allocated_bytes < 64 * data.len);

    // The same reading again, counted: the info text is ASCII, so its bytes are the section's.
    const jobs = try a.dupe(Job, f.jobs);
    for (jobs) |*j| j.screen_differs = false;
    var steps: usize = 0;
    try markScreenDiffers(a, info.items, jobs, &steps);
    for (jobs) |j| try testing.expect(j.screen_differs.?);
    try testing.expect(steps <= 3 * (12_000 + 2000));
}
