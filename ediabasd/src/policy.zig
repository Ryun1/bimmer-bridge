//! The job policy (policy/policy.json): which diagnostic jobs may run. Default-deny, read
//! and evaluated as reference/engine/Core/JobPolicy.cs does (docs/api.md "Job policy"),
//! with two differences that fail closed:
//!
//! - D4: every pattern (namePattern, allow.patterns) must be in the subset pattern.zig reads;
//!   any other pattern makes the whole policy unavailable.
//! - D5: every string the policy compares or matches with must be inside Windows-1252
//!   (win1252.zig); casing comes from that table, checked against .NET.
//!
//! A policy that does not load refuses everything with `rule_unavailable`.

const std = @import("std");
const pattern = @import("pattern.zig");
const win1252 = @import("win1252.zig");

pub const rule_unavailable = "policy_unavailable";

/// `ecu` and `job` are the upper-cased names once the shape rule has passed, else null.
pub const Verdict = struct { allowed: bool, rule: []const u8, screen: bool, ecu: ?[]const u8, job: ?[]const u8 };

const Lists = std.StringArrayHashMapUnmanaged([]const []const u8);

/// One allow.byteArgs entry: `job` on `ecu` (both upper-case, on that restricted ECU's list) may
/// take `args` of up to `max` code points, each a Windows-1252 byte from 0x01 to 0xFF.
pub const ByteArg = struct { ecu: []const u8, job: []const u8, max: usize };

/// The longest byte argument allow.byteArgs may give.
const byte_args_max = 1024;

pub const Policy = struct {
    load_error: ?[]const u8 = null,
    version: ?u32 = null,
    revision: ?[]const u8 = null,
    sha256: ?[64]u8 = null,
    screen_terms: []const []const u8 = &.{},
    screen_ignore: []const []const u8 = &.{},

    // The rules, set only when the policy loaded.
    name_pattern: ?pattern.Pattern = null,
    max_arg_length: usize = 0,
    global_exact: []const []const u8 = &.{},
    patterns: []const pattern.Pattern = &.{},
    restricted: Lists = .empty,
    deny_substrings: []const []const u8 = &.{},
    deny_tokens: []const []const u8 = &.{},
    deny_ecu_jobs: Lists = .empty,
    byte_args: []const ByteArg = &.{},

    /// Loaded: no load error, and the rules set (a default-constructed Policy has neither).
    pub fn loaded(self: *const Policy) bool {
        return self.load_error == null and self.name_pattern != null;
    }

    /// Evaluates one ECU/job (docs/api.md "Job policy"); `args` and `results` are null when
    /// absent. The upper-cased names and any rule text are allocated in `arena`.
    pub fn evaluate(self: *const Policy, arena: std.mem.Allocator, ecu: ?[]const u8, job: ?[]const u8, args: ?[]const u8, results: ?[]const u8) std.mem.Allocator.Error!Verdict {
        if (!self.loaded()) return refuse(rule_unavailable);

        // 1. Shape. The name pattern is ASCII, so the names that pass are ASCII.
        const name_pattern = if (self.name_pattern) |*np| np else return refuse(rule_unavailable);
        const ecu_name = ecu orelse return refuse("shape.ecu");
        if (!name_pattern.matches(ecu_name)) return refuse("shape.ecu");
        const job_name = job orelse return refuse("shape.job");
        if (!name_pattern.matches(job_name)) return refuse("shape.job");

        // 2. Upper-case, here already: allow.byteArgs is looked up by the exact upper-cased
        // (ECU, job) pair, and applies to `args` only.
        const e = try std.ascii.allocUpperString(arena, ecu_name);
        const j = try std.ascii.allocUpperString(arena, job_name);
        if (args) |s| {
            const ok = if (self.byteArgMax(e, j)) |max| win1252Bytes(s, max) else printableAscii(s, self.max_arg_length);
            if (!ok) return refuse("shape.args");
        }
        if (results) |s| if (!printableAscii(s, self.max_arg_length)) return refuse("shape.results");

        // 3. Deny: substrings, then whole _-separated tokens, then deny.ecuJobs.
        for (self.deny_substrings) |s| {
            if (std.mem.indexOf(u8, j, s) != null) {
                return .{ .allowed = false, .rule = try std.mem.concat(arena, u8, &.{ "deny.substring:", s }), .screen = false, .ecu = e, .job = j };
            }
        }
        for (self.deny_tokens) |t| {
            var it = std.mem.tokenizeScalar(u8, j, '_');
            while (it.next()) |token| {
                if (std.mem.eql(u8, token, t)) {
                    return .{ .allowed = false, .rule = try std.mem.concat(arena, u8, &.{ "deny.token:", t }), .screen = false, .ecu = e, .job = j };
                }
            }
        }
        if (self.deny_ecu_jobs.get(e)) |denied| {
            if (contains(denied, j)) return verdict(false, "deny.ecuJob", false, e, j);
        }

        // 4. Restricted ECU: its own list and nothing else.
        if (self.restricted.get(e)) |only| {
            return if (contains(only, j)) verdict(true, "allow.ecu", false, e, j) else verdict(false, "ecu_restricted", false, e, j);
        }

        // 5. Global exact names.
        if (contains(self.global_exact, j)) return verdict(true, "allow.global", false, e, j);

        // 6. Patterns: allowed, but the description must be screened.
        for (self.patterns) |*p| {
            if (p.matches(j)) return verdict(true, "allow.pattern", true, e, j);
        }

        // 7.
        return verdict(false, "default_deny", false, e, j);
    }

    /// The most code points allow.byteArgs gives `j` on `e` (both upper-case), else null.
    fn byteArgMax(self: *const Policy, e: []const u8, j: []const u8) ?usize {
        for (self.byte_args) |b| {
            if (std.mem.eql(u8, b.ecu, e) and std.mem.eql(u8, b.job, j)) return b.max;
        }
        return null;
    }

    /// The rule that refuses `job` on `ecu` by ECU alone (deny.ecuJobs, then a restricted
    /// ECU's own list), or null: the check a group's variant gets once it is known (README
    /// D70), after `evaluate` passed the requested name. No shape rule (a variant may hold
    /// '-'); both names are upper-cased with ASCII rules. The rule text is static.
    pub fn ecuRule(self: *const Policy, arena: std.mem.Allocator, ecu: []const u8, job: []const u8) std.mem.Allocator.Error!?[]const u8 {
        if (!self.loaded()) return rule_unavailable;
        const e = try std.ascii.allocUpperString(arena, ecu);
        const j = try std.ascii.allocUpperString(arena, job);
        if (self.deny_ecu_jobs.get(e)) |denied| {
            if (contains(denied, j)) return "deny.ecuJob";
        }
        if (self.restricted.get(e)) |only| {
            if (!contains(only, j)) return "ecu_restricted";
        }
        return null;
    }
};

