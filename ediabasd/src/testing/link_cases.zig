//! The link's golden files: dev/golden/concept-cases.json, every communication concept's answer
//! from the .NET engine (EdiabasLib on libkline), which `link/params.zig`'s `parse` is held to.
//! (dev/golden/link-cases.json joins it with the link, plan 4 task 4.)
//!
//! Reading follows src/policy.zig and src/testing/coverage_model.zig: a string field takes a JSON
//! string token only (std.json would also fill one from an array of byte values), a number field
//! an integer token only, and an unknown key is refused.

const std = @import("std");
const errors = @import("../interp/errors.zig");
const params = @import("../link/params.zig");

/// One case of concept-cases.json: `given.params` and the five fields of `expect`.
pub const ConceptCase = struct {
    name: []const u8,
    params: []const u32,
    /// ErrorCodeLast after the setter, by name (`EDIABAS_ERR_NONE` for none).
    @"error": []const u8,
    /// Whether the setter threw (an EDIABAS error, or a .NET exception).
    failed: bool,
    /// The transport's last reason (`Ok`, `GateRefused`).
    last_reason: []const u8,
    /// The reason libkline's gate gave when it latched; null if it did not.
    refusal: ?[]const u8,
    /// Every cable call the setter made, as the recording has them.
    strict: []const std.json.Value,
};

/// A JSON string, strictly (see the file comment).
fn string(arena: std.mem.Allocator, source: anytype, options: std.json.ParseOptions) ![]const u8 {
    if (try source.peekNextTokenType() != .string) return error.UnexpectedToken;
    return std.json.innerParse([]const u8, arena, source, options);
}

const Text = struct {
    text: []const u8,

    pub fn jsonParse(arena: std.mem.Allocator, source: anytype, options: std.json.ParseOptions) !Text {
        return .{ .text = try string(arena, source, options) };
    }
};

/// An array of integer tokens, each 0 to 0xFFFFFFFF.
const U32List = struct {
    items: []const u32,

    pub fn jsonParse(arena: std.mem.Allocator, source: anytype, options: std.json.ParseOptions) !U32List {
        if (try source.next() != .array_begin) return error.UnexpectedToken;
        var items: std.ArrayList(u32) = .empty;
        while (try source.peekNextTokenType() != .array_end) {
            if (try source.peekNextTokenType() != .number) return error.UnexpectedToken;
            const digits = switch (try source.nextAllocMax(arena, .alloc_always, options.max_value_len.?)) {
                .allocated_number => |d| d,
                else => return error.UnexpectedToken,
            };
            if (!std.json.isNumberFormattedLikeAnInteger(digits)) return error.InvalidNumber;
            try items.append(arena, try std.fmt.parseInt(u32, digits, 10));
        }
        _ = try source.next();
        return .{ .items = try items.toOwnedSlice(arena) };
    }
};

const RawCase = struct {
    name: Text,
    given: struct { params: U32List },
    expect: struct {
        @"error": Text,
        /// A JSON boolean only (std.json's bool takes no other token).
        failed: bool,
        lastReason: Text,
        refusal: ?Text,
        strict: []const std.json.Value,
    },
};

/// concept-cases.json's cases, in the file's order.
pub fn readConceptCases(arena: std.mem.Allocator, json: []const u8) ![]const ConceptCase {
    const raw = try std.json.parseFromSliceLeaky(struct { comment: Text, cases: []const RawCase }, arena, json, .{});
    const cases = try arena.alloc(ConceptCase, raw.cases.len);
    for (raw.cases, cases) |r, *c| c.* = .{
        .name = r.name.text,
        .params = r.given.params.items,
        .@"error" = r.expect.@"error".text,
        .failed = r.expect.failed,
        .last_reason = r.expect.lastReason.text,
        .refusal = if (r.expect.refusal) |t| t.text else null,
        .strict = r.expect.strict,
    };
    return cases;
}

// Tests

const testing = std.testing;

