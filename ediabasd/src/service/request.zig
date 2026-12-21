//! Job and jobs request bodies, parsed as reference/engine/Core/RequestParsing.cs parses
//! them (ParseJob, ParseJobs and the helpers they call), and a job's argument text turned into
//! the bytes reference/engine/ediabasd-net/NativeEdiabasApi.cs gives the job (Win1252.Encoding.GetBytes).
//!
//! A body is judged as the bytes that arrived, in the reference's order: its length, a
//! byte-order mark, strict UTF-8, then one JSON value as System.Text.Json reads it (RFC 8259:
//! no comments, no trailing commas, nothing after the value, nested at most 8 deep), then its
//! keys (each known, case-exact, at most once, after its escapes are decoded) and types. Every
//! refusal is `bad_request` with the reference's message and parameter;
//! policy/cases/golden/request-cases.json holds the reference's answer for each case and is what the
//! tests below hold this file to.
//!
//! The JSON is read here, not by std.json.Scanner: the Scanner refuses a lone surrogate escape
//! (`\ud800`) as a syntax error wherever it stands, where the reference reads the text and
//! refuses only a string it then asks for ("ecu is not a valid string.") or a property name
//! (it throws, see `thrown`). The reader below checks the grammar; a string's escapes are
//! decoded only when the string is asked for.
//!
//! Memory: everything is allocated in the caller's arena, and a body is at most 64 KiB. No
//! tree is built: the grammar check allocates nothing (its recursion is at most 8 deep), and
//! what is kept is what the reference reads: the decoded names of the members it looks at (it
//! stops at the first unknown or repeated one), the decoded values of ecu, job, args and
//! results, at most 20 items, and a message. Together that is less than the body's length
//! plus a few hundred bytes a member read.

const std = @import("std");
const describe = @import("../describe.zig");
const win1252 = @import("../win1252.zig");
const Allocator = std.mem.Allocator;

/// RequestParsing.MaxBodyBytes.
pub const max_body_bytes = 64 * 1024;
/// EdiabasService.MaxBatchItems.
pub const max_batch_items = 20;
/// JsonDocumentOptions.MaxDepth in RequestParsing.ParseDocument.
pub const max_depth = 8;
/// RequestParsing.Printable: the UTF-16 units of a property name an unknown-property message shows.
const printable_units = 64;

/// RequestParsing's JobRequest: the strings as the body gave them, decoded, in the arena.
pub const JobRequest = struct { ecu: []const u8, job: []const u8, args: ?[]const u8 = null, results: ?[]const u8 = null };
pub const JobBody = struct { request: JobRequest, timeout_seconds: ?i32 };
/// A `jobs` body. `start_within_seconds` is the Zig engine's own (RequestParsing has no
/// counterpart): after the request has run this long, no further item is started.
pub const JobsBody = struct { items: []const JobRequest, timeout_seconds: ?i32, start_within_seconds: ?i32 = null };

/// RequestParsing's Outcome: the parsed body, or the failure the front answers with.
pub fn Parsed(comptime T: type) type {
    return union(enum) { ok: T, bad: describe.Failure };
}

const job_keys = [_][]const u8{ "ecu", "job", "args", "results", "timeoutSeconds" };
/// RequestParsing's keys for ParseJobs, and `startWithinSeconds`, which only the Zig engine has.
const jobs_keys = [_][]const u8{ "items", "timeoutSeconds", "startWithinSeconds" };
const item_keys = [_][]const u8{ "ecu", "job", "args", "results" };

const not_json = "The body is not valid JSON.";

/// What the reference's front answers when RequestParsing throws instead of answering
/// (Front.Handle's catch). It throws on a property name holding a lone surrogate escape: the
/// name is read (JsonProperty.Name) before it is compared with the keys. The front also says
/// the exception on stderr; that is the front's to do.
pub const thrown: describe.Failure = .{ .code = "internal_error", .message = "ediabasd failed while handling the request; see its stderr.", .details = .null };

/// RequestParsing.ParseJob, over the body's bytes as they arrived. The strings of the result
/// are the arena's, not slices of `body`.
pub fn parseJob(arena: Allocator, body: []const u8) Allocator.Error!Parsed(JobBody) {
    var p: Parser = .{ .arena = arena };
    const parsed = p.job(body) catch |e| switch (e) {
        error.Bad => return .{ .bad = p.failure },
        error.OutOfMemory => return error.OutOfMemory,
    };
    return .{ .ok = parsed };
}

/// RequestParsing.ParseJobs, over the body's bytes as they arrived.
pub fn parseJobs(arena: Allocator, body: []const u8) Allocator.Error!Parsed(JobsBody) {
    var p: Parser = .{ .arena = arena };
    const parsed = p.jobs(body) catch |e| switch (e) {
        error.Bad => return .{ .bad = p.failure },
        error.OutOfMemory => return error.OutOfMemory,
    };
    return .{ .ok = parsed };
}

