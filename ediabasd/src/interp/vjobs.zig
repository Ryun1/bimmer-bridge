//! The virtual jobs EdiabasLib answers itself when the SGBD has no job of the name
//! (ExecuteJobPrivate's VJobList search, EdiabasNet.cs:5656; the list, Net:2137): three of its
//! seven, ported 1:1 from their delegates:
//!
//! - `_JOBS` (VJobJobs, Net:5927): one set per job, JOBNAME.
//! - `_JOBCOMMENTS` (VJobJobComments, Net:5953): the JOBCOMMENT lines of the job its first
//!   argument names, numbered.
//! - `_VERSIONINFO` (VJobVerInfos, Net:6159): BIP_VERSION, AUTHOR, REVISION, FROM, PACKAGE,
//!   then the file's own comments, ECUCOMMENT and USES numbered.
//!
//! The other four (`_ARGUMENTS`, `_RESULTS`, `_TABLES`, `_TABLE`) are not ported: `find` does
//! not know them, so the engine answers SYS-0008 for them, as for any job the SGBD lacks
//! (ediabasd/README.md, D29). No corpus calls them.
//!
//! What they read of the file is input: the job table (container.jobNames, the reads GetJobList
//! makes), the version info (ReadVersionInfos, Net:4724) and the info section
//! (ReadDescriptions, Net:4758), each read here from the open SGBD's bytes as upstream reads
//! them from its stream, every read bounds-checked: a read upstream would make past the end of
//! the file throws there (EndOfStreamException), which ExecuteVJob wraps as "executeVJob"
//! (`error.Failed` here). A count or length from the file only bounds a loop that reads the
//! file; nothing is allocated by it. What they store is held to the result caps (D17, D18):
//! TooManySets, TooLarge.
//!
//! Texts are Windows-1252 bytes, as the results hold them. Upstream's comparisons are .NET's on
//! the decoded strings: OrdinalIgnoreCase with an ASCII word ("ALL", "JOBNAME:", "JOBCOMMENT",
//! "ECUCOMMENT", "USES") is ASCII case-insensitive on the bytes, since no Windows-1252
//! character but an ASCII letter upper-cases to an ASCII letter; ToUpper(Culture) is
//! win1252.upper_byte; a dictionary's own key lookup is ordinal (byte-equal).

const std = @import("std");
const container = @import("container.zig");
const results = @import("results.zig");
const sgbd = @import("../sgbd.zig");
const win1252 = @import("../win1252.zig");
const host = @import("host.zig");
const Allocator = std.mem.Allocator;

/// The ported virtual jobs, as VJobList names them; `find` gives an index into this.
pub const names = [_][]const u8{ "_JOBS", "_JOBCOMMENTS", "_VERSIONINFO" };
/// VJobList's other four, not ported (README D29): SYS-0008.
pub const unported = [_][]const u8{ "_ARGUMENTS", "_RESULTS", "_TABLES", "_TABLE" };

const jobs_index = 0;
const job_comments_index = 1;
const version_info_index = 2;

/// Failed: what upstream's delegate throws (a read past the end of the file, a job name twice
/// in `_JOBS`), which ExecuteVJob turns into Exception("executeVJob"). TooManySets, TooLarge:
/// the result caps (D17, D18).
pub const Error = error{ OutOfMemory, TooLarge, TooManySets, Failed };

/// The virtual job `name` names, in any case, as VJobList is searched
/// (`string.Compare(vJobInfo.JobName, jobName, StringComparison.OrdinalIgnoreCase)`, Net:2139
/// and :5660): ASCII letters match in either case. A name with any byte of 0x80 or more never
/// matches: the three names are ASCII, and no Windows-1252 character upper-cases to an ASCII
/// letter. (Two code points outside Windows-1252, U+0131 and U+017F, do under some .NET
/// casings; they cannot reach the engine as Windows-1252 bytes.)
pub fn find(name: []const u8) ?usize {
    for (names, 0..) |n, i| {
        if (std.ascii.eqlIgnoreCase(n, name)) return i;
    }
    return null;
}

