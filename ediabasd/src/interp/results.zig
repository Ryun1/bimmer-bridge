//! A job's results as EdiabasNet keeps them, ported 1:1: the open set (_resultDict), the system
//! results (_resultSysDict), the closed sets (_resultSetsTemp), the job status (_resultJobStatus),
//! the results request (_resultsRequestDict) and set 0 (CreateSystemResultDict, EdiabasNet.cs
//! :4616). The progress state (_infoProgressText, _infoProgressPos, _infoProgressRange) is
//! `Progress`. The opcodes that write all of this are ops_results.zig's.
//!
//! Every text here is Windows-1252 bytes, as the machine's strings are: a result's name and
//! value, the request's words, and the names `finish` is given. Upstream's ToUpper(Culture) and
//! ToLower(Culture) (Culture is InvariantCulture, :2434) are applied byte by byte, each byte to
//! the one byte whose character is its invariant upper or lower case (the byte itself where that
//! character is not in Windows-1252): win1252.upper_byte and lower_byte, the tables
//! machine.SharedMemory's keys use too.
//!
//! Upstream's dictionaries keep the order keys were first added (none is ever removed from, only
//! cleared), and `dict[key] = value` on a key already there replaces the whole ResultData, name
//! included, in the first one's place. A StringArrayHashMap keyed by the upper-cased name does
//! the same.
//!
//! The results request filters nothing that is stored or returned: `_resultsRequestDict` is read
//! only by OpEtag (EdOperations.cs:990) in all of EdiabasLib, so a result the request lacks is
//! stored and returned like any other (the golden fixtures-offline.jsonl's HOST_ETAG records show
//! UNWANTED with and without a request).
//!
//! Two caps EdiabasLib lacks (its lists and dictionaries grow without end, so a job that stores
//! results in a loop is unbounded memory here): `max_sets` closed sets and `max_bytes` stored
//! bytes per job. Past either, the store is left as it was and the caller fails the job. Both are
//! proposed, to be confirmed by the owner (ediabasd/README.md, D17 and D18).

const std = @import("std");
const numbers = @import("numbers.zig");

/// One result: EdiabasNet.ResultData (:2148), its name as the job wrote it.
pub const Entry = struct { name: []const u8, type: numbers.ResultType, value: numbers.Result };

/// One result set: its results in the order their names were first stored.
pub const Set = struct {
    entries: []const Entry,

    /// The result whose name upper-cases to `name`'s upper case (upstream's dictionaries are
    /// keyed by the upper-cased name: `_resultSets[1].TryGetValue("DONE", …)`, :5485).
    pub fn get(self: *const Set, name: []const u8) ?*const Entry {
        for (self.entries) |*e| {
            if (eqlUpper(e.name, name)) return e;
        }
        return null;
    }
};

/// What CreateSystemResultDict reads from outside the results (:4616). The names are given as
/// upstream has them; `finish` applies upstream's casing.
pub const SystemInfo = struct {
    /// Path.GetFileNameWithoutExtension(SgbdFileName ?? ""): VARIANTE is its upper case.
    variant: []const u8,
    /// GroupName and FamilyName: GRUPPE and FAMILIE are their lower case.
    group: []const u8,
    family: []const u8,
    /// OBJECT: jobInfo.UsesInfo.Name for a job that lives in a base file (the base file's name),
    /// else Path.GetFileNameWithoutExtension(SgbdFileName), unchanged in case.
    object: []const u8,
    /// JOBNAME: jobInfo.JobName (a virtual job's name for ExecuteVJob, :5916).
    job: []const u8,
    /// StringToValue(GetConfigProperty("SystemResults")) != 0 (0 when the property is null).
    system_results: bool,
};

/// The most closed sets one job may hold (set 0 not counted). A cap EdiabasLib lacks (D17),
/// proposed, to be confirmed by the owner.
pub const max_sets = 65_536;
/// The most bytes one job may store: every name and value copied into the store, the
/// upper-cased name kept as its key, and each entry's own size, counted once per put (a value
/// replaced is still counted: the arena does not free it). A cap EdiabasLib lacks (D18),
/// proposed, to be confirmed by the owner.
pub const max_bytes = 64 << 20;