/// Win1252.Encoding.GetBytes(args), as NativeEdiabasApi passes a job's arguments: one byte a
/// UTF-16 unit, the Windows-1252 byte of the character or '?' where Windows-1252 has none (a
/// character outside the BMP is two units, so two '?'). `args` is UTF-8 from a parsed request;
/// should bytes that are not UTF-8 reach here, each byte of an ill-formed sequence is one '?'.
pub fn argBytes(arena: Allocator, args: []const u8) Allocator.Error![]u8 {
    var len: usize = 0;
    var i: usize = 0;
    while (i < args.len) {
        const u = unitsAt(args, i);
        len += u.count;
        i += u.len;
    }
    const out = try arena.alloc(u8, len);
    var o: usize = 0;
    i = 0;
    while (i < args.len) {
        const u = unitsAt(args, i);
        @memcpy(out[o..][0..u.count], u.bytes[0..u.count]);
        o += u.count;
        i += u.len;
    }
    return out;
}

/// The character at `i`: how many bytes of `utf8` it takes and the Windows-1252 bytes of its
/// UTF-16 units.
fn unitsAt(utf8: []const u8, i: usize) Units {
    const bad: Units = .{ .len = 1, .bytes = .{ '?', 0 }, .count = 1 };
    const n = std.unicode.utf8ByteSequenceLength(utf8[i]) catch return bad;
    if (n > utf8.len - i) return bad;
    const cp = std.unicode.utf8Decode(utf8[i..][0..n]) catch return bad;
    if (cp >= 0x10000) return .{ .len = n, .bytes = .{ '?', '?' }, .count = 2 };
    return .{ .len = n, .bytes = .{ win1252.encode(cp) orelse '?', 0 }, .count = 1 };
}

const Units = struct { len: usize, bytes: [2]u8, count: usize };