/// GetActiveArgStrings (Net:2727): the argument bytes split at every ';', none when empty.
pub fn splitArgs(arena: Allocator, bytes: []const u8) error{OutOfMemory}![]const []const u8 {
    if (bytes.len == 0) return &.{};
    var list: std.ArrayList([]const u8) = .empty;
    var it = std.mem.splitScalar(u8, bytes, ';');
    while (it.next()) |w| try list.append(arena, w);
    return list.items;
}

/// Whether the virtual job reads the info section (ReadDescriptions on _sgbdFs): `_JOBCOMMENTS`
/// with an argument, and `_VERSIONINFO`. The engine needs it for upstream's one case where the
/// SGBD stream is closed while a virtual job runs (SYS-0010 trapped).
pub fn readsDescriptions(which: usize, args: []const []const u8) bool {
    return switch (which) {
        job_comments_index => args.len >= 1,
        version_info_index => true,
        else => false,
    };
}

/// Runs virtual job `which` (an index of `names`) on the open SGBD `program` with `args`
/// (splitArgs), adding its sets to `store` (Store.appendSet; set 0 is the caller's). The sets
/// and their texts live in the store's arena; `arena` holds the work (key sets). On an error
/// the sets added so far stay, as the delegate's do in upstream's _resultSetsTemp.
pub fn run(arena: Allocator, which: usize, program: *const container.Program, args: []const []const u8, store: *results.Store) Error!void {
    return runWith(arena, which, program, args, store, .exact);
}

/// How `_JOBCOMMENTS` finds its job's block. `exact`: upstream's (jobComments). `ignore_case`:
/// the .NET service's, which rekeys the descriptions case-insensitively before every underscore
/// job (reference/engine/EdiabasLib.Native/JobDescriptions.cs IgnoreCase; plan 5 preflight P5-F16).
pub const CommentsLookup = enum { exact, ignore_case };

/// `run`, with `_JOBCOMMENTS`' block found as `lookup` says.
pub fn runWith(arena: Allocator, which: usize, program: *const container.Program, args: []const []const u8, store: *results.Store, lookup: CommentsLookup) Error!void {
    if (program.units.len == 0) return error.Failed;
    return switch (which) {
        jobs_index => jobs(arena, program, args, store),
        job_comments_index => switch (lookup) {
            .exact => jobComments(arena, &program.units[0], args, store),
            .ignore_case => jobCommentsIgnoreCase(arena, &program.units[0], args, store),
        },
        version_info_index => versionInfo(arena, &program.units[0], store),
        else => error.Failed,
    };
}

/// One set being built: its entries, in the store's arena, with the ordinal check of
/// `resultDict.ContainsKey` and the bytes they take, held to the store's room as they are added
/// (so a set never grows past the byte cap before it is closed).
const Builder = struct {
    store: *results.Store,
    work: Allocator,
    entries: std.ArrayList(results.Entry) = .empty,
    keys: std.StringHashMapUnmanaged(void) = .empty,
    cost: usize = 0,

    /// `Add(key, ResultData)` when `once` is false (the caller knows the key is new),
    /// `if (!ContainsKey(key)) Add` when true. The name and value are copied.
    fn add(b: *Builder, name: []const u8, value: Value, once: bool) Error!void {
        if (once and b.keys.contains(name)) return;
        const a = b.store.arena;
        const e: results.Entry = switch (value) {
            .text => |t| .{ .name = name, .type = .S, .value = .{ .text = t } },
            .long => |l| .{ .name = name, .type = .L, .value = .{ .integer = l } },
        };
        const c = results.Store.entryCost(e);
        if (c > b.store.room() -| b.cost) return error.TooLarge;
        const copy: results.Entry = .{ .name = try a.dupe(u8, name), .type = e.type, .value = switch (e.value) {
            .text => |t| .{ .text = try a.dupe(u8, t) },
            else => e.value,
        } };
        try b.entries.append(a, copy);
        try b.keys.put(b.work, copy.name, {});
        b.cost += c;
    }

    /// `if (resultDict.Count > 0) resultSets.Add(...)`.
    fn close(b: *Builder) Error!void {
        if (b.entries.items.len == 0) return;
        try b.store.appendSet(b.entries.items, b.cost);
        b.* = .{ .store = b.store, .work = b.work };
    }
};

const Value = union(enum) { text: []const u8, long: i64 };