const Map = std.StringArrayHashMapUnmanaged(Entry);

pub const Store = struct {
    /// The job's results, set 0 and the closed sets (rebase moves them to a new arena).
    arena: std.mem.Allocator,
    /// The results request, kept from job to job.
    long: std.mem.Allocator,
    /// _resultJobStatus: what eoj's operand gave (OpEoj, EdOperations.cs:958), set 0's JOBSTATUS.
    /// The caller keeps the bytes alive until `finish`.
    job_status: []const u8 = "",
    /// _resultDict: the open set, keyed by the upper-cased name.
    open: Map = .empty,
    /// _resultSysDict.
    system: Map = .empty,
    /// _resultSetsTemp, set 0 not yet in it.
    sets: std.ArrayList(Set) = .empty,
    /// _resultsRequestDict's keys (upper-cased), in the order given: slices of request_text.
    requests: std.ArrayList([]const u8) = .empty,
    /// The upper-cased request, its room reused from one setRequests to the next.
    request_text: std.ArrayList(u8) = .empty,
    /// Bytes stored in this job, against max_bytes.
    bytes: usize = 0,

    /// An empty store. Everything it keeps lives in `arena`.
    pub fn init(arena: std.mem.Allocator) Store {
        return .{ .arena = arena, .long = arena };
    }

    /// The job's part of the store moves to `arena`: the open set, the system results and the
    /// closed sets start empty there. What lived in the old arena is dropped, so the caller may
    /// reset it; the results request (in `long`) stays.
    pub fn rebase(self: *Store, arena: std.mem.Allocator) void {
        self.arena = arena;
        self.open = .empty;
        self.system = .empty;
        self.sets = .empty;
    }

    /// What ExecuteJobPrivate resets before a job (:5765 to :5785): _resultSetsTemp is a new
    /// list, _resultDict and _resultSysDict are cleared, _resultJobStatus is empty. The results
    /// request is not touched: it is the caller's, set before the job (ResultsRequests).
    pub fn beginJob(self: *Store) void {
        self.open.clearRetainingCapacity();
        self.system.clearRetainingCapacity();
        self.sets = .empty; // the last job's sets stay valid for whoever holds them
        self.job_status = "";
        self.bytes = 0;
    }

    /// The ResultsRequests setter (:2786): the dictionary cleared, then each non-empty word of
    /// `text` split at ';' upper-cased and added. Dictionary.Add throws on a key already there:
    /// the words before it stay, and the caller fails as upstream's ArgumentException does
    /// (DuplicateName).
    pub fn setRequests(self: *Store, text: []const u8) error{ OutOfMemory, DuplicateName }!void {
        self.requests.clearRetainingCapacity();
        self.request_text.clearRetainingCapacity();
        // Room for every word first: the keys are slices of it, so it must not move.
        try self.request_text.ensureTotalCapacity(self.long, text.len);
        var it = std.mem.splitScalar(u8, text, ';');
        while (it.next()) |word| {
            if (word.len == 0) continue;
            for (self.requests.items) |k| {
                if (eqlUpper(k, word)) return error.DuplicateName;
            }
            const start = self.request_text.items.len;
            for (word) |c| self.request_text.appendAssumeCapacity(upper_table[c]);
            try self.requests.append(self.long, self.request_text.items[start..]);
        }
    }

    /// Whether the job was asked for result `name`: true when the request is empty (no request:
    /// every result) or holds `name` upper-cased. OpEtag jumps when this is false (:994).
    pub fn requested(self: *const Store, name: []const u8) bool {
        if (self.requests.items.len == 0) return true;
        for (self.requests.items) |k| {
            if (eqlUpper(k, name)) return true;
        }
        return false;
    }

    /// SetResultData (:4578): into the open set under the upper-cased name; a name already there
    /// is replaced, name, type and value, in its first place. The name and value are copied.
    pub fn put(self: *Store, e: Entry) error{ OutOfMemory, TooLarge }!void {
        return self.putInto(&self.open, e);
    }

    /// SetSysResultData (:4604): the same, into the system results.
    pub fn putSystem(self: *Store, e: Entry) error{ OutOfMemory, TooLarge }!void {
        return self.putInto(&self.system, e);
    }

    /// OpEnewset (EdOperations.cs:542): when the open set is not empty, it becomes a closed set
    /// and the open set is cleared; an empty open set adds nothing. The end of a job that ends
    /// normally does the same (EdiabasNet.cs:5856): the caller calls this before `finish`. A job
    /// that ends in an exception skips that step, and its open set is lost (as upstream's).
    /// TooManySets: max_sets sets are closed already (D17; at the end of a job too, ruling
    /// R-endcap: the job fails with the cap's message and `finish` still builds set 0).
    /// TooLarge: the byte cap (D18).
    pub fn newSet(self: *Store) error{ OutOfMemory, TooManySets, TooLarge }!void {
        if (self.open.count() == 0) return;
        if (self.sets.items.len >= max_sets) return error.TooManySets;
        const entries = self.open.values();
        const cost = entries.len * @sizeOf(Entry);
        if (cost > max_bytes - self.bytes) return error.TooLarge;
        const copy = try self.arena.dupe(Entry, entries);
        try self.sets.append(self.arena, .{ .entries = copy });
        self.bytes += cost;
        self.open.clearRetainingCapacity();
    }

    /// The bytes this job may still store before max_bytes (D18).
    pub fn room(self: *const Store) usize {
        return max_bytes - self.bytes;
    }

    /// A set built whole, as the virtual jobs build theirs (`resultSets.Add(new
    /// Dictionary(resultDict))`, Net:5944): not through the open set, so names that differ only
    /// by case are two entries, as an ordinal dictionary keeps them. `entries` already live in
    /// the store's arena and took `cost` bytes, counted as `put` counts them. TooManySets and
    /// TooLarge: the caps (D17, D18), the store left as it was.
    pub fn appendSet(self: *Store, entries: []const Entry, cost: usize) error{ OutOfMemory, TooManySets, TooLarge }!void {
        if (self.sets.items.len >= max_sets) return error.TooManySets;
        if (cost > max_bytes - self.bytes) return error.TooLarge;
        try self.sets.append(self.arena, .{ .entries = entries });
        self.bytes += cost;
    }

    /// What one entry costs against max_bytes: its name twice (the name and the key `put`
    /// keeps), its value's bytes and the entry itself.
    pub fn entryCost(e: Entry) usize {
        const payload: usize = switch (e.value) {
            .integer, .real => 0,
            .text, .binary => |b| b.len,
        };
        return 2 * e.name.len + payload + @sizeOf(Entry);
    }

    /// The finally of ExecuteJobPrivate (:5873): set 0 (CreateSystemResultDict, :4616) put
    /// before the closed sets. Set 0 is VARIANTE, GRUPPE and FAMILIE (EdiabasVersion 0x773 is
    /// at least 7.6.0, :4634), OBJECT, JOBNAME, SAETZE (the closed sets, type W), then with
    /// SystemResults JOBSTATUS and UBATTCURRENT, UBATTHISTORY, IGNITIONCURRENT,
    /// IGNITIONHISTORY (type I, -1: no interface of this engine is in simulation mode), then
    /// each system result whose name set 0 does not already have. The open set is not closed
    /// here (see newSet). The slice is new; the store may begin the next job.
    pub fn finish(self: *Store, info: SystemInfo) error{OutOfMemory}![]const Set {
        var zero: Map = .empty;
        const a = self.arena;
        try addFixed(a, &zero, .{ .name = "VARIANTE", .type = .S, .value = .{ .text = try caseAlloc(a, info.variant, &upper_table) } });
        try addFixed(a, &zero, .{ .name = "GRUPPE", .type = .S, .value = .{ .text = try caseAlloc(a, info.group, &lower_table) } });
        try addFixed(a, &zero, .{ .name = "FAMILIE", .type = .S, .value = .{ .text = try caseAlloc(a, info.family, &lower_table) } });
        try addFixed(a, &zero, .{ .name = "OBJECT", .type = .S, .value = .{ .text = try a.dupe(u8, info.object) } });
        try addFixed(a, &zero, .{ .name = "JOBNAME", .type = .S, .value = .{ .text = try a.dupe(u8, info.job) } });
        try addFixed(a, &zero, .{ .name = "SAETZE", .type = .W, .value = .{ .integer = @as(i64, @intCast(self.sets.items.len)) } }); // at most max_sets
        if (info.system_results) {
            try addFixed(a, &zero, .{ .name = "JOBSTATUS", .type = .S, .value = .{ .text = try a.dupe(u8, self.job_status) } });
            for ([_][]const u8{ "UBATTCURRENT", "UBATTHISTORY", "IGNITIONCURRENT", "IGNITIONHISTORY" }) |n| {
                try addFixed(a, &zero, .{ .name = n, .type = .I, .value = .{ .integer = -1 } });
            }
        }
        // `if (!resultDictSystem.ContainsKey(key)) Add`: the key is the upper-cased name.
        for (self.system.keys(), self.system.values()) |k, e| {
            const gop = try zero.getOrPut(a, k);
            if (!gop.found_existing) gop.value_ptr.* = e;
        }
        const out = try a.alloc(Set, self.sets.items.len + 1);
        out[0] = .{ .entries = zero.values() };
        @memcpy(out[1..], self.sets.items);
        return out;
    }

    fn putInto(self: *Store, map: *Map, e: Entry) error{ OutOfMemory, TooLarge }!void {
        // The name, its upper-cased key, the value's bytes, the entry.
        const c = entryCost(e);
        if (c > max_bytes - self.bytes) return error.TooLarge;
        const key = try upperAlloc(self.arena, e.name);
        const copy: Entry = .{ .name = try self.arena.dupe(u8, e.name), .type = e.type, .value = switch (e.value) {
            .integer, .real => e.value,
            .text => |t| .{ .text = try self.arena.dupe(u8, t) },
            .binary => |b| .{ .binary = try self.arena.dupe(u8, b) },
        } };
        // A key already there keeps its place (and its key, which upper-cases the same); the
        // entry, name included, is the new one.
        const gop = try map.getOrPut(self.arena, key);
        gop.value_ptr.* = copy;
        self.bytes += c;
    }
};

