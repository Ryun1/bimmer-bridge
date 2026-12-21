//! The description screen and the owner's approvals, as the agent's CommentScreen.cs
//! (docs/api.md "Description screen"). A job the policy allows only by a pattern runs only when
//! its description mentions none of the policy's screen terms, or when the owner pinned an
//! approval (`ECU:JOB@hash` in `reviewedJobs`) to the description's hash. The shared fixture
//! policy/cases/screen-cases.json, written by reference/engine/Core.Tests/ScreenCasesTests.cs, is
//! checked by the tests below. Text is UTF-8 decoded from Windows-1252, so every code point is
//! in the win1252 table; casing, letters and white space come from that table.

const std = @import("std");
const policy = @import("policy.zig");
const win1252 = @import("win1252.zig");

const Sha256 = std.crypto.hash.sha2.Sha256;

pub const hash_length = 12;

/// First 12 lower-case hex digits of the SHA-256 of the trimmed description's UTF-8 bytes: what
/// a pinned approval holds. 48 bits notices a change; it does not resist a forged description.
/// Trimmed by the Windows-1252 table: white space outside it (such as U+3000, which .NET would
/// trim) is kept, but text decoded from Windows-1252 cannot hold any.
pub fn descriptionHash(description: []const u8) [hash_length]u8 {
    return shortHash(&.{win1252.trim(description)});
}

/// The first 12 hex digits of the SHA-256 of `parts` joined by newlines.
fn shortHash(parts: []const []const u8) [hash_length]u8 {
    var h = Sha256.init(.{});
    for (parts, 0..) |part, i| {
        if (i > 0) h.update("\n");
        h.update(part);
    }
    const hex = std.fmt.bytesToHex(h.finalResult(), .lower);
    return hex[0..hash_length].*;
}

/// The parsed `reviewedJobs` list (CommentScreen.cs ApprovalList). Only `ECU:JOB@hhhhhhhhhhhh`
/// with 12 lower-case hex digits and upper-case names approves anything; every other distinct
/// entry, an unpinned `ECU:JOB` among them, is counted as ignored. D5: an entry holding a
/// character outside Windows-1252 is ignored. Allocated in the arena given to init.
pub const ApprovalList = struct {
    pinned_count: usize,
    ignored_count: usize,
    /// Distinct pinned entries as written, sorted by bytes.
    entries: []const []const u8,
    /// Every distinct entry as written, pinned or ignored, sorted by bytes: what sameAs compares.
    all: []const []const u8,
    /// Internal to lookup (Zig fields cannot be private; Pin is not pub): one per pinned
    /// ECU:JOB, sorted by key, each with its distinct hashes, sorted.
    pins: []const Pin,

    const Pin = struct { key: []const u8, hashes: []const [hash_length]u8 };

    pub fn init(arena: std.mem.Allocator, reviewed_jobs: []const []const u8) std.mem.Allocator.Error!ApprovalList {
        var all: std.StringArrayHashMapUnmanaged(void) = .empty;
        for (reviewed_jobs) |e| try all.put(arena, e, {});

        var entries: std.ArrayList([]const u8) = .empty;
        var pins: std.StringArrayHashMapUnmanaged(std.ArrayList([hash_length]u8)) = .empty;
        for (all.keys()) |e| {
            const parsed = parseEntry(e) orelse continue;
            const hash = parsed.hash orelse continue;
            if (!isUpperCase(parsed.key)) continue;
            try entries.append(arena, e);
            const slot = try pins.getOrPut(arena, parsed.key);
            if (!slot.found_existing) slot.value_ptr.* = .empty;
            // Distinct entries with the same key differ in their hash.
            try slot.value_ptr.append(arena, hash);
        }

        const all_sorted = try arena.dupe([]const u8, all.keys());
        std.mem.sort([]const u8, all_sorted, {}, lessThan);
        std.mem.sort([]const u8, entries.items, {}, lessThan);
        const pin_list = try arena.alloc(Pin, pins.count());
        for (pins.keys(), pins.values(), pin_list) |key, *hashes, *pin| {
            std.mem.sort([hash_length]u8, hashes.items, {}, hashLessThan);
            pin.* = .{ .key = key, .hashes = hashes.items };
        }
        std.mem.sort(Pin, pin_list, {}, pinLessThan);

        return .{
            .pinned_count = entries.items.len,
            .ignored_count = all_sorted.len - entries.items.len,
            .entries = entries.items,
            .all = all_sorted,
            .pins = pin_list,
        };
    }

    /// First 12 lower-case hex digits of the SHA-256 of the entries joined by newlines: the Mac
    /// compares it to notice a change.
    pub fn entriesHash(self: *const ApprovalList) [hash_length]u8 {
        return shortHash(self.entries);
    }

    /// The pinned hashes for ECU:JOB (upper-cased names from the verdict), or null. Names are
    /// matched exactly.
    pub fn lookup(self: *const ApprovalList, ecu: []const u8, job: []const u8) ?[]const [hash_length]u8 {
        for (self.pins) |pin| {
            const k = pin.key;
            if (k.len == ecu.len + 1 + job.len and std.mem.startsWith(u8, k, ecu) and k[ecu.len] == ':' and std.mem.endsWith(u8, k, job)) {
                return pin.hashes;
            }
        }
        return null;
    }

    /// Same entries, ignored ones included, whatever their order or repetition.
    pub fn sameAs(self: *const ApprovalList, other: *const ApprovalList) bool {
        if (self.all.len != other.all.len) return false;
        for (self.all, other.all) |a, b| {
            if (!std.mem.eql(u8, a, b)) return false;
        }
        return true;
    }
};