fn refuse(rule: []const u8) Verdict {
    return .{ .allowed = false, .rule = rule, .screen = false, .ecu = null, .job = null };
}

fn verdict(allowed: bool, rule: []const u8, screen: bool, e: []const u8, j: []const u8) Verdict {
    return .{ .allowed = allowed, .rule = rule, .screen = screen, .ecu = e, .job = j };
}

fn contains(list: []const []const u8, s: []const u8) bool {
    for (list) |x| {
        if (std.mem.eql(u8, x, s)) return true;
    }
    return false;
}

/// At most `max_len` bytes, each 0x20-0x7E. (The reference counts UTF-16 units; any text
/// where that differs holds a non-ASCII character and is refused either way.)
fn printableAscii(s: []const u8, max_len: usize) bool {
    if (s.len > max_len) return false;
    for (s) |c| {
        if (c < 0x20 or c > 0x7E) return false;
    }
    return true;
}

/// Valid UTF-8 of at most `max_len` code points, each one Windows-1252 byte from 0x01 to 0xFF
/// (U+0080 is not one: byte 0x80 decodes to U+20AC). The reference counts UTF-16 units, the
/// same number for every code point this accepts.
fn win1252Bytes(s: []const u8, max_len: usize) bool {
    const view = std.unicode.Utf8View.init(s) catch return false;
    var it = view.iterator();
    var n: usize = 0;
    while (it.nextCodepoint()) |cp| {
        n += 1;
        if (n > max_len or cp == 0 or win1252.encode(cp) == null) return false;
    }
    return true;
}

/// parse() of the policy.json built in, with sha256 set when it loaded (lower-case hex of the
/// embedded bytes, as the Mac hashes its file).
pub fn embedded(arena: std.mem.Allocator) std.mem.Allocator.Error!Policy {
    const bytes = @embedFile("policy_json");
    var policy = try parse(arena, bytes);
    if (policy.loaded()) {
        var digest: [std.crypto.hash.sha2.Sha256.digest_length]u8 = undefined;
        std.crypto.hash.sha2.Sha256.hash(bytes, &digest, .{});
        policy.sha256 = std.fmt.bytesToHex(digest, .lower);
    }
    return policy;
}

// ---- parsing -------------------------------------------------------------------------------

/// The reference's JsonDocument MaxDepth.
const max_depth = 16;

/// A JSON number as written, or null when the value is not a number token (std.json would
/// also take the string "1" for an integer). Checked by `build`, so every fault gets the
/// reference's message.
const Number = struct {
    digits: ?[]const u8,

    pub fn jsonParse(arena: std.mem.Allocator, source: anytype, options: std.json.ParseOptions) !Number {
        if (try source.peekNextTokenType() != .number) {
            try source.skipValue();
            return .{ .digits = null };
        }
        return switch (try source.nextAllocMax(arena, .alloc_always, options.max_value_len.?)) {
            .allocated_number => |d| .{ .digits = d },
            else => error.UnexpectedToken,
        };
    }

    /// The value when it is written as a plain integer that fits an i32 (as TryGetInt32).
    fn int(self: Number) ?i32 {
        return std.fmt.parseInt(i32, self.digits orelse return null, 10) catch null;
    }
};

/// A JSON string, strictly: std.json would also fill a `[]const u8` from an array of byte
/// values (`[73,68]`), which the reference refuses and which need not be UTF-8.
fn string(arena: std.mem.Allocator, source: anytype, options: std.json.ParseOptions) ![]const u8 {
    if (try source.peekNextTokenType() != .string) return error.UnexpectedToken;
    return std.json.innerParse([]const u8, arena, source, options);
}

/// A string that must be a JSON string.
const Text = struct {
    text: []const u8,

    pub fn jsonParse(arena: std.mem.Allocator, source: anytype, options: std.json.ParseOptions) !Text {
        return .{ .text = try string(arena, source, options) };
    }
};

