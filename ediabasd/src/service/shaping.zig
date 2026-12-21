//! A finished job's result sets as the job service answers them: a port of
//! reference/engine/Core/ResultShaping.cs (`ReadAll`, `ReadSet`, `ReadValue`) over what
//! reference/engine/ediabasd-net/NativeEdiabasApi.cs's getters give (`ResultSets`, `ResultNumber`,
//! `ResultName`, `ResultFormat`, `ResultChar` to `ResultBinary`), and `ReadResults.Variant` and
//! `JobStatus`. policy/cases/golden/service-cases.json's `shaping` cases hold the reference's answers.
//!
//! Set 0 is the system results, sets 1..n follow in order. Text is a string, char, byte,
//! integer, word, long and dword are numbers, a real is a number (null when not finite: JSON has
//! none), binary is upper-case hex, and a result that cannot be read, or whose type the API has
//! no format for (Q, LL), is null.
//!
//! Lifetimes (P5-F5): every name, text, hex string and number text is copied into the arena
//! `shape` is given, so the answer outlives the engine's job arena, which the next job,
//! `INITIALISIERUNG` of another SGBD or `ENDE` overwrite. `shape` keeps no reference to `sets`.

const std = @import("std");
const results = @import("../interp/results.zig");
const numbers = @import("../interp/numbers.zig");
const win1252 = @import("../win1252.zig");
const Allocator = std.mem.Allocator;
const Value = std.json.Value;

/// api.h's result formats (ApiResultFormat), as NativeEdiabasApi.ResultFormat gives them.
pub const Format = enum { char, byte, integer, word, long, dword, real, text, binary };

/// NativeEdiabasApi.ResultFormat: null for a type the API has no format for (Q, LL).
pub fn formatOf(t: numbers.ResultType) ?Format {
    return switch (t) {
        .B => .byte,
        .W => .word,
        .D => .dword,
        .C => .char,
        .I => .integer,
        .L => .long,
        .R => .real,
        .S => .text,
        .Y => .binary,
        // EDIABAS 7.3's API has no format for the 64-bit types.
        .Q, .LL => null,
    };
}

/// What ReadAll gives, as the answer writes it: `variant` and `job_status` as
/// ReadResults.Variant and JobStatus, `system_results` set 0 as an object, `sets` sets 1..n as
/// an array of objects.
pub const Shaped = struct { variant: ?[]const u8, job_status: ?[]const u8, system_results: Value, sets: Value };

/// ResultShaping.ReadAll over what NativeEdiabasApi's getters give. sets[0] is set 0. The
/// caller answers "results could not be read" itself when the engine has no sets to give
/// (NativeEdiabasApi.ResultSets is false: no set 0); an empty `sets` here is shaped as an empty
/// set 0 and no sets. Everything is allocated in `arena`.
///
/// Linear in the results: each set is indexed by upper-cased name once, so a set of many
/// results costs no more than reading them (plan 3's caps, results.max_sets and max_bytes, are
/// the only bound).
pub fn shape(arena: Allocator, sets: []const results.Set) Allocator.Error!Shaped {
    const system: Set = if (sets.len > 0) try readSet(arena, &sets[0]) else .{};
    var shaped_sets = std.json.Array.init(arena);
    if (sets.len > 1) {
        try shaped_sets.ensureTotalCapacity(sets.len - 1);
        for (sets[1..]) |*s| shaped_sets.appendAssumeCapacity(.{ .object = (try readSet(arena, s)).map });
    }

    // ReadResults.Variant: set 0's VARIANTE when it is text.
    const variant = textOf(system.map.get("VARIANTE"));
    // ReadResults.JobStatus: JOB_STATUS of the first set that has one as text, set 0 first.
    var job_status = textOf(system.map.get("JOB_STATUS"));
    if (job_status == null) {
        for (shaped_sets.items) |s| {
            job_status = textOf(s.object.get("JOB_STATUS"));
            if (job_status != null) break;
        }
    }
    return .{ .variant = variant, .job_status = job_status, .system_results = .{ .object = system.map }, .sets = .{ .array = shaped_sets } };
}