/// _infoProgressText, _infoProgressPos and _infoProgressRange (:2477): what iupdate, irange and
/// iincpos write (EdOperations.cs:1352 to :1389). ExecuteJobPrivate sets them to "", -1, -1
/// before a job (:5782): `beginJob`.
pub const Progress = struct {
    text: []const u8 = "",
    pos: i64 = -1,
    range: i64 = -1,
    /// Where `text` lives, reused from update to update so a loop of iupdate does not grow the
    /// arena.
    buf: std.ArrayList(u8) = .empty,

    pub fn beginJob(self: *Progress) void {
        self.text = "";
        self.pos = -1;
        self.range = -1;
    }

    /// `_infoProgressText = progressText`, a copy.
    pub fn setText(self: *Progress, arena: std.mem.Allocator, text: []const u8) error{OutOfMemory}!void {
        self.buf.clearRetainingCapacity();
        try self.buf.appendSlice(arena, text);
        self.text = self.buf.items;
    }
};

/// Set 0's fixed entries are added once each, under their own (already upper-case) names.
fn addFixed(a: std.mem.Allocator, map: *Map, e: Entry) error{OutOfMemory}!void {
    try map.put(a, e.name, e);
}

fn upperAlloc(a: std.mem.Allocator, s: []const u8) error{OutOfMemory}![]u8 {
    return caseAlloc(a, s, &upper_table);
}