/// An array whose every entry must be a JSON string.
const TextList = struct {
    items: []const []const u8,

    pub fn jsonParse(arena: std.mem.Allocator, source: anytype, options: std.json.ParseOptions) !TextList {
        if (try source.next() != .array_begin) return error.UnexpectedToken;
        var items: std.ArrayList([]const u8) = .empty;
        while (try source.peekNextTokenType() != .array_end) {
            try items.append(arena, try string(arena, source, options));
        }
        _ = try source.next();
        return .{ .items = try items.toOwnedSlice(arena) };
    }
};

/// The optional revision: absent unless the key is there, and then it must be a string.
const Revision = struct {
    text: ?[]const u8 = null,

    pub fn jsonParse(arena: std.mem.Allocator, source: anytype, options: std.json.ParseOptions) !Revision {
        return .{ .text = try string(arena, source, options) };
    }
};

/// allow.byteArgs as written: `{ ECU: { JOB: length } }`.
const ByteArgsMap = std.json.ArrayHashMap(std.json.ArrayHashMap(Number));

/// The optional allow.byteArgs: absent unless the key is there, and then it must be an object
/// (null is refused, as the reference refuses it).
const ByteArgsRaw = struct {
    map: ?ByteArgsMap = null,

    pub fn jsonParse(arena: std.mem.Allocator, source: anytype, options: std.json.ParseOptions) !ByteArgsRaw {
        if (try source.peekNextTokenType() != .object_begin) return error.UnexpectedToken;
        return .{ .map = try std.json.innerParse(ByteArgsMap, arena, source, options) };
    }
};

/// Map keys come from std.json as string tokens only, so they need no wrapper.
const Raw = struct {
    version: Number,
    revision: Revision = .{},
    namePattern: Text,
    maxArgLength: Number,
    allow: struct {
        globalExact: TextList,
        patterns: TextList,
        restrictedEcus: std.json.ArrayHashMap(TextList),
        byteArgs: ByteArgsRaw = .{},
    },
    deny: struct {
        substrings: TextList,
        tokens: TextList,
        ecuJobs: std.json.ArrayHashMap(TextList),
    },
    descriptionScreen: struct {
        terms: TextList,
        ignore: TextList,
    },
};

/// Parses and validates policy JSON. Never fails for bad input: a file that is not a valid
/// policy gives a Policy with load_error. Everything is allocated in `arena`.
pub fn parse(arena: std.mem.Allocator, json: []const u8) std.mem.Allocator.Error!Policy {
    if (tooDeep(json)) {
        return unavailable(arena, "policy.json is not valid JSON: it is nested deeper than {d}", .{max_depth});
    }

    var scanner = std.json.Scanner.initCompleteInput(arena, json);
    var diagnostics: std.json.Diagnostics = .{};
    scanner.enableDiagnostics(&diagnostics);
    const raw = std.json.parseFromTokenSourceLeaky(Raw, arena, &scanner, .{
        .ignore_unknown_fields = false,
        .duplicate_field_behavior = .@"error",
        .allocate = .alloc_always,
    }) catch |err| {
        const line = diagnostics.getLine();
        const column = diagnostics.getColumn();
        return switch (err) {
            error.OutOfMemory => error.OutOfMemory,
            // Scanner.zig refuses a lone surrogate (\ud800) as a syntax error.
            error.SyntaxError, error.UnexpectedEndOfInput, error.ValueTooLong, error.BufferUnderrun => unavailable(arena, "policy.json is not valid JSON: {s} at line {d}, column {d}", .{ @errorName(err), line, column }),
            error.UnknownField => unavailable(arena, "policy.json: it has an unknown key at line {d}, column {d}; this agent does not understand it", .{ line, column }),
            error.DuplicateField => unavailable(arena, "policy.json: it has a duplicate key at line {d}, column {d}", .{ line, column }),
            error.MissingField => unavailable(arena, "policy.json: an object is missing a key it needs (it ends at line {d}, column {d})", .{ line, column }),
            else => unavailable(arena, "policy.json: a value has the wrong type or form ({s}) at line {d}, column {d}", .{ @errorName(err), line, column }),
        };
    };
    var check: Check = .{ .arena = arena };
    return build(&check, raw) catch |err| switch (err) {
        error.OutOfMemory => error.OutOfMemory,
        error.Invalid => .{ .load_error = check.message },
    };
}

const BuildError = error{ Invalid, OutOfMemory };

/// The arena, and the message of the `error.Invalid` that `build` or a helper returned.
const Check = struct {
    arena: std.mem.Allocator,
    message: []const u8 = "",

    fn fail(c: *Check, comptime fmt: []const u8, args: anytype) BuildError {
        c.message = try std.fmt.allocPrint(c.arena, "policy.json: " ++ fmt, args);
        return error.Invalid;
    }
};

fn unavailable(arena: std.mem.Allocator, comptime fmt: []const u8, args: anytype) std.mem.Allocator.Error!Policy {
    return .{ .load_error = try std.fmt.allocPrint(arena, fmt, args) };
}

/// Whether arrays and objects nest deeper than `max_depth`. Only brackets outside strings
/// count; text that is not JSON is refused by the parser either way.
fn tooDeep(json: []const u8) bool {
    var depth: usize = 0;
    var in_string = false;
    var escaped = false;
    for (json) |c| {
        if (in_string) {
            if (escaped) {
                escaped = false;
            } else if (c == '\\') {
                escaped = true;
            } else if (c == '"') {
                in_string = false;
            }
            continue;
        }
        switch (c) {
            '"' => in_string = true,
            '[', '{' => {
                depth += 1;
                if (depth > max_depth) return true;
            },
            ']', '}' => depth -|= 1,
            else => {},
        }
    }
    return false;
}