/// `v as string`: a text value, else null.
fn textOf(v: ?Value) ?[]const u8 {
    const value = v orelse return null;
    return if (value == .string) value.string else null;
}

const Set = struct { map: std.json.ObjectMap = .empty };

/// ResultShaping.ReadSet: for each result in order (ResultName i), its name skipped when empty
/// and kept the first time it is seen, its value read by name (ReadValue): the getters look the
/// name up upper-cased (NativeEdiabasApi.Data), so a by-name read gives the first result whose
/// name upper-cases the same, as results.Set.get finds it.
fn readSet(arena: Allocator, set: *const results.Set) Allocator.Error!Set {
    // The first entry of each upper-cased name: the one a by-name read finds.
    const uppers = try arena.alloc([]const u8, set.entries.len);
    var by_upper: std.HashMapUnmanaged([]const u8, usize, NameContext, std.hash_map.default_max_load_percentage) = .empty;
    for (set.entries, uppers, 0..) |e, *u, i| {
        u.* = try upperAlloc(arena, e.name);
        const slot = try by_upper.getOrPut(arena, u.*);
        if (!slot.found_existing) slot.value_ptr.* = i;
    }

    var out: Set = .{};
    for (set.entries, uppers) |e, u| {
        if (e.name.len == 0) continue;
        const name = try win1252.decodeAlloc(arena, e.name);
        // A name seen twice in one set keeps its first value (ResultSet's ContainsKey, ordinal).
        const slot = try out.map.getOrPut(arena, name);
        if (slot.found_existing) continue;
        // Every name was indexed above; fail closed (null) should one not be.
        const index = by_upper.get(u) orelse {
            slot.value_ptr.* = .null;
            continue;
        };
        slot.value_ptr.* = try readValue(arena, &set.entries[index]);
    }
    return out;
}

/// How many times readSet compared two upper-cased names, counted in tests only: every such
/// comparison goes through NameContext, so the 65,536-result test can bound the work.
var name_comparisons: usize = 0;

const NameContext = struct {
    pub fn hash(_: NameContext, s: []const u8) u64 {
        return std.hash_map.hashString(s);
    }
    pub fn eql(_: NameContext, x: []const u8, y: []const u8) bool {
        if (@import("builtin").is_test) name_comparisons += 1;
        return std.mem.eql(u8, x, y);
    }
};

/// The name upper-cased as the result store keys it (win1252.upper_byte, results.zig's table).
fn upperAlloc(arena: Allocator, name: []const u8) Allocator.Error![]const u8 {
    const out = try arena.alloc(u8, name.len);
    for (name, out) |c, *o| o.* = win1252.upper_byte[c];
    return out;
}

/// ResultShaping.ReadValue: the format, then the getter that format names; a getter that
/// fails is null.
fn readValue(arena: Allocator, e: *const results.Entry) Allocator.Error!Value {
    const format = formatOf(e.type) orelse return .null;
    return switch (format) {
        // NativeEdiabasApi.Int64, then the getter's unchecked cast to its type.
        .char => int(@as(i8, @truncate(int64(e.value) orelse return .null))),
        .byte => int(@as(u8, @truncate(@as(u64, @bitCast(int64(e.value) orelse return .null))))),
        .integer => int(@as(i16, @truncate(int64(e.value) orelse return .null))),
        .word => int(@as(u16, @truncate(@as(u64, @bitCast(int64(e.value) orelse return .null))))),
        .long => int(@as(i32, @truncate(int64(e.value) orelse return .null))),
        .dword => int(@as(u32, @truncate(@as(u64, @bitCast(int64(e.value) orelse return .null))))),
        .real => {
            const r = real(e.value) orelse return .null;
            // JSON has no NaN or infinity.
            if (!std.math.isFinite(r)) return .null;
            var w: std.Io.Writer.Allocating = .init(arena);
            writeReal(&w.writer, r) catch return error.OutOfMemory;
            return .{ .number_string = w.written() };
        },
        .text => {
            // `OpData as string ?? FormatResult(rd, "")`.
            const t = switch (e.value) {
                .text => |s| s,
                else => (try numbers.formatResult(arena, e.type, e.value, "")) orelse return .null,
            };
            return .{ .string = try win1252.decodeAlloc(arena, t) };
        },
        // ResultBinary: a binary result's bytes; Convert.ToHexString is upper case.
        .binary => switch (e.value) {
            .binary => |b| .{ .string = try hexUpper(arena, b) },
            else => .null,
        },
    };
}

