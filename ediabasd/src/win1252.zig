//! Windows-1252, as the .NET agent sees it: each byte's character, and that character's
//! invariant casing and character classes. EDIABAS strings are Windows-1252; policy text and
//! job names are compared here the way the C# agent compares them (OrdinalIgnoreCase, Trim,
//! IsNullOrWhiteSpace). The table is written out below; the test against
//! policy/cases/win1252-cases.json (written by reference/engine/Core.Tests/Win1252CasesTests.cs) is
//! what ties it to .NET.

const std = @import("std");

const Entry = struct {
    cp: u21,
    upper: u21,
    lower: u21,
    is_lower: bool,
    letter_or_digit: bool,
    white_space: bool,
};

/// The character byte `b` decodes to.
pub fn decodeByte(b: u8) u21 {
    return table[b].cp;
}

/// The byte `decodeByte` gives `cp` for, as Win1252.Encoding.GetBytes encodes one character;
/// null when there is none (the reference writes '?' for it: its encoder has no best-fit
/// mappings).
pub fn encode(cp: u21) ?u8 {
    // Every byte outside 0x80-0x9F decodes to the code point of the same value.
    if (cp < table.len and table[cp].cp == cp) return @intCast(cp);
    for (table[0x80..0xA0], 0x80..) |e, b| {
        if (e.cp == cp) return @intCast(b);
    }
    return null;
}

/// `bytes` decoded from Windows-1252 into UTF-8. The caller owns the result. Runs of ASCII
/// (bytes below 0x80, each its own character and its own UTF-8) are copied as they are; only the
/// other bytes are looked up, in `utf8_of`. One pass counts the length, so the result is
/// allocated once at its size.
pub fn decodeAlloc(gpa: std.mem.Allocator, bytes: []const u8) std.mem.Allocator.Error![]u8 {
    var len: usize = 0;
    var i: usize = 0;
    while (i < bytes.len) {
        const run = asciiRun(bytes[i..]);
        len += run;
        i += run;
        if (i < bytes.len) {
            len += utf8_of[bytes[i]].len;
            i += 1;
        }
    }
    const out = try gpa.alloc(u8, len);
    // Every byte from 0x80 up takes two or three: the same length means all ASCII.
    if (len == bytes.len) {
        @memcpy(out, bytes);
        return out;
    }
    i = 0;
    var o: usize = 0;
    while (i < bytes.len) {
        const run = asciiRun(bytes[i..]);
        @memcpy(out[o..][0..run], bytes[i..][0..run]);
        o += run;
        i += run;
        if (i < bytes.len) {
            const u = &utf8_of[bytes[i]];
            @memcpy(out[o..][0..u.len], u.bytes[0..u.len]);
            o += u.len;
            i += 1;
        }
    }
    return out;
}

/// How many bytes at the start of `bytes` are ASCII (below 0x80).
fn asciiRun(bytes: []const u8) usize {
    const lanes = 16;
    const V = @Vector(lanes, u8);
    var i: usize = 0;
    while (bytes.len - i >= lanes) : (i += lanes) {
        const v: V = bytes[i..][0..lanes].*;
        if (@reduce(.Or, v >= @as(V, @splat(0x80)))) break;
    }
    while (i < bytes.len and bytes[i] < 0x80) i += 1;
    return i;
}

/// A character's UTF-8: `len` bytes of `bytes`.
const Utf8 = struct { len: u8, bytes: [3]u8 };

/// Each byte's character as UTF-8 (every table entry is a scalar value below U+10000, so at
/// most three bytes), made at compile time from `table`.
const utf8_of: [256]Utf8 = blk: {
    @setEvalBranchQuota(10_000);
    var t: [256]Utf8 = undefined;
    for (&t, table) |*u, e| {
        var buf: [4]u8 = .{ 0, 0, 0, 0 };
        const n = std.unicode.utf8Encode(e.cp, &buf) catch @compileError("not a scalar value");
        if (n > 3) @compileError("longer than three bytes");
        u.* = .{ .len = n, .bytes = buf[0..3].* };
    }
    break :blk t;
};

/// Null when cp is not one of the 256 code points the table holds.
pub fn upper(cp: u21) ?u21 {
    return if (find(cp)) |e| e.upper else null;
}

pub fn lower(cp: u21) ?u21 {
    return if (find(cp)) |e| e.lower else null;
}

pub fn isLower(cp: u21) ?bool {
    return if (find(cp)) |e| e.is_lower else null;
}

pub fn isLetterOrDigit(cp: u21) ?bool {
    return if (find(cp)) |e| e.letter_or_digit else null;
}

pub fn isWhiteSpace(cp: u21) ?bool {
    return if (find(cp)) |e| e.white_space else null;
}

/// Valid UTF-8 whose every code point is in the table.
pub fn inRepertoire(utf8: []const u8) bool {
    var it = (std.unicode.Utf8View.init(utf8) catch return false).iterator();
    while (it.nextCodepoint()) |cp| {
        if (find(cp) == null) return false;
    }
    return true;
}

/// .NET OrdinalIgnoreCase: code point by code point on upper(). Code points outside the table
/// compare exactly; invalid UTF-8 never matches.
pub fn eqlIgnoreCase(a: []const u8, b: []const u8) bool {
    if (!std.unicode.utf8ValidateSlice(a) or !std.unicode.utf8ValidateSlice(b)) return false;
    return startsWithIgnoreCase(a, b) == a.len;
}

/// Whether `needle` occurs in `haystack`, compared as eqlIgnoreCase compares. An empty needle
/// occurs in every valid haystack.
pub fn containsIgnoreCase(haystack: []const u8, needle: []const u8) bool {
    if (!std.unicode.utf8ValidateSlice(haystack) or !std.unicode.utf8ValidateSlice(needle)) return false;
    var i: usize = 0;
    while (true) {
        if (startsWithIgnoreCase(haystack[i..], needle) != null) return true;
        if (i == haystack.len) return false;
        i += std.unicode.utf8ByteSequenceLength(haystack[i]) catch unreachable;
    }
}

/// .NET string.Trim(): leading and trailing white space removed. An invalid UTF-8 sequence
/// counts as not white space.
pub fn trim(utf8: []const u8) []const u8 {
    var start: usize = 0;
    var end: usize = 0;
    var seen = false;
    var i: usize = 0;
    while (i < utf8.len) {
        const n, const white = unitAt(utf8, i);
        if (!white) {
            if (!seen) start = i;
            seen = true;
            end = i + n;
        }
        i += n;
    }
    return if (seen) utf8[start..end] else utf8[0..0];
}

/// .NET string.IsNullOrWhiteSpace: empty, or white space only.
pub fn isBlank(utf8: []const u8) bool {
    return trim(utf8).len == 0;
}