/// VJobJobs (Net:5927): every job of _jobInfos.JobInfoArray in its order (the SGBD's own job
/// table, then each used file's, repeated names included: container.jobNames), as a set
/// {JOBNAME}: the SGBD's own jobs always, and with the first argument ALL (any case; an
/// EdiabasLib extension) a used file's job whose name is not listed yet. Each listed name goes
/// into a dictionary by its upper case with Add, which throws when it is there already: an
/// SGBD that has two jobs of one name (any case) fails `_JOBS` (Failed).
fn jobs(arena: Allocator, program: *const container.Program, args: []const []const u8, store: *results.Store) Error!void {
    const all = args.len >= 1 and std.ascii.eqlIgnoreCase(args[0], "ALL");
    var listed: std.StringHashMapUnmanaged(void) = .empty;
    for (program.units, 0..) |*unit, u| {
        if (u > 0 and !all) break; // only own jobs (UsesInfo == null) are listed then
        const job_names = container.jobNames(arena, unit) catch |e| return switch (e) {
            error.OutOfMemory => error.OutOfMemory,
            else => error.Failed, // read at the open already: not reached
        };
        for (job_names) |utf8| {
            const name = try host.bytes1252(arena, utf8);
            const key = try upperAlloc(arena, name);
            const own = u == 0;
            if (!own and listed.contains(key)) continue;
            if (listed.contains(key)) return error.Failed; // Dictionary.Add of a key it holds
            var b: Builder = .{ .store = store, .work = arena };
            try b.add("JOBNAME", .{ .text = name }, false);
            try b.close();
            try listed.put(arena, key, {});
        }
    }
}

/// VJobJobComments (Net:5953): with no argument, nothing. Else the info section's comments of
/// the job whose JOBNAME line names the first argument's upper case exactly (the dictionary's
/// key is the line's text after "JOBNAME:", as written: a job written there in lower case is
/// never found), the first such job; each JOBCOMMENT line (key in any case) as
/// "<key as written><n>", n counting from 0, kept once by name. One set, if any.
fn jobComments(arena: Allocator, unit: *const container.Unit, args: []const []const u8, store: *results.Store) Error!void {
    if (args.len < 1) return;
    var reader = try Comments.init(unit.data) orelse return; // JobComments is empty
    // ToUpper(Culture) of the argument; a character whose upper case is not in Windows-1252
    // (µ's is U+039C) can equal no key read from the file.
    const target = try upperAlloc(arena, args[0]);
    const matchable = std.mem.indexOfScalar(u8, args[0], 0xB5) == null;
    var b: Builder = .{ .store = store, .work = arena };
    var count: u32 = 0;
    var collecting = false;
    var found = false;
    while (try reader.next()) |c| {
        if (startsWithAscii(c, "JOBNAME:")) {
            // The job before ends here: the first of its name is the dictionary's.
            if (collecting) found = true;
            collecting = !found and matchable and std.mem.eql(u8, c["JOBNAME:".len..], target);
        }
        if (!collecting) continue;
        const colon = std.mem.indexOfScalar(u8, c, ':') orelse continue;
        const key = c[0..colon];
        if (!std.ascii.eqlIgnoreCase(key, "JOBCOMMENT")) continue;
        const numbered = try std.fmt.allocPrint(arena, "{s}{d}", .{ key, count });
        count += 1;
        try b.add(numbered, .{ .text = c[colon + 1 ..] }, true);
    }
    // The whole section was read (ReadDescriptions reads it all first): now the set is added.
    try b.close();
}

