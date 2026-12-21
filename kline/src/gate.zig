//! The frame gate: sees each whole outgoing telegram and the declared protocol concept, and
//! allows it only under the shared telegram rule (docs/api.md "Telegram rule"): read services
//! by service ID, anything else only as an exact reviewed telegram to its address, from
//! policy/telegrams.json. It is the rule and the list of gate/ (gate/src/rule.zig and
//! gate/src/policy.zig), built in, so there is one rule. It fails closed: no concept, an
//! unknown concept, DS2 or KWP2000 BMW (0x010C), or a malformed frame refuses. The concept is
//! also judged on its own (conceptRefusal) when the session sets it. A line setting is judged too
//! (lineRefusal): only the declared concept's own line passes. The session also refuses a send
//! (line_settings) unless the line in force was set under the concept now declared
//! (Session.send, kline/src/session.zig), so a frame the gate allowed cannot reach a module at
//! another rate or framing.

const std = @import("std");
const telegram = @import("telegram_policy");
const port = @import("port.zig");

/// The telegram rule version and the start of the SHA-256 of the allow-list this library was built with.
pub const rule_version: u32 = telegram.version;
pub const list_sha256_12 = telegram.sha256_12;

/// libkline's refusals: the shared telegram rule's (gate/src/rule.zig, tested in gate/ against
/// the shared cases, so not changed here), and line_settings, a line the declared concept does not use.
pub const Refusal = enum {
    no_concept,
    unknown_concept,
    ds2,
    malformed,
    adapter,
    service,
    ambiguous,
    line_settings,

    /// The rule's refusal of the same name.
    pub fn fromRule(r: telegram.rule.Refusal) Refusal {
        return switch (r) {
            inline else => |t| @field(Refusal, @tagName(t)),
        };
    }
};

/// Null when the frame may be sent under the declared concept. The concept is the SGBD's
/// CommParameter[0]; concepts are 16-bit, so a larger value is an unknown concept.
pub fn check(concept: ?u32, frame: []const u8) ?Refusal {
    const c = concept orelse return .no_concept;
    if (c > 0xFFFF) return .unknown_concept;
    const r = telegram.rule.check(@intCast(c), frame, &telegram.list) orelse return null;
    return .fromRule(r);
}

/// Null when the concept alone is one the rule accepts (BMW-FAST, KWP2000*, D-CAN). The session
/// judges it here when it is set, so a refused concept latches before any line signal.
pub fn conceptRefusal(concept: ?u32) ?Refusal {
    const c = concept orelse return .no_concept;
    if (c > 0xFFFF) return .unknown_concept;
    const r = telegram.rule.conceptRefusal(@intCast(c)) orelse return null;
    return .fromRule(r);
}

/// The one line each accepted concept uses: EdiabasLib's (EdInterfaceObd.cs:774-843, data bits
/// always 8), and what every SGBD of the 2026-11-22 census asks for (docs/history/results/m0-results.md):
/// BMW-FAST 115200 8N1, KWP2000* 9600 8E1, D-CAN 115200 8N1 (the cable's line; the block's rate
/// is the CAN bus's).
pub const allowed_lines = [_]struct { concept: u16, line: port.LineSettings }{
    .{ .concept = 0x010F, .line = .{ .baud = 115200, .data_bits = 8, .parity = .none } },
    .{ .concept = 0x010D, .line = .{ .baud = 9600, .data_bits = 8, .parity = .even } },
    .{ .concept = 0x0110, .line = .{ .baud = 115200, .data_bits = 8, .parity = .none } },
};

/// Null when `line` is the declared concept's own line (allowed_lines). No concept is
/// no_concept, a concept the rule refuses keeps its reason, and any other line is line_settings.
pub fn lineRefusal(concept: ?u32, line: port.LineSettings) ?Refusal {
    if (conceptRefusal(concept)) |r| return r;
    for (allowed_lines) |a| {
        if (a.concept == concept.? and std.meta.eql(a.line, line)) return null;
    }
    return .line_settings;
}