/// The length and white-space flag of the code point at `i`; an invalid sequence is one byte
/// of not white space.
fn unitAt(utf8: []const u8, i: usize) struct { usize, bool } {
    const n = std.unicode.utf8ByteSequenceLength(utf8[i]) catch return .{ 1, false };
    if (i + n > utf8.len) return .{ 1, false };
    const cp = std.unicode.utf8Decode(utf8[i..][0..n]) catch return .{ 1, false };
    return .{ n, isWhiteSpace(cp) orelse false };
}

/// The bytes at the start of `haystack` that match all of `needle`, compared as eqlIgnoreCase
/// compares (code point by code point on upper(), exactly outside the table), or null. Both
/// must be valid UTF-8; the caller checks.
pub fn startsWithIgnoreCase(haystack: []const u8, needle: []const u8) ?usize {
    var h = std.unicode.Utf8View.initUnchecked(haystack).iterator();
    var n = std.unicode.Utf8View.initUnchecked(needle).iterator();
    while (n.nextCodepoint()) |nc| {
        const hc = h.nextCodepoint() orelse return null;
        if (fold(hc) != fold(nc)) return null;
    }
    return h.i;
}

fn fold(cp: u21) u21 {
    return upper(cp) orelse cp;
}

fn find(cp: u21) ?*const Entry {
    // Every byte outside 0x80-0x9F decodes to the code point of the same value.
    if (cp < table.len and table[cp].cp == cp) return &table[cp];
    for (table[0x80..0xA0]) |*e| {
        if (e.cp == cp) return e;
    }
    return null;
}

/// Each byte's character's invariant upper case (ToUpper(InvariantCulture)) as a byte: the one
/// byte whose character it is, or the byte itself where that character is not in Windows-1252
/// (µ and ƒ, whose upper cases U+039C and U+0191 are not; no other character upper-cases to
/// either, so text compares as upstream's strings do). The interpreter's one upper-case table:
/// machine.SharedMemory's keys and results.zig's result names and request words.
pub const upper_byte = caseTable(.upper);
/// The same for the invariant lower case (ToLower(InvariantCulture)).
pub const lower_byte = caseTable(.lower);

fn caseTable(comptime which: enum { upper, lower }) [256]u8 {
    @setEvalBranchQuota(200_000);
    var t: [256]u8 = undefined;
    for (0..256) |b| {
        const cp = decodeByte(@intCast(b));
        const to = (if (which == .upper) upper(cp) else lower(cp)) orelse cp;
        t[b] = @intCast(b);
        for (0..256) |c| {
            if (decodeByte(@intCast(c)) == to) {
                t[b] = @intCast(c);
                break;
            }
        }
    }
    return t;
}

