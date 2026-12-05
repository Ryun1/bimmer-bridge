//! The job policy's regular expressions, as a deliberately narrow subset:
//!
//!     ^ item* $      item = atom quantifier?
//!     atom           = one of [A-Za-z0-9_], or a class [ ... ] of such characters and
//!                      ranges lo-hi (low end first, both ends letters of the same case or
//!                      both digits)
//!     quantifier     = ? * + {n} {n,} {n,m}   (decimal digits, n <= m <= 1000)
//!
//! Everything else is `error.Unsupported` (the caller then fails closed): a missing anchor,
//! escapes, `.`, `|`, groups, negated or empty classes, non-ASCII bytes, a quantifier with
//! nothing before it or after another quantifier. No items at all (`^$`) is a pattern: it
//! matches the empty string only. Matching compares bytes, so a byte >= 0x80 never matches.
//!
//! Each item is expanded into positions (`x{2,4}` is two required and two optional `x`),
//! and matching simulates the set of live positions once per input byte: time is
//! input length times position count, with no recursion and no backtracking.

const std = @import("std");

pub const CompileError = error{ Unsupported, OutOfMemory };

const Set = std.StaticBitSet(128);

const Kind = enum { one, optional, star };

const Position = struct {
    set: *const Set,
    kind: Kind,
};

/// Cap on expanded positions; it bounds the matcher's stack scratch. A pattern needing more
/// is refused rather than approximated.
const max_positions = 4096;
const max_repeat = 1000;

pub const Pattern = struct {
    positions: []const Position,

    /// Whether the whole of `s` matches.
    pub fn matches(self: *const Pattern, s: []const u8) bool {
        const n = self.positions.len;
        var cur_buf = [_]bool{false} ** (max_positions + 1);
        var next_buf = [_]bool{false} ** (max_positions + 1);
        var cur = cur_buf[0 .. n + 1];
        var next = next_buf[0 .. n + 1];
        cur[0] = true;
        self.close(cur);
        for (s) |byte| {
            if (byte >= 128) return false;
            @memset(next, false);
            var any = false;
            for (self.positions, 0..) |p, i| {
                if (!cur[i] or !p.set.isSet(byte)) continue;
                switch (p.kind) {
                    .one, .optional => next[i + 1] = true,
                    .star => next[i] = true,
                }
                any = true;
            }
            if (!any) return false;
            self.close(next);
            std.mem.swap([]bool, &cur, &next);
        }
        return cur[n];
    }

    /// A live position in front of an optional or starred one is also live in front of the
    /// next.
    fn close(self: *const Pattern, live: []bool) void {
        for (self.positions, 0..) |p, i| {
            if (live[i] and p.kind != .one) live[i + 1] = true;
        }
    }
};

pub fn compile(arena: std.mem.Allocator, text: []const u8) CompileError!Pattern {
    if (text.len < 2 or text[0] != '^' or text[text.len - 1] != '$') return error.Unsupported;
    const body = text[1 .. text.len - 1];
    var positions: std.ArrayList(Position) = .empty;
    var i: usize = 0;
    while (i < body.len) {
        const set = try arena.create(Set);
        set.* = Set.initEmpty();
        i = try parseAtom(body, i, set);
        var min: usize = 1;
        var max: ?usize = 1;
        i = try parseQuantifier(body, i, &min, &max);
        if (positions.items.len + (max orelse min) + 1 > max_positions) return error.Unsupported;
        for (0..min) |_| try positions.append(arena, .{ .set = set, .kind = .one });
        if (max) |m| {
            for (0..m - min) |_| try positions.append(arena, .{ .set = set, .kind = .optional });
        } else {
            try positions.append(arena, .{ .set = set, .kind = .star });
        }
    }
    return .{ .positions = try positions.toOwnedSlice(arena) };
}

fn isWord(c: u8) bool {
    return std.ascii.isAlphanumeric(c) or c == '_';
}