fn lessThan(_: void, a: []const u8, b: []const u8) bool {
    return std.mem.order(u8, a, b) == .lt;
}

fn hashLessThan(_: void, a: [hash_length]u8, b: [hash_length]u8) bool {
    return std.mem.order(u8, &a, &b) == .lt;
}

fn pinLessThan(_: void, a: ApprovalList.Pin, b: ApprovalList.Pin) bool {
    return lessThan({}, a.key, b.key);
}

/// The reference's entry shape, `\A(?<key>[^\s:@]+:[^\s:@]+)(?:@(?<hash>[0-9a-f]{12}))?\z`,
/// written out. Null when the entry has another shape or, D5, a character outside
/// Windows-1252 (invalid UTF-8 included).
fn parseEntry(entry: []const u8) ?struct { key: []const u8, hash: ?[hash_length]u8 } {
    if (!win1252.inRepertoire(entry)) return null;
    const at = std.mem.indexOfScalar(u8, entry, '@');
    const key = entry[0 .. at orelse entry.len];
    const colon = std.mem.indexOfScalar(u8, key, ':') orelse return null;
    if (!isName(key[0..colon]) or !isName(key[colon + 1 ..])) return null;
    const at_index = at orelse return .{ .key = key, .hash = null };
    const hash = entry[at_index + 1 ..];
    if (hash.len != hash_length) return null;
    for (hash) |c| {
        if (!std.ascii.isDigit(c) and !(c >= 'a' and c <= 'f')) return null;
    }
    return .{ .key = key, .hash = hash[0..hash_length].* };
}

/// `[^\s:@]+`: one or more characters, none white space, ':' or '@'. `s` is in the table.
fn isName(s: []const u8) bool {
    if (s.len == 0) return false;
    var it = std.unicode.Utf8View.initUnchecked(s).iterator();
    while (it.nextCodepoint()) |cp| {
        if (cp == ':' or cp == '@' or win1252.isWhiteSpace(cp) orelse true) return false;
    }
    return true;
}

/// Unchanged by upper-casing (`key == key.ToUpperInvariant()`): ß, which has no single
/// upper-case form, counts as upper case. `key` is in the table.
fn isUpperCase(key: []const u8) bool {
    var it = std.unicode.Utf8View.initUnchecked(key).iterator();
    while (it.nextCodepoint()) |cp| {
        if (win1252.upper(cp) != cp) return false;
    }
    return true;
}