/// Indexed by byte. Generated once from policy/cases/win1252-cases.json; the test below checks it.
const table = [256]Entry{
    .{ .cp = 0x0000, .upper = 0x0000, .lower = 0x0000, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 00
    .{ .cp = 0x0001, .upper = 0x0001, .lower = 0x0001, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 01
    .{ .cp = 0x0002, .upper = 0x0002, .lower = 0x0002, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 02
    .{ .cp = 0x0003, .upper = 0x0003, .lower = 0x0003, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 03
    .{ .cp = 0x0004, .upper = 0x0004, .lower = 0x0004, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 04
    .{ .cp = 0x0005, .upper = 0x0005, .lower = 0x0005, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 05
    .{ .cp = 0x0006, .upper = 0x0006, .lower = 0x0006, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 06
    .{ .cp = 0x0007, .upper = 0x0007, .lower = 0x0007, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 07
    .{ .cp = 0x0008, .upper = 0x0008, .lower = 0x0008, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 08
    .{ .cp = 0x0009, .upper = 0x0009, .lower = 0x0009, .is_lower = false, .letter_or_digit = false, .white_space = true }, // 09
    .{ .cp = 0x000A, .upper = 0x000A, .lower = 0x000A, .is_lower = false, .letter_or_digit = false, .white_space = true }, // 0A
    .{ .cp = 0x000B, .upper = 0x000B, .lower = 0x000B, .is_lower = false, .letter_or_digit = false, .white_space = true }, // 0B
    .{ .cp = 0x000C, .upper = 0x000C, .lower = 0x000C, .is_lower = false, .letter_or_digit = false, .white_space = true }, // 0C
    .{ .cp = 0x000D, .upper = 0x000D, .lower = 0x000D, .is_lower = false, .letter_or_digit = false, .white_space = true }, // 0D
    .{ .cp = 0x000E, .upper = 0x000E, .lower = 0x000E, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 0E
    .{ .cp = 0x000F, .upper = 0x000F, .lower = 0x000F, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 0F
    .{ .cp = 0x0010, .upper = 0x0010, .lower = 0x0010, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 10
    .{ .cp = 0x0011, .upper = 0x0011, .lower = 0x0011, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 11
    .{ .cp = 0x0012, .upper = 0x0012, .lower = 0x0012, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 12
    .{ .cp = 0x0013, .upper = 0x0013, .lower = 0x0013, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 13
    .{ .cp = 0x0014, .upper = 0x0014, .lower = 0x0014, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 14
    .{ .cp = 0x0015, .upper = 0x0015, .lower = 0x0015, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 15
    .{ .cp = 0x0016, .upper = 0x0016, .lower = 0x0016, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 16
    .{ .cp = 0x0017, .upper = 0x0017, .lower = 0x0017, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 17
    .{ .cp = 0x0018, .upper = 0x0018, .lower = 0x0018, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 18
    .{ .cp = 0x0019, .upper = 0x0019, .lower = 0x0019, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 19
    .{ .cp = 0x001A, .upper = 0x001A, .lower = 0x001A, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 1A
    .{ .cp = 0x001B, .upper = 0x001B, .lower = 0x001B, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 1B
    .{ .cp = 0x001C, .upper = 0x001C, .lower = 0x001C, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 1C
    .{ .cp = 0x001D, .upper = 0x001D, .lower = 0x001D, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 1D
    .{ .cp = 0x001E, .upper = 0x001E, .lower = 0x001E, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 1E
    .{ .cp = 0x001F, .upper = 0x001F, .lower = 0x001F, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 1F
    .{ .cp = 0x0020, .upper = 0x0020, .lower = 0x0020, .is_lower = false, .letter_or_digit = false, .white_space = true }, // 20
    .{ .cp = 0x0021, .upper = 0x0021, .lower = 0x0021, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 21
    .{ .cp = 0x0022, .upper = 0x0022, .lower = 0x0022, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 22
    .{ .cp = 0x0023, .upper = 0x0023, .lower = 0x0023, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 23
    .{ .cp = 0x0024, .upper = 0x0024, .lower = 0x0024, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 24
    .{ .cp = 0x0025, .upper = 0x0025, .lower = 0x0025, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 25
    .{ .cp = 0x0026, .upper = 0x0026, .lower = 0x0026, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 26
    .{ .cp = 0x0027, .upper = 0x0027, .lower = 0x0027, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 27
    .{ .cp = 0x0028, .upper = 0x0028, .lower = 0x0028, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 28
    .{ .cp = 0x0029, .upper = 0x0029, .lower = 0x0029, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 29
    .{ .cp = 0x002A, .upper = 0x002A, .lower = 0x002A, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 2A
    .{ .cp = 0x002B, .upper = 0x002B, .lower = 0x002B, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 2B
    .{ .cp = 0x002C, .upper = 0x002C, .lower = 0x002C, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 2C
    .{ .cp = 0x002D, .upper = 0x002D, .lower = 0x002D, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 2D
    .{ .cp = 0x002E, .upper = 0x002E, .lower = 0x002E, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 2E
    .{ .cp = 0x002F, .upper = 0x002F, .lower = 0x002F, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 2F
    .{ .cp = 0x0030, .upper = 0x0030, .lower = 0x0030, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 30
    .{ .cp = 0x0031, .upper = 0x0031, .lower = 0x0031, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 31
    .{ .cp = 0x0032, .upper = 0x0032, .lower = 0x0032, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 32
    .{ .cp = 0x0033, .upper = 0x0033, .lower = 0x0033, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 33
    .{ .cp = 0x0034, .upper = 0x0034, .lower = 0x0034, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 34
    .{ .cp = 0x0035, .upper = 0x0035, .lower = 0x0035, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 35
    .{ .cp = 0x0036, .upper = 0x0036, .lower = 0x0036, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 36
    .{ .cp = 0x0037, .upper = 0x0037, .lower = 0x0037, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 37
    .{ .cp = 0x0038, .upper = 0x0038, .lower = 0x0038, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 38
    .{ .cp = 0x0039, .upper = 0x0039, .lower = 0x0039, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 39
    .{ .cp = 0x003A, .upper = 0x003A, .lower = 0x003A, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 3A
    .{ .cp = 0x003B, .upper = 0x003B, .lower = 0x003B, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 3B
    .{ .cp = 0x003C, .upper = 0x003C, .lower = 0x003C, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 3C
    .{ .cp = 0x003D, .upper = 0x003D, .lower = 0x003D, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 3D
    .{ .cp = 0x003E, .upper = 0x003E, .lower = 0x003E, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 3E
    .{ .cp = 0x003F, .upper = 0x003F, .lower = 0x003F, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 3F
    .{ .cp = 0x0040, .upper = 0x0040, .lower = 0x0040, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 40
    .{ .cp = 0x0041, .upper = 0x0041, .lower = 0x0061, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 41
    .{ .cp = 0x0042, .upper = 0x0042, .lower = 0x0062, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 42
    .{ .cp = 0x0043, .upper = 0x0043, .lower = 0x0063, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 43
    .{ .cp = 0x0044, .upper = 0x0044, .lower = 0x0064, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 44
    .{ .cp = 0x0045, .upper = 0x0045, .lower = 0x0065, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 45
    .{ .cp = 0x0046, .upper = 0x0046, .lower = 0x0066, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 46
    .{ .cp = 0x0047, .upper = 0x0047, .lower = 0x0067, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 47
    .{ .cp = 0x0048, .upper = 0x0048, .lower = 0x0068, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 48
    .{ .cp = 0x0049, .upper = 0x0049, .lower = 0x0069, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 49
    .{ .cp = 0x004A, .upper = 0x004A, .lower = 0x006A, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 4A
    .{ .cp = 0x004B, .upper = 0x004B, .lower = 0x006B, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 4B
    .{ .cp = 0x004C, .upper = 0x004C, .lower = 0x006C, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 4C
    .{ .cp = 0x004D, .upper = 0x004D, .lower = 0x006D, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 4D
    .{ .cp = 0x004E, .upper = 0x004E, .lower = 0x006E, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 4E
    .{ .cp = 0x004F, .upper = 0x004F, .lower = 0x006F, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 4F
    .{ .cp = 0x0050, .upper = 0x0050, .lower = 0x0070, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 50
    .{ .cp = 0x0051, .upper = 0x0051, .lower = 0x0071, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 51
    .{ .cp = 0x0052, .upper = 0x0052, .lower = 0x0072, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 52
    .{ .cp = 0x0053, .upper = 0x0053, .lower = 0x0073, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 53
    .{ .cp = 0x0054, .upper = 0x0054, .lower = 0x0074, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 54
    .{ .cp = 0x0055, .upper = 0x0055, .lower = 0x0075, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 55
    .{ .cp = 0x0056, .upper = 0x0056, .lower = 0x0076, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 56
    .{ .cp = 0x0057, .upper = 0x0057, .lower = 0x0077, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 57
    .{ .cp = 0x0058, .upper = 0x0058, .lower = 0x0078, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 58
    .{ .cp = 0x0059, .upper = 0x0059, .lower = 0x0079, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 59
    .{ .cp = 0x005A, .upper = 0x005A, .lower = 0x007A, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 5A
    .{ .cp = 0x005B, .upper = 0x005B, .lower = 0x005B, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 5B
    .{ .cp = 0x005C, .upper = 0x005C, .lower = 0x005C, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 5C
    .{ .cp = 0x005D, .upper = 0x005D, .lower = 0x005D, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 5D
    .{ .cp = 0x005E, .upper = 0x005E, .lower = 0x005E, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 5E
    .{ .cp = 0x005F, .upper = 0x005F, .lower = 0x005F, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 5F
    .{ .cp = 0x0060, .upper = 0x0060, .lower = 0x0060, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 60
    .{ .cp = 0x0061, .upper = 0x0041, .lower = 0x0061, .is_lower = true, .letter_or_digit = true, .white_space = false }, // 61
    .{ .cp = 0x0062, .upper = 0x0042, .lower = 0x0062, .is_lower = true, .letter_or_digit = true, .white_space = false }, // 62
    .{ .cp = 0x0063, .upper = 0x0043, .lower = 0x0063, .is_lower = true, .letter_or_digit = true, .white_space = false }, // 63
    .{ .cp = 0x0064, .upper = 0x0044, .lower = 0x0064, .is_lower = true, .letter_or_digit = true, .white_space = false }, // 64
    .{ .cp = 0x0065, .upper = 0x0045, .lower = 0x0065, .is_lower = true, .letter_or_digit = true, .white_space = false }, // 65
    .{ .cp = 0x0066, .upper = 0x0046, .lower = 0x0066, .is_lower = true, .letter_or_digit = true, .white_space = false }, // 66
    .{ .cp = 0x0067, .upper = 0x0047, .lower = 0x0067, .is_lower = true, .letter_or_digit = true, .white_space = false }, // 67
    .{ .cp = 0x0068, .upper = 0x0048, .lower = 0x0068, .is_lower = true, .letter_or_digit = true, .white_space = false }, // 68
    .{ .cp = 0x0069, .upper = 0x0049, .lower = 0x0069, .is_lower = true, .letter_or_digit = true, .white_space = false }, // 69
    .{ .cp = 0x006A, .upper = 0x004A, .lower = 0x006A, .is_lower = true, .letter_or_digit = true, .white_space = false }, // 6A
    .{ .cp = 0x006B, .upper = 0x004B, .lower = 0x006B, .is_lower = true, .letter_or_digit = true, .white_space = false }, // 6B
    .{ .cp = 0x006C, .upper = 0x004C, .lower = 0x006C, .is_lower = true, .letter_or_digit = true, .white_space = false }, // 6C
    .{ .cp = 0x006D, .upper = 0x004D, .lower = 0x006D, .is_lower = true, .letter_or_digit = true, .white_space = false }, // 6D
    .{ .cp = 0x006E, .upper = 0x004E, .lower = 0x006E, .is_lower = true, .letter_or_digit = true, .white_space = false }, // 6E
    .{ .cp = 0x006F, .upper = 0x004F, .lower = 0x006F, .is_lower = true, .letter_or_digit = true, .white_space = false }, // 6F
    .{ .cp = 0x0070, .upper = 0x0050, .lower = 0x0070, .is_lower = true, .letter_or_digit = true, .white_space = false }, // 70
    .{ .cp = 0x0071, .upper = 0x0051, .lower = 0x0071, .is_lower = true, .letter_or_digit = true, .white_space = false }, // 71
    .{ .cp = 0x0072, .upper = 0x0052, .lower = 0x0072, .is_lower = true, .letter_or_digit = true, .white_space = false }, // 72
    .{ .cp = 0x0073, .upper = 0x0053, .lower = 0x0073, .is_lower = true, .letter_or_digit = true, .white_space = false }, // 73
    .{ .cp = 0x0074, .upper = 0x0054, .lower = 0x0074, .is_lower = true, .letter_or_digit = true, .white_space = false }, // 74
    .{ .cp = 0x0075, .upper = 0x0055, .lower = 0x0075, .is_lower = true, .letter_or_digit = true, .white_space = false }, // 75
    .{ .cp = 0x0076, .upper = 0x0056, .lower = 0x0076, .is_lower = true, .letter_or_digit = true, .white_space = false }, // 76
    .{ .cp = 0x0077, .upper = 0x0057, .lower = 0x0077, .is_lower = true, .letter_or_digit = true, .white_space = false }, // 77
    .{ .cp = 0x0078, .upper = 0x0058, .lower = 0x0078, .is_lower = true, .letter_or_digit = true, .white_space = false }, // 78
    .{ .cp = 0x0079, .upper = 0x0059, .lower = 0x0079, .is_lower = true, .letter_or_digit = true, .white_space = false }, // 79
    .{ .cp = 0x007A, .upper = 0x005A, .lower = 0x007A, .is_lower = true, .letter_or_digit = true, .white_space = false }, // 7A
    .{ .cp = 0x007B, .upper = 0x007B, .lower = 0x007B, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 7B
    .{ .cp = 0x007C, .upper = 0x007C, .lower = 0x007C, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 7C
    .{ .cp = 0x007D, .upper = 0x007D, .lower = 0x007D, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 7D
    .{ .cp = 0x007E, .upper = 0x007E, .lower = 0x007E, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 7E
    .{ .cp = 0x007F, .upper = 0x007F, .lower = 0x007F, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 7F
    .{ .cp = 0x20AC, .upper = 0x20AC, .lower = 0x20AC, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 80
    .{ .cp = 0x0081, .upper = 0x0081, .lower = 0x0081, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 81
    .{ .cp = 0x201A, .upper = 0x201A, .lower = 0x201A, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 82
    .{ .cp = 0x0192, .upper = 0x0191, .lower = 0x0192, .is_lower = true, .letter_or_digit = true, .white_space = false }, // 83
    .{ .cp = 0x201E, .upper = 0x201E, .lower = 0x201E, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 84
    .{ .cp = 0x2026, .upper = 0x2026, .lower = 0x2026, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 85
    .{ .cp = 0x2020, .upper = 0x2020, .lower = 0x2020, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 86
    .{ .cp = 0x2021, .upper = 0x2021, .lower = 0x2021, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 87
    .{ .cp = 0x02C6, .upper = 0x02C6, .lower = 0x02C6, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 88
    .{ .cp = 0x2030, .upper = 0x2030, .lower = 0x2030, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 89
    .{ .cp = 0x0160, .upper = 0x0160, .lower = 0x0161, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 8A
    .{ .cp = 0x2039, .upper = 0x2039, .lower = 0x2039, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 8B
    .{ .cp = 0x0152, .upper = 0x0152, .lower = 0x0153, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 8C
    .{ .cp = 0x008D, .upper = 0x008D, .lower = 0x008D, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 8D
    .{ .cp = 0x017D, .upper = 0x017D, .lower = 0x017E, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 8E
    .{ .cp = 0x008F, .upper = 0x008F, .lower = 0x008F, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 8F
    .{ .cp = 0x0090, .upper = 0x0090, .lower = 0x0090, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 90
    .{ .cp = 0x2018, .upper = 0x2018, .lower = 0x2018, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 91
    .{ .cp = 0x2019, .upper = 0x2019, .lower = 0x2019, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 92
    .{ .cp = 0x201C, .upper = 0x201C, .lower = 0x201C, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 93
    .{ .cp = 0x201D, .upper = 0x201D, .lower = 0x201D, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 94
    .{ .cp = 0x2022, .upper = 0x2022, .lower = 0x2022, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 95
    .{ .cp = 0x2013, .upper = 0x2013, .lower = 0x2013, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 96
    .{ .cp = 0x2014, .upper = 0x2014, .lower = 0x2014, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 97
    .{ .cp = 0x02DC, .upper = 0x02DC, .lower = 0x02DC, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 98
    .{ .cp = 0x2122, .upper = 0x2122, .lower = 0x2122, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 99
    .{ .cp = 0x0161, .upper = 0x0160, .lower = 0x0161, .is_lower = true, .letter_or_digit = true, .white_space = false }, // 9A
    .{ .cp = 0x203A, .upper = 0x203A, .lower = 0x203A, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 9B
    .{ .cp = 0x0153, .upper = 0x0152, .lower = 0x0153, .is_lower = true, .letter_or_digit = true, .white_space = false }, // 9C
    .{ .cp = 0x009D, .upper = 0x009D, .lower = 0x009D, .is_lower = false, .letter_or_digit = false, .white_space = false }, // 9D
    .{ .cp = 0x017E, .upper = 0x017D, .lower = 0x017E, .is_lower = true, .letter_or_digit = true, .white_space = false }, // 9E
    .{ .cp = 0x0178, .upper = 0x0178, .lower = 0x00FF, .is_lower = false, .letter_or_digit = true, .white_space = false }, // 9F
    .{ .cp = 0x00A0, .upper = 0x00A0, .lower = 0x00A0, .is_lower = false, .letter_or_digit = false, .white_space = true }, // A0
    .{ .cp = 0x00A1, .upper = 0x00A1, .lower = 0x00A1, .is_lower = false, .letter_or_digit = false, .white_space = false }, // A1
    .{ .cp = 0x00A2, .upper = 0x00A2, .lower = 0x00A2, .is_lower = false, .letter_or_digit = false, .white_space = false }, // A2
    .{ .cp = 0x00A3, .upper = 0x00A3, .lower = 0x00A3, .is_lower = false, .letter_or_digit = false, .white_space = false }, // A3
    .{ .cp = 0x00A4, .upper = 0x00A4, .lower = 0x00A4, .is_lower = false, .letter_or_digit = false, .white_space = false }, // A4
    .{ .cp = 0x00A5, .upper = 0x00A5, .lower = 0x00A5, .is_lower = false, .letter_or_digit = false, .white_space = false }, // A5
    .{ .cp = 0x00A6, .upper = 0x00A6, .lower = 0x00A6, .is_lower = false, .letter_or_digit = false, .white_space = false }, // A6
    .{ .cp = 0x00A7, .upper = 0x00A7, .lower = 0x00A7, .is_lower = false, .letter_or_digit = false, .white_space = false }, // A7
    .{ .cp = 0x00A8, .upper = 0x00A8, .lower = 0x00A8, .is_lower = false, .letter_or_digit = false, .white_space = false }, // A8
    .{ .cp = 0x00A9, .upper = 0x00A9, .lower = 0x00A9, .is_lower = false, .letter_or_digit = false, .white_space = false }, // A9
    .{ .cp = 0x00AA, .upper = 0x00AA, .lower = 0x00AA, .is_lower = false, .letter_or_digit = true, .white_space = false }, // AA
    .{ .cp = 0x00AB, .upper = 0x00AB, .lower = 0x00AB, .is_lower = false, .letter_or_digit = false, .white_space = false }, // AB
    .{ .cp = 0x00AC, .upper = 0x00AC, .lower = 0x00AC, .is_lower = false, .letter_or_digit = false, .white_space = false }, // AC
    .{ .cp = 0x00AD, .upper = 0x00AD, .lower = 0x00AD, .is_lower = false, .letter_or_digit = false, .white_space = false }, // AD
    .{ .cp = 0x00AE, .upper = 0x00AE, .lower = 0x00AE, .is_lower = false, .letter_or_digit = false, .white_space = false }, // AE
    .{ .cp = 0x00AF, .upper = 0x00AF, .lower = 0x00AF, .is_lower = false, .letter_or_digit = false, .white_space = false }, // AF
    .{ .cp = 0x00B0, .upper = 0x00B0, .lower = 0x00B0, .is_lower = false, .letter_or_digit = false, .white_space = false }, // B0
    .{ .cp = 0x00B1, .upper = 0x00B1, .lower = 0x00B1, .is_lower = false, .letter_or_digit = false, .white_space = false }, // B1
    .{ .cp = 0x00B2, .upper = 0x00B2, .lower = 0x00B2, .is_lower = false, .letter_or_digit = false, .white_space = false }, // B2
    .{ .cp = 0x00B3, .upper = 0x00B3, .lower = 0x00B3, .is_lower = false, .letter_or_digit = false, .white_space = false }, // B3
    .{ .cp = 0x00B4, .upper = 0x00B4, .lower = 0x00B4, .is_lower = false, .letter_or_digit = false, .white_space = false }, // B4
    .{ .cp = 0x00B5, .upper = 0x039C, .lower = 0x00B5, .is_lower = true, .letter_or_digit = true, .white_space = false }, // B5
    .{ .cp = 0x00B6, .upper = 0x00B6, .lower = 0x00B6, .is_lower = false, .letter_or_digit = false, .white_space = false }, // B6
    .{ .cp = 0x00B7, .upper = 0x00B7, .lower = 0x00B7, .is_lower = false, .letter_or_digit = false, .white_space = false }, // B7
    .{ .cp = 0x00B8, .upper = 0x00B8, .lower = 0x00B8, .is_lower = false, .letter_or_digit = false, .white_space = false }, // B8
    .{ .cp = 0x00B9, .upper = 0x00B9, .lower = 0x00B9, .is_lower = false, .letter_or_digit = false, .white_space = false }, // B9
    .{ .cp = 0x00BA, .upper = 0x00BA, .lower = 0x00BA, .is_lower = false, .letter_or_digit = true, .white_space = false }, // BA
    .{ .cp = 0x00BB, .upper = 0x00BB, .lower = 0x00BB, .is_lower = false, .letter_or_digit = false, .white_space = false }, // BB
    .{ .cp = 0x00BC, .upper = 0x00BC, .lower = 0x00BC, .is_lower = false, .letter_or_digit = false, .white_space = false }, // BC
    .{ .cp = 0x00BD, .upper = 0x00BD, .lower = 0x00BD, .is_lower = false, .letter_or_digit = false, .white_space = false }, // BD
    .{ .cp = 0x00BE, .upper = 0x00BE, .lower = 0x00BE, .is_lower = false, .letter_or_digit = false, .white_space = false }, // BE
    .{ .cp = 0x00BF, .upper = 0x00BF, .lower = 0x00BF, .is_lower = false, .letter_or_digit = false, .white_space = false }, // BF
    .{ .cp = 0x00C0, .upper = 0x00C0, .lower = 0x00E0, .is_lower = false, .letter_or_digit = true, .white_space = false }, // C0
    .{ .cp = 0x00C1, .upper = 0x00C1, .lower = 0x00E1, .is_lower = false, .letter_or_digit = true, .white_space = false }, // C1
    .{ .cp = 0x00C2, .upper = 0x00C2, .lower = 0x00E2, .is_lower = false, .letter_or_digit = true, .white_space = false }, // C2
    .{ .cp = 0x00C3, .upper = 0x00C3, .lower = 0x00E3, .is_lower = false, .letter_or_digit = true, .white_space = false }, // C3
    .{ .cp = 0x00C4, .upper = 0x00C4, .lower = 0x00E4, .is_lower = false, .letter_or_digit = true, .white_space = false }, // C4
    .{ .cp = 0x00C5, .upper = 0x00C5, .lower = 0x00E5, .is_lower = false, .letter_or_digit = true, .white_space = false }, // C5
    .{ .cp = 0x00C6, .upper = 0x00C6, .lower = 0x00E6, .is_lower = false, .letter_or_digit = true, .white_space = false }, // C6
    .{ .cp = 0x00C7, .upper = 0x00C7, .lower = 0x00E7, .is_lower = false, .letter_or_digit = true, .white_space = false }, // C7
    .{ .cp = 0x00C8, .upper = 0x00C8, .lower = 0x00E8, .is_lower = false, .letter_or_digit = true, .white_space = false }, // C8
    .{ .cp = 0x00C9, .upper = 0x00C9, .lower = 0x00E9, .is_lower = false, .letter_or_digit = true, .white_space = false }, // C9
    .{ .cp = 0x00CA, .upper = 0x00CA, .lower = 0x00EA, .is_lower = false, .letter_or_digit = true, .white_space = false }, // CA
    .{ .cp = 0x00CB, .upper = 0x00CB, .lower = 0x00EB, .is_lower = false, .letter_or_digit = true, .white_space = false }, // CB
    .{ .cp = 0x00CC, .upper = 0x00CC, .lower = 0x00EC, .is_lower = false, .letter_or_digit = true, .white_space = false }, // CC
    .{ .cp = 0x00CD, .upper = 0x00CD, .lower = 0x00ED, .is_lower = false, .letter_or_digit = true, .white_space = false }, // CD
    .{ .cp = 0x00CE, .upper = 0x00CE, .lower = 0x00EE, .is_lower = false, .letter_or_digit = true, .white_space = false }, // CE
    .{ .cp = 0x00CF, .upper = 0x00CF, .lower = 0x00EF, .is_lower = false, .letter_or_digit = true, .white_space = false }, // CF
    .{ .cp = 0x00D0, .upper = 0x00D0, .lower = 0x00F0, .is_lower = false, .letter_or_digit = true, .white_space = false }, // D0
    .{ .cp = 0x00D1, .upper = 0x00D1, .lower = 0x00F1, .is_lower = false, .letter_or_digit = true, .white_space = false }, // D1
    .{ .cp = 0x00D2, .upper = 0x00D2, .lower = 0x00F2, .is_lower = false, .letter_or_digit = true, .white_space = false }, // D2
    .{ .cp = 0x00D3, .upper = 0x00D3, .lower = 0x00F3, .is_lower = false, .letter_or_digit = true, .white_space = false }, // D3
    .{ .cp = 0x00D4, .upper = 0x00D4, .lower = 0x00F4, .is_lower = false, .letter_or_digit = true, .white_space = false }, // D4
    .{ .cp = 0x00D5, .upper = 0x00D5, .lower = 0x00F5, .is_lower = false, .letter_or_digit = true, .white_space = false }, // D5
    .{ .cp = 0x00D6, .upper = 0x00D6, .lower = 0x00F6, .is_lower = false, .letter_or_digit = true, .white_space = false }, // D6
    .{ .cp = 0x00D7, .upper = 0x00D7, .lower = 0x00D7, .is_lower = false, .letter_or_digit = false, .white_space = false }, // D7
    .{ .cp = 0x00D8, .upper = 0x00D8, .lower = 0x00F8, .is_lower = false, .letter_or_digit = true, .white_space = false }, // D8
    .{ .cp = 0x00D9, .upper = 0x00D9, .lower = 0x00F9, .is_lower = false, .letter_or_digit = true, .white_space = false }, // D9
    .{ .cp = 0x00DA, .upper = 0x00DA, .lower = 0x00FA, .is_lower = false, .letter_or_digit = true, .white_space = false }, // DA
    .{ .cp = 0x00DB, .upper = 0x00DB, .lower = 0x00FB, .is_lower = false, .letter_or_digit = true, .white_space = false }, // DB
    .{ .cp = 0x00DC, .upper = 0x00DC, .lower = 0x00FC, .is_lower = false, .letter_or_digit = true, .white_space = false }, // DC
    .{ .cp = 0x00DD, .upper = 0x00DD, .lower = 0x00FD, .is_lower = false, .letter_or_digit = true, .white_space = false }, // DD
    .{ .cp = 0x00DE, .upper = 0x00DE, .lower = 0x00FE, .is_lower = false, .letter_or_digit = true, .white_space = false }, // DE
    .{ .cp = 0x00DF, .upper = 0x00DF, .lower = 0x00DF, .is_lower = true, .letter_or_digit = true, .white_space = false }, // DF
    .{ .cp = 0x00E0, .upper = 0x00C0, .lower = 0x00E0, .is_lower = true, .letter_or_digit = true, .white_space = false }, // E0
    .{ .cp = 0x00E1, .upper = 0x00C1, .lower = 0x00E1, .is_lower = true, .letter_or_digit = true, .white_space = false }, // E1
    .{ .cp = 0x00E2, .upper = 0x00C2, .lower = 0x00E2, .is_lower = true, .letter_or_digit = true, .white_space = false }, // E2
    .{ .cp = 0x00E3, .upper = 0x00C3, .lower = 0x00E3, .is_lower = true, .letter_or_digit = true, .white_space = false }, // E3
    .{ .cp = 0x00E4, .upper = 0x00C4, .lower = 0x00E4, .is_lower = true, .letter_or_digit = true, .white_space = false }, // E4
    .{ .cp = 0x00E5, .upper = 0x00C5, .lower = 0x00E5, .is_lower = true, .letter_or_digit = true, .white_space = false }, // E5
    .{ .cp = 0x00E6, .upper = 0x00C6, .lower = 0x00E6, .is_lower = true, .letter_or_digit = true, .white_space = false }, // E6
    .{ .cp = 0x00E7, .upper = 0x00C7, .lower = 0x00E7, .is_lower = true, .letter_or_digit = true, .white_space = false }, // E7
    .{ .cp = 0x00E8, .upper = 0x00C8, .lower = 0x00E8, .is_lower = true, .letter_or_digit = true, .white_space = false }, // E8
    .{ .cp = 0x00E9, .upper = 0x00C9, .lower = 0x00E9, .is_lower = true, .letter_or_digit = true, .white_space = false }, // E9
    .{ .cp = 0x00EA, .upper = 0x00CA, .lower = 0x00EA, .is_lower = true, .letter_or_digit = true, .white_space = false }, // EA
    .{ .cp = 0x00EB, .upper = 0x00CB, .lower = 0x00EB, .is_lower = true, .letter_or_digit = true, .white_space = false }, // EB
    .{ .cp = 0x00EC, .upper = 0x00CC, .lower = 0x00EC, .is_lower = true, .letter_or_digit = true, .white_space = false }, // EC
    .{ .cp = 0x00ED, .upper = 0x00CD, .lower = 0x00ED, .is_lower = true, .letter_or_digit = true, .white_space = false }, // ED
    .{ .cp = 0x00EE, .upper = 0x00CE, .lower = 0x00EE, .is_lower = true, .letter_or_digit = true, .white_space = false }, // EE
    .{ .cp = 0x00EF, .upper = 0x00CF, .lower = 0x00EF, .is_lower = true, .letter_or_digit = true, .white_space = false }, // EF
    .{ .cp = 0x00F0, .upper = 0x00D0, .lower = 0x00F0, .is_lower = true, .letter_or_digit = true, .white_space = false }, // F0
    .{ .cp = 0x00F1, .upper = 0x00D1, .lower = 0x00F1, .is_lower = true, .letter_or_digit = true, .white_space = false }, // F1
    .{ .cp = 0x00F2, .upper = 0x00D2, .lower = 0x00F2, .is_lower = true, .letter_or_digit = true, .white_space = false }, // F2
    .{ .cp = 0x00F3, .upper = 0x00D3, .lower = 0x00F3, .is_lower = true, .letter_or_digit = true, .white_space = false }, // F3
    .{ .cp = 0x00F4, .upper = 0x00D4, .lower = 0x00F4, .is_lower = true, .letter_or_digit = true, .white_space = false }, // F4
    .{ .cp = 0x00F5, .upper = 0x00D5, .lower = 0x00F5, .is_lower = true, .letter_or_digit = true, .white_space = false }, // F5
    .{ .cp = 0x00F6, .upper = 0x00D6, .lower = 0x00F6, .is_lower = true, .letter_or_digit = true, .white_space = false }, // F6
    .{ .cp = 0x00F7, .upper = 0x00F7, .lower = 0x00F7, .is_lower = false, .letter_or_digit = false, .white_space = false }, // F7
    .{ .cp = 0x00F8, .upper = 0x00D8, .lower = 0x00F8, .is_lower = true, .letter_or_digit = true, .white_space = false }, // F8
    .{ .cp = 0x00F9, .upper = 0x00D9, .lower = 0x00F9, .is_lower = true, .letter_or_digit = true, .white_space = false }, // F9
    .{ .cp = 0x00FA, .upper = 0x00DA, .lower = 0x00FA, .is_lower = true, .letter_or_digit = true, .white_space = false }, // FA
    .{ .cp = 0x00FB, .upper = 0x00DB, .lower = 0x00FB, .is_lower = true, .letter_or_digit = true, .white_space = false }, // FB
    .{ .cp = 0x00FC, .upper = 0x00DC, .lower = 0x00FC, .is_lower = true, .letter_or_digit = true, .white_space = false }, // FC
    .{ .cp = 0x00FD, .upper = 0x00DD, .lower = 0x00FD, .is_lower = true, .letter_or_digit = true, .white_space = false }, // FD
    .{ .cp = 0x00FE, .upper = 0x00DE, .lower = 0x00FE, .is_lower = true, .letter_or_digit = true, .white_space = false }, // FE
    .{ .cp = 0x00FF, .upper = 0x0178, .lower = 0x00FF, .is_lower = true, .letter_or_digit = true, .white_space = false }, // FF
};

const testing = std.testing;

const Row = struct {
    byte: []const u8,
    cp: []const u8,
    upper: []const u8,
    lower: []const u8,
    isLower: bool,
    letterOrDigit: bool,
    whiteSpace: bool,
};

fn hex(comptime T: type, s: []const u8) !T {
    return std.fmt.parseInt(T, s, 16);
}

test "every row of policy/cases/win1252-cases.json" {
    const File = struct { comment: []const u8, bytes: []const Row };
    const parsed = try std.json.parseFromSlice(File, testing.allocator, @embedFile("win1252_cases"), .{
        .ignore_unknown_fields = false,
        .duplicate_field_behavior = .@"error",
    });
    defer parsed.deinit();
    try testing.expectEqual(@as(usize, 256), parsed.value.bytes.len);
    for (parsed.value.bytes, 0..) |row, i| {
        const b = try hex(u8, row.byte);
        try testing.expectEqual(@as(u8, @intCast(i)), b);
        const cp = try hex(u21, row.cp);
        try testing.expectEqual(cp, decodeByte(b));
        try testing.expectEqual(@as(?u21, try hex(u21, row.upper)), upper(cp));
        try testing.expectEqual(@as(?u21, try hex(u21, row.lower)), lower(cp));
        try testing.expectEqual(@as(?bool, row.isLower), isLower(cp));
        try testing.expectEqual(@as(?bool, row.letterOrDigit), isLetterOrDigit(cp));
        try testing.expectEqual(@as(?bool, row.whiteSpace), isWhiteSpace(cp));

        var buf: [4]u8 = undefined;
        const n = try std.unicode.utf8Encode(cp, &buf);
        try testing.expect(inRepertoire(buf[0..n]));
        const decoded = try decodeAlloc(testing.allocator, &.{b});
        defer testing.allocator.free(decoded);
        try testing.expectEqualStrings(buf[0..n], decoded);
    }
}

test "encode is decodeByte's inverse for every byte of win1252-cases.json" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const root = try std.json.parseFromSliceLeaky(std.json.Value, arena.allocator(), @embedFile("win1252_cases"), .{});
    if (root != .object) return error.NotAnObject;
    const rows = root.object.get("bytes") orelse return error.NoBytes;
    if (rows != .array) return error.NotAnArray;
    try testing.expectEqual(@as(usize, 256), rows.array.items.len);
    for (rows.array.items, 0..) |row, i| {
        if (row != .object) return error.NotAnObject;
        const byte_text = row.object.get("byte") orelse return error.NoByte;
        const cp_text = row.object.get("cp") orelse return error.NoCp;
        if (byte_text != .string or cp_text != .string) return error.NotAString;
        const b = try hex(u8, byte_text.string);
        try testing.expectEqual(i, b);
        const cp = try hex(u21, cp_text.string);
        try testing.expectEqual(@as(?u8, b), encode(cp));
        try testing.expectEqual(@as(?u8, b), encode(decodeByte(b)));
    }
    // Characters Windows-1252 lacks: U+0080 (0x80 is €), U+009F (0x9F is Ÿ), U+0100, U+2028, U+FFFD, outside the BMP.
    for ([_]u21{ 0x80, 0x9F, 0x100, 0x2028, 0xFFFD, 0x1F600, 0x10FFFF }) |cp| {
        try testing.expectEqual(@as(?u8, null), encode(cp));
    }
}

test "decodeAlloc" {
    const euro = try decodeAlloc(testing.allocator, &.{0x80});
    defer testing.allocator.free(euro);
    try testing.expectEqualStrings("\xE2\x82\xAC", euro);
    const abc = try decodeAlloc(testing.allocator, "abc");
    defer testing.allocator.free(abc);
    try testing.expectEqualStrings("abc", abc);
}

/// The reference decodeAlloc is held to: each byte's character from the table, encoded one by
/// one.
fn decodeReference(a: std.mem.Allocator, bytes: []const u8) ![]u8 {
    var out: std.ArrayList(u8) = .empty;
    for (bytes) |b| {
        var buf: [4]u8 = undefined;
        const n = try std.unicode.utf8Encode(decodeByte(b), &buf);
        try out.appendSlice(a, buf[0..n]);
    }
    return out.items;
}

fn expectDecodesAsReference(a: std.mem.Allocator, bytes: []const u8) !void {
    try testing.expectEqualSlices(u8, try decodeReference(a, bytes), try decodeAlloc(a, bytes));
}

test "decodeAlloc gives the byte-by-byte decoding for every byte, alone and in runs" {
    var arena: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    try expectDecodesAsReference(a, "");
    // Every byte alone, and all 256 in one buffer, in order and in reverse.
    var all: [256]u8 = undefined;
    for (&all, 0..) |*b, i| b.* = @intCast(i);
    for (all) |b| try expectDecodesAsReference(a, &.{b});
    try expectDecodesAsReference(a, &all);
    std.mem.reverse(u8, &all);
    try expectDecodesAsReference(a, &all);
    // All high bytes; all ASCII longer than any block a fast path takes at once.
    try expectDecodesAsReference(a, all[0..128]);
    try expectDecodesAsReference(a, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789:_\r\n\x00\x7F" ** 3);
    // One high byte (each of them) at every position of ASCII runs of several lengths, and two
    // high bytes next to each other there.
    for ([_]usize{ 1, 2, 15, 16, 17, 31, 32, 33, 70 }) |len| {
        const buf = try a.alloc(u8, len);
        for (0x80..0x100) |high| {
            for (0..len) |at| {
                for (buf, 0..) |*b, i| b.* = @intCast('A' + i % 26);
                buf[at] = @intCast(high);
                try expectDecodesAsReference(a, buf);
                if (at + 1 < len) {
                    buf[at + 1] = @intCast(0x80 + (high + 7) % 0x80);
                    try expectDecodesAsReference(a, buf);
                }
            }
        }
    }
}

test "case-insensitive comparison" {
    try testing.expect(containsIgnoreCase("Jobbeschreibung", "BESCHREIBUNG"));
    try testing.expect(containsIgnoreCase("LÖSCHEN", "lösch"));
    try testing.expect(!containsIgnoreCase("Masse", "ß"));
    try testing.expect(eqlIgnoreCase("Löschen", "LÖSCHEN"));
    try testing.expect(!eqlIgnoreCase("Löschen", "LÖSCHE"));
    // Outside the table: exact equality only.
    try testing.expect(eqlIgnoreCase("Ω", "Ω"));
    try testing.expect(!eqlIgnoreCase("ω", "Ω"));
    // Invalid UTF-8 never matches, not even itself.
    try testing.expect(!eqlIgnoreCase("\xFF", "\xFF"));
    try testing.expect(!containsIgnoreCase("a\xFF", "a"));
}

test "startsWithIgnoreCase gives the length matched in the haystack" {
    try testing.expectEqual(@as(?usize, "Umsetzer".len), startsWithIgnoreCase("Umsetzerkennlinie", "UMSETZER"));
    try testing.expectEqual(@as(?usize, "LÖSCH".len), startsWithIgnoreCase("LÖSCHEN", "lösch"));
    try testing.expectEqual(@as(?usize, 0), startsWithIgnoreCase("abc", ""));
    try testing.expectEqual(@as(?usize, null), startsWithIgnoreCase("Lös", "lösch"));
    try testing.expectEqual(@as(?usize, null), startsWithIgnoreCase("xUmsetzer", "umsetzer"));
    // Outside the table: exact equality only.
    try testing.expectEqual(@as(?usize, null), startsWithIgnoreCase("ω", "Ω"));
}

test "inRepertoire" {
    try testing.expect(inRepertoire("ä€"));
    try testing.expect(!inRepertoire("Ω"));
    try testing.expect(!inRepertoire("\xFF"));
}

test "trim and isBlank" {
    try testing.expectEqualStrings("x", trim("\u{A0} x \t"));
    try testing.expect(isBlank("\u{A0}\r\n"));
    try testing.expect(isBlank(""));
    try testing.expect(!isBlank(" x "));
}

test "upper_byte and lower_byte: each byte to the byte of its invariant case, or itself" {
    // ASCII; ä/Ä; ÿ (FF) and Ÿ (9F); š (9A) and Š (8A); œ (9C) and Œ (8C); µ (B5) and ƒ (83),
    // whose upper cases are outside Windows-1252; ß (DF), which has no single upper case;
    // digits and the undefined 0x81.
    const cases = [_][3]u8{
        .{ 'a', 'A', 'a' },    .{ 'Z', 'Z', 'z' },    .{ 0xE4, 0xC4, 0xE4 }, .{ 0xC4, 0xC4, 0xE4 },
        .{ 0xFF, 0x9F, 0xFF }, .{ 0x9F, 0x9F, 0xFF }, .{ 0x9A, 0x8A, 0x9A }, .{ 0x8A, 0x8A, 0x9A },
        .{ 0x9C, 0x8C, 0x9C }, .{ 0xB5, 0xB5, 0xB5 }, .{ 0xDF, 0xDF, 0xDF }, .{ '7', '7', '7' },
        .{ 0x81, 0x81, 0x81 }, .{ 0x83, 0x83, 0x83 },
    };
    for (cases) |c| {
        try testing.expectEqual(c[1], upper_byte[c[0]]);
        try testing.expectEqual(c[2], lower_byte[c[0]]);
    }
    // Every byte's case is the byte of its character's case, except the upper cases of ƒ (83)
    // and µ (B5), the two outside Windows-1252.
    var outside: usize = 0;
    for (0..256) |b| {
        const cp = decodeByte(@intCast(b));
        try testing.expectEqual(lower(cp).?, decodeByte(lower_byte[b]));
        if (decodeByte(upper_byte[b]) != upper(cp).?) {
            try testing.expect(b == 0x83 or b == 0xB5);
            outside += 1;
        }
    }
    try testing.expectEqual(2, outside);
}
