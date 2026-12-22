//! The answer model: what the engine answers a request with, a result or a failure, and what the
//! audit line keeps of it. docs/api.md's "Errors" is the contract. A failure's code is a `Code`,
//! so a code this file does not know does not compile; it becomes text only where an answer or an
//! audit line is written. A code read from a file (a golden file, a recorded answer) is text and
//! stays text: nothing here turns text into a `Code`.

const std = @import("std");
const Allocator = std.mem.Allocator;
const Value = std.json.Value;

/// Every code the engine gives, in the order of docs/api.md's table
/// (tools/test/api-errors-doc.test.ts holds the two to each other).
pub const Code = enum {
    bad_request,
    internal_error,
    job_not_allowed,
    job_needs_review,
    ecu_not_found,
    table_not_found,
    sgbd_unreadable,
    job_not_found,
    cable_in_use,
    cable_not_found,
    cable_unsupported,
    cable_permission,
    ediabas_error,
    ediabas_unavailable,
    not_run,
    job_timeout,
    frame_refused,
    needs_car,
    variant_changed,
    telegram_check_unavailable,
};

/// The code as an answer and the audit log write it.
pub fn text(code: Code) []const u8 {
    return switch (code) {
        .bad_request => "bad_request",
        .internal_error => "internal_error",
        .job_not_allowed => "job_not_allowed",
        .job_needs_review => "job_needs_review",
        .ecu_not_found => "ecu_not_found",
        .table_not_found => "table_not_found",
        .sgbd_unreadable => "sgbd_unreadable",
        .job_not_found => "job_not_found",
        .cable_in_use => "cable_in_use",
        .cable_not_found => "cable_not_found",
        .cable_unsupported => "cable_unsupported",
        .cable_permission => "cable_permission",
        .ediabas_error => "ediabas_error",
        .ediabas_unavailable => "ediabas_unavailable",
        .not_run => "not_run",
        .job_timeout => "job_timeout",
        .frame_refused => "frame_refused",
        .needs_car => "needs_car",
        .variant_changed => "variant_changed",
        .telegram_check_unavailable => "telegram_check_unavailable",
    };
}

/// The HTTP status the audit line gives a failure of this code, as the reference's
/// ApiErrors.Status.
pub fn status(code: Code) u16 {
    return switch (code) {
        .bad_request => 400,
        .job_not_allowed, .job_needs_review, .frame_refused => 403,
        .ecu_not_found, .job_not_found, .table_not_found => 404,
        .cable_in_use, .needs_car, .variant_changed => 409,
        .sgbd_unreadable => 422,
        .internal_error => 500,
        .ediabas_error, .cable_not_found, .cable_unsupported, .cable_permission => 502,
        .ediabas_unavailable, .not_run, .telegram_check_unavailable => 503,
        .job_timeout => 504,
    };
}

/// An error answer: the code, the message, and the details object with the reference's field
/// names (or null).
pub const Failure = struct { code: Code, message: []const u8, details: Value };

pub fn Outcome(comptime T: type) type {
    return union(enum) { ok: T, failure: Failure };
}

/// What the audit line needs of a request, filled as the reference's RequestAudit is.
pub const Audit = struct { ecu: ?[]const u8 = null, job: ?[]const u8 = null, rule: ?[]const u8 = null };

/// `bad_request` naming the parameter (RequestParsing.Bad).
pub fn badRequest(arena: Allocator, parameter: []const u8, message: []const u8) Allocator.Error!Failure {
    return .{ .code = .bad_request, .message = message, .details = try object(arena, &.{.{ "parameter", .{ .string = parameter } }}) };
}

/// A failure an EDIABAS error (or one of the engine's own 9001 to 9008) is answered with:
/// "{message} (EDIABAS error {number}: {error_text})", or with no message "EDIABAS reported error
/// {number}: {error_text}"; the details are {errorCode, errorText}. `error_text` is carried byte
/// for byte and copied into `arena`.
pub fn ediabasFailure(arena: Allocator, code: Code, message: ?[]const u8, number: u32, error_text: []const u8) Allocator.Error!Failure {
    const kept = try arena.dupe(u8, error_text);
    return .{
        .code = code,
        .message = if (message) |m|
            try std.fmt.allocPrint(arena, "{s} (EDIABAS error {d}: {s})", .{ m, number, kept })
        else
            try std.fmt.allocPrint(arena, "EDIABAS reported error {d}: {s}", .{ number, kept }),
        .details = try object(arena, &.{ .{ "errorCode", .{ .integer = number } }, .{ "errorText", .{ .string = kept } } }),
    };
}

/// A failure as an answer writes it: `{code, message, details}`.
pub fn errorValue(arena: Allocator, f: Failure) Allocator.Error!Value {
    return object(arena, &.{
        .{ "code", .{ .string = text(f.code) } },
        .{ "message", .{ .string = f.message } },
        .{ "details", f.details },
    });
}

pub const Field = struct { []const u8, Value };

/// A JSON object with `fields` in order.
pub fn object(arena: Allocator, fields: []const Field) Allocator.Error!Value {
    var map: std.json.ObjectMap = .empty;
    try map.ensureTotalCapacity(arena, fields.len);
    for (fields) |f| map.putAssumeCapacity(f[0], f[1]);
    return .{ .object = map };
}

// ---- tests ---------------------------------------------------------------------------------

const testing = std.testing;

test "every code's text and status are the contract's" {
    const want = [_]struct { []const u8, u16 }{
        .{ "bad_request", 400 },
        .{ "internal_error", 500 },
        .{ "job_not_allowed", 403 },
        .{ "job_needs_review", 403 },
        .{ "ecu_not_found", 404 },
        .{ "table_not_found", 404 },
        .{ "sgbd_unreadable", 422 },
        .{ "job_not_found", 404 },
        .{ "cable_in_use", 409 },
        .{ "cable_not_found", 502 },
        .{ "cable_unsupported", 502 },
        .{ "cable_permission", 502 },
        .{ "ediabas_error", 502 },
        .{ "ediabas_unavailable", 503 },
        .{ "not_run", 503 },
        .{ "job_timeout", 504 },
        .{ "frame_refused", 403 },
        .{ "needs_car", 409 },
        .{ "variant_changed", 409 },
        .{ "telegram_check_unavailable", 503 },
    };
    const codes = std.enums.values(Code);
    try testing.expectEqual(want.len, codes.len);
    for (want, codes) |w, code| {
        errdefer std.debug.print("code: {t}\n", .{code});
        try testing.expectEqualStrings(w[0], text(code));
        try testing.expectEqualStrings(@tagName(code), text(code));
        try testing.expectEqual(w[1], status(code));
    }
}

test "a failure is written as code, message, details, in that order" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const bad = try errorValue(a, try badRequest(a, "ecu", "ecu is required."));
    try testing.expectEqualStrings(
        \\{"code":"bad_request","message":"ecu is required.","details":{"parameter":"ecu"}}
    , try std.json.Stringify.valueAlloc(a, bad, .{}));
    const plain = try errorValue(a, .{ .code = .not_run, .message = "m", .details = .null });
    try testing.expectEqualStrings(
        \\{"code":"not_run","message":"m","details":null}
    , try std.json.Stringify.valueAlloc(a, plain, .{}));
}