/// VJobJobComments on descriptions rekeyed by JobDescriptions.IgnoreCase: the dictionary
/// (first of each name as written, as jobComments) folded OrdinalIgnoreCase, a name already in
/// upper case kept over the others of its fold, else the first in the file; then looked up with
/// the argument's upper case, OrdinalIgnoreCase (each character's invariant upper case, so a
/// µ in the argument finds a µ in the file). The lines read and the set made as jobComments.
fn jobCommentsIgnoreCase(arena: Allocator, unit: *const container.Unit, args: []const []const u8, store: *results.Store) Error!void {
    if (args.len < 1) return;
    // The first pass: which JOBNAME line (its number) the folded dictionary keeps.
    var chosen: ?usize = null;
    {
        var reader = try Comments.init(unit.data) orelse return;
        var seen: std.StringHashMapUnmanaged(void) = .empty;
        var line: usize = 0;
        var chosen_upper = false;
        while (try reader.next()) |c| {
            if (!startsWithAscii(c, "JOBNAME:")) continue;
            defer line += 1;
            const name = c["JOBNAME:".len..];
            if (seen.contains(name)) continue; // the dictionary keeps the first of a name
            try seen.put(arena, try arena.dupe(u8, name), {});
            if (!foldEql(name, args[0])) continue;
            const upper = isUpperInvariant(name);
            if (chosen == null or (upper and !chosen_upper)) {
                chosen = line;
                chosen_upper = upper;
            }
        }
    }
    const want = chosen orelse {
        // No job: the reader still reads the whole section (ReadDescriptions), and no set.
        return;
    };
    var reader = try Comments.init(unit.data) orelse return;
    var b: Builder = .{ .store = store, .work = arena };
    var count: u32 = 0;
    var line: usize = 0;
    var collecting = false;
    while (try reader.next()) |c| {
        if (startsWithAscii(c, "JOBNAME:")) {
            collecting = line == want;
            line += 1;
        }
        if (!collecting) continue;
        const colon = std.mem.indexOfScalar(u8, c, ':') orelse continue;
        const key = c[0..colon];
        if (!std.ascii.eqlIgnoreCase(key, "JOBCOMMENT")) continue;
        const numbered = try std.fmt.allocPrint(arena, "{s}{d}", .{ key, count });
        count += 1;
        try b.add(numbered, .{ .text = c[colon + 1 ..] }, true);
    }
    try b.close();
}

/// A Windows-1252 byte's invariant upper case, as a code point (OrdinalIgnoreCase's fold).
fn foldByte(byte: u8) u21 {
    const cp = win1252.decodeByte(byte);
    return win1252.upper(cp) orelse cp;
}

/// OrdinalIgnoreCase of two Windows-1252 texts (one code point per byte).
fn foldEql(x: []const u8, y: []const u8) bool {
    if (x.len != y.len) return false;
    for (x, y) |p, q| if (foldByte(p) != foldByte(q)) return false;
    return true;
}

/// JobDescriptions.IsUpper: the text equals its ToUpperInvariant.
fn isUpperInvariant(x: []const u8) bool {
    for (x) |byte| if (foldByte(byte) != win1252.decodeByte(byte)) return false;
    return true;
}

/// VJobVerInfos (Net:6159): the info section read (as ReadDescriptions reads it, all of it),
/// then one set: BIP_VERSION ("a.b.c" of BipVersion's three bytes), AUTHOR, REVISION, FROM,
/// PACKAGE (a long), then each of the file's own comment lines (those before the first JOBNAME
/// line) that has a ':', its key as written, ECUCOMMENT and USES (any case) numbered from 0
/// each, a key already present (byte-equal) left out.
fn versionInfo(arena: Allocator, unit: *const container.Unit, store: *results.Store) Error!void {
    var reader = try Comments.init(unit.data);
    const v = try readVersionInfo(arena, unit.data);
    var b: Builder = .{ .store = store, .work = arena };
    try b.add("BIP_VERSION", .{ .text = try std.fmt.allocPrint(arena, "{d}.{d}.{d}", .{ (v.bip >> 16) & 0xFF, (v.bip >> 8) & 0xFF, v.bip & 0xFF }) }, false);
    try b.add("AUTHOR", .{ .text = v.author }, false);
    try b.add("REVISION", .{ .text = v.revision }, false);
    try b.add("FROM", .{ .text = v.from }, false);
    try b.add("PACKAGE", .{ .long = v.package }, false);
    if (reader) |*r| {
        var desc_count: u32 = 0;
        var uses_count: u32 = 0;
        var global = true;
        while (try r.next()) |c| {
            if (startsWithAscii(c, "JOBNAME:")) global = false;
            if (!global) continue; // read to the end all the same
            const colon = std.mem.indexOfScalar(u8, c, ':') orelse continue;
            var key: []const u8 = c[0..colon];
            if (std.ascii.eqlIgnoreCase(key, "ECUCOMMENT")) {
                key = try std.fmt.allocPrint(arena, "{s}{d}", .{ key, desc_count });
                desc_count += 1;
            }
            if (std.ascii.eqlIgnoreCase(key, "USES")) {
                key = try std.fmt.allocPrint(arena, "{s}{d}", .{ key, uses_count });
                uses_count += 1;
            }
            try b.add(key, .{ .text = c[colon + 1 ..] }, true);
        }
    }
    try b.close();
}