/// RequestParsing's checks, with its BadRequest exception as error.Bad and the failure kept.
const Parser = struct {
    arena: Allocator,
    failure: describe.Failure = thrown,

    const Error = error{ Bad, OutOfMemory };

    /// RequestParsing.ParseJob after ParseDocument.
    fn job(p: *Parser, body: []const u8) Error!JobBody {
        const root = try p.document(body);
        const values = try p.object(root, null, &job_keys);
        const request = try p.readJob(values[0..4].*, "");
        return .{ .request = request, .timeout_seconds = try p.timeout(values[4]) };
    }

    /// RequestParsing.ParseJobs after ParseDocument.
    fn jobs(p: *Parser, body: []const u8) Error!JobsBody {
        const root = try p.document(body);
        const values = try p.object(root, null, &jobs_keys);
        const items_raw = values[0] orelse return p.bad("items", "items must be an array.");
        if (items_raw.kind != .array) return p.bad("items", "items must be an array.");

        var count: usize = 0;
        var counter = Elements.init(items_raw.text);
        while (try p.nextElement(&counter)) |_| count += 1;
        if (count < 1 or count > max_batch_items) {
            return p.bad("items", std.fmt.comptimePrint("items must hold 1 to {d} jobs.", .{max_batch_items}));
        }

        const items = try p.arena.alloc(JobRequest, count);
        var elements = Elements.init(items_raw.text);
        for (items, 0..) |*item, i| {
            const el = try p.nextElement(&elements) orelse return p.bad("body", not_json);
            const where = try std.fmt.allocPrint(p.arena, "items[{d}]", .{i});
            const item_values = try p.object(el, where, &item_keys);
            item.* = try p.readJob(item_values, try std.fmt.allocPrint(p.arena, "{s}.", .{where}));
        }
        return .{ .items = items, .timeout_seconds = try p.timeout(values[1]), .start_within_seconds = try p.startWithin(values[2]) };
    }

    /// RequestParsing.ParseDocument: the checks on the bytes, then the JSON grammar.
    fn document(p: *Parser, body: []const u8) Error!Raw {
        if (body.len > max_body_bytes) return p.bad("body", std.fmt.comptimePrint("The body is larger than {d} KB.", .{max_body_bytes / 1024}));
        if (body.len == 0) return p.bad("body", "The body is empty; a JSON object is required.");
        if (std.mem.startsWith(u8, body, "\xEF\xBB\xBF")) return p.bad("body", "The body must not start with a byte-order mark.");
        if (!std.unicode.utf8ValidateSlice(body)) return p.bad("body", "The body is not valid UTF-8.");
        var lex: Lexer = .{ .text = body };
        const root = lex.value(0) catch return p.bad("body", not_json);
        lex.skipSpace();
        if (lex.i != body.len) return p.bad("body", not_json);
        return root;
    }

    /// RequestParsing.Object: `raw` is an object whose every member's name is one of `keys`,
    /// each at most once. The value of each key, in the order of `keys`; null where absent.
    /// `where` is null for the body itself (the reference's "body"), else the item's path.
    fn object(p: *Parser, raw: Raw, where: ?[]const u8, comptime keys: []const []const u8) Error![keys.len]?Raw {
        if (raw.kind != .object) {
            const w = where orelse "body";
            return p.bad(w, try std.fmt.allocPrint(p.arena, "{s} must be a JSON object.", .{w}));
        }
        var values: [keys.len]?Raw = @splat(null);
        var members = Members.init(raw.text);
        while (try p.nextMember(&members)) |m| {
            const key = try decode(p.arena, m.key) orelse return p.throw();
            const index = for (keys, 0..) |k, i| {
                if (std.mem.eql(u8, k, key)) break i;
            } else null;
            const name = if (where) |w| try std.fmt.allocPrint(p.arena, "{s}.{s}", .{ w, key }) else key;
            const i = index orelse {
                const shown = try printable(p.arena, name);
                return p.bad(shown, try std.fmt.allocPrint(p.arena, "Unknown property '{s}'.", .{shown}));
            };
            if (values[i] != null) return p.bad(name, try std.fmt.allocPrint(p.arena, "Property '{s}' appears more than once.", .{name}));
            values[i] = m.value;
        }
        return values;
    }

    /// RequestParsing.ReadJob, from the values of ecu, job, args and results in that order.
    fn readJob(p: *Parser, values: [4]?Raw, prefix: []const u8) Error!JobRequest {
        const ecu = try p.requiredString(values[0], prefix, "ecu");
        const job_name = try p.requiredString(values[1], prefix, "job");
        const args = try p.optionalString(values[2], prefix, "args");
        const results = try p.optionalString(values[3], prefix, "results");
        return .{ .ecu = ecu, .job = job_name, .args = args, .results = results };
    }

    /// RequestParsing.RequiredString.
    fn requiredString(p: *Parser, raw: ?Raw, prefix: []const u8, key: []const u8) Error![]const u8 {
        return (try p.optionalString(raw, prefix, key)) orelse
            return p.bad(try std.fmt.allocPrint(p.arena, "{s}{s}", .{ prefix, key }), try std.fmt.allocPrint(p.arena, "{s}{s} is required and must be a string.", .{ prefix, key }));
    }

    /// RequestParsing.OptionalString: absent and null are null; a string with a lone surrogate
    /// escape is not a valid string (JsonElement.GetString throws).
    fn optionalString(p: *Parser, raw: ?Raw, prefix: []const u8, key: []const u8) Error!?[]const u8 {
        const r = raw orelse return null;
        if (r.kind == .null) return null;
        if (r.kind != .string) {
            return p.bad(try std.fmt.allocPrint(p.arena, "{s}{s}", .{ prefix, key }), try std.fmt.allocPrint(p.arena, "{s}{s} must be a string.", .{ prefix, key }));
        }
        return (try decode(p.arena, r.text)) orelse
            return p.bad(try std.fmt.allocPrint(p.arena, "{s}{s}", .{ prefix, key }), try std.fmt.allocPrint(p.arena, "{s}{s} is not a valid string.", .{ prefix, key }));
    }

    /// RequestParsing.Timeout: absent and null are null; else a number JsonElement.TryGetInt32
    /// reads (digits and a leading '-' only, within i32: no fraction, no exponent), at least 1.
    fn timeout(p: *Parser, raw: ?Raw) Error!?i32 {
        return p.wholeSeconds(raw, "timeoutSeconds");
    }

    /// `startWithinSeconds` of a `jobs` body, read as `timeout` reads timeoutSeconds. The Zig
    /// engine's own parameter: RequestParsing has no counterpart, and refuses it as unknown.
    fn startWithin(p: *Parser, raw: ?Raw) Error!?i32 {
        return p.wholeSeconds(raw, "startWithinSeconds");
    }

    /// RequestParsing.Timeout's reading, for the parameter `key`: absent and null are null; else
    /// a number JsonElement.TryGetInt32 reads, at least 1, or `bad_request` naming `key`.
    fn wholeSeconds(p: *Parser, raw: ?Raw, comptime key: []const u8) Error!?i32 {
        const r = raw orelse return null;
        if (r.kind == .null) return null;
        const message = key ++ " must be a whole number of seconds, at least 1.";
        if (r.kind != .number) return p.bad(key, message);
        for (r.text) |c| {
            if (c != '-' and !std.ascii.isDigit(c)) return p.bad(key, message);
        }
        const seconds = std.fmt.parseInt(i32, r.text, 10) catch return p.bad(key, message);
        if (seconds < 1) return p.bad(key, message);
        return seconds;
    }

    fn nextMember(p: *Parser, members: *Members) Error!?Member {
        // The body passed the grammar check, so this does not fail; were it to, the body is
        // refused as the check would have refused it.
        return members.next() catch return p.bad("body", not_json);
    }

    fn nextElement(p: *Parser, elements: *Elements) Error!?Raw {
        return elements.next() catch return p.bad("body", not_json);
    }

    /// RequestParsing.Bad(parameter, message), thrown.
    fn bad(p: *Parser, parameter: []const u8, message: []const u8) Error {
        var details: std.json.ObjectMap = .empty;
        details.put(p.arena, "parameter", .{ .string = parameter }) catch return error.OutOfMemory;
        p.failure = .{ .code = "bad_request", .message = message, .details = .{ .object = details } };
        return error.Bad;
    }

    /// The reference's parser throws something other than BadRequest.
    fn throw(p: *Parser) Error {
        p.failure = thrown;
        return error.Bad;
    }
};