fn int(n: anytype) Value {
    return .{ .integer = @as(i64, n) };
}

/// NativeEdiabasApi.Int64 (upstream's getResultInt64): integers, reals truncated (.NET 10's
/// saturating cast), text parsed by StringToValue (0 when not valid); binary cannot be read.
fn int64(v: numbers.Result) ?i64 {
    return switch (v) {
        .integer => |n| n,
        .real => |d| numbers.toLong(d),
        .text => |s| numbers.stringToValue(s).value,
        .binary => null,
    };
}

/// NativeEdiabasApi.ResultReal: integers widened, reals as they are, text by StringToFloat
/// (0 when not valid); binary cannot be read.
fn real(v: numbers.Result) ?f64 {
    return switch (v) {
        .integer => |n| @floatFromInt(n),
        .real => |d| d,
        .text => |s| numbers.stringToFloat(s).value,
        .binary => null,
    };
}

fn hexUpper(arena: Allocator, bytes: []const u8) Allocator.Error![]const u8 {
    const out = try arena.alloc(u8, bytes.len * 2);
    const digits = "0123456789ABCDEF";
    for (bytes, 0..) |b, i| {
        out[2 * i] = digits[b >> 4];
        out[2 * i + 1] = digits[b & 0xF];
    }
    return out;
}

/// System.Text.Json's text for a double: the shortest text that reads back the same, fixed
/// unless the decimal exponent is 17 or more or below -4 (then d.dddE+XX); not finite, as the
/// named literal in quotes ("NaN", "Infinity", "-Infinity"), which the coverage records write.
/// A shaped real is a `.number_string` holding it. Moved here from testing/coverage_model.zig.
pub fn writeReal(w: *std.Io.Writer, x: f64) std.Io.Writer.Error!void {
    if (std.math.isNan(x)) return w.writeAll("\"NaN\"");
    if (std.math.isInf(x)) return w.writeAll(if (x > 0) "\"Infinity\"" else "\"-Infinity\"");
    // Ryu's shortest digits, as d.ddde-x or d.ddde+x. The buffer is render's own minimum and
    // the scientific form always has an exponent and at most 17 digits; should either not
    // hold, Zig's own decimal text is written rather than nothing.
    var buf: [std.fmt.float.min_buffer_size]u8 = undefined;
    const sci = std.fmt.float.render(&buf, x, .{ .mode = .scientific }) catch return w.print("{d}", .{x});
    const negative = sci[0] == '-';
    const e = std.mem.indexOfScalar(u8, sci, 'e') orelse return w.print("{d}", .{x});
    const exponent = std.fmt.parseInt(i32, sci[e + 1 ..], 10) catch return w.print("{d}", .{x});
    var digit_buf: [24]u8 = undefined;
    var n: usize = 0;
    for (sci[@intFromBool(negative)..e]) |c| {
        if (c == '.') continue;
        if (n == digit_buf.len) return w.print("{d}", .{x});
        digit_buf[n] = c;
        n += 1;
    }
    const digits = digit_buf[0..n];
    if (digits.len == 0) return w.print("{d}", .{x});
    if (negative) try w.writeByte('-');
    // The position of the decimal point after the first digit's place: 1 for 1.5, 0 for 0.5.
    const scale = exponent + 1;
    if (scale > 17 or scale < -3) {
        try w.writeByte(digits[0]);
        if (digits.len > 1) {
            try w.writeByte('.');
            try w.writeAll(digits[1..]);
        }
        try w.print("E{c}{d:0>2}", .{ @as(u8, if (exponent < 0) '-' else '+'), @abs(exponent) });
    } else if (scale <= 0) {
        try w.writeAll("0.");
        try w.splatByteAll('0', @intCast(-scale));
        try w.writeAll(digits);
    } else if (scale < digits.len) {
        const point: usize = @intCast(scale);
        try w.writeAll(digits[0..point]);
        try w.writeByte('.');
        try w.writeAll(digits[point..]);
    } else {
        try w.writeAll(digits);
        try w.splatByteAll('0', @as(usize, @intCast(scale)) - digits.len);
    }
}