const expectEqual = std.testing.expectEqual;

test "every shared case in policy/cases/telegram-cases.json, through this gate" {
    const Case = struct { concept: ?[]const u8, frame: []const u8, allowed: bool, reason: ?[]const u8, note: []const u8 };
    const File = struct { comment: []const u8, cases: []const Case };
    const parsed = try std.json.parseFromSlice(File, std.testing.allocator, @embedFile("telegram_cases"), .{});
    defer parsed.deinit();
    try std.testing.expect(parsed.value.cases.len > 0);
    for (parsed.value.cases) |case| {
        const concept: ?u32 = if (case.concept) |hex| try std.fmt.parseInt(u32, hex, 16) else null;
        var buf: [256]u8 = undefined;
        var n: usize = 0;
        var it = std.mem.tokenizeScalar(u8, case.frame, ' ');
        while (it.next()) |byte| : (n += 1) buf[n] = try std.fmt.parseInt(u8, byte, 16);
        const got = check(concept, buf[0..n]);
        const want: ?Refusal = if (case.allowed) null else std.meta.stringToEnum(Refusal, case.reason.?).?;
        expectEqual(want, got) catch |e| {
            std.debug.print("case '{s}' ({s})\n", .{ case.frame, case.note });
            return e;
        };
    }
}

test "a concept above 16 bits is unknown, not truncated into a known one" {
    try expectEqual(@as(?Refusal, .unknown_concept), check(0x1_010F, &.{ 0x82, 0x12, 0xF1, 0x1A, 0x80 }));
}

test "what the old deny-list let through is now refused" {
    // BMW-specific $A6, OBD-II mode $04 (clear emission faults) and DS2 all passed before.
    try expectEqual(@as(?Refusal, .service), check(0x010F, &.{ 0x86, 0x22, 0xF1, 0xA6, 0x00, 0x03, 0x30, 0x40, 0x01 }));
    try expectEqual(@as(?Refusal, .service), check(0x010F, &.{ 0xC1, 0x33, 0xF1, 0x04 }));
    try expectEqual(@as(?Refusal, .ds2), check(0x0006, &.{ 0x12, 0x05, 0x0B, 0x03, 0x1F }));
}

test "conceptRefusal judges the concept alone" {
    try expectEqual(@as(?Refusal, .no_concept), conceptRefusal(null));
    try expectEqual(@as(?Refusal, .unknown_concept), conceptRefusal(0x1_010F));
    try expectEqual(@as(?Refusal, null), conceptRefusal(0x010F));
    try expectEqual(@as(?Refusal, null), conceptRefusal(0x010D));
    try expectEqual(@as(?Refusal, null), conceptRefusal(0x0110));
    try expectEqual(@as(?Refusal, .unknown_concept), conceptRefusal(0x010C));
    try expectEqual(@as(?Refusal, .ds2), conceptRefusal(0x0006));
}

test "the voltage source (NVE_65 STATUS_BORDNETZSPANNUNG) passes as its exact telegram only" {
    try expectEqual(@as(?Refusal, null), check(0x010F, &.{ 0x84, 0x57, 0xF1, 0x30, 0x91, 0x01, 0x01 }));
    try expectEqual(@as(?Refusal, .service), check(0x010F, &.{ 0x84, 0x12, 0xF1, 0x30, 0x91, 0x01, 0x01 }));
}