/// Builds the policy from the parsed file, as JobPolicy.Build checks it.
fn build(c: *Check, raw: Raw) BuildError!Policy {
    const version = raw.version.int() orelse 0;
    if (version < 1) return c.fail("version must be a positive integer", .{});

    const name_pattern = try compile(c, try str(c, raw.namePattern.text, "namePattern"), "namePattern");

    const max_arg_length = raw.maxArgLength.int() orelse -1;
    if (max_arg_length < 0) return c.fail("maxArgLength must be a non-negative integer", .{});

    if (raw.revision.text) |revision| {
        _ = try str(c, revision, "revision");
        // std.json's strings are valid UTF-8; checked again so utf16Length can rely on it.
        if (!std.unicode.utf8ValidateSlice(revision)) return c.fail("revision must be valid UTF-8", .{});
        const units = utf16Length(revision);
        if (units < 1 or units > 300) return c.fail("revision must be 1 to 300 characters", .{});
    }

    const global_exact = try upperArray(c, raw.allow.globalExact.items, "allow.globalExact");

    // Compiled by pattern.zig, which reads only a subset (D4). The reference refuses a
    // backslash or non-ASCII character first, with its own message.
    const patterns = try c.arena.alloc(pattern.Pattern, raw.allow.patterns.items.len);
    for (raw.allow.patterns.items, patterns) |s, *p| {
        _ = try str(c, s, "allow.patterns entry");
        for (s) |byte| {
            if (byte == '\\' or byte > 0x7F) return c.fail("allow.patterns entry '{s}' must not contain a backslash or a non-ASCII character", .{s});
        }
        p.* = try compile(c, s, "allow.patterns entry");
    }

    const restricted = try listsByEcu(c, raw.allow.restrictedEcus.map, "allow.restrictedEcus");
    const byte_args = try byteArgs(c, raw.allow.byteArgs.map, restricted);
    const deny_substrings = try upperArray(c, raw.deny.substrings.items, "deny.substrings");
    const deny_tokens = try upperArray(c, raw.deny.tokens.items, "deny.tokens");
    const deny_ecu_jobs = try listsByEcu(c, raw.deny.ecuJobs.map, "deny.ecuJobs");

    const terms = raw.descriptionScreen.terms.items;
    for (terms) |s| try repertoire(c, try str(c, s, "descriptionScreen.terms entry"), "descriptionScreen.terms entry");
    if (terms.len == 0) return c.fail("descriptionScreen.terms must not be empty", .{});

    // Lower-case and each listed once, so an entry reads as what it removes.
    const ignore = raw.descriptionScreen.ignore.items;
    for (ignore) |s| _ = try str(c, s, "descriptionScreen.ignore entry");
    for (ignore, 0..) |s, i| {
        try repertoire(c, s, "descriptionScreen.ignore entry");
        if (!isLowerCase(s)) return c.fail("descriptionScreen.ignore entry '{s}' must be lower-case", .{s});
        if (contains(ignore[0..i], s)) return c.fail("descriptionScreen.ignore lists '{s}' twice", .{s});
    }

    return .{
        .version = @intCast(version),
        .revision = raw.revision.text,
        .screen_terms = terms,
        .screen_ignore = ignore,
        .name_pattern = name_pattern,
        .max_arg_length = @intCast(max_arg_length),
        .global_exact = global_exact,
        .patterns = patterns,
        .restricted = restricted,
        .deny_substrings = deny_substrings,
        .deny_tokens = deny_tokens,
        .deny_ecu_jobs = deny_ecu_jobs,
        .byte_args = byte_args,
    };
}

/// allow.byteArgs: every ECU a key of allow.restrictedEcus with at least one job, every job on
/// that ECU's list, every name upper-case, every length a plain integer from 1 to 1024.
fn byteArgs(c: *Check, raw: ?ByteArgsMap, restricted: Lists) BuildError![]const ByteArg {
    const outer = raw orelse return &.{};
    var list: std.ArrayList(ByteArg) = .empty;
    var it = outer.map.iterator();
    while (it.next()) |kv| {
        const ecu = kv.key_ptr.*;
        try requireUpper(c, ecu, "allow.byteArgs key");
        const allowed = restricted.get(ecu) orelse return c.fail("allow.byteArgs names '{s}', which is not a key of allow.restrictedEcus", .{ecu});
        const jobs = kv.value_ptr.map;
        if (jobs.count() == 0) return c.fail("allow.byteArgs.{s} must name at least one job", .{ecu});
        const job_where = try std.fmt.allocPrint(c.arena, "allow.byteArgs.{s} key", .{ecu});
        var jt = jobs.iterator();
        while (jt.next()) |jv| {
            const job = jv.key_ptr.*;
            try requireUpper(c, job, job_where);
            if (!contains(allowed, job)) return c.fail("allow.byteArgs.{s} names '{s}', which is not in allow.restrictedEcus.{s}", .{ ecu, job, ecu });
            const max = jv.value_ptr.int() orelse 0;
            if (max < 1 or max > byte_args_max) return c.fail("allow.byteArgs.{s}.{s} must be an integer from 1 to {d}", .{ ecu, job, byte_args_max });
            try list.append(c.arena, .{ .ecu = ecu, .job = job, .max = @intCast(max) });
        }
    }
    return list.toOwnedSlice(c.arena);
}