// ---- tests -----------------------------------------------------------------------------------

const testing = std.testing;

/// policy/cases/golden/service-cases.json, its numbers kept as the reference wrote them (`parse_numbers`
/// false: every number is a `.number_string` of its text), so a shaped real is compared with
/// System.Text.Json's own text.
pub fn readServiceCases(a: Allocator) !Value {
    return std.json.parseFromSliceLeaky(Value, a, @embedFile("service_cases"), .{ .parse_numbers = false, .duplicate_field_behavior = .@"error" });
}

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

/// UTF-8 text as the Windows-1252 bytes the engine keeps (a character Windows-1252 lacks is a
/// fixture error).
fn encode(a: Allocator, s: []const u8) ![]const u8 {
    var out: std.ArrayList(u8) = .empty;
    var it = (try std.unicode.Utf8View.init(s)).iterator();
    while (it.nextCodepoint()) |cp| try out.append(a, win1252.encode(cp) orelse return error.NotWin1252);
    return out.items;
}

/// A shaping case's result as the engine keeps it. `format` none is a type the API has no
/// format for (LL); a value null is a value of a kind that format's getter cannot read (binary
/// for every format but binary, an integer for binary): the read fails.
fn entryOf(a: Allocator, r: Value) !results.Entry {
    const name = try encode(a, try string(try field(r, "name")));
    const format = try string(try field(r, "format"));
    if (std.mem.eql(u8, format, "none")) return .{ .name = name, .type = .LL, .value = .{ .integer = 0 } };
    const types = [_]struct { []const u8, numbers.ResultType }{
        .{ "char", .C },  .{ "byte", .B }, .{ "integer", .I }, .{ "word", .W },   .{ "long", .L },
        .{ "dword", .D }, .{ "real", .R }, .{ "text", .S },    .{ "binary", .Y },
    };
    const t = for (types) |x| {
        if (std.mem.eql(u8, x[0], format)) break x[1];
    } else return error.UnknownFormat;
    const v = try field(r, "value");
    if (v == .null) return .{ .name = name, .type = t, .value = if (t == .Y) .{ .integer = 0 } else .{ .binary = "" } };
    const value: numbers.Result = switch (t) {
        .R => if (v == .string)
            .{ .real = if (std.mem.eql(u8, v.string, "NaN")) std.math.nan(f64) else if (std.mem.eql(u8, v.string, "Infinity")) std.math.inf(f64) else if (std.mem.eql(u8, v.string, "-Infinity")) -std.math.inf(f64) else return error.BadReal }
        else
            .{ .real = try std.fmt.parseFloat(f64, if (v == .number_string) v.number_string else return error.BadReal) },
        .S => .{ .text = try encode(a, try string(v)) },
        .Y => blk: {
            const hex = try string(v);
            const out = try a.alloc(u8, hex.len / 2);
            break :blk .{ .binary = try std.fmt.hexToBytes(out, hex) };
        },
        else => .{ .integer = try std.fmt.parseInt(i64, if (v == .number_string) v.number_string else return error.BadInteger, 10) },
    };
    return .{ .name = name, .type = t, .value = value };
}