/// RequestParsing.Printable: the first 64 UTF-16 units of `name`, each printable ASCII
/// character as itself and every other unit as '?' (so a character outside the BMP is "??",
/// and one cut in half at the 64th unit is "?").
fn printable(arena: Allocator, name: []const u8) Allocator.Error![]u8 {
    var buf: [printable_units]u8 = undefined;
    var n: usize = 0;
    var i: usize = 0;
    while (i < name.len and n < buf.len) {
        const u = unitsAt(name, i);
        // unitsAt gives Windows-1252 bytes; here only printable ASCII stands for itself.
        const c = name[i];
        buf[n] = if (u.len == 1 and c >= ' ' and c <= '~') c else '?';
        n += 1;
        if (u.count == 2 and n < buf.len) {
            buf[n] = '?';
            n += 1;
        }
        i += u.len;
    }
    return arena.dupe(u8, buf[0..n]);
}

/// The text of a string token (between its quotes, escapes as written) decoded to UTF-8, in
/// the arena; null when an escape is a lone surrogate (a high one not followed by a low one, or
/// a low one alone), which .NET cannot turn into a string. The text passed the grammar check.
fn decode(arena: Allocator, text: []const u8) Allocator.Error!?[]u8 {
    // Every escape is at least as long as what it decodes to.
    const out = try arena.alloc(u8, text.len);
    var o: usize = 0;
    var i: usize = 0;
    while (i < text.len) {
        const c = text[i];
        if (c != '\\') {
            out[o] = c;
            o += 1;
            i += 1;
            continue;
        }
        if (i + 1 >= text.len) return null;
        const e = text[i + 1];
        const simple: ?u8 = switch (e) {
            '"' => '"',
            '\\' => '\\',
            '/' => '/',
            'b' => 0x08,
            'f' => 0x0C,
            'n' => '\n',
            'r' => '\r',
            't' => '\t',
            else => null,
        };
        if (simple) |s| {
            out[o] = s;
            o += 1;
            i += 2;
            continue;
        }
        const hi = hex4(text, i) orelse return null;
        var cp: u21 = hi;
        i += 6;
        if (hi >= 0xDC00 and hi <= 0xDFFF) return null;
        if (hi >= 0xD800 and hi <= 0xDBFF) {
            const lo = hex4(text, i) orelse return null;
            if (lo < 0xDC00 or lo > 0xDFFF) return null;
            cp = 0x10000 + ((@as(u21, hi) - 0xD800) << 10) + (lo - 0xDC00);
            i += 6;
        }
        o += std.unicode.utf8Encode(cp, out[o..]) catch return null;
    }
    return out[0..o];
}

/// The value of the escape `\uXXXX` at `i`, or null when there is none there.
fn hex4(text: []const u8, i: usize) ?u16 {
    if (text.len < 6 or i > text.len - 6 or text[i] != '\\' or text[i + 1] != 'u') return null;
    var v: u16 = 0;
    for (text[i + 2 .. i + 6]) |c| {
        v = v * 16 + (std.fmt.charToDigit(c, 16) catch return null);
    }
    return v;
}

const Kind = enum { object, array, string, number, true, false, null };

/// One JSON value of the body: its kind and its text (a container's with its brackets, a
/// string's between its quotes).
const Raw = struct { kind: Kind, text: []const u8 };

const Member = struct { key: []const u8, value: Raw };