fn compile(c: *Check, text: []const u8, where: []const u8) BuildError!pattern.Pattern {
    return pattern.compile(c.arena, text) catch |err| switch (err) {
        error.OutOfMemory => error.OutOfMemory,
        error.Unsupported => c.fail("{s} '{s}' is outside the pattern subset this engine reads", .{ where, text }),
    };
}

fn str(c: *Check, s: []const u8, where: []const u8) BuildError![]const u8 {
    if (s.len == 0) return c.fail("{s} must be a non-empty string", .{where});
    return s;
}

/// Names are compared with the upper-cased ECU and job exactly as written, so an entry that
/// is not upper-case could never match: refused rather than left dead.
fn upperArray(c: *Check, list: []const []const u8, where: []const u8) BuildError![]const []const u8 {
    const entry = try std.fmt.allocPrint(c.arena, "{s} entry", .{where});
    for (list) |s| _ = try str(c, s, entry);
    for (list) |s| try requireUpper(c, s, entry);
    return list;
}

/// allow.restrictedEcus and deny.ecuJobs: upper-case non-empty ECU keys (std.json refused a
/// duplicate), each with a list of upper-case job names.
fn listsByEcu(c: *Check, map: std.StringArrayHashMapUnmanaged(TextList), where: []const u8) BuildError!Lists {
    const key_where = try std.fmt.allocPrint(c.arena, "{s} key", .{where});
    var lists: Lists = .empty;
    var it = map.iterator();
    while (it.next()) |kv| {
        const ecu = kv.key_ptr.*;
        try requireUpper(c, ecu, key_where);
        if (ecu.len == 0) return c.fail("{s} has an empty or duplicate key '{s}'", .{ where, ecu });
        const jobs = try upperArray(c, kv.value_ptr.items, try std.fmt.allocPrint(c.arena, "{s}.{s}", .{ where, ecu }));
        try lists.put(c.arena, ecu, jobs);
    }
    return lists;
}

/// D5: the text is inside Windows-1252.
fn repertoire(c: *Check, s: []const u8, where: []const u8) BuildError!void {
    if (!win1252.inRepertoire(s)) return c.fail("{s} '{s}' has a character outside Windows-1252", .{ where, s });
}

/// Inside Windows-1252, unchanged by upper-casing and no lower-case letter (such as ß, which
/// has no single upper-case form).
fn requireUpper(c: *Check, s: []const u8, where: []const u8) BuildError!void {
    try repertoire(c, s, where);
    var it = std.unicode.Utf8View.initUnchecked(s).iterator();
    while (it.nextCodepoint()) |cp| {
        // Both are non-null after the repertoire check; null would count as not upper-case.
        if (win1252.upper(cp) != cp or win1252.isLower(cp) orelse true) return c.fail("{s} '{s}' must be upper-case", .{ where, s });
    }
}

/// Unchanged by lower-casing; `s` is inside Windows-1252.
fn isLowerCase(s: []const u8) bool {
    var it = std.unicode.Utf8View.initUnchecked(s).iterator();
    while (it.nextCodepoint()) |cp| {
        if (win1252.lower(cp) != cp) return false;
    }
    return true;
}

/// The length .NET gives the string: UTF-16 code units. `s` is valid UTF-8.
fn utf16Length(s: []const u8) usize {
    var n: usize = 0;
    var it = std.unicode.Utf8View.initUnchecked(s).iterator();
    while (it.nextCodepoint()) |cp| n += if (cp > 0xFFFF) 2 else 1;
    return n;
}

// ---- tests ---------------------------------------------------------------------------------

const testing = std.testing;

const minimal =
    \\{"version":1,"namePattern":"^[A-Z_]+$","maxArgLength":10,"allow":{"globalExact":["IDENT"],
    \\"patterns":["^STATUS_[A-Z]+$"],"restrictedEcus":{"TMODE":["INFO"]}},"deny":{"substrings":["LOESCH"],
    \\"tokens":["START"],"ecuJobs":{}},"descriptionScreen":{"terms":["start"],"ignore":["beschreibung"]}}
;

/// `minimal` with one fragment replaced (the fragment must occur in it).
fn variant(arena: std.mem.Allocator, from: []const u8, to: []const u8) ![]const u8 {
    try testing.expect(std.mem.indexOf(u8, minimal, from) != null);
    return std.mem.replaceOwned(u8, arena, minimal, from, to);
}

test "every case in policy/cases/policy-cases.json" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const Case = struct {
        ecu: ?[]const u8 = null,
        job: ?[]const u8 = null,
        args: ?[]const u8 = null,
        results: ?[]const u8 = null,
        allowed: bool,
        rule: []const u8,
        screen: bool,
        note: ?[]const u8 = null,
    };
    const file = try std.json.parseFromSliceLeaky(struct { comment: []const u8, cases: []const Case }, a, @embedFile("policy_cases"), .{});
    try testing.expectEqual(@as(usize, 386), file.cases.len);
    const p = try embedded(a);
    try testing.expect(p.loaded());
    var failed: usize = 0;
    for (file.cases) |c| {
        const v = try p.evaluate(a, c.ecu, c.job, c.args, c.results);
        if (v.allowed != c.allowed or v.screen != c.screen or !std.mem.eql(u8, v.rule, c.rule)) {
            failed += 1;
            std.debug.print("policy case {?s} {?s} ({?s}): want {} {s} screen {}, got {} {s} screen {}\n", .{
                c.ecu, c.job, c.note, c.allowed, c.rule, c.screen, v.allowed, v.rule, v.screen,
            });
        }
    }
    try testing.expectEqual(@as(usize, 0), failed);
}