/// Where a case's `error` comes from in this engine when it is not `parse`'s own answer. Every
/// other case's answer is `parse`'s, read off the record: no error and not failed is `params`;
/// no error and failed is `failed` (a .NET exception); an error and failed is `raise`.
const Owner = enum {
    /// The .NET binding's SetConfig refuses a baud <= 0 before libkline is called
    /// (KlineTransport.cs:297), so the setter's line call fails with IFH-0041 (Obd:883). The link
    /// ports that guard (ruling P4-F7, task 4); `parse` gives the parameters, baud and all.
    binding,
    /// A concept the gate refuses whose block passes the setter's own checks: the setter goes on
    /// to the line, which the latched session refuses (IFH-0041). `parse` gives `upstream_only`;
    /// the refusal and the error are the link's (task 4). Ruling P4-F6.
    latched_line,
    /// Decision J: the reference accepts D-CAN; `parse` answers IFH-0014.
    decision_j,
};

const not_parse_s = [_]struct { name: []const u8, owner: Owner }{
    .{ .name = "0x010F, baud 0", .owner = .binding },
    .{ .name = "0x0005, long enough", .owner = .latched_line },
    .{ .name = "0x0006, long enough", .owner = .latched_line },
    .{ .name = "0x010C, long enough", .owner = .latched_line },
    .{ .name = "0x0110, full block", .owner = .decision_j },
};

fn ownerOf(name: []const u8) ?Owner {
    for (not_parse_s) |n| if (std.mem.eql(u8, n.name, name)) return n.owner;
    return null;
}

/// The recorded calls of one op, by its "op" field.
fn findOp(strict: []const std.json.Value, op: []const u8) ?std.json.ObjectMap {
    for (strict) |v| {
        if (v != .object) continue;
        const o = v.object.get("op") orelse continue;
        if (o == .string and std.mem.eql(u8, o.string, op)) return v.object;
    }
    return null;
}

/// A recorded call's field of the kind given; a missing field or another kind fails the test.
fn field(o: std.json.ObjectMap, key: []const u8, comptime kind: std.meta.Tag(std.json.Value)) !@FieldType(std.json.Value, @tagName(kind)) {
    const v = o.get(key) orelse return error.TestUnexpectedResult;
    if (v != kind) return error.TestUnexpectedResult;
    return @field(v, @tagName(kind));
}

const Expected = union(enum) { params, failed, raise: errors.Code, upstream_only };

/// What `parse` must answer for a case, or null if the case cannot be placed.
fn expected(c: ConceptCase) ?Expected {
    const code = errors.fromName(c.@"error") orelse return null;
    if (ownerOf(c.name)) |owner| return switch (owner) {
        // The record is the binding's refusal of a block the setter accepted.
        .binding => if (code == errors.ifh_0041 and c.failed and c.refusal == null) .params else null,
        // The record is the latched session's refusal of the setter's line call.
        .latched_line => if (code == errors.ifh_0041 and c.failed and c.refusal != null) .upstream_only else null,
        // The record is the reference's acceptance.
        .decision_j => if (code == errors.err_none and !c.failed) .{ .raise = errors.ifh_0014 } else null,
    };
    if (code == errors.err_none) return if (c.failed) .failed else .params;
    return if (c.failed) .{ .raise = code } else null;
}

fn checkCase(c: ConceptCase) !void {
    const want = expected(c) orelse {
        std.debug.print("cannot place: error {s}, failed {}, refusal {?s}\n", .{ c.@"error", c.failed, c.refusal });
        return error.TestUnexpectedResult;
    };
    const got = params.parse(c.params);
    switch (want) {
        .params => try testing.expect(got == .params),
        .failed => try testing.expect(got == .failed),
        .upstream_only => try testing.expect(got == .upstream_only),
        .raise => |code| try testing.expectEqual(Parsed{ .raise = code }, got),
    }
    const owner = ownerOf(c.name);
    const line = findOp(c.strict, "line");
    if (owner != null and owner.? == .decision_j) return;
    if (got == .params and owner == null) {
        // The line the setter asked for is the one parse gives (Obd:871, :885, :890).
        const l = line orelse return error.TestUnexpectedResult;
        const p = got.params;
        try testing.expectEqual(@as(i64, p.baud), try field(l, "baud", .integer));
        try testing.expectEqual(@as(i64, 8), try field(l, "bits", .integer));
        try testing.expectEqualStrings(@tagName(p.parity), try field(l, "parity", .string));
        const dtr = findOp(c.strict, "dtr") orelse return error.TestUnexpectedResult;
        try testing.expectEqual(p.dtr, try field(dtr, "on", .bool));
        const rts = findOp(c.strict, "rts") orelse return error.TestUnexpectedResult;
        try testing.expectEqual(false, try field(rts, "on", .bool));
    } else {
        // Nothing reached the line.
        try testing.expectEqual(null, line);
    }
    if (owner != null and owner.? == .binding) try testing.expect(got.params.baud <= 0);
}