pub const ScreenResult = struct { passed: bool, matched: []const []const u8 };

/// Screens one job description with the policy's terms. Every ignore entry is first replaced
/// by a space, case-insensitively; the screen then refuses when what is left mentions any term
/// (`matched`, in the policy's order), or when the description is empty or holds nothing but
/// words that contain an ignore entry. A policy that did not load has no terms, and text that
/// is not UTF-8 or holds a character outside Windows-1252 (D5: outside the table casing is
/// identity, so a term could go unmatched) cannot be screened: neither passes.
pub fn screen(arena: std.mem.Allocator, p: *const policy.Policy, description: ?[]const u8) std.mem.Allocator.Error!ScreenResult {
    const refused: ScreenResult = .{ .passed = false, .matched = &.{} };
    const d = description orelse return refused;
    if (!win1252.inRepertoire(d) or win1252.isBlank(d) or p.screen_terms.len == 0) return refused;

    // A space, not nothing: removing an entry must not join the text around it into a term.
    var text: []const u8 = d;
    for (p.screen_ignore) |i| text = try replaceIgnoreCase(arena, text, i, " ");

    var matched: std.ArrayList([]const u8) = .empty;
    for (p.screen_terms) |t| {
        if (win1252.containsIgnoreCase(text, t)) try matched.append(arena, t);
    }
    if (matched.items.len > 0) return .{ .passed = false, .matched = matched.items };

    // Only a label ("Jobbeschreibung:") is as good as no description. Judged by whole words, so
    // the "Job" left of "Jobbeschreibung" does not count as something the job says it does.
    return .{ .passed = hasTextBeyondIgnored(d, p.screen_ignore), .matched = &.{} };
}

/// .NET `string.Replace(old, new, OrdinalIgnoreCase)`: every non-overlapping match of `old`,
/// left to right, replaced, compared as win1252.containsIgnoreCase compares. `text` and `old`
/// are valid UTF-8; an empty `old` (which the
/// reference refuses and policy.parse never gives) changes nothing.
fn replaceIgnoreCase(arena: std.mem.Allocator, text: []const u8, old: []const u8, new: []const u8) std.mem.Allocator.Error![]const u8 {
    if (old.len == 0) return text;
    var out: std.ArrayList(u8) = .empty;
    var i: usize = 0;
    while (i < text.len) {
        if (win1252.startsWithIgnoreCase(text[i..], old)) |n| {
            try out.appendSlice(arena, new);
            i += n;
        } else {
            const n = std.unicode.utf8ByteSequenceLength(text[i]) catch unreachable;
            try out.appendSlice(arena, text[i..][0..n]);
            i += n;
        }
    }
    return out.items;
}

/// True when a letter or digit remains once every white-space-separated word that contains an
/// ignore entry is set aside. `description` is valid UTF-8; a code point outside the table is
/// neither white space nor a letter or digit.
fn hasTextBeyondIgnored(description: []const u8, ignore: []const []const u8) bool {
    var it = std.unicode.Utf8View.initUnchecked(description).iterator();
    var start: usize = 0;
    while (true) {
        const end = it.i;
        const cp = it.nextCodepoint();
        if (cp == null or win1252.isWhiteSpace(cp.?) orelse false) {
            if (end > start and wordCounts(description[start..end], ignore)) return true;
            if (cp == null) return false;
            start = it.i;
        }
    }
}

fn wordCounts(word: []const u8, ignore: []const []const u8) bool {
    for (ignore) |i| {
        if (win1252.containsIgnoreCase(word, i)) return false;
    }
    var it = std.unicode.Utf8View.initUnchecked(word).iterator();
    while (it.nextCodepoint()) |cp| {
        if (win1252.isLetterOrDigit(cp) orelse false) return true;
    }
    return false;
}

/// How the description was fetched: not asked for, read, or the read failed.
pub const Fetch = enum { skipped, read, failed };

pub const review_not_required = "not_required";
pub const review_not_checked = "not_checked";
pub const review_passed = "passed";
pub const review_needs_review = "needs_review";
pub const review_reviewed = "reviewed";