test "every case in policy/cases/policy-parse-cases.json" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const Case = struct { name: []const u8, valid: bool, text: []const u8 };
    const file = try std.json.parseFromSliceLeaky(struct { comment: []const u8, cases: []const Case }, a, @embedFile("policy_parse_cases"), .{});
    try testing.expectEqual(@as(usize, 114), file.cases.len);
    var failed: usize = 0;
    for (file.cases) |c| {
        const p = try parse(a, c.text);
        if (p.loaded() != c.valid) {
            failed += 1;
            std.debug.print("parse case '{s}': want valid {}, got {} ({?s})\n", .{ c.name, c.valid, p.loaded(), p.load_error });
        }
    }
    try testing.expectEqual(@as(usize, 0), failed);
}

test "the built-in policy" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const p = try embedded(arena.allocator());
    try testing.expect(p.loaded());
    try testing.expectEqual(@as(?u32, 8), p.version);
    try testing.expect(std.mem.startsWith(u8, p.revision.?, "2026-12-12: "));
    var digest: [std.crypto.hash.sha2.Sha256.digest_length]u8 = undefined;
    std.crypto.hash.sha2.Sha256.hash(@embedFile("policy_json"), &digest, .{});
    try testing.expectEqualStrings(&std.fmt.bytesToHex(digest, .lower), &p.sha256.?);
    try testing.expect(p.screen_terms.len > 0);
    try testing.expect(p.screen_ignore.len > 0);
}

test "a policy parsed from text has no sha256" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const p = try parse(arena.allocator(), minimal);
    try testing.expect(p.loaded());
    try testing.expectEqual(@as(?[64]u8, null), p.sha256);
    try testing.expectEqual(@as(?[]const u8, null), p.revision);
}

test "an unloaded policy refuses everything" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const p = try parse(a, "{}");
    try testing.expect(!p.loaded());
    try testing.expect(p.load_error != null);
    try testing.expectEqual(@as(?u32, null), p.version);
    try testing.expectEqual(@as(usize, 0), p.screen_terms.len);
    const v = try p.evaluate(a, "NVE_65", "IDENT", null, null);
    try testing.expect(!v.allowed);
    try testing.expectEqualStrings(rule_unavailable, v.rule);
    try testing.expectEqual(@as(?[]const u8, null), v.ecu);
    try testing.expectEqual(@as(?[]const u8, null), v.job);
}

test "a default-constructed Policy is not loaded and refuses everything" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const p: Policy = .{};
    try testing.expect(!p.loaded());
    const v = try p.evaluate(a, "NVE_65", "IDENT", null, null);
    try testing.expect(!v.allowed);
    try testing.expectEqualStrings(rule_unavailable, v.rule);
    try testing.expectEqual(@as(?[]const u8, null), v.ecu);
}

test "D4: a pattern outside the subset makes the policy unavailable" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const p = try parse(a, try variant(a, "\"^STATUS_[A-Z]+$\"", "\"^(A|B)$\""));
    try testing.expect(!p.loaded());
    try testing.expect(std.mem.indexOf(u8, p.load_error.?, "^(A|B)$") != null);
    const q = try parse(a, try variant(a, "\"^[A-Z_]+$\"", "\"^.+$\""));
    try testing.expect(!q.loaded());
    try testing.expect(std.mem.indexOf(u8, q.load_error.?, "^.+$") != null);
}

test "D5: policy text outside Windows-1252 is refused" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    try testing.expect(!(try parse(a, try variant(a, "\"LOESCH\"", "\"Ω\""))).loaded());
    try testing.expect(!(try parse(a, try variant(a, "\"terms\":[\"start\"]", "\"terms\":[\"λ\"]"))).loaded());
    try testing.expect(!(try parse(a, try variant(a, "\"START\"", "\"Ω\""))).loaded());
    try testing.expect(!(try parse(a, try variant(a, "\"IDENT\"", "\"Ω\""))).loaded());
    try testing.expect(!(try parse(a, try variant(a, "\"TMODE\"", "\"Ω\""))).loaded());
    try testing.expect(!(try parse(a, try variant(a, "[\"INFO\"]", "[\"Ω\"]"))).loaded());
    try testing.expect(!(try parse(a, try variant(a, "\"ecuJobs\":{}", "\"ecuJobs\":{\"Ω\":[\"X\"]}"))).loaded());
    try testing.expect(!(try parse(a, try variant(a, "\"ecuJobs\":{}", "\"ecuJobs\":{\"X\":[\"Ω\"]}"))).loaded());
    try testing.expect(!(try parse(a, try variant(a, "\"beschreibung\"", "\"λ\""))).loaded());
    // Upper-case and inside the repertoire: loads.
    try testing.expect((try parse(a, try variant(a, "\"LOESCH\"", "\"LÖSCH\""))).loaded());
    // The revision is free text.
    try testing.expect((try parse(a, try variant(a, "{\"version\":1,", "{\"version\":1,\"revision\":\"Ω\","))).loaded());
}

test "names upper-case with ASCII rules only" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const p = try embedded(a);
    const v = try p.evaluate(a, "nve_65", "ident", null, null);
    try testing.expect(v.allowed);
    try testing.expectEqualStrings("NVE_65", v.ecu.?);
    try testing.expectEqualStrings("IDENT", v.job.?);
}