/// Parses one atom at body[i..] into `set`; returns the index after it.
fn parseAtom(body: []const u8, start: usize, set: *Set) CompileError!usize {
    var i = start;
    const c = body[i];
    if (isWord(c)) {
        set.set(c);
        return i + 1;
    }
    if (c != '[') return error.Unsupported;
    i += 1;
    var members: usize = 0;
    while (true) {
        if (i >= body.len) return error.Unsupported;
        const lo = body[i];
        if (lo == ']') break;
        if (!isWord(lo)) return error.Unsupported;
        if (i + 2 < body.len and body[i + 1] == '-' and body[i + 2] != ']') {
            const hi = body[i + 2];
            const same_group = (std.ascii.isLower(lo) and std.ascii.isLower(hi)) or
                (std.ascii.isUpper(lo) and std.ascii.isUpper(hi)) or
                (std.ascii.isDigit(lo) and std.ascii.isDigit(hi));
            if (!same_group or lo > hi) return error.Unsupported;
            var ch = lo;
            while (true) {
                set.set(ch);
                if (ch == hi) break;
                ch += 1;
            }
            i += 3;
        } else {
            set.set(lo);
            i += 1;
        }
        members += 1;
    }
    if (members == 0) return error.Unsupported;
    return i + 1;
}

/// Parses an optional quantifier at body[i..]; returns the index after it. `max` null is
/// unbounded.
fn parseQuantifier(body: []const u8, start: usize, min: *usize, max: *?usize) CompileError!usize {
    if (start >= body.len) return start;
    switch (body[start]) {
        '?' => {
            min.* = 0;
            max.* = 1;
            return start + 1;
        },
        '*' => {
            min.* = 0;
            max.* = null;
            return start + 1;
        },
        '+' => {
            min.* = 1;
            max.* = null;
            return start + 1;
        },
        '{' => {},
        else => return start,
    }
    var i = start + 1;
    min.* = try parseNumber(body, &i);
    if (i >= body.len) return error.Unsupported;
    switch (body[i]) {
        '}' => max.* = min.*,
        ',' => {
            i += 1;
            if (i < body.len and body[i] == '}') {
                max.* = null;
            } else {
                const m = try parseNumber(body, &i);
                if (m < min.*) return error.Unsupported;
                max.* = m;
                if (i >= body.len or body[i] != '}') return error.Unsupported;
            }
        },
        else => return error.Unsupported,
    }
    return i + 1;
}

/// Decimal digits only (at most 1000), advancing `i` past them.
fn parseNumber(body: []const u8, i: *usize) CompileError!usize {
    var n: usize = 0;
    var digits: usize = 0;
    while (i.* < body.len and std.ascii.isDigit(body[i.*])) : (i.* += 1) {
        n = n * 10 + (body[i.*] - '0');
        digits += 1;
        if (n > max_repeat) return error.Unsupported;
    }
    if (digits == 0) return error.Unsupported;
    return n;
}

// ---- tests ----

const testing = std.testing;

fn expectCompiles(text: []const u8) !void {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    _ = try compile(arena.allocator(), text);
}

fn expectUnsupported(text: []const u8) !void {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    try testing.expectError(error.Unsupported, compile(arena.allocator(), text));
}

fn check(text: []const u8, input: []const u8) !bool {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const p = try compile(arena.allocator(), text);
    return p.matches(input);
}

test "the policy's patterns compile" {
    try expectCompiles("^[A-Za-z0-9_]{1,64}$");
    try expectCompiles("^STATUS_[A-Z0-9_]+$");
    try expectCompiles("^[A-Z_]+$");
    try expectCompiles("^STATUS_[A-Z]+$");
}