/// The verdict's review, as EdiabasService.ToJobVerdict gives it: "not_required",
/// "not_checked", "passed", "needs_review" or "reviewed". The same decision a run would make.
/// `arena` holds the screen's working text.
pub fn review(arena: std.mem.Allocator, p: *const policy.Policy, approvals: *const ApprovalList, v: policy.Verdict, fetch: Fetch, comment: ?[]const u8) std.mem.Allocator.Error![]const u8 {
    if (!v.allowed or !v.screen) return review_not_required;
    // A screened verdict always names the job; fail closed if one does not.
    const ecu = v.ecu orelse return review_needs_review;
    const job = v.job orelse return review_needs_review;

    if (approvals.lookup(ecu, job)) |hashes| {
        return switch (fetch) {
            .skipped => review_not_checked,
            .read => if (pinMatches(hashes, comment)) review_reviewed else review_needs_review,
            .failed => review_needs_review,
        };
    }

    return switch (fetch) {
        .skipped => review_not_checked,
        .failed => review_needs_review,
        .read => if ((try screen(arena, p, comment)).passed) review_passed else review_needs_review,
    };
}

/// A pin holds for this description; an empty or unread description never matches
/// (JobApproval.Matches). The run-time screen's CheckPin (service/job_screen.zig) asks it too.
pub fn pinMatches(hashes: []const [hash_length]u8, comment: ?[]const u8) bool {
    const c = comment orelse return false;
    if (win1252.isBlank(c)) return false;
    const h = descriptionHash(c);
    for (hashes) |pinned| {
        if (std.mem.eql(u8, &pinned, &h)) return true;
    }
    return false;
}

// ---- tests ---------------------------------------------------------------------------------

const testing = std.testing;
const Value = std.json.Value;

/// policy/cases/screen-cases.json read as JSON values, each field checked for its kind (a string
/// must be a JSON string, not an array of byte values).
fn loadCases(a: std.mem.Allocator) !Value {
    return std.json.parseFromSliceLeaky(Value, a, @embedFile("screen_cases"), .{});
}

fn field(v: Value, key: []const u8) !Value {
    if (v != .object) return error.BadFixture;
    return v.object.get(key) orelse error.BadFixture;
}

fn string(v: Value) ![]const u8 {
    return if (v == .string) v.string else error.BadFixture;
}

fn items(v: Value) ![]const Value {
    return if (v == .array) v.array.items else error.BadFixture;
}

fn texts(a: std.mem.Allocator, v: Value) ![]const []const u8 {
    const list = try items(v);
    const out = try a.alloc([]const u8, list.len);
    for (list, out) |x, *o| o.* = try string(x);
    return out;
}

fn flag(v: Value) !bool {
    return if (v == .bool) v.bool else error.BadFixture;
}

fn count(v: Value) !usize {
    return if (v == .integer and v.integer >= 0) @intCast(v.integer) else error.BadFixture;
}

fn eqlLists(a: []const []const u8, b: []const []const u8) bool {
    if (a.len != b.len) return false;
    for (a, b) |x, y| {
        if (!std.mem.eql(u8, x, y)) return false;
    }
    return true;
}

test "every screen case in policy/cases/screen-cases.json" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const p = try policy.embedded(a);
    try testing.expect(p.loaded());
    const cases = try items(try field(try loadCases(a), "screen"));
    try testing.expectEqual(@as(usize, 36), cases.len);
    var failed: usize = 0;
    for (cases) |c| {
        const d = try field(c, "description");
        const description: ?[]const u8 = if (d == .null) null else try string(d);
        const passed = try flag(try field(c, "passed"));
        const matched = try texts(a, try field(c, "matched"));
        const r = try screen(a, &p, description);
        if (r.passed != passed or !eqlLists(r.matched, matched)) {
            failed += 1;
            std.debug.print("screen case {?s}: want {} [{s}], got {} [{s}]\n", .{
                description, passed, try std.mem.join(a, ", ", matched), r.passed, try std.mem.join(a, ", ", r.matched),
            });
        }
    }
    try testing.expectEqual(@as(usize, 0), failed);
}