/// `given.sets` as the engine keeps them, set 0 first (for tests: the shaping cases here, the
/// scripted runner's job entries in src/testing/scripted_runner.zig).
pub fn setsOf(a: Allocator, given: Value) ![]const results.Set {
    const raw = try list(try field(given, "sets"));
    const out = try a.alloc(results.Set, raw.len);
    for (raw, out) |s, *o| {
        const rs = try list(s);
        const entries = try a.alloc(results.Entry, rs.len);
        for (rs, entries) |r, *e| e.* = try entryOf(a, r);
        o.* = .{ .entries = entries };
    }
    return out;
}

/// `got` is `want` as the answer would be written: the same keys in the same order, the same
/// strings, and each number the reference's text (an integer written in decimal, a shaped real
/// its writeReal text).
pub fn expectSameJson(want: Value, got: Value) !void {
    switch (want) {
        .null => try testing.expect(got == .null),
        .bool => |b| try testing.expect(got == .bool and got.bool == b),
        .string => |s| {
            try testing.expect(got == .string);
            try testing.expectEqualStrings(s, got.string);
        },
        .number_string => |s| switch (got) {
            .integer => |n| {
                var buf: [24]u8 = undefined;
                try testing.expectEqualStrings(s, try std.fmt.bufPrint(&buf, "{d}", .{n}));
            },
            .number_string => |g| try testing.expectEqualStrings(s, g),
            else => return error.TestExpectedNumber,
        },
        .array => |arr| {
            try testing.expect(got == .array);
            try testing.expectEqual(arr.items.len, got.array.items.len);
            for (arr.items, got.array.items) |w, g| try expectSameJson(w, g);
        },
        .object => |obj| {
            try testing.expect(got == .object);
            try testing.expectEqual(obj.count(), got.object.count());
            for (obj.keys(), obj.values(), got.object.keys(), got.object.values()) |wk, wv, gk, gv| {
                try testing.expectEqualStrings(wk, gk);
                try expectSameJson(wv, gv);
            }
        },
        .integer, .float => return error.TestUnexpectedParsedNumber,
    }
}

fn optString(v: ?[]const u8) Value {
    return if (v) |s| .{ .string = s } else .null;
}

test "service-cases.json reads: the shaping list and the cases, the counts task 5 pinned" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const root = try readServiceCases(arena.allocator());
    // ServiceCasesTests.Every_case_name_is_unique_and_the_named_cases_are_there pins both.
    try testing.expectEqual(10, (try list(try field(root, "shaping"))).len);
    // 47 since task 7's review added two (P5-R17).
    try testing.expectEqual(47, (try list(try field(root, "cases"))).len);
    for (try list(try field(root, "shaping"))) |c| _ = try string(try field(c, "name"));
    for (try list(try field(root, "cases"))) |c| _ = try string(try field(c, "name"));
}