test "a revision's length counts UTF-16 units" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    // U+1F600 is two UTF-16 units: 150 of them are 300 units, one more 'x' is 301.
    const ok = "\u{1F600}" ** 150;
    try testing.expect((try parse(a, try variant(a, "{\"version\":1,", "{\"version\":1,\"revision\":\"" ++ ok ++ "\","))).loaded());
    try testing.expect(!(try parse(a, try variant(a, "{\"version\":1,", "{\"version\":1,\"revision\":\"" ++ ok ++ "x\","))).loaded());
}

test "JSON nested deeper than 16 is refused" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const p = try parse(a, "[" ** 17 ++ "]" ** 17);
    try testing.expect(!p.loaded());
}

test "load errors use the reference's wording" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const p = try parse(a, try variant(a, "\"LOESCH\"", "\"loesch\""));
    try testing.expectEqualStrings("policy.json: deny.substrings entry 'loesch' must be upper-case", p.load_error.?);
    const q = try parse(a, try variant(a, "\"beschreibung\"", "\"Beschreibung\""));
    try testing.expectEqualStrings("policy.json: descriptionScreen.ignore entry 'Beschreibung' must be lower-case", q.load_error.?);
    const r = try parse(a, try variant(a, "\"version\":1", "\"version\":0"));
    try testing.expectEqualStrings("policy.json: version must be a positive integer", r.load_error.?);
}

test "a string written as an array of byte values is refused" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    // "^[A-Z_]+$", "IDENT", "x", "LOESCH", "INFO", "start", "^STATUS_[A-Z]+$", "START",
    // "beschreibung" and a deny.ecuJobs value "INFO" as arrays of their bytes.
    const cases = [_][2][]const u8{
        .{ "\"^[A-Z_]+$\"", "[94,91,65,45,90,95,93,43,36]" },
        .{ "\"globalExact\":[\"IDENT\"]", "\"globalExact\":[[73,68,69,78,84]]" },
        .{ "{\"version\":1,", "{\"version\":1,\"revision\":[120]," },
        .{ "\"substrings\":[\"LOESCH\"]", "\"substrings\":[[76,79,69,83,67,72]]" },
        .{ "\"TMODE\":[\"INFO\"]", "\"TMODE\":[[73,78,70,79]]" },
        .{ "\"terms\":[\"start\"]", "\"terms\":[[115,116,97,114,116]]" },
        .{ "\"patterns\":[\"^STATUS_[A-Z]+$\"]", "\"patterns\":[[94,83,84,65,84,85,83,95,91,65,45,90,93,43,36]]" },
        .{ "\"tokens\":[\"START\"]", "\"tokens\":[[83,84,65,82,84]]" },
        .{ "\"ignore\":[\"beschreibung\"]", "\"ignore\":[[98,101,115,99,104,114,101,105,98,117,110,103]]" },
        .{ "\"ecuJobs\":{}", "\"ecuJobs\":{\"TMODE\":[[73,78,70,79]]}" },
    };
    for (cases) |c| {
        const p = try parse(a, try variant(a, c[0], c[1]));
        if (p.loaded()) std.debug.print("loaded with {s}\n", .{c[1]});
        try testing.expect(!p.loaded());
    }
    // The globalExact case must not allow IDENT through the unloaded policy.
    const p = try parse(a, try variant(a, "\"globalExact\":[\"IDENT\"]", "\"globalExact\":[[73,68,69,78,84]]"));
    try testing.expect(!(try p.evaluate(a, "X", "IDENT", null, null)).allowed);
}

test "a revision holding bytes that are not UTF-8 cannot arrive through parse" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    // As an array of byte values, and as raw invalid UTF-8 inside a JSON string.
    try testing.expect(!(try parse(a, try variant(a, "{\"version\":1,", "{\"version\":1,\"revision\":[255],"))).loaded());
    try testing.expect(!(try parse(a, try variant(a, "{\"version\":1,", "{\"version\":1,\"revision\":\"\xff\","))).loaded());
}

test "D4 and revision length messages" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const p = try parse(a, try variant(a, "\"^STATUS_[A-Z]+$\"", "\"^(A|B)$\""));
    try testing.expectEqualStrings("policy.json: allow.patterns entry '^(A|B)$' is outside the pattern subset this engine reads", p.load_error.?);
    const q = try parse(a, try variant(a, "{\"version\":1,", "{\"version\":1,\"revision\":\"" ++ "x" ** 301 ++ "\","));
    try testing.expectEqualStrings("policy.json: revision must be 1 to 300 characters", q.load_error.?);
}

test "ecuRule judges a group's variant by deny.ecuJobs and the restricted ECUs" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const p = try parse(a, try variant(a, "\"ecuJobs\":{}", "\"ecuJobs\":{\"T\":[\"J\"],\"D-65\":[\"J\"]}"));
    try testing.expect(p.loaded());
    // A denied pair, in any case.
    try testing.expectEqualStrings("deny.ecuJob", (try p.ecuRule(a, "T", "J")).?);
    try testing.expectEqualStrings("deny.ecuJob", (try p.ecuRule(a, "t", "j")).?);
    // A name with '-' (a variant may hold one) and lower case.
    try testing.expectEqualStrings("deny.ecuJob", (try p.ecuRule(a, "d-65", "j")).?);
    try testing.expectEqual(@as(?[]const u8, null), try p.ecuRule(a, "T", "OTHER"));
    // A restricted ECU: a job on its list passes, any other is refused.
    try testing.expectEqual(@as(?[]const u8, null), try p.ecuRule(a, "tmode", "info"));
    try testing.expectEqualStrings("ecu_restricted", (try p.ecuRule(a, "TMODE", "IDENT")).?);
    // An ECU in neither list.
    try testing.expectEqual(@as(?[]const u8, null), try p.ecuRule(a, "NVE_65", "J"));
    // An unloaded policy.
    const q: Policy = .{};
    try testing.expectEqualStrings(rule_unavailable, (try q.ecuRule(a, "NVE_65", "IDENT")).?);
}