fn caseAlloc(a: std.mem.Allocator, s: []const u8, table: *const [256]u8) error{OutOfMemory}![]u8 {
    const out = try a.alloc(u8, s.len);
    for (s, out) |c, *o| o.* = table[c];
    return out;
}

/// Whether `a` and `b` upper-case to the same bytes.
fn eqlUpper(a: []const u8, b: []const u8) bool {
    if (a.len != b.len) return false;
    for (a, b) |x, y| {
        if (upper_table[x] != upper_table[y]) return false;
    }
    return true;
}

const upper_table = win1252.upper_byte;
const lower_table = win1252.lower_byte;
const win1252 = @import("../win1252.zig");

const testing = std.testing;

fn intOf(e: ?*const Entry) !i64 {
    const x = e orelse return error.TestUnexpectedResult;
    return switch (x.value) {
        .integer => |v| v,
        else => error.TestUnexpectedResult,
    };
}

fn textOf(e: ?*const Entry) ![]const u8 {
    const x = e orelse return error.TestUnexpectedResult;
    return switch (x.value) {
        .text => |v| v,
        else => error.TestUnexpectedResult,
    };
}

fn expectNames(set: Set, names: []const []const u8) !void {
    try testing.expectEqual(names.len, set.entries.len);
    for (names, set.entries) |n, e| try testing.expectEqualStrings(n, e.name);
}