/// The JSON grammar as System.Text.Json's reader holds it (RFC 8259; white space is space,
/// tab, line feed and carriage return), with JsonDocument's nesting limit. Strings are checked
/// for their escapes' form and for control characters, not decoded. Recursion is bounded by
/// `max_depth`.
const Lexer = struct {
    text: []const u8,
    i: usize = 0,

    const Error = error{Syntax};

    fn skipSpace(l: *Lexer) void {
        while (l.i < l.text.len) : (l.i += 1) {
            switch (l.text[l.i]) {
                ' ', '\t', '\n', '\r' => {},
                else => return,
            }
        }
    }

    fn peek(l: *const Lexer) ?u8 {
        return if (l.i < l.text.len) l.text[l.i] else null;
    }

    /// The value at `i` (after white space), inside `depth` containers; `i` ends just past it.
    fn value(l: *Lexer, depth: usize) Error!Raw {
        l.skipSpace();
        const start = l.i;
        const c = l.peek() orelse return error.Syntax;
        const kind: Kind = switch (c) {
            '{', '[' => blk: {
                if (depth >= max_depth) return error.Syntax;
                l.i += 1;
                if (c == '{') {
                    try l.objectRest(depth + 1);
                    break :blk .object;
                }
                try l.arrayRest(depth + 1);
                break :blk .array;
            },
            '"' => return .{ .kind = .string, .text = try l.string() },
            '-', '0'...'9' => blk: {
                try l.number();
                break :blk .number;
            },
            't' => try l.literal("true", .true),
            'f' => try l.literal("false", .false),
            'n' => try l.literal("null", .null),
            else => return error.Syntax,
        };
        return .{ .kind = kind, .text = l.text[start..l.i] };
    }

    /// After `{`: members, then `}`.
    fn objectRest(l: *Lexer, depth: usize) Error!void {
        l.skipSpace();
        if (l.peek() == '}') {
            l.i += 1;
            return;
        }
        while (true) {
            _ = try l.member(depth);
            l.skipSpace();
            const c = l.peek() orelse return error.Syntax;
            l.i += 1;
            switch (c) {
                ',' => continue,
                '}' => return,
                else => return error.Syntax,
            }
        }
    }

    /// A name, a colon and a value.
    fn member(l: *Lexer, depth: usize) Error!Member {
        l.skipSpace();
        if (l.peek() != '"') return error.Syntax;
        const key = try l.string();
        l.skipSpace();
        if (l.peek() != ':') return error.Syntax;
        l.i += 1;
        return .{ .key = key, .value = try l.value(depth) };
    }

    /// After `[`: values, then `]`.
    fn arrayRest(l: *Lexer, depth: usize) Error!void {
        l.skipSpace();
        if (l.peek() == ']') {
            l.i += 1;
            return;
        }
        while (true) {
            _ = try l.value(depth);
            l.skipSpace();
            const c = l.peek() orelse return error.Syntax;
            l.i += 1;
            switch (c) {
                ',' => continue,
                ']' => return,
                else => return error.Syntax,
            }
        }
    }

    /// A string at `i` (its opening quote); its text between the quotes.
    fn string(l: *Lexer) Error![]const u8 {
        l.i += 1;
        const start = l.i;
        while (l.i < l.text.len) {
            const c = l.text[l.i];
            switch (c) {
                '"' => {
                    const text = l.text[start..l.i];
                    l.i += 1;
                    return text;
                },
                '\\' => {
                    const e = if (l.i + 1 < l.text.len) l.text[l.i + 1] else return error.Syntax;
                    switch (e) {
                        '"', '\\', '/', 'b', 'f', 'n', 'r', 't' => l.i += 2,
                        'u' => {
                            if (hex4(l.text, l.i) == null) return error.Syntax;
                            l.i += 6;
                        },
                        else => return error.Syntax,
                    }
                },
                0...0x1F => return error.Syntax,
                else => l.i += 1,
            }
        }
        return error.Syntax;
    }

    /// `-? (0 | [1-9][0-9]*) (. [0-9]+)? ([eE] [+-]? [0-9]+)?`
    fn number(l: *Lexer) Error!void {
        if (l.peek() == '-') l.i += 1;
        const first = l.peek() orelse return error.Syntax;
        if (first == '0') {
            l.i += 1;
        } else if (first >= '1' and first <= '9') {
            _ = l.digits();
        } else return error.Syntax;
        if (l.peek() == '.') {
            l.i += 1;
            if (!l.digits()) return error.Syntax;
        }
        if (l.peek() == 'e' or l.peek() == 'E') {
            l.i += 1;
            if (l.peek() == '+' or l.peek() == '-') l.i += 1;
            if (!l.digits()) return error.Syntax;
        }
    }

    /// Whether there was at least one digit.
    fn digits(l: *Lexer) bool {
        const start = l.i;
        while (l.peek()) |c| {
            if (!std.ascii.isDigit(c)) break;
            l.i += 1;
        }
        return l.i > start;
    }

    fn literal(l: *Lexer, comptime word: []const u8, kind: Kind) Error!Kind {
        if (!std.mem.startsWith(u8, l.text[l.i..], word)) return error.Syntax;
        l.i += word.len;
        return kind;
    }
};

/// The members of an object whose text passed the grammar check, in order.
const Members = struct {
    lex: Lexer,

    fn init(text: []const u8) Members {
        return .{ .lex = .{ .text = text, .i = 1 } };
    }

    fn next(m: *Members) Lexer.Error!?Member {
        m.lex.skipSpace();
        const c = m.lex.peek() orelse return error.Syntax;
        if (c == '}') return null;
        if (c == ',') m.lex.i += 1;
        return try m.lex.member(0);
    }
};

/// The values of an array whose text passed the grammar check, in order.
const Elements = struct {
    lex: Lexer,

    fn init(text: []const u8) Elements {
        return .{ .lex = .{ .text = text, .i = 1 } };
    }

    fn next(e: *Elements) Lexer.Error!?Raw {
        e.lex.skipSpace();
        const c = e.lex.peek() orelse return error.Syntax;
        if (c == ']') return null;
        if (c == ',') e.lex.i += 1;
        return try e.lex.value(0);
    }
};

const testing = std.testing;
const Value = std.json.Value;