test "allow.byteArgs: the decoder takes up to 400 characters, counted by code point" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const p = try embedded(a);
    try testing.expectEqualStrings("allow.ecu", (try p.evaluate(a, "FA", "FA_STREAM2STRUCT", "A" ** 400, null)).rule);
    // 400 code points, 800 bytes of UTF-8.
    try testing.expectEqualStrings("allow.ecu", (try p.evaluate(a, "FA", "FA_STREAM2STRUCT", "\u{ff}" ** 400, null)).rule);
    try testing.expectEqualStrings("allow.ecu", (try p.evaluate(a, "FA", "FA_STREAM2STRUCT", "", null)).rule);
    try testing.expectEqualStrings("shape.args", (try p.evaluate(a, "FA", "FA_STREAM2STRUCT", "A" ** 401, null)).rule);
    try testing.expectEqualStrings("shape.args", (try p.evaluate(a, "FA", "FA_STREAM2STRUCT", "\u{ff}" ** 401, null)).rule);
}

test "allow.byteArgs: invalid UTF-8 is shape.args" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const p = try embedded(a);
    try testing.expectEqualStrings("shape.args", (try p.evaluate(a, "FA", "FA_STREAM2STRUCT", "1;\xff", null)).rule);
    try testing.expectEqualStrings("shape.args", (try p.evaluate(a, "FA", "FA_STREAM2STRUCT", "1;\xc3", null)).rule);
    // An encoded surrogate (U+D800) is not valid UTF-8.
    try testing.expectEqualStrings("shape.args", (try p.evaluate(a, "FA", "FA_STREAM2STRUCT", "\xed\xa0\x80", null)).rule);
}

test "allow.byteArgs: the characters are exactly what Windows-1252 decodes bytes 0x01-0xFF to" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const p = try embedded(a);
    // win1252.zig's table is tied to policy/cases/win1252-cases.json by its own test.
    var decoded = [_]bool{false} ** 0x10000;
    for (1..256) |b| decoded[win1252.decodeByte(@intCast(b))] = true;
    var count: usize = 0;
    for (decoded) |d| count += @intFromBool(d);
    try testing.expectEqual(@as(usize, 255), count);
    var wrong: usize = 0;
    var cp: u21 = 0;
    while (cp <= 0xFFFF) : (cp += 1) {
        if (cp >= 0xD800 and cp <= 0xDFFF) continue; // not encodable as UTF-8
        var buf: [4]u8 = undefined;
        const n = try std.unicode.utf8Encode(cp, &buf);
        const v = try p.evaluate(a, "FA", "FA_STREAM2STRUCT", buf[0..n], null);
        if (v.allowed != decoded[cp]) {
            wrong += 1;
            std.debug.print("U+{X:0>4}: allowed {}\n", .{ cp, v.allowed });
        }
    }
    try testing.expectEqual(@as(usize, 0), wrong);
    try testing.expectEqualStrings("shape.args", (try p.evaluate(a, "FA", "FA_STREAM2STRUCT", "\u{1F600}", null)).rule);
}

test "allow.byteArgs: no other job, and no result filter, takes bytes" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const p = try embedded(a);
    try testing.expectEqualStrings("shape.args", (try p.evaluate(a, "FA", "INFO", "A" ** 201, null)).rule);
    try testing.expectEqualStrings("shape.results", (try p.evaluate(a, "FA", "FA_STREAM2STRUCT", null, "A" ** 201)).rule);
    try testing.expectEqualStrings("shape.results", (try p.evaluate(a, "FA", "FA_STREAM2STRUCT", null, "\u{e4}")).rule);
    try testing.expectEqualStrings("shape.args", (try p.evaluate(a, "CAS", "C_FA_LESEN", "\u{20ac}", null)).rule);
}

test "allow.byteArgs naming a job outside its ECU's restricted list does not load" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const ok = try parse(a, try variant(a, "\"restrictedEcus\":{\"TMODE\":[\"INFO\"]}}", "\"restrictedEcus\":{\"TMODE\":[\"INFO\"]},\"byteArgs\":{\"TMODE\":{\"INFO\":4}}}"));
    try testing.expect(ok.loaded());
    try testing.expectEqualStrings("allow.ecu", (try ok.evaluate(a, "TMODE", "INFO", "\u{ff}", null)).rule);
    const p = try parse(a, try variant(a, "\"restrictedEcus\":{\"TMODE\":[\"INFO\"]}}", "\"restrictedEcus\":{\"TMODE\":[\"INFO\"]},\"byteArgs\":{\"TMODE\":{\"FA_STREAM_FOR_ECU\":4}}}"));
    try testing.expect(!p.loaded());
    try testing.expect(std.mem.indexOf(u8, p.load_error.?, "FA_STREAM_FOR_ECU") != null);
    // A file without allow.byteArgs (version 7 and before) gives no job bytes.
    const q = try parse(a, minimal);
    try testing.expectEqualStrings("shape.args", (try q.evaluate(a, "TMODE", "INFO", "\u{ff}", null)).rule);
}