test "every hash case in policy/cases/screen-cases.json" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const cases = try items(try field(try loadCases(a), "hashes"));
    try testing.expectEqual(@as(usize, 5), cases.len);
    for (cases) |c| {
        const hash = descriptionHash(try string(try field(c, "description")));
        try testing.expectEqualStrings(try string(try field(c, "hash")), &hash);
    }
}

test "every approvals case in policy/cases/screen-cases.json" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const cases = try items(try field(try loadCases(a), "approvals"));
    try testing.expectEqual(@as(usize, 13), cases.len);
    for (cases) |c| {
        const list = try ApprovalList.init(a, try texts(a, try field(c, "reviewedJobs")));
        try testing.expectEqual(try count(try field(c, "pinned")), list.pinned_count);
        try testing.expectEqual(try count(try field(c, "ignored")), list.ignored_count);
        try testing.expect(eqlLists(try texts(a, try field(c, "entries")), list.entries));
        try testing.expectEqualStrings(try string(try field(c, "hash")), &list.entriesHash());
        for (try items(try field(c, "lookups"))) |l| {
            const want = try texts(a, try field(l, "hashes"));
            const got: []const [hash_length]u8 = list.lookup(try string(try field(l, "ecu")), try string(try field(l, "job"))) orelse &.{};
            try testing.expectEqual(want.len, got.len);
            for (want, got) |w, *g| try testing.expectEqualStrings(w, g);
        }
    }
}

const status_b: policy.Verdict = .{ .allowed = true, .rule = "allow.pattern", .screen = true, .ecu = "NVE_65", .job = "STATUS_B" };

fn expectReview(want: []const u8, reviewed: []const []const u8, v: policy.Verdict, fetch: Fetch, comment: ?[]const u8) !void {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const p = try policy.embedded(a);
    const approvals = try ApprovalList.init(a, reviewed);
    try testing.expectEqualStrings(want, try review(a, &p, &approvals, v, fetch, comment));
}

test "review: a verdict the screen does not apply to is not_required" {
    const denied: policy.Verdict = .{ .allowed = false, .rule = "default_deny", .screen = false, .ecu = "NVE_65", .job = "C_C_LESEN" };
    const global: policy.Verdict = .{ .allowed = true, .rule = "allow.global", .screen = false, .ecu = "NVE_65", .job = "IDENT" };
    const shape: policy.Verdict = .{ .allowed = false, .rule = "shape.job", .screen = false, .ecu = null, .job = null };
    for ([_]Fetch{ .skipped, .read, .failed }) |fetch| {
        try expectReview("not_required", &.{}, denied, fetch, "Startet B");
        try expectReview("not_required", &.{}, global, fetch, "Startet B");
        try expectReview("not_required", &.{}, shape, fetch, null);
    }
}

test "review: screened and not pinned" {
    try expectReview("not_checked", &.{}, status_b, .skipped, null);
    try expectReview("needs_review", &.{}, status_b, .failed, null);
    try expectReview("passed", &.{}, status_b, .read, "Status lesen");
    try expectReview("needs_review", &.{}, status_b, .read, "Startet B");
    try expectReview("needs_review", &.{}, status_b, .read, null);
    try expectReview("needs_review", &.{}, status_b, .read, "  ");
    // An unpinned entry approves nothing.
    try expectReview("needs_review", &.{"NVE_65:STATUS_B"}, status_b, .read, "Startet B");
    try expectReview("passed", &.{"NVE_65:STATUS_B"}, status_b, .read, "Status lesen");
}