test "everything outside the subset is refused" {
    const refused = [_][]const u8{
        "",                  "([",        "^STATUS\\_[A-Z]+$", "^STATUS_\\d+$",
        "^STATUS_\\p{Lu}+$",
        "^STATUS_[A-ZÄÖÜ]+$",
        "STATUS_[A-Z]+",     "^A|B$",     "^.+$",              "^[^A]+$",
        "^[Z-A]$",           "^A{2,1}$",  "^A{1,1001}$",       "^+A$",
        "^[]$",              "^A+*$",     "^A{2}{3}$",         "^(A)$",
        "^A$B$",             "^A",        "A$",                "^",
        "^$x",               "^A{}$",     "^A{,3}$",           "^A{ 1}$",
        "^A{+1}$",           "^A{1$",     "^A{1,2$",           "^[A-]$",
        "^[-A]$",            "^[A-z]$",   "^[0-Z]$",           "^[_-a]$",
        "^[A-Z$",            "^A{1001}$", "^A{1001,}$",        "^A-$",
        "^ A$",              "^A\xc3$",
    };
    for (refused) |t| try expectUnsupported(t);
}

test "STATUS_ pattern" {
    const t = "^STATUS_[A-Z0-9_]+$";
    try testing.expect(try check(t, "STATUS_X"));
    try testing.expect(try check(t, "STATUS__"));
    try testing.expect(!try check(t, "STATUS_"));
    try testing.expect(!try check(t, "status_x"));
    try testing.expect(!try check(t, "STATUS_X\n"));
    try testing.expect(!try check(t, "XSTATUS_X"));
    try testing.expect(!try check(t, "STATUS_\xc3\x84"));
}

test "bounded name pattern" {
    const t = "^[A-Za-z0-9_]{1,64}$";
    try testing.expect(try check(t, "A" ** 64));
    try testing.expect(!try check(t, "A" ** 65));
    try testing.expect(!try check(t, ""));
    try testing.expect(!try check(t, "FS_LESEN;FS_LOESCHEN"));
    try testing.expect(!try check(t, "FS_LESEN "));
    try testing.expect(try check(t, "FS_LESEN"));
}

test "a later item can take what an earlier optional one could have" {
    try testing.expect(try check("^A?A?A?AAA$", "AAA"));
    try testing.expect(try check("^A?A?A?AAA$", "AAAAAA"));
    try testing.expect(!try check("^A?A?A?AAA$", "AA"));
    try testing.expect(!try check("^A?A?A?AAA$", "AAAAAAA"));
}

test "quantifiers" {
    try testing.expect(try check("^A{2}$", "AA"));
    try testing.expect(!try check("^A{2}$", "A"));
    try testing.expect(!try check("^A{2}$", "AAA"));
    try testing.expect(try check("^A{2,}$", "AAAAA"));
    try testing.expect(!try check("^A{2,}$", "A"));
    try testing.expect(try check("^A{0}$", ""));
    try testing.expect(try check("^$", ""));
    try testing.expect(!try check("^$", "A"));
    try testing.expect(try check("^A*B$", "B"));
    try testing.expect(try check("^A*B$", "AAB"));
    try testing.expect(try check("^A?B$", "AB"));
    try testing.expect(!try check("^A?B$", "AAB"));
    try testing.expect(try check("^[a-c0-2_]+$", "ab_1c"));
    try testing.expect(!try check("^[a-c0-2_]+$", "d"));
    try testing.expect(try check("^A{1000}$", "A" ** 1000));
}

test "a megabyte of input neither recurses nor goes quadratic" {
    const big = try testing.allocator.alloc(u8, 1 << 20);
    defer testing.allocator.free(big);
    @memset(big, 'A');
    try testing.expect(!try check("^[A-Za-z0-9_]{1,64}$", big));
    // Matching all of it (the whole megabyte is walked) with a starred and a bounded item.
    try testing.expect(try check("^A*$", big));
    try testing.expect(try check("^A+A{0,64}$", big));
    big[big.len - 1] = ' ';
    try testing.expect(!try check("^A*$", big));
}