/// The front's answer when the reference's parser throws (Front.Handle's catch).
const thrown_message = "ediabasd failed while handling the request; see its stderr.";

fn field(v: Value, key: []const u8) !Value {
    if (v != .object) return error.NotAnObject;
    return v.object.get(key) orelse error.MissingKey;
}

fn string(v: Value) ![]const u8 {
    if (v != .string) return error.NotAString;
    return v.string;
}

fn array(v: Value) ![]const Value {
    if (v != .array) return error.NotAnArray;
    return v.array.items;
}

const CaseFile = struct { cases: []const Value, arg_bytes: []const Value };

/// policy/cases/golden/request-cases.json, read as JSON values: every string is checked to be one.
fn readCases(a: Allocator) !CaseFile {
    const root = try std.json.parseFromSliceLeaky(Value, a, @embedFile("request_cases"), .{ .duplicate_field_behavior = .@"error" });
    return .{ .cases = try array(try field(root, "cases")), .arg_bytes = try array(try field(root, "argBytes")) };
}

/// A case's body: given.body as its UTF-8 bytes, or given.bodyHex decoded.
fn caseBody(a: Allocator, case: Value) ![]const u8 {
    const given = try field(case, "given");
    if (given != .object or given.object.count() != 1) return error.BadGiven;
    if (given.object.get("body")) |b| return string(b);
    const hex = try string(try field(given, "bodyHex"));
    const out = try a.alloc(u8, hex.len / 2);
    return std.fmt.hexToBytes(out, hex);
}

fn findCase(cases: []const Value, name: []const u8) !Value {
    for (cases) |c| {
        if (std.mem.eql(u8, try string(try field(c, "name")), name)) return c;
    }
    return error.NoSuchCase;
}

fn expectOptional(want: Value, got: ?[]const u8) !void {
    if (want == .null) return testing.expectEqual(@as(?[]const u8, null), got);
    try testing.expect(got != null);
    try testing.expectEqualStrings(try string(want), got.?);
}

fn expectRequest(want: Value, got: JobRequest) !void {
    try testing.expectEqualStrings(try string(try field(want, "ecu")), got.ecu);
    try testing.expectEqualStrings(try string(try field(want, "job")), got.job);
    try expectOptional(try field(want, "args"), got.args);
    try expectOptional(try field(want, "results"), got.results);
}

fn expectTimeout(want: Value, got: ?i32) !void {
    if (want == .null) return testing.expectEqual(@as(?i32, null), got);
    if (want != .integer) return error.NotAnInteger;
    try testing.expectEqual(@as(?i32, std.math.cast(i32, want.integer) orelse return error.OutOfRange), got);
}

/// `got` is the failure expect.error or expect.throws describes.
fn expectFailure(expect: Value, got: describe.Failure) !void {
    if (expect.object.get("throws")) |t| {
        try testing.expectEqualStrings("InvalidOperationException", try string(t));
        try testing.expectEqualStrings("internal_error", got.code);
        try testing.expectEqualStrings(thrown_message, got.message);
        return testing.expect(got.details == .null);
    }
    const e = try field(expect, "error");
    try testing.expectEqual(@as(i64, 400), (try field(e, "status")).integer);
    try testing.expectEqualStrings(try string(try field(e, "code")), got.code);
    try testing.expectEqualStrings(try string(try field(e, "message")), got.message);
    const want_details = try field(e, "details");
    try testing.expectEqual(@as(usize, 1), want_details.object.count());
    try testing.expect(got.details == .object);
    try testing.expectEqual(@as(usize, 1), got.details.object.count());
    try testing.expectEqualStrings(try string(try field(want_details, "parameter")), try string(try field(got.details, "parameter")));
}

fn expectCase(a: Allocator, case: Value) !void {
    const name = try string(try field(case, "name"));
    errdefer std.debug.print("request case \"{s}\"\n", .{name});
    const method = try string(try field(case, "method"));
    const body = try caseBody(a, case);
    const expect = try field(case, "expect");
    if (expect != .object or expect.object.count() != 1) return error.BadExpect;
    if (std.mem.eql(u8, method, "job")) {
        switch (try parseJob(a, body)) {
            .ok => |ok| {
                const want = expect.object.get("ok") orelse return error.ParsedButShouldNot;
                try expectRequest(want, ok.request);
                try expectTimeout(try field(want, "timeoutSeconds"), ok.timeout_seconds);
            },
            .bad => |f| {
                if (expect.object.get("ok") != null) return error.RefusedButShouldNot;
                try expectFailure(expect, f);
            },
        }
    } else if (std.mem.eql(u8, method, "jobs")) {
        switch (try parseJobs(a, body)) {
            .ok => |ok| {
                const want = expect.object.get("ok") orelse return error.ParsedButShouldNot;
                const items = try array(try field(want, "items"));
                try testing.expectEqual(items.len, ok.items.len);
                for (items, ok.items) |w, g| try expectRequest(w, g);
                try expectTimeout(try field(want, "timeoutSeconds"), ok.timeout_seconds);
            },
            .bad => |f| {
                if (expect.object.get("ok") != null) return error.RefusedButShouldNot;
                try expectFailure(expect, f);
            },
        }
    } else return error.UnknownMethod;
}

