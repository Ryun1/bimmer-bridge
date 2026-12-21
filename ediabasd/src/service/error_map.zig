//! The failure the job service answers when the engine reports an EDIABAS error code and text:
//! a port of reference/engine/Core/EdiabasErrorMap.cs (EdiabasErrorMap and
//! NativeErrorCodes), messages copied from it. policy/cases/golden/error-cases.json holds the
//! reference's answer for every code from 0 to 400 and from 9000 to 9010, and is what the tests
//! below hold this file to.

const std = @import("std");
const audit = @import("../audit.zig");
const describe = @import("../describe.zig");
const Allocator = std.mem.Allocator;
const Value = std.json.Value;

/// NativeErrorCodes (EdiabasErrorMap.cs): codes EDIABAS never gives, for what libkline or the engine reports.
pub const native = struct {
    pub const no_device = 9001;
    pub const locked = 9002;
    pub const not_ftdi = 9003;
    pub const permission = 9004;
    pub const gate_refused = 9005;
    pub const needs_car = 9006;
    pub const echo_mismatch = 9007;
    pub const variant_changed = 9008;
};

/// An error the engine reported: EDIABAS's code (or one of `native`) and its text.
pub const EngineError = struct { code: u32, text: []const u8 };

/// A row of EdiabasErrorMap.Table: the answer's code (ApiErrors) and the message before the
/// EDIABAS error.
const Row = struct { code: u32, api: []const u8, message: []const u8 };

/// EdiabasErrorMap.Table, in its order. Every code not listed is answered as `ediabas_error`.
const table = [_]Row{
    // Settled at the desk, 2026-11-21, cable unplugged: loading a real SGBD gives error 28,
    // "IFH-0018: INITIALIZATION ERROR".
    .{ .code = 28, .api = "cable_not_found", .message = "EDIABAS could not initialise the interface; the cable is probably not connected to the VM." },
    // The native engine's own codes (NativeErrorCodes): libkline gave the reason.
    .{ .code = native.no_device, .api = "cable_not_found", .message = "No K+DCAN cable was found. Plug it in (on a Mac, detach it from the VM first)." },
    .{ .code = native.locked, .api = "cable_in_use", .message = "Another program is using the cable. Close it and try again." },
    .{ .code = native.not_ftdi, .api = "cable_unsupported", .message = "The serial device is not an FTDI FT232R K+DCAN cable (USB 0403:6001); only that cable is supported." },
    .{ .code = native.permission, .api = "cable_permission", .message = "No permission to open the cable. On Linux, install the udev rule from kline/README.md and replug it." },
    .{ .code = native.gate_refused, .api = "frame_refused", .message = "The cable layer refused a telegram that could write to the car or reconfigure the cable; nothing more was sent in this request." },
    .{ .code = native.needs_car, .api = "needs_car", .message = "This is a group file: which variant it means is found only by asking the car. Run a job on it first, then describe it." },
    .{ .code = native.echo_mismatch, .api = "ediabas_error", .message = "No valid echo of the request came back from the cable in time (IFH-0003). Check the cable switch is on K-line, the ignition is on and the cable is seated at both ends; the first read after the cable is plugged in can fail this way with everything in order. The request was sent: tell the user, and do not repeat it unless the user asks." },
    .{ .code = native.variant_changed, .api = "variant_changed", .message = "The group file resolved to another variant than the one its job was checked against; the job was not run." },
};

/// Table.TryGetValue(code): the row for `code`, or null for any code the table does not hold.
fn lookup(code: u32) ?Row {
    for (table) |row| {
        if (row.code == code) return row;
    }
    return null;
}

/// EdiabasErrorMap.Failure(code, text): a row's code and "{Message} (EDIABAS error {code}:
/// {text})", else `ediabas_error` and "EDIABAS reported error {code}: {text}"; the details are
/// EdiabasErrorDetails, {errorCode, errorText}. The code is written in decimal without padding,
/// as C#'s interpolation writes an int.
///
/// The text is carried unchanged, byte for byte (no escaping here: the front's JSON writer
/// does that), and is copied into `arena`, so the failure outlives the engine's buffer. It is
/// not cut: its length is bounded by the caller (the engine's error text). Everything is
/// allocated in `arena`: about twice the text's length plus the row's message.
pub fn failure(arena: Allocator, e: EngineError) Allocator.Error!describe.Failure {
    const text = try arena.dupe(u8, e.text);
    const code, const message = if (lookup(e.code)) |row|
        .{ row.api, try std.fmt.allocPrint(arena, "{s} (EDIABAS error {d}: {s})", .{ row.message, e.code, text }) }
    else
        .{ "ediabas_error", try std.fmt.allocPrint(arena, "EDIABAS reported error {d}: {s}", .{ e.code, text }) };
    var details: std.json.ObjectMap = .empty;
    try details.ensureTotalCapacity(arena, 2);
    details.putAssumeCapacity("errorCode", .{ .integer = e.code });
    details.putAssumeCapacity("errorText", .{ .string = text });
    return .{ .code = code, .message = message, .details = .{ .object = details } };
}

// ---- tests -----------------------------------------------------------------------------------

const testing = std.testing;

fn field(v: Value, key: []const u8) !Value {
    if (v != .object) return error.NotAnObject;
    return v.object.get(key) orelse error.MissingField;
}