test "shape: every shaping case gives its variant, jobStatus, systemResults and sets" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const root = try readServiceCases(a);
    var shaped: usize = 0;
    for (try list(try field(root, "shaping"))) |c| {
        const name = try string(try field(c, "name"));
        const given = try field(c, "given");
        const expect = try field(c, "expect");
        if (given.object.get("unreadable") != null) {
            // Sets that cannot be read are the runner's answer (task 7), not shape's.
            try testing.expectEqualStrings("results that cannot be read", name);
            continue;
        }
        const sets = try setsOf(a, given);
        const got = try shape(a, sets);
        expectSameJson(try field(expect, "variant"), optString(got.variant)) catch |e| return report(name, e);
        expectSameJson(try field(expect, "jobStatus"), optString(got.job_status)) catch |e| return report(name, e);
        expectSameJson(try field(expect, "systemResults"), got.system_results) catch |e| return report(name, e);
        expectSameJson(try field(expect, "sets"), got.sets) catch |e| return report(name, e);
        shaped += 1;
    }
    try testing.expectEqual(9, shaped);

    // Keep-first, held on this side (policy/cases/golden/README.md): the case's two values differ, and a
    // shaping that kept the last would answer "2".
    for (try list(try field(root, "shaping"))) |c| {
        if (!std.mem.eql(u8, try string(try field(c, "name")), "a name given twice keeps the first")) continue;
        const got = try shape(a, try setsOf(a, try field(c, "given")));
        try testing.expectEqualStrings("1", got.sets.array.items[0].object.get("A").?.string);
        try testing.expectEqualStrings("A", got.sets.array.items[0].object.keys()[0]);
        break;
    } else return error.CaseMissing;
}

fn report(name: []const u8, e: anyerror) anyerror {
    std.debug.print("shaping case: {s}\n", .{name});
    return e;
}

test "formatOf: B W D C I L R S Y have a format; Q and LL have none" {
    try testing.expectEqual(Format.byte, formatOf(.B).?);
    try testing.expectEqual(Format.word, formatOf(.W).?);
    try testing.expectEqual(Format.dword, formatOf(.D).?);
    try testing.expectEqual(Format.char, formatOf(.C).?);
    try testing.expectEqual(Format.integer, formatOf(.I).?);
    try testing.expectEqual(Format.long, formatOf(.L).?);
    try testing.expectEqual(Format.real, formatOf(.R).?);
    try testing.expectEqual(Format.text, formatOf(.S).?);
    try testing.expectEqual(Format.binary, formatOf(.Y).?);
    try testing.expectEqual(null, formatOf(.Q));
    try testing.expectEqual(null, formatOf(.LL));
}

test "writeReal: every jsonReal case of numeric-cases.json" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    // System.Text.Json's text for each double in policy/cases/golden/numeric-cases.json.
    const Case = struct { bits: []const u8, text: []const u8 };
    const cases = try std.json.parseFromSliceLeaky(struct { jsonReal: []const Case }, a, @embedFile("numeric_cases"), .{ .ignore_unknown_fields = true });
    try testing.expect(cases.jsonReal.len >= 20);
    for (cases.jsonReal) |c| {
        const bits = try std.fmt.parseInt(u64, c.bits, 16);
        var out: std.Io.Writer.Allocating = .init(a);
        try writeReal(&out.writer, @bitCast(bits));
        testing.expectEqualStrings(c.text, out.written()) catch |e| {
            std.debug.print("bits {s}\n", .{c.bits});
            return e;
        };
    }
}

test "a set of 65,536 results with one name keeps one" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const n = 65_536;
    const same = try a.alloc(results.Entry, n);
    for (same, 0..) |*e, i| e.* = .{ .name = "WERT", .type = .L, .value = .{ .integer = @intCast(i) } };
    // And as many distinct names, so a by-name lookup that scanned the set would be quadratic.
    const distinct = try a.alloc(results.Entry, n);
    for (distinct, 0..) |*e, i| e.* = .{ .name = try std.fmt.allocPrint(a, "W{d}", .{i}), .type = .L, .value = .{ .integer = @intCast(i) } };
    name_comparisons = 0;
    const got = try shape(a, &.{ .{ .entries = &.{} }, .{ .entries = same }, .{ .entries = distinct } });
    // An index and a lookup per entry: a few comparisons each (a hash collision adds one), where
    // a scan of the set per entry would make about n * n / 2 = 2,147,483,648.
    try testing.expect(name_comparisons <= 4 * 2 * n);
    const first = got.sets.array.items[0].object;
    try testing.expectEqual(1, first.count());
    try testing.expectEqual(0, first.get("WERT").?.integer);
    const second = got.sets.array.items[1].object;
    try testing.expectEqual(n, second.count());
    try testing.expectEqual(n - 1, second.get("W65535").?.integer);
}