fn expectBad(parameter: []const u8, message: []const u8, r: anytype) !void {
    switch (r) {
        .ok => return error.ParsedButShouldNot,
        .bad => |f| {
            try testing.expectEqualStrings("bad_request", f.code);
            try testing.expectEqualStrings(message, f.message);
            try testing.expectEqualStrings(parameter, try string(try field(f.details, "parameter")));
        },
    }
}

test "request-cases.json reads: 157 cases and the argBytes list" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const file = try readCases(a);
    try testing.expectEqual(@as(usize, 157), file.cases.len);
    var jobs: usize = 0;
    var names: std.StringHashMapUnmanaged(void) = .empty;
    for (file.cases) |c| {
        const name = try string(try field(c, "name"));
        try testing.expect(!(try names.getOrPut(a, name)).found_existing);
        if (std.mem.eql(u8, try string(try field(c, "method")), "jobs")) jobs += 1;
        _ = try caseBody(a, c);
    }
    try testing.expectEqual(@as(usize, 25), jobs);
    try testing.expectEqual(@as(usize, 12), file.arg_bytes.len);
    // The plan's givens, by hand: each is in the list.
    const givens = [_][]const u8{ "", "1;2", "1;A\u{81}ÿ€", "äöüß", "Ā", "\u{80}", "a\x00b", "😀", "ÿ" ** 400 };
    for (givens) |g| {
        for (file.arg_bytes) |e| {
            if (std.mem.eql(u8, try string(try field(e, "args")), g)) break;
        } else return error.GivenMissing;
    }
}

test "parseJob and parseJobs: every case gives its ok, or its code, message and details.parameter" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const file = try readCases(arena.allocator());
    for (file.cases) |c| {
        // Each case on an arena of its own, so one case's allocations cannot hide another's.
        var case_arena = std.heap.ArenaAllocator.init(testing.allocator);
        defer case_arena.deinit();
        try expectCase(case_arena.allocator(), c);
    }
}

test "a body of exactly 65,536 bytes is parsed; 65,537 is 'The body is larger than 64 KB.'" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const exact = try caseBody(a, try findCase((try readCases(a)).cases, "job: 64 KiB exactly"));
    try testing.expectEqual(@as(usize, max_body_bytes), exact.len);
    try testing.expectEqual(@as(usize, 65536), max_body_bytes);

    // What a body at the limit allocates: its strings, once, and little else.
    var counting = std.testing.FailingAllocator.init(testing.allocator, .{});
    var bounded = std.heap.ArenaAllocator.init(counting.allocator());
    defer bounded.deinit();
    switch (try parseJob(bounded.allocator(), exact)) {
        .ok => |ok| try testing.expectEqual(exact.len - "{\"ecu\":\"A\",\"job\":\"B\",\"args\":\"\"}".len, ok.request.args.?.len),
        .bad => return error.RefusedButShouldNot,
    }
    try testing.expect(counting.allocated_bytes <= 4 * max_body_bytes);

    // parseJobs at the same limit: one item whose args fills the body to 65,536 bytes.
    const jobs_head = "{\"items\":[{\"ecu\":\"A\",\"job\":\"B\",\"args\":\"";
    const jobs_tail = "\"}]}";
    const padding = try a.alloc(u8, max_body_bytes - jobs_head.len - jobs_tail.len);
    @memset(padding, 'x');
    const exact_jobs = try std.mem.concat(a, u8, &.{ jobs_head, padding, jobs_tail });
    try testing.expectEqual(@as(usize, max_body_bytes), exact_jobs.len);
    switch (try parseJobs(a, exact_jobs)) {
        .ok => |ok| {
            try testing.expectEqual(@as(usize, 1), ok.items.len);
            try testing.expectEqual(padding.len, ok.items[0].args.?.len);
        },
        .bad => return error.RefusedButShouldNot,
    }
    try expectBad("body", "The body is larger than 64 KB.", try parseJobs(a, try std.mem.concat(a, u8, &.{ exact_jobs, " " })));

    const over = try std.mem.concat(a, u8, &.{ exact, " " });
    try expectBad("body", "The body is larger than 64 KB.", try parseJob(a, over));
    try expectBad("body", "The body is larger than 64 KB.", try parseJobs(a, over));

    // Refused bodies at the limit allocate a bounded amount too: an unknown key of 65,526
    // characters, an array of 32,000 numbers where args belongs, 21 items.
    const long_key = try std.mem.concat(a, u8, &.{ "{\"", "k" ** 65530, "\":1}" });
    try testing.expectEqual(@as(usize, max_body_bytes), long_key.len);
    var numbers: std.ArrayList(u8) = .empty;
    try numbers.appendSlice(a, "{\"ecu\":\"A\",\"job\":\"B\",\"args\":[0");
    while (numbers.items.len + 4 <= max_body_bytes) try numbers.appendSlice(a, ",0");
    try numbers.appendSlice(a, "]}");
    const item = "{\"ecu\":\"A\",\"job\":\"B\"},";
    const many = try std.mem.concat(a, u8, &.{ "{\"items\":[", item ** 20, "{\"ecu\":\"A\",\"job\":\"B\"}]}" });
    var refused_counting = std.testing.FailingAllocator.init(testing.allocator, .{});
    var refused = std.heap.ArenaAllocator.init(refused_counting.allocator());
    defer refused.deinit();
    const r = refused.allocator();
    try expectBad("kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk", "Unknown property 'kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk'.", try parseJob(r, long_key));
    try expectBad("args", "args must be a string.", try parseJob(r, numbers.items));
    try expectBad("items", "items must hold 1 to 20 jobs.", try parseJobs(r, many));
    try testing.expect(refused_counting.allocated_bytes <= 4 * max_body_bytes);
}