const info_fix: SystemInfo = .{ .variant = "fix_Host", .group = "D_Grp", .family = "Fam\xC4", .object = "fix_Host", .job = "Job_1", .system_results = true };

test "put: a name is kept as written, found by its upper case; a second put replaces the value in the first one's place" {
    // Net:4578. fix_host's HOST_RESULTS: SAME 1, OTHER 2, SAME 3, Mixed 4, MIXED 5 is the set
    // SAME 3, OTHER 2, MIXED 5.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var s: Store = .init(arena.allocator());
    s.beginJob();
    var name = "Mixed".*;
    try s.put(.{ .name = "SAME", .type = .L, .value = .{ .integer = 1 } });
    try s.put(.{ .name = "OTHER", .type = .L, .value = .{ .integer = 2 } });
    try s.put(.{ .name = "SAME", .type = .L, .value = .{ .integer = 3 } });
    try s.put(.{ .name = &name, .type = .L, .value = .{ .integer = 4 } });
    name[0] = 'X'; // the store holds a copy
    const open: Set = .{ .entries = s.open.values() };
    try expectNames(open, &.{ "SAME", "OTHER", "Mixed" });
    try testing.expectEqual(4, try intOf(open.get("mIXED")));
    // A later name that differs only in case: one result, the later name and type, in place.
    try s.put(.{ .name = "MIXED", .type = .S, .value = .{ .text = "five" } });
    const after: Set = .{ .entries = s.open.values() };
    try expectNames(after, &.{ "SAME", "OTHER", "MIXED" });
    try testing.expectEqual(3, try intOf(after.get("same")));
    try testing.expectEqualStrings("five", try textOf(after.get("Mixed")));
    try testing.expectEqual(ResultTypeOf.S, after.get("mixed").?.type);
    // Windows-1252 letters upper-case as .NET's invariant culture does: ä is Ä, ÿ is Ÿ (0x9F).
    try s.put(.{ .name = "\xE4\xFF", .type = .B, .value = .{ .integer = 1 } });
    try s.put(.{ .name = "\xC4\x9F", .type = .B, .value = .{ .integer = 2 } });
    const last: Set = .{ .entries = s.open.values() };
    try testing.expectEqual(4, last.entries.len);
    try testing.expectEqualStrings("\xC4\x9F", last.entries[3].name);
    try testing.expectEqual(2, try intOf(last.get("\xE4\xFF")));
    // µ (0xB5) has no upper case in Windows-1252: it is only itself.
    try testing.expectEqual(null, last.get("\xC4\xFF\xB5"));
}

const ResultTypeOf = numbers.ResultType;

test "newSet: closes the open set; an empty open set adds nothing" {
    // Ops:542: `_resultDict.Count > 0` before the copy; fix_host's HOST_RESULTS has two enewsets
    // in a row and two sets.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var s: Store = .init(arena.allocator());
    s.beginJob();
    try s.newSet(); // nothing open
    try testing.expectEqual(0, s.sets.items.len);
    try s.put(.{ .name = "A", .type = .L, .value = .{ .integer = 1 } });
    try s.newSet();
    try s.newSet();
    try testing.expectEqual(1, s.sets.items.len);
    try testing.expectEqual(0, s.open.count());
    // The open set starts over: a name of the closed set is a new entry of the next one.
    try s.put(.{ .name = "A", .type = .L, .value = .{ .integer = 2 } });
    try s.put(.{ .name = "B", .type = .L, .value = .{ .integer = 3 } });
    try s.newSet();
    try testing.expectEqual(2, s.sets.items.len);
    try testing.expectEqual(1, try intOf(s.sets.items[0].get("a")));
    try expectNames(s.sets.items[1], &.{ "A", "B" });
    try testing.expectEqual(2, try intOf(s.sets.items[1].get("A")));
}