const Parsed = params.Parsed;

test "parse: every block of concept-cases.json answers what the .NET engine answers" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const cases = try readConceptCases(arena.allocator(), @embedFile("concept_cases"));
    // The .NET side pins the same count (ConceptCasesTests.Every_case_name_is_unique).
    try testing.expectEqual(41, cases.len);
    var by_tag: std.enums.EnumArray(std.meta.Tag(Parsed), usize) = .initFill(0);
    var not_parse: [not_parse_s.len]usize = @splat(0);
    for (cases) |c| {
        checkCase(c) catch |e| {
            std.debug.print("concept case \"{s}\"\n", .{c.name});
            return e;
        };
        by_tag.getPtr(std.meta.activeTag(params.parse(c.params))).* += 1;
        for (not_parse_s, &not_parse) |n, *seen| {
            if (std.mem.eql(u8, n.name, c.name)) seen.* += 1;
        }
    }
    // Every named exception is a case of the file, once.
    for (not_parse_s, not_parse) |n, seen| {
        if (seen != 1) std.debug.print("\"{s}\" is in the file {d} times\n", .{ n.name, seen });
        try testing.expectEqual(1, seen);
    }
    // The answers, counted: 14 blocks give parameters (the baud-0 one among them), the 7-value
    // KWP2000* block fails, the gate's three are upstream_only, the rest raise (D-CAN among them).
    try testing.expectEqual(14, by_tag.get(.params));
    try testing.expectEqual(1, by_tag.get(.failed));
    try testing.expectEqual(3, by_tag.get(.upstream_only));
    try testing.expectEqual(23, by_tag.get(.raise));
}

test "readConceptCases: a string field takes a string token, params integers only, an unknown key is refused" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const good =
        \\{"comment": "c", "cases": [{"name": "n", "given": {"params": [271, 4294967295]},
        \\ "expect": {"error": "EDIABAS_ERR_NONE", "failed": false, "lastReason": "Ok", "refusal": null, "strict": [{"op": "concept"}]}}]}
    ;
    const cases = try readConceptCases(a, good);
    try testing.expectEqual(1, cases.len);
    try testing.expectEqualSlices(u32, &.{ 271, 0xFFFFFFFF }, cases[0].params);
    try testing.expectEqual(null, cases[0].refusal);
    for ([_][]const u8{
        // A name as an array of byte values.
        \\{"comment": "c", "cases": [{"name": [110], "given": {"params": []},
        \\ "expect": {"error": "E", "failed": false, "lastReason": "Ok", "refusal": null, "strict": []}}]}
        ,
        // A parameter as a string.
        \\{"comment": "c", "cases": [{"name": "n", "given": {"params": ["271"]},
        \\ "expect": {"error": "E", "failed": false, "lastReason": "Ok", "refusal": null, "strict": []}}]}
        ,
        // An unknown key.
        \\{"comment": "c", "cases": [{"name": "n", "given": {"params": []},
        \\ "expect": {"error": "E", "failed": false, "lastReason": "Ok", "refusal": null, "strict": [], "extra": 1}}]}
        ,
    }) |json| {
        if (readConceptCases(a, json)) |_| return error.TestUnexpectedResult else |_| {}
    }
    // A parameter that is not an integer, or above 0xFFFFFFFF.
    for ([_][]const u8{ "1.5", "-1", "4294967296" }) |n| {
        const json = try std.fmt.allocPrint(a,
            \\{{"comment": "c", "cases": [{{"name": "n", "given": {{"params": [{s}]}},
            \\ "expect": {{"error": "E", "failed": false, "lastReason": "Ok", "refusal": null, "strict": []}}}}]}}
        , .{n});
        if (readConceptCases(a, json)) |_| return error.TestUnexpectedResult else |_| {}
    }
}