test "shape: getters as NativeEdiabasApi has them: casts, text read as numbers, numbers as text, names read without case" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const entries = [_]results.Entry{
        .{ .name = "C", .type = .C, .value = .{ .integer = 0x1FF } }, // (sbyte) cuts to -1
        .{ .name = "B", .type = .B, .value = .{ .integer = -1 } }, // (byte) 255
        .{ .name = "W", .type = .W, .value = .{ .real = 70000.9 } }, // (long)70000.9, then (ushort): 4464
        .{ .name = "D", .type = .D, .value = .{ .text = "0x10" } }, // StringToValue: 16
        .{ .name = "R", .type = .R, .value = .{ .text = "1,5" } }, // StringToFloat: 1.5
        .{ .name = "RI", .type = .R, .value = .{ .integer = 3 } },
        .{ .name = "S", .type = .S, .value = .{ .integer = 42 } }, // FormatResult(rd, ""): "42"
        .{ .name = "SY", .type = .S, .value = .{ .binary = "\x01" } }, // FormatResult of a binary: null
        .{ .name = "Y", .type = .Y, .value = .{ .text = "x" } }, // not binary: null
        .{ .name = "Q", .type = .Q, .value = .{ .integer = 1 } }, // no format: null
        .{ .name = "", .type = .S, .value = .{ .text = "skipped" } }, // an empty name is skipped
        .{ .name = "\xd6l", .type = .S, .value = .{ .text = "\x80" } }, // Windows-1252: "Öl", "€"
        .{ .name = "\xf6l", .type = .S, .value = .{ .text = "other" } }, // reads as "\xd6l" upper-cases the same: "€"
    };
    const got = try shape(a, &.{ .{ .entries = &.{} }, .{ .entries = &entries } });
    const s = got.sets.array.items[0].object;
    try testing.expectEqual(-1, s.get("C").?.integer);
    try testing.expectEqual(255, s.get("B").?.integer);
    try testing.expectEqual(4464, s.get("W").?.integer);
    try testing.expectEqual(16, s.get("D").?.integer);
    try testing.expectEqualStrings("1.5", s.get("R").?.number_string);
    try testing.expectEqualStrings("3", s.get("RI").?.number_string);
    try testing.expectEqualStrings("42", s.get("S").?.string);
    try testing.expect(s.get("SY").? == .null);
    try testing.expect(s.get("Y").? == .null);
    try testing.expect(s.get("Q").? == .null);
    try testing.expect(s.get("") == null);
    try testing.expectEqualStrings("€", s.get("Öl").?.string);
    try testing.expectEqualStrings("€", s.get("öl").?.string);
    try testing.expectEqual(null, got.variant);
}

test "shape copies every text: the answer is unchanged once the engine's memory is reused" {
    var engine_arena = std.heap.ArenaAllocator.init(testing.allocator);
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const e = engine_arena.allocator();
    const name = try e.dupe(u8, "VARIANTE");
    const text = try e.dupe(u8, "E1");
    const bin = try e.dupe(u8, "\xab");
    const entries = try e.dupe(results.Entry, &.{
        .{ .name = name, .type = .S, .value = .{ .text = text } },
        .{ .name = "BIN", .type = .Y, .value = .{ .binary = bin } },
    });
    const got = try shape(arena.allocator(), &.{.{ .entries = entries }});
    @memset(name, 'X');
    @memset(text, 'X');
    @memset(bin, 0);
    engine_arena.deinit();
    try testing.expectEqualStrings("E1", got.variant.?);
    try testing.expectEqualStrings("E1", got.system_results.object.get("VARIANTE").?.string);
    try testing.expectEqualStrings("AB", got.system_results.object.get("BIN").?.string);
}