test "finish: set 0 is VARIANTE, GRUPPE, FAMILIE, OBJECT, JOBNAME, SAETZE, then JOBSTATUS and the four -1 values when SystemResults is not 0" {
    // Net:4616: VARIANTE upper-cased, GRUPPE and FAMILIE lower-cased, OBJECT and JOBNAME as given.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var s: Store = .init(arena.allocator());
    s.beginJob();
    s.job_status = "OKAY";
    const with = try s.finish(info_fix);
    try testing.expectEqual(1, with.len);
    const zero = with[0];
    try expectNames(zero, &.{ "VARIANTE", "GRUPPE", "FAMILIE", "OBJECT", "JOBNAME", "SAETZE", "JOBSTATUS", "UBATTCURRENT", "UBATTHISTORY", "IGNITIONCURRENT", "IGNITIONHISTORY" });
    try testing.expectEqualStrings("FIX_HOST", try textOf(zero.get("VARIANTE")));
    try testing.expectEqualStrings("d_grp", try textOf(zero.get("GRUPPE")));
    try testing.expectEqualStrings("fam\xE4", try textOf(zero.get("FAMILIE")));
    try testing.expectEqualStrings("fix_Host", try textOf(zero.get("OBJECT")));
    try testing.expectEqualStrings("Job_1", try textOf(zero.get("JOBNAME")));
    try testing.expectEqual(0, try intOf(zero.get("SAETZE")));
    try testing.expectEqual(ResultTypeOf.W, zero.get("SAETZE").?.type);
    try testing.expectEqualStrings("OKAY", try textOf(zero.get("JOBSTATUS")));
    for (zero.entries[7..]) |e| {
        try testing.expectEqual(ResultTypeOf.I, e.type);
        try testing.expectEqual(-1, try intOf(&e));
    }
    for (zero.entries[0..5]) |e| try testing.expectEqual(ResultTypeOf.S, e.type);

    // SystemResults 0: no JOBSTATUS and no -1 values. fix_host's records (offline, default
    // config) have them; this is the other branch.
    s.beginJob();
    var no = info_fix;
    no.system_results = false;
    no.group = "";
    no.family = "";
    const without = try s.finish(no);
    try expectNames(without[0], &.{ "VARIANTE", "GRUPPE", "FAMILIE", "OBJECT", "JOBNAME", "SAETZE" });
    try testing.expectEqualStrings("", try textOf(without[0].get("GRUPPE")));
    // The first finish's sets are untouched by the next job.
    try testing.expectEqualStrings("OKAY", try textOf(zero.get("JOBSTATUS")));
}

test "finish: SAETZE counts the sets after set 0; OBJECT is the base file's name for a job that lives there" {
    // Net:4619: objectName is jobInfo.UsesInfo.Name when the job is in a base file; VARIANTE
    // stays the SGBD the job was asked of.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var s: Store = .init(arena.allocator());
    s.beginJob();
    for (0..3) |i| {
        try s.put(.{ .name = "N", .type = .L, .value = .{ .integer = @intCast(i) } });
        try s.newSet();
    }
    var info = info_fix;
    info.variant = "d_motor";
    info.object = "std_base";
    const out = try s.finish(info);
    try testing.expectEqual(4, out.len);
    try testing.expectEqual(3, try intOf(out[0].get("SAETZE")));
    try testing.expectEqualStrings("D_MOTOR", try textOf(out[0].get("VARIANTE")));
    try testing.expectEqualStrings("std_base", try textOf(out[0].get("OBJECT")));
    for (out[1..], 0..) |set, i| try testing.expectEqual(@as(i64, @intCast(i)), try intOf(set.get("N")));

    // An open set the caller did not close (a job that ended in an exception) is not counted
    // and not returned.
    s.beginJob();
    try s.put(.{ .name = "LOST", .type = .L, .value = .{ .integer = 1 } });
    const raised = try s.finish(info);
    try testing.expectEqual(1, raised.len);
    try testing.expectEqual(0, try intOf(raised[0].get("SAETZE")));
}