/// VersionInfos as ReadVersionInfos reads them (Net:4724); its defaults when the offset at 0x94
/// is negative (BipVersion 0, the texts empty, Revision too).
const VersionInfo = struct { bip: u32 = 0, author: []const u8 = "", revision: []const u8 = "", from: []const u8 = "", package: i64 = 0 };

fn readVersionInfo(arena: Allocator, data: []const u8) Error!VersionInfo {
    if (data.len < 0x98) return error.Failed;
    const offset = std.mem.readInt(i32, data[0x94..0x98], .little);
    if (offset < 0) return .{};
    const at: usize = @intCast(offset);
    if (at > data.len or data.len - at < 0x6C) return error.Failed;
    const info = try arena.alloc(u8, 0x6C);
    for (info, data[at..][0..0x6C]) |*d, s| d.* = s ^ sgbd.xor;
    // Encoding.GetString(...).TrimEnd('\0'): trailing NULs only; Revision is
    // "{ToInt16(6)}.{ToInt16(4)}", signed.
    return .{
        .bip = @as(u32, info[2]) << 16 | @as(u32, info[1]) << 8 | info[0],
        .author = std.mem.trimEnd(u8, info[0x08..0x48], "\x00"),
        .revision = try std.fmt.allocPrint(arena, "{d}.{d}", .{ std.mem.readInt(i16, info[6..8], .little), std.mem.readInt(i16, info[4..6], .little) }),
        .from = std.mem.trimEnd(u8, info[0x48..0x68], "\x00"),
        .package = std.mem.readInt(i32, info[0x68..0x6C], .little),
    };
}

/// ReadDescriptions' reading of the info section (Net:4758), one comment at a time: the plain
/// int32 at 0x90 is its offset (none when negative), a plain int32 there its length, then that
/// many XORed bytes, cut into records at each '\n' (the '\n' left out). A record that reaches
/// 1,098 bytes is cut there, upstream's buffer inserting a '\n' after its 1,098th byte (when that
/// byte is a '\n' itself, it stays in the record). Bytes after the last '\n' make no record. A
/// read past the end of the file is Failed, as upstream's EndOfStreamException.
const Comments = struct {
    data: []const u8,
    pos: usize,
    remaining: u32,
    buf: [1100]u8 = undefined,
    len: usize = 0,

    /// Null when the section's offset is negative.
    fn init(data: []const u8) Error!?Comments {
        if (data.len < 0x94) return error.Failed;
        const offset = std.mem.readInt(i32, data[0x90..0x94], .little);
        if (offset < 0) return null;
        const at: usize = @intCast(offset);
        if (at > data.len or data.len - at < 4) return error.Failed;
        const count = std.mem.readInt(i32, data[at..][0..4], .little);
        return .{ .data = data, .pos = at + 4, .remaining = if (count < 0) 0 else @intCast(count) };
    }

    /// The next record, valid until the next call; null when the section's bytes are read.
    fn next(c: *Comments) Error!?[]const u8 {
        while (c.remaining > 0) {
            c.remaining -= 1;
            if (c.pos >= c.data.len) return error.Failed;
            c.buf[c.len] = c.data[c.pos] ^ sgbd.xor;
            c.pos += 1;
            c.len += 1;
            if (c.len >= 1098) {
                c.buf[c.len] = '\n';
                c.len += 1;
            }
            if (c.buf[c.len - 1] == '\n') {
                const record = c.buf[0 .. c.len - 1];
                c.len = 0;
                return record;
            }
        }
        return null;
    }
};

fn startsWithAscii(bytes: []const u8, prefix: []const u8) bool {
    return bytes.len >= prefix.len and std.ascii.eqlIgnoreCase(bytes[0..prefix.len], prefix);
}

/// ToUpper(Culture) of Windows-1252 bytes (win1252.upper_byte).
fn upperAlloc(a: Allocator, bytes: []const u8) error{OutOfMemory}![]u8 {
    const out = try a.alloc(u8, bytes.len);
    for (out, bytes) |*o, b| o.* = win1252.upper_byte[b];
    return out;
}