fn string(v: Value) ![]const u8 {
    if (v != .string) return error.NotAString;
    return v.string;
}

fn integer(v: Value) !i64 {
    if (v != .integer) return error.NotAnInteger;
    return v.integer;
}

/// policy/cases/golden/error-cases.json's cases, read as JSON values.
fn readCases(a: Allocator) ![]const Value {
    const root = try std.json.parseFromSliceLeaky(Value, a, @embedFile("error_cases"), .{ .duplicate_field_behavior = .@"error" });
    const cases = try field(root, "cases");
    if (cases != .array) return error.NotAnArray;
    return cases.array.items;
}

/// A case's code and text as an EngineError.
fn given(c: Value) !EngineError {
    return .{
        .code = std.math.cast(u32, try integer(try field(c, "code"))) orelse return error.OutOfRange,
        .text = try string(try field(c, "text")),
    };
}

/// `got`'s details are exactly {errorCode, errorText}, in that order, with these values.
fn expectDetails(code: i64, text: []const u8, got: Value) !void {
    try testing.expect(got == .object);
    try testing.expectEqual(@as(usize, 2), got.object.count());
    try testing.expectEqualStrings("errorCode", got.object.keys()[0]);
    try testing.expectEqualStrings("errorText", got.object.keys()[1]);
    try testing.expectEqual(code, try integer(got.object.values()[0]));
    try testing.expectEqualStrings(text, try string(got.object.values()[1]));
}

test "error-cases.json reads: 412 cases, codes 0 to 400 and 9000 to 9010" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const cases = try readCases(arena.allocator());
    try testing.expectEqual(@as(usize, 412), cases.len);
    // In file order, each code once: 0 to 400, then 9000 to 9010.
    for (cases, 0..) |c, i| {
        const want: usize = if (i <= 400) i else 9000 + (i - 401);
        const e = try given(c);
        try testing.expectEqual(want, @as(usize, e.code));
        try testing.expectEqualStrings("T", e.text);
    }
}

test "failure: every case gives its code, message and details" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    for (try readCases(a)) |c| {
        const e = try given(c);
        errdefer std.debug.print("error case {d}\n", .{e.code});
        const expect = try field(c, "expect");
        const got = try failure(a, e);
        try testing.expectEqualStrings(try string(try field(expect, "code")), got.code);
        try testing.expectEqualStrings(try string(try field(expect, "message")), got.message);
        const details = try field(expect, "details");
        if (details != .object) return error.NotAnObject;
        try testing.expectEqual(@as(usize, 2), details.object.count());
        try expectDetails(try integer(try field(details, "errorCode")), try string(try field(details, "errorText")), got.details);
    }

    // The reserved codes are the reference's: held to its answers, not to this file's names.
    const reserved = [_]struct { u32, []const u8 }{
        .{ native.no_device, "cable_not_found" },
        .{ native.locked, "cable_in_use" },
        .{ native.not_ftdi, "cable_unsupported" },
        .{ native.permission, "cable_permission" },
        .{ native.gate_refused, "frame_refused" },
        .{ native.needs_car, "needs_car" },
        .{ native.echo_mismatch, "ediabas_error" },
        .{ native.variant_changed, "variant_changed" },
    };
    const cases = try readCases(a);
    for (reserved) |r| {
        for (cases) |c| {
            if ((try given(c)).code != r[0]) continue;
            const expect = try field(c, "expect");
            try testing.expectEqualStrings(r[1], try string(try field(expect, "code")));
            // Each is a row of the reference's table (its own message), not the default branch.
            try testing.expect(!std.mem.startsWith(u8, try string(try field(expect, "message")), "EDIABAS reported error "));
            break;
        } else return error.ReservedCodeNotInTheFile;
    }

    // A code the reference's int could not hold takes the default branch too.
    const top = try failure(a, .{ .code = std.math.maxInt(u32), .text = "T" });
    try testing.expectEqualStrings("ediabas_error", top.code);
    try testing.expectEqualStrings("EDIABAS reported error 4294967295: T", top.message);
    try expectDetails(std.math.maxInt(u32), "T", top.details);
}

test "every case's status is audit.status of its code" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    for (try readCases(a)) |c| {
        const want = try integer(try field(try field(c, "expect"), "status"));
        const got = try failure(a, try given(c));
        try testing.expectEqual(want, @as(i64, audit.status(got.code)));
    }
}

test "a text with a quote, a line end and a character outside ASCII is carried into message and details unchanged" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const text = "IFH-0018: \"COM1\"\r\nnicht gefunden: Ä€😀";
    // The engine's buffer, overwritten after each call: the failure must not point into it.
    const buffer = try a.dupe(u8, text);
    const forms = [_]struct { u32, []const u8 }{
        .{ 0, "EDIABAS reported error 0: " ++ text },
        .{ 28, "EDIABAS could not initialise the interface; the cable is probably not connected to the VM. (EDIABAS error 28: " ++ text ++ ")" },
        .{ native.gate_refused, "The cable layer refused a telegram that could write to the car or reconfigure the cable; nothing more was sent in this request. (EDIABAS error 9005: " ++ text ++ ")" },
    };
    for (forms) |f| {
        const got = try failure(a, .{ .code = f[0], .text = buffer });
        @memset(buffer, 'x');
        try testing.expectEqualStrings(f[1], got.message);
        try expectDetails(f[0], text, got.details);
        @memcpy(buffer, text);
    }
}