test "review: pinned" {
    const pin: []const []const u8 = &.{"NVE_65:STATUS_B@7b69322a754f"};
    try expectReview("reviewed", pin, status_b, .read, "Startet B");
    try expectReview("reviewed", pin, status_b, .read, "\tStartet B \r\n");
    try expectReview("needs_review", pin, status_b, .read, "Status lesen");
    try expectReview("needs_review", pin, status_b, .read, null);
    try expectReview("needs_review", pin, status_b, .read, " ");
    try expectReview("needs_review", pin, status_b, .failed, "Startet B");
    try expectReview("not_checked", pin, status_b, .skipped, "Startet B");
    // Any of several pins approves; a pin beside an unpinned entry changes nothing.
    try expectReview("reviewed", &.{ "NVE_65:STATUS_B@0123456789ab", "NVE_65:STATUS_B@7b69322a754f" }, status_b, .read, "Startet B");
    try expectReview("needs_review", &.{ "NVE_65:STATUS_B", "NVE_65:STATUS_B@0123456789ab" }, status_b, .read, "Startet B");
    // A pin for another job does not apply.
    try expectReview("needs_review", &.{"NVE_65:STATUS_C@7b69322a754f"}, status_b, .read, "Startet B");
}

test "review agrees with the policy's own verdict" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const p = try policy.embedded(a);
    const v = try p.evaluate(a, "nve_65", "status_b", null, null);
    try testing.expect(v.allowed and v.screen);
    const approvals = try ApprovalList.init(a, &.{"NVE_65:STATUS_B@7b69322a754f"});
    try testing.expectEqualStrings("reviewed", try review(a, &p, &approvals, v, .read, "Startet B"));
}

test "D5: an approval holding a character outside Windows-1252 is ignored" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const list = try ApprovalList.init(a, &.{"NVE_65:STATUS_Ω@0123456789ab"});
    try testing.expectEqual(@as(usize, 0), list.pinned_count);
    try testing.expectEqual(@as(usize, 1), list.ignored_count);
    try testing.expectEqual(@as(usize, 0), list.entries.len);
    try testing.expect(list.lookup("NVE_65", "STATUS_Ω") == null);

    const invalid = try ApprovalList.init(a, &.{ "NVE_65:STATUS_\xff@0123456789ab", "NVE_65:STATUS_X@0123456789ab" });
    try testing.expectEqual(@as(usize, 1), invalid.pinned_count);
    try testing.expectEqual(@as(usize, 1), invalid.ignored_count);
}

test "sameAs compares every distinct entry, ignored ones included, in any order" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const x = "NVE_65:STATUS_X@b8ae0dd9d242";
    const y = "NVE_65:STATUS_Y@7b69322a754f";
    const base = try ApprovalList.init(a, &.{ x, y });
    try testing.expect(base.sameAs(&try ApprovalList.init(a, &.{ y, x, x })));
    try testing.expect(!base.sameAs(&try ApprovalList.init(a, &.{x})));
    try testing.expect(!base.sameAs(&try ApprovalList.init(a, &.{ x, y, "NVE_65:STATUS_Z" })));
    const ignored = try ApprovalList.init(a, &.{"A:B"});
    try testing.expect(!ignored.sameAs(&try ApprovalList.init(a, &.{"A:C"})));
    try testing.expect(ignored.sameAs(&try ApprovalList.init(a, &.{ "A:B", "A:B" })));
}

test "the screen fails closed" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    // A policy that did not load has no terms: nothing passes.
    const unloaded: policy.Policy = .{ .load_error = "policy.json is missing" };
    try testing.expect(!(try screen(a, &unloaded, "Status lesen")).passed);
    // Text that is not UTF-8 cannot be read, so it does not pass.
    const p = try policy.embedded(a);
    try testing.expect(!(try screen(a, &p, "Status \xff lesen")).passed);
    try testing.expect((try screen(a, &p, "Status lesen")).passed);
}

test "text outside Windows-1252 is refused, with nothing matched" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const p = try policy.embedded(a);
    // Outside the table casing is identity, so the screen could not be trusted to match a term.
    for ([_][]const u8{ "Status lesen Ω", "Status lesen \u{1F600}", "ſtart" }) |d| {
        const r = try screen(a, &p, d);
        try testing.expect(!r.passed);
        try testing.expectEqual(0, r.matched.len);
    }
    // Inside the repertoire, accented text still passes.
    try testing.expect((try screen(a, &p, "Status lesen, Größe")).passed);
}