test "finish: a system result is appended to set 0 unless set 0 already has its name" {
    // Net:4664: by the upper-cased key. With SystemResults 0, JOBSTATUS is not one of set 0's
    // own names, so an ergsysi "JOBSTATUS" is appended.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var s: Store = .init(arena.allocator());
    s.beginJob();
    try s.putSystem(.{ .name = "Fix_Sysres", .type = .I, .value = .{ .integer = 7 } });
    try s.putSystem(.{ .name = "jobname", .type = .I, .value = .{ .integer = 1 } });
    try s.putSystem(.{ .name = "JobStatus", .type = .I, .value = .{ .integer = 2 } });
    try s.putSystem(.{ .name = "FIX_SYSRES", .type = .I, .value = .{ .integer = 8 } }); // replaces in place
    const out = try s.finish(info_fix);
    try expectNames(out[0], &.{ "VARIANTE", "GRUPPE", "FAMILIE", "OBJECT", "JOBNAME", "SAETZE", "JOBSTATUS", "UBATTCURRENT", "UBATTHISTORY", "IGNITIONCURRENT", "IGNITIONHISTORY", "FIX_SYSRES" });
    try testing.expectEqual(8, try intOf(out[0].get("fix_sysres")));
    try testing.expectEqualStrings("Job_1", try textOf(out[0].get("JOBNAME")));

    s.beginJob(); // the system results are cleared
    try s.putSystem(.{ .name = "JobStatus", .type = .I, .value = .{ .integer = 2 } });
    var no = info_fix;
    no.system_results = false;
    const quiet = try s.finish(no);
    try expectNames(quiet[0], &.{ "VARIANTE", "GRUPPE", "FAMILIE", "OBJECT", "JOBNAME", "SAETZE", "JobStatus" });
    try testing.expectEqual(2, try intOf(quiet[0].get("JOBSTATUS")));
}

test "setRequests: words split at ';', empty words skipped, upper-cased; a word given twice is DuplicateName with the words before it kept" {
    // Net:2786: Dictionary.Add throws on a key already there (an ArgumentException upstream).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var s: Store = .init(arena.allocator());
    try testing.expect(s.requested("ANY")); // no request: every result
    try s.setRequests(";wanted;;Other\xE4;");
    try testing.expectEqual(2, s.requests.items.len);
    try testing.expectEqualStrings("WANTED", s.requests.items[0]);
    try testing.expect(s.requested("Wanted"));
    try testing.expect(s.requested("OTHER\xC4"));
    try testing.expect(!s.requested("UNWANTED"));
    s.beginJob(); // the request outlives a job
    try testing.expect(!s.requested("UNWANTED"));
    try testing.expectError(error.DuplicateName, s.setRequests("A;B;a;C"));
    try testing.expectEqual(2, s.requests.items.len);
    try testing.expect(s.requested("b"));
    try testing.expect(!s.requested("C"));
    try s.setRequests("");
    try testing.expect(s.requested("C"));
}

test "beginJob: the open set, the system results, the closed sets, the job status and the byte count start over" {
    // Net:5765 to :5785.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var s: Store = .init(arena.allocator());
    s.beginJob();
    try s.put(.{ .name = "A", .type = .L, .value = .{ .integer = 1 } });
    try s.newSet();
    try s.put(.{ .name = "B", .type = .L, .value = .{ .integer = 1 } });
    try s.putSystem(.{ .name = "C", .type = .I, .value = .{ .integer = 1 } });
    s.job_status = "X";
    try testing.expect(s.bytes > 0);
    s.beginJob();
    try testing.expectEqual(0, s.open.count());
    try testing.expectEqual(0, s.system.count());
    try testing.expectEqual(0, s.sets.items.len);
    try testing.expectEqualStrings("", s.job_status);
    try testing.expectEqual(0, s.bytes);
}

test "progress: beginJob gives \"\", -1, -1; setText copies" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var p: Progress = .{};
    var t = "step".*;
    try p.setText(arena.allocator(), &t);
    t[0] = 'X';
    try testing.expectEqualStrings("step", p.text);
    p.pos = 3;
    p.range = 9;
    p.beginJob();
    try testing.expectEqual(Progress{ .text = "", .pos = -1, .range = -1, .buf = p.buf }, p);
}