test "a body is judged as bytes: a byte-order mark, invalid UTF-8 and an empty body each get their own message" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const empty = "The body is empty; a JSON object is required.";
    const bom = "The body must not start with a byte-order mark.";
    const utf8 = "The body is not valid UTF-8.";
    const json = "The body is not valid JSON.";
    try expectBad("body", empty, try parseJob(a, ""));
    try expectBad("body", empty, try parseJobs(a, ""));
    try expectBad("body", bom, try parseJob(a, "\xEF\xBB\xBF{\"ecu\":\"A\",\"job\":\"B\"}"));
    try expectBad("body", bom, try parseJobs(a, "\xEF\xBB\xBF"));
    // The mark is looked for before the bytes are decoded.
    try expectBad("body", bom, try parseJob(a, "\xEF\xBB\xBF\xFF"));
    // Two bytes of it are not the mark.
    try expectBad("body", utf8, try parseJob(a, "\xEF\xBB"));
    try expectBad("body", utf8, try parseJob(a, "{\"ecu\":\"\xC3\"}"));
    try expectBad("body", utf8, try parseJobs(a, "{\"items\":\"\xED\xA0\x80\"}"));
    // The length is judged first, on the bytes.
    const big = try a.alloc(u8, max_body_bytes + 1);
    @memset(big, 0xFF);
    try expectBad("body", "The body is larger than 64 KB.", try parseJob(a, big));
    try expectBad("body", utf8, try parseJob(a, big[0..max_body_bytes]));
    // A body of white space is not empty: it is not JSON.
    try expectBad("body", json, try parseJob(a, " "));
}

test "jobs: startWithinSeconds is absent, null or a whole number of seconds, at least 1; on job it is unknown" {
    // The Zig engine's own parameter: the reference has none, so request-cases.json holds no
    // case of it and the reference would refuse it as an unknown property.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const item = "{\"items\":[{\"ecu\":\"A\",\"job\":\"B\"}]";
    const absent = try parseJobs(a, item ++ "}");
    try testing.expectEqual(@as(?i32, null), absent.ok.start_within_seconds);
    const null_ = try parseJobs(a, item ++ ",\"startWithinSeconds\":null}");
    try testing.expectEqual(@as(?i32, null), null_.ok.start_within_seconds);
    const seven = try parseJobs(a, item ++ ",\"timeoutSeconds\":3,\"startWithinSeconds\":7}");
    try testing.expectEqual(@as(?i32, 7), seven.ok.start_within_seconds);
    try testing.expectEqual(@as(?i32, 3), seven.ok.timeout_seconds);

    const message = "startWithinSeconds must be a whole number of seconds, at least 1.";
    for ([_][]const u8{ "0", "-1", "1.5", "\"3\"", "2147483648", "1e1", "true", "[]" }) |given| {
        errdefer std.debug.print("startWithinSeconds: {s}\n", .{given});
        const body = try std.mem.concat(a, u8, &.{ item, ",\"startWithinSeconds\":", given, "}" });
        try expectBad("startWithinSeconds", message, try parseJobs(a, body));
    }
    try expectBad("startWithinSeconds", "Unknown property 'startWithinSeconds'.", try parseJob(a, "{\"ecu\":\"A\",\"job\":\"B\",\"startWithinSeconds\":7}"));
}

test "argBytes: every argBytes case of request-cases.json" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    for ((try readCases(a)).arg_bytes) |e| {
        const args = try string(try field(e, "args"));
        errdefer std.debug.print("argBytes case \"{s}\"\n", .{args});
        const bytes = try argBytes(a, args);
        try testing.expectEqualStrings(try string(try field(e, "hex")), try std.fmt.allocPrint(a, "{X}", .{bytes}));
    }
    // Not from a request (the parser refuses a body that is not UTF-8): each byte of an
    // ill-formed sequence is one '?'.
    try testing.expectEqualStrings("a?(b??", try argBytes(a, "a\xC3(b\xED\xA0"));
}