test "lineRefusal: each accepted concept has its one line; any other line, or none declared, is refused" {
    const fast: port.LineSettings = .{ .baud = 115200, .data_bits = 8, .parity = .none };
    const star: port.LineSettings = .{ .baud = 9600, .data_bits = 8, .parity = .even };
    try expectEqual(@as(?Refusal, null), lineRefusal(0x010F, fast));
    try expectEqual(@as(?Refusal, null), lineRefusal(0x010D, star));
    try expectEqual(@as(?Refusal, null), lineRefusal(0x0110, fast));
    // No concept, and a concept the rule refuses, keep their own reasons.
    try expectEqual(@as(?Refusal, .no_concept), lineRefusal(null, fast));
    try expectEqual(@as(?Refusal, .ds2), lineRefusal(0x0006, star));
    try expectEqual(@as(?Refusal, .unknown_concept), lineRefusal(0x010C, star));
    try expectEqual(@as(?Refusal, .unknown_concept), lineRefusal(0x1_010F, fast));
    // The sweep's K1: BMW-FAST at ten times its rate, where each byte is one bit to a module.
    try expectEqual(@as(?Refusal, .line_settings), lineRefusal(0x010F, .{ .baud = 1_152_000, .data_bits = 8, .parity = .none }));
    // Each field on its own: the rate, the parity, the data bits (7E1 frames as 8N1 does).
    try expectEqual(@as(?Refusal, .line_settings), lineRefusal(0x010F, .{ .baud = 9600, .data_bits = 8, .parity = .none }));
    try expectEqual(@as(?Refusal, .line_settings), lineRefusal(0x010F, .{ .baud = 115200, .data_bits = 8, .parity = .even }));
    try expectEqual(@as(?Refusal, .line_settings), lineRefusal(0x010F, .{ .baud = 115200, .data_bits = 7, .parity = .even }));
    // KWP2000*'s own line under BMW-FAST: another concept's line is not this one's.
    try expectEqual(@as(?Refusal, .line_settings), lineRefusal(0x010F, star));
    try expectEqual(@as(?Refusal, .line_settings), lineRefusal(0x010D, .{ .baud = 9600, .data_bits = 8, .parity = .none }));
    try expectEqual(@as(?Refusal, .line_settings), lineRefusal(0x010D, .{ .baud = 10400, .data_bits = 8, .parity = .even }));
    try expectEqual(@as(?Refusal, .line_settings), lineRefusal(0x010D, .{ .baud = 115200, .data_bits = 8, .parity = .none }));
    // D-CAN's block carries the CAN rate (500000 in the census); the cable's line is not taken from it.
    try expectEqual(@as(?Refusal, .line_settings), lineRefusal(0x0110, .{ .baud = 500000, .data_bits = 8, .parity = .none }));
}

test "the sweep's K1 frame passes the frame gate: only the line check stops it" {
    // reviewers/01-kline-gate.md K1, scenario A: an allowed BMW-FAST $22 read of 203 bytes that,
    // sent at 1,152,000 baud, a 115200 module reads as 83 12 F1 14 FF FF 98 (clear all faults).
    var f: [4 + 0xC7]u8 = @splat(0xFF);
    f[0] = 0x80;
    f[1] = 0x38;
    f[2] = 0xF1;
    f[3] = 0xC7;
    f[4] = 0x22;
    f[5] = 0x00;
    f[6] = 0x00;
    f[7] = 0x00;
    f[8] = 0xFF;
    f[9] = 0xFF;
    var i: usize = 10;
    for ([_]u8{ 0x12, 0xF1, 0x14, 0xFF, 0xFF, 0x98 }) |b| {
        f[i] = 0x00;
        for (0..8) |k| f[i + 1 + k] = if ((b >> @intCast(k)) & 1 == 1) 0xFF else 0x00;
        f[i + 9] = 0xFF;
        i += 10;
    }
    try expectEqual(@as(?Refusal, null), check(0x010F, &f));
    try expectEqual(@as(?Refusal, .line_settings), lineRefusal(0x010F, .{ .baud = 1_152_000, .data_bits = 8, .parity = .none }));
}

test "the telegram rule's refusals are libkline's of the same name; line_settings is libkline's own" {
    for (std.enums.values(telegram.rule.Refusal)) |r| try std.testing.expectEqualStrings(@tagName(r), @tagName(Refusal.fromRule(r)));
    try std.testing.expect(!@hasField(telegram.rule.Refusal, "line_settings"));
}
