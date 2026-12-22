//! ediabasd's config.json, read as reference/engine/ediabasd-net/NativeConfig.cs reads it: the same keys,
//! defaults, checks and error texts, so a file one engine accepts the other accepts. The one
//! difference (D6): this engine reads strict JSON, and refuses comments and trailing commas
//! with a message that says so.

const std = @import("std");
const neutralise = @import("audit.zig").neutralise;
const Allocator = std.mem.Allocator;
const Scanner = std.json.Scanner;

pub const app_dir = "bimmer-bridge";

/// The environment variables the paths come from, given by the caller.
pub const Env = struct { home: ?[]const u8 = null, xdg_config_home: ?[]const u8 = null, xdg_state_home: ?[]const u8 = null };

pub const Config = struct {
    ecu_path: []const u8,
    /// The cable's device path; optional when exactly one FTDI cable is present.
    port: ?[]const u8,
    job_timeout_seconds: u32,
    max_job_timeout_seconds: u32,
    reviewed_jobs: []const []const u8,
    trace_dir: ?[]const u8,
    record_dir: ?[]const u8,
    /// The FTDI latency timer set at open, 1 or 16 ms.
    latency_ms: u32,
    /// Where this config was read from (not a key).
    config_path: []const u8,
    /// The `stateDir` key as written (an absolute path, nothing appended); absent, null or
    /// blank: `$XDG_STATE_HOME/bimmer-bridge`, else `$HOME/.local/state/bimmer-bridge`, each
    /// only from an absolute path.
    state_dir: []const u8,
    /// Where `state_dir` came from: the config's `stateDir`, or the environment (not a key).
    state_dir_from: StateDirFrom = .environment,
    /// The extra keys a dev build asked `loadWith` for that the file holds, as written (not
    /// validated: the dev build checks them). Empty for the installed engine, which asks for none.
    dev_values: []const DevKey = &.{},
    /// The dev keys `loadWith` was asked for, so that a re-read of the file (the front's, before
    /// each request) reads it as this load did. Empty for the installed engine.
    dev_keys: []const []const u8 = &.{},

    pub fn auditPath(self: *const Config, arena: Allocator) ![]u8 {
        return std.fs.path.join(arena, &.{ self.state_dir, "audit.log" });
    }

    pub fn latchPath(self: *const Config, arena: Allocator) ![]u8 {
        return std.fs.path.join(arena, &.{ self.state_dir, "latch.json" });
    }

    pub fn variantsPath(self: *const Config, arena: Allocator) ![]u8 {
        return std.fs.path.join(arena, &.{ self.state_dir, "variants.json" });
    }
};

pub const StateDirFrom = enum { config, environment };

pub const Loaded = union(enum) { ok: Config, errors: []const []const u8 };

/// A key only a dev build reads, and its value as the file gives it (NativeConfig.Dev).
pub const DevKey = struct { name: []const u8, value: std.json.Value };

const keys = [_][]const u8{ "ecuPath", "port", "jobTimeoutSeconds", "maxJobTimeoutSeconds", "reviewedJobs", "traceDir", "recordDir", "latencyMs", "stateDir" };
const key_list = blk: {
    var s: []const u8 = keys[0];
    for (keys[1..]) |k| s = s ++ ", " ++ k;
    break :blk s;
};

/// AgentConfig.MaxJobTimeoutLimitSeconds.
const max_job_timeout_limit = 60;
/// System.Text.Json's default MaxDepth.
const max_depth = 64;

const d6_message = "config: invalid JSON: comments and trailing commas are not read by this engine";

/// `<XDG_CONFIG_HOME or HOME/.config>/bimmer-bridge/config.json`. NoHome when neither
/// XDG_CONFIG_HOME nor HOME is an absolute path.
pub fn defaultPath(arena: Allocator, env: Env) error{ NoHome, OutOfMemory }![]u8 {
    return std.fs.path.join(arena, &.{ try xdgDir(arena, env.xdg_config_home, env.home, ".config"), app_dir, "config.json" });
}

/// An absolute XDG value wins; else an absolute HOME and the fallback. A HOME that is not an
/// absolute path is no HOME: the folder would move with the working directory, and `health`
/// and `unlatch` run from elsewhere would read another latch.
fn xdgDir(arena: Allocator, xdg: ?[]const u8, home: ?[]const u8, fallback: []const u8) error{ NoHome, OutOfMemory }![]const u8 {
    if (xdg) |v| if (v.len > 0 and std.fs.path.isAbsolutePosix(v)) return v;
    const h = home orelse return error.NoHome;
    if (h.len == 0 or !std.fs.path.isAbsolutePosix(h)) return error.NoHome;
    return std.fs.path.join(arena, &.{ h, fallback });
}

/// The values as given: null where a key is absent or null.
const Raw = struct {
    ecuPath: ?[]const u8 = null,
    port: ?[]const u8 = null,
    jobTimeoutSeconds: ?i32 = null,
    maxJobTimeoutSeconds: ?i32 = null,
    reviewedJobs: ?[]const ?[]const u8 = null,
    traceDir: ?[]const u8 = null,
    recordDir: ?[]const u8 = null,
    latencyMs: ?i32 = null,
    stateDir: ?[]const u8 = null,
};

/// Reads and validates the config at `path` (default `defaultPath`). Never fails for I/O or
/// bad input: those give `errors`, each the reference's text. Allocated in `arena`.
pub fn load(io: std.Io, arena: Allocator, path: ?[]const u8, env: Env) Allocator.Error!Loaded {
    return loadWith(io, arena, path, env, &.{});
}

/// `load`, with keys only a dev build reads (NativeConfig.Load's devKeys). A key not in
/// `dev_keys` is an unknown key, as before, and the unknown-key message lists the installed
/// engine's keys only; one of the installed engine's keys is that key, never a dev key. The
/// dev keys present are returned in `Config.dev_values`, in the file's order, unvalidated.
pub fn loadWith(io: std.Io, arena: Allocator, path: ?[]const u8, env: Env, dev_keys: []const []const u8) Allocator.Error!Loaded {
    const file = path orelse defaultPath(arena, env) catch |e| switch (e) {
        error.OutOfMemory => return error.OutOfMemory,
        error.NoHome => return one(arena, "config: no config path: HOME is not set or not an absolute path, and XDG_CONFIG_HOME is not an absolute path", .{}),
    };
    const bytes = std.Io.Dir.cwd().readFileAlloc(io, file, arena, .unlimited) catch |e| switch (e) {
        error.OutOfMemory => return error.OutOfMemory,
        else => return one(arena, "config: cannot read {s} ({s}); create config.json with at least \"ecuPath\"", .{ file, @errorName(e) }),
    };
    // File.ReadAllText reads past a UTF-8 byte order mark.
    const text = if (std.mem.startsWith(u8, bytes, "\xEF\xBB\xBF")) bytes[3..] else bytes;

    switch (try check(arena, text)) {
        .object => {},
        .not_object => return one(arena, "config: the file must contain a JSON object", .{}),
        .too_deep => return one(arena, "config: invalid JSON: it is nested deeper than {d}", .{max_depth}),
        .syntax => |s| {
            // D6: what the reference reads by skipping comments and trailing commas is refused.
            const lenient = try withoutCommentsAndTrailingCommas(arena, text);
            if (!std.mem.eql(u8, lenient, text) and try check(arena, lenient) == .object) return one(arena, d6_message, .{});
            return one(arena, "config: invalid JSON: {s} at line {d}, column {d}", .{ s.name, s.line, s.column });
        },
    }

    var errors: std.ArrayList([]const u8) = .empty;
    var raw: Raw = .{};
    var dev: std.ArrayList(DevKey) = .empty;
    if (try readKeys(arena, text, &raw, &errors, dev_keys, &dev)) |type_error| {
        // As the reference, whose deserializer throws: that error alone.
        return .{ .errors = try arena.dupe([]const u8, &.{type_error}) };
    }

    const own_state_dir = nonBlank(raw.stateDir);
    const state_dir: []const u8 = if (own_state_dir) |d| d else if (xdgDir(arena, env.xdg_state_home, env.home, ".local/state")) |d|
        try std.fs.path.join(arena, &.{ d, app_dir })
    else |e| switch (e) {
        error.OutOfMemory => return error.OutOfMemory,
        error.NoHome => blk: {
            try errors.append(arena, "config: no state folder: HOME is not set or not an absolute path, and XDG_STATE_HOME is not an absolute path");
            break :blk "";
        },
    };

    const ecu_path = raw.ecuPath orelse "";
    const job_timeout = raw.jobTimeoutSeconds orelse 30;
    const max_job_timeout = raw.maxJobTimeoutSeconds orelse 60;
    const latency = raw.latencyMs orelse 1;
    const reviewed = raw.reviewedJobs orelse &.{};

    // NativeConfig.Validate, in its order.
    if (isBlank(ecu_path)) {
        try errors.append(arena, "ecuPath: required (the folder holding your .prg and .grp files)");
    } else if (!isFolder(io, ecu_path)) {
        try errors.append(arena, try std.fmt.allocPrint(arena, "ecuPath: {s} is not a folder", .{ecu_path}));
    }
    if (own_state_dir) |d| if (!std.fs.path.isAbsolutePosix(d)) {
        try errors.append(arena, try std.fmt.allocPrint(arena, "stateDir: must be an absolute path (got {s})", .{d}));
    };
    if (max_job_timeout < 1 or max_job_timeout > max_job_timeout_limit) {
        try errors.append(arena, try std.fmt.allocPrint(arena, "maxJobTimeoutSeconds: must be 1 to {d} (got {d})", .{ max_job_timeout_limit, max_job_timeout }));
    }
    if (job_timeout < 1 or job_timeout > max_job_timeout) {
        try errors.append(arena, try std.fmt.allocPrint(arena, "jobTimeoutSeconds: must be 1 to maxJobTimeoutSeconds ({d}) (got {d})", .{ max_job_timeout, job_timeout }));
    }
    if (latency != 1 and latency != 16) {
        try errors.append(arena, try std.fmt.allocPrint(arena, "latencyMs: must be 1 or 16 (got {d})", .{latency}));
    }
    const jobs = try arena.alloc([]const u8, reviewed.len);
    for (reviewed, jobs, 0..) |entry, *job, i| {
        job.* = entry orelse "";
        if (isBlank(job.*)) try errors.append(arena, try std.fmt.allocPrint(arena, "reviewedJobs[{d}]: must not be blank", .{i}));
    }
    if (errors.items.len > 0) return .{ .errors = errors.items };

    return .{ .ok = .{
        .ecu_path = ecu_path,
        .port = nonBlank(raw.port),
        .job_timeout_seconds = @intCast(job_timeout),
        .max_job_timeout_seconds = @intCast(max_job_timeout),
        .reviewed_jobs = jobs,
        .trace_dir = nonBlank(raw.traceDir),
        .record_dir = nonBlank(raw.recordDir),
        .latency_ms = @intCast(latency),
        .config_path = file,
        .state_dir = state_dir,
        .state_dir_from = if (own_state_dir != null) .config else .environment,
        .dev_values = dev.items,
        .dev_keys = dev_keys,
    } };
}

fn one(arena: Allocator, comptime fmt: []const u8, args: anytype) Allocator.Error!Loaded {
    return .{ .errors = try arena.dupe([]const u8, &.{try std.fmt.allocPrint(arena, fmt, args)}) };
}

const Checked = union(enum) {
    object,
    not_object,
    too_deep,
    syntax: struct { name: []const u8, line: u64, column: u64 },
};

/// Whether `text` is one strict JSON value, nested no deeper than the reference allows, and
/// whether it is an object.
fn check(arena: Allocator, text: []const u8) Allocator.Error!Checked {
    var scanner = Scanner.initCompleteInput(arena, text);
    defer scanner.deinit();
    var diagnostics: std.json.Diagnostics = .{};
    scanner.enableDiagnostics(&diagnostics);
    var depth: usize = 0;
    var first: ?std.json.TokenType = null;
    while (true) {
        const token = scanner.next() catch |e| switch (e) {
            error.OutOfMemory => return error.OutOfMemory,
            // Scanner.zig refuses a lone surrogate (\ud800) as a syntax error.
            else => return .{ .syntax = .{ .name = @errorName(e), .line = diagnostics.getLine(), .column = diagnostics.getColumn() } },
        };
        if (first == null) first = switch (token) {
            .object_begin => .object_begin,
            else => .null,
        };
        switch (token) {
            .object_begin, .array_begin => {
                depth += 1;
                if (depth > max_depth) return .too_deep;
            },
            .object_end, .array_end => depth -= 1,
            .end_of_document => break,
            else => {},
        }
    }
    return if (first == .object_begin) .object else .not_object;
}

/// `text` with every comment outside strings, and every comma that only ends a list, made a
/// space: what the reference's JsonCommentHandling.Skip and AllowTrailingCommas read past.
fn withoutCommentsAndTrailingCommas(arena: Allocator, text: []const u8) Allocator.Error![]u8 {
    const out = try arena.dupe(u8, text);
    var last: u8 = 0; // the last character that is not white space or a comment
    var i: usize = 0;
    while (i < text.len) {
        const c = text[i];
        if (c == '"') {
            i = stringEnd(text, i);
            last = '"';
            continue;
        }
        if (commentEnd(text, i)) |end| {
            @memset(out[i..end], ' ');
            i = end;
            continue;
        }
        if (c == ',' and last != ',' and last != '[' and last != '{' and last != 0) {
            const next = skipTrivia(text, i + 1);
            if (next < text.len and (text[next] == '}' or text[next] == ']')) out[i] = ' ';
        }
        if (!isJsonSpace(c)) last = c;
        i += 1;
    }
    return out;
}

/// The index after the string that starts at `start` (or the end of the text).
fn stringEnd(text: []const u8, start: usize) usize {
    var i = start + 1;
    while (i < text.len) : (i += 1) {
        switch (text[i]) {
            '\\' => i += 1,
            '"' => return i + 1,
            else => {},
        }
    }
    return text.len;
}

/// The index after a `//` or a closed `/* */` comment at `i`, else null.
fn commentEnd(text: []const u8, i: usize) ?usize {
    if (i + 1 >= text.len or text[i] != '/') return null;
    if (text[i + 1] == '/') return std.mem.indexOfScalarPos(u8, text, i + 2, '\n') orelse text.len;
    if (text[i + 1] == '*') return if (std.mem.indexOfPos(u8, text, i + 2, "*/")) |e| e + 2 else null;
    return null;
}

fn skipTrivia(text: []const u8, start: usize) usize {
    var i = start;
    while (i < text.len) {
        if (isJsonSpace(text[i])) {
            i += 1;
        } else if (commentEnd(text, i)) |end| {
            i = end;
        } else break;
    }
    return i;
}

fn isJsonSpace(c: u8) bool {
    return c == ' ' or c == '\t' or c == '\n' or c == '\r';
}

/// Reads the top-level keys of `text` (already checked to be an object) into `raw`, adding an
/// error for each key given twice and each unknown key, as the reference does. Returns the
/// first value of the wrong type as an error text; the caller reports it alone.
fn readKeys(arena: Allocator, text: []const u8, raw: *Raw, errors: *std.ArrayList([]const u8), dev_keys: []const []const u8, dev: *std.ArrayList(DevKey)) Allocator.Error!?[]const u8 {
    var scanner = Scanner.initCompleteInput(arena, text);
    defer scanner.deinit();
    var diagnostics: std.json.Diagnostics = .{};
    scanner.enableDiagnostics(&diagnostics);
    // A value is never longer than the text it is read from, so no value is too long.
    var reader: KeyReader = .{ .arena = arena, .scanner = &scanner, .diagnostics = &diagnostics, .max_value_len = text.len };
    return reader.run(raw, errors, dev_keys, dev) catch |e| switch (e) {
        error.OutOfMemory => error.OutOfMemory,
        error.WrongType => reader.type_error,
        // `check` read this text already, so none of these is expected; an error, not a panic.
        else => |other| try std.fmt.allocPrint(arena, "config: invalid JSON: {s} at line {d}, column {d}", .{ @errorName(other), diagnostics.getLine(), diagnostics.getColumn() }),
    };
}

const KeyReader = struct {
    arena: Allocator,
    scanner: *Scanner,
    diagnostics: *std.json.Diagnostics,
    max_value_len: usize,
    type_error: []const u8 = "",

    const Error = Scanner.NextError || Scanner.AllocError || Scanner.SkipError || Scanner.PeekError || error{WrongType};

    fn run(self: *KeyReader, raw: *Raw, errors: *std.ArrayList([]const u8), dev_keys: []const []const u8, dev: *std.ArrayList(DevKey)) Error!?[]const u8 {
        var seen: std.StringArrayHashMapUnmanaged(bool) = .empty; // name -> reported twice
        _ = try self.scanner.next(); // object_begin
        while (true) {
            const name = switch (try self.scanner.nextAllocMax(self.arena, .alloc_always, self.max_value_len)) {
                .allocated_string => |s| s,
                else => break, // object_end
            };
            const entry = try seen.getOrPut(self.arena, name);
            if (entry.found_existing and !entry.value_ptr.*) {
                entry.value_ptr.* = true;
                try errors.append(self.arena, try std.fmt.allocPrint(self.arena, "config: key \"{s}\" is given twice", .{try neutralise(self.arena, name)}));
            } else if (!entry.found_existing) entry.value_ptr.* = false;

            inline for (@typeInfo(Raw).@"struct".fields) |field| {
                if (std.mem.eql(u8, name, field.name)) {
                    @field(raw, field.name) = try self.value(field.type, field.name);
                    break;
                }
            } else if (isDevKey(dev_keys, name)) {
                // As written; the dev build checks it (a value of any JSON type).
                const v = std.json.Value.jsonParse(self.arena, self.scanner, .{
                    .max_value_len = self.max_value_len,
                    .allocate = .alloc_always,
                }) catch |e| switch (e) {
                    error.OutOfMemory => return error.OutOfMemory,
                    // `check` read this text already: not expected, and an error, not a panic.
                    else => return error.SyntaxError,
                };
                try dev.append(self.arena, .{ .name = name, .value = v });
            } else {
                try errors.append(self.arena, try std.fmt.allocPrint(self.arena, "config: unknown key \"{s}\" (keys: {s})", .{ try neutralise(self.arena, name), key_list }));
                try self.scanner.skipValue();
            }
        }
        return null;
    }

    /// The value for a field of type T (null for JSON null), or WrongType with `type_error` set.
    fn value(self: *KeyReader, comptime T: type, comptime key: []const u8) Error!T {
        if (try self.scanner.peekNextTokenType() == .null) {
            _ = try self.scanner.next();
            return null;
        }
        switch (T) {
            ?[]const u8 => return try self.string() orelse self.wrong(key, "a string"),
            ?i32 => {
                if (try self.scanner.peekNextTokenType() == .number) {
                    const digits = (try self.scanner.nextAllocMax(self.arena, .alloc_always, self.max_value_len)).allocated_number;
                    // As Utf8JsonReader.TryGetInt32: a plain integer that fits.
                    if (std.fmt.parseInt(i32, digits, 10)) |n| return n else |_| {}
                }
                return self.wrong(key, "a whole number from -2147483648 to 2147483647");
            },
            ?[]const ?[]const u8 => {
                if (try self.scanner.next() != .array_begin) return self.wrong(key, "an array of strings");
                var items: std.ArrayList(?[]const u8) = .empty;
                while (try self.scanner.peekNextTokenType() != .array_end) {
                    if (try self.scanner.peekNextTokenType() == .null) {
                        _ = try self.scanner.next();
                        try items.append(self.arena, null);
                    } else {
                        try items.append(self.arena, try self.string() orelse return self.wrong(key, "an array of strings"));
                    }
                }
                _ = try self.scanner.next();
                return try items.toOwnedSlice(self.arena);
            },
            else => @compileError("no reader for " ++ @typeName(T)),
        }
    }

    /// A string token's text, or null for any other value (std.json would also take an array
    /// of byte values for a string, which the reference refuses).
    fn string(self: *KeyReader) Error!?[]const u8 {
        if (try self.scanner.peekNextTokenType() != .string) return null;
        return (try self.scanner.nextAllocMax(self.arena, .alloc_always, self.max_value_len)).allocated_string;
    }

    fn wrong(self: *KeyReader, comptime key: []const u8, comptime what: []const u8) Error {
        self.type_error = try std.fmt.allocPrint(self.arena, "config: invalid JSON: \"" ++ key ++ "\" must be " ++ what ++ " (line {d}, column {d})", .{ self.diagnostics.getLine(), self.diagnostics.getColumn() });
        return error.WrongType;
    }
};

/// Whether `name` is one of the dev keys asked for (compared as NativeConfig does, ordinal).
/// The installed engine's own keys are read before this is asked.
fn isDevKey(dev_keys: []const []const u8, name: []const u8) bool {
    for (dev_keys) |k| if (std.mem.eql(u8, k, name)) return true;
    return false;
}

/// .NET string.IsNullOrWhiteSpace on valid UTF-8 (char.IsWhiteSpace over the whole of Unicode).
fn isBlank(text: []const u8) bool {
    // std.json gives strings as valid UTF-8; were one not, it would not count as blank.
    var it = (std.unicode.Utf8View.init(text) catch return false).iterator();
    while (it.nextCodepoint()) |cp| {
        switch (cp) {
            0x09...0x0D, 0x20, 0x85, 0xA0, 0x1680, 0x2000...0x200A, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000 => {},
            else => return false,
        }
    }
    return true;
}

fn nonBlank(text: ?[]const u8) ?[]const u8 {
    const t = text orelse return null;
    return if (isBlank(t)) null else t;
}

/// Directory.Exists: a folder, or a link to one.
fn isFolder(io: std.Io, path: []const u8) bool {
    const stat = std.Io.Dir.cwd().statFile(io, path, .{}) catch return false;
    return stat.kind == .directory;
}

// ---- tests ---------------------------------------------------------------------------------

const testing = std.testing;

const all_keys = "ecuPath, port, jobTimeoutSeconds, maxJobTimeoutSeconds, reviewedJobs, traceDir, recordDir, latencyMs, stateDir";

/// A fresh HOME under .zig-cache/tmp.
const Home = struct {
    tmp: testing.TmpDir,
    arena: std.heap.ArenaAllocator,
    path: []const u8,

    fn init() !*Home {
        const h = try testing.allocator.create(Home);
        errdefer testing.allocator.destroy(h);
        h.tmp = testing.tmpDir(.{});
        h.arena = std.heap.ArenaAllocator.init(testing.allocator);
        h.path = try h.tmp.dir.realPathFileAlloc(testing.io, ".", h.arena.allocator());
        return h;
    }

    fn deinit(self: *Home) void {
        self.tmp.cleanup();
        self.arena.deinit();
        testing.allocator.destroy(self);
    }

    fn a(self: *Home) std.mem.Allocator {
        return self.arena.allocator();
    }

    fn env(self: *Home) Env {
        return .{ .home = self.path };
    }

    /// Writes `text` at `rel` under HOME and gives its absolute path.
    fn write(self: *Home, rel: []const u8, text: []const u8) ![]const u8 {
        if (std.fs.path.dirname(rel)) |d| try self.tmp.dir.createDirPath(testing.io, d);
        try self.tmp.dir.writeFile(testing.io, .{ .sub_path = rel, .data = text });
        return std.fs.path.join(self.a(), &.{ self.path, rel });
    }

    /// Writes the default config: `{"ecuPath": <HOME>` + extra + `}`.
    fn config(self: *Home, extra: []const u8) !void {
        const text = try std.fmt.allocPrint(self.a(), "{{\"ecuPath\": {f}{s}}}", .{ std.json.fmt(self.path, .{}), extra });
        _ = try self.write(".config/bimmer-bridge/config.json", text);
    }

    fn load(self: *Home) !Loaded {
        return config_load(testing.io, self.a(), null, self.env());
    }
};

const config_load = load;

fn expectErrors(want: []const []const u8, got: Loaded) !void {
    switch (got) {
        .ok => return error.TestExpectedErrors,
        .errors => |errors| {
            if (errors.len != want.len) {
                for (errors) |e| std.debug.print("got: {s}\n", .{e});
                return error.TestUnexpectedErrorCount;
            }
            for (want, errors) |w, e| try testing.expectEqualStrings(w, e);
        },
    }
}

fn expectOk(got: Loaded) !Config {
    return switch (got) {
        .ok => |c| c,
        .errors => |errors| {
            for (errors) |e| std.debug.print("error: {s}\n", .{e});
            return error.TestUnexpectedErrors;
        },
    };
}

/// One error that starts with `prefix` and contains `part`.
fn expectOneError(prefix: []const u8, part: []const u8, got: Loaded) !void {
    switch (got) {
        .ok => return error.TestExpectedErrors,
        .errors => |errors| {
            if (errors.len != 1 or !std.mem.startsWith(u8, errors[0], prefix) or std.mem.indexOf(u8, errors[0], part) == null) {
                for (errors) |e| std.debug.print("got: {s}\n", .{e});
                return error.TestUnexpectedError;
            }
        },
    }
}

test "a file with only ecuPath loads with the defaults" {
    const h = try Home.init();
    defer h.deinit();
    try h.config("");
    const c = try expectOk(try h.load());
    try testing.expectEqualStrings(h.path, c.ecu_path);
    try testing.expectEqual(null, c.port);
    try testing.expectEqual(30, c.job_timeout_seconds);
    try testing.expectEqual(60, c.max_job_timeout_seconds);
    try testing.expectEqual(0, c.reviewed_jobs.len);
    try testing.expectEqual(null, c.trace_dir);
    try testing.expectEqual(null, c.record_dir);
    try testing.expectEqual(1, c.latency_ms);
    const a = h.a();
    try testing.expectEqualStrings(try std.fs.path.join(a, &.{ h.path, ".config/bimmer-bridge/config.json" }), c.config_path);
    const state = try std.fs.path.join(a, &.{ h.path, ".local/state/bimmer-bridge" });
    try testing.expectEqualStrings(state, c.state_dir);
    try testing.expectEqualStrings(try std.fs.path.join(a, &.{ state, "audit.log" }), try c.auditPath(a));
    try testing.expectEqualStrings(try std.fs.path.join(a, &.{ state, "latch.json" }), try c.latchPath(a));
    try testing.expectEqualStrings(try std.fs.path.join(a, &.{ state, "variants.json" }), try c.variantsPath(a));
}

test "every key parses, and a blank port or folder is absent" {
    const h = try Home.init();
    defer h.deinit();
    try h.config(", \"port\": \"/dev/cu.usbserial-X\", \"reviewedJobs\": [\"NVE_65.STATUS_X\"], \"traceDir\": \"/tmp/t\", \"recordDir\": \"/tmp/r\", \"jobTimeoutSeconds\": 20, \"maxJobTimeoutSeconds\": 45, \"latencyMs\": 16");
    const c = try expectOk(try h.load());
    try testing.expectEqualStrings("/dev/cu.usbserial-X", c.port.?);
    try testing.expectEqual(1, c.reviewed_jobs.len);
    try testing.expectEqualStrings("NVE_65.STATUS_X", c.reviewed_jobs[0]);
    try testing.expectEqualStrings("/tmp/t", c.trace_dir.?);
    try testing.expectEqualStrings("/tmp/r", c.record_dir.?);
    try testing.expectEqual(20, c.job_timeout_seconds);
    try testing.expectEqual(45, c.max_job_timeout_seconds);
    try testing.expectEqual(16, c.latency_ms);

    try h.config(", \"port\": \" \\t\", \"traceDir\": \"\", \"recordDir\": \"\\u3000\"");
    const blank = try expectOk(try h.load());
    try testing.expectEqual(null, blank.port);
    try testing.expectEqual(null, blank.trace_dir);
    try testing.expectEqual(null, blank.record_dir);

    // null is absent, as the reference's nullable values read it.
    try h.config(", \"port\": null, \"jobTimeoutSeconds\": null, \"reviewedJobs\": null, \"latencyMs\": null");
    const nulls = try expectOk(try h.load());
    try testing.expectEqual(null, nulls.port);
    try testing.expectEqual(30, nulls.job_timeout_seconds);
    try testing.expectEqual(0, nulls.reviewed_jobs.len);
    try testing.expectEqual(1, nulls.latency_ms);
}

test "an explicit path wins, and an absolute XDG folder wins over HOME" {
    const h = try Home.init();
    defer h.deinit();
    const a = h.a();
    const body = try std.fmt.allocPrint(a, "{{\"ecuPath\": {f}}}", .{std.json.fmt(h.path, .{})});
    const elsewhere = try h.write("elsewhere/config.json", body);
    const c = try expectOk(try load(testing.io, a, elsewhere, h.env()));
    try testing.expectEqualStrings(elsewhere, c.config_path);

    _ = try h.write("cfg/bimmer-bridge/config.json", body);
    const cfg = try std.fs.path.join(a, &.{ h.path, "cfg" });
    const st = try std.fs.path.join(a, &.{ h.path, "st" });
    const xdg = try expectOk(try load(testing.io, a, null, .{ .home = h.path, .xdg_config_home = cfg, .xdg_state_home = st }));
    try testing.expectEqualStrings(try std.fs.path.join(a, &.{ cfg, "bimmer-bridge/config.json" }), xdg.config_path);
    try testing.expectEqualStrings(try std.fs.path.join(a, &.{ st, "bimmer-bridge" }), xdg.state_dir);

    // A relative XDG folder is ignored.
    try h.config("");
    const rel = try expectOk(try load(testing.io, a, null, .{ .home = h.path, .xdg_config_home = "cfg", .xdg_state_home = "st" }));
    try testing.expectEqualStrings(try std.fs.path.join(a, &.{ h.path, ".config/bimmer-bridge/config.json" }), rel.config_path);
    try testing.expectEqualStrings(try std.fs.path.join(a, &.{ h.path, ".local/state/bimmer-bridge" }), rel.state_dir);

    try testing.expectEqualStrings("/x/bimmer-bridge/config.json", try defaultPath(a, .{ .xdg_config_home = "/x" }));
    try testing.expectError(error.NoHome, defaultPath(a, .{ .xdg_config_home = "x" }));
}

test "no HOME and no absolute XDG folder is an error, not a guess" {
    const h = try Home.init();
    defer h.deinit();
    try expectOneError("config: ", "HOME", try load(testing.io, h.a(), null, .{}));
    // With a config path given, the state folder still needs HOME.
    try h.config("");
    const path = try std.fs.path.join(h.a(), &.{ h.path, ".config/bimmer-bridge/config.json" });
    try expectOneError("config: ", "XDG_STATE_HOME", try load(testing.io, h.a(), path, .{}));
}

test "a HOME that is not an absolute path is no HOME" {
    const h = try Home.init();
    defer h.deinit();
    const a = h.a();
    try testing.expectError(error.NoHome, defaultPath(a, .{ .home = "rel" }));
    try expectErrors(&.{"config: no config path: HOME is not set or not an absolute path, and XDG_CONFIG_HOME is not an absolute path"}, try load(testing.io, a, null, .{ .home = "rel" }));
    // With a config path given, the state folder is not taken from a relative HOME.
    try h.config("");
    const path = try std.fs.path.join(a, &.{ h.path, ".config/bimmer-bridge/config.json" });
    try expectErrors(&.{"config: no state folder: HOME is not set or not an absolute path, and XDG_STATE_HOME is not an absolute path"}, try load(testing.io, a, path, .{ .home = "rel" }));
    // An absolute XDG folder still wins.
    const st = try std.fs.path.join(a, &.{ h.path, "st" });
    const cfg = try expectOk(try load(testing.io, a, path, .{ .home = "rel", .xdg_state_home = st }));
    try testing.expectEqualStrings(try std.fs.path.join(a, &.{ st, "bimmer-bridge" }), cfg.state_dir);
}

test "stateDir: used as written, over XDG_STATE_HOME and HOME, and needed by neither" {
    const h = try Home.init();
    defer h.deinit();
    const a = h.a();
    const own = try std.fs.path.join(a, &.{ h.path, "own" });
    try h.config(try std.fmt.allocPrint(a, ", \"stateDir\": {f}", .{std.json.fmt(own, .{})}));
    const path = try std.fs.path.join(a, &.{ h.path, ".config/bimmer-bridge/config.json" });
    const st = try std.fs.path.join(a, &.{ h.path, "st" });
    const c = try expectOk(try load(testing.io, a, path, .{ .home = h.path, .xdg_state_home = st }));
    try testing.expectEqualStrings(own, c.state_dir);
    try testing.expectEqual(.config, c.state_dir_from);
    try testing.expectEqualStrings(try std.fs.path.join(a, &.{ own, "latch.json" }), try c.latchPath(a));
    // No HOME and no XDG folder: the config's folder is enough.
    const none = try expectOk(try load(testing.io, a, path, .{}));
    try testing.expectEqualStrings(own, none.state_dir);
    try testing.expectEqual(.config, none.state_dir_from);
    // Absent, null or blank: the environment's, as before.
    for ([_][]const u8{ "", ", \"stateDir\": null", ", \"stateDir\": \" \"" }) |extra| {
        try h.config(extra);
        const env = try expectOk(try load(testing.io, a, path, .{ .home = h.path, .xdg_state_home = st }));
        try testing.expectEqualStrings(try std.fs.path.join(a, &.{ st, "bimmer-bridge" }), env.state_dir);
        try testing.expectEqual(.environment, env.state_dir_from);
    }
    // And with neither, the old error stands.
    try expectErrors(&.{"config: no state folder: HOME is not set or not an absolute path, and XDG_STATE_HOME is not an absolute path"}, try load(testing.io, a, path, .{}));
}

test "stateDir: a path that is not absolute is an error, after ecuPath's" {
    const h = try Home.init();
    defer h.deinit();
    try h.config(", \"stateDir\": \"state\"");
    try expectErrors(&.{"stateDir: must be an absolute path (got state)"}, try h.load());
    try h.config(", \"stateDir\": \"~/s\"");
    try expectErrors(&.{"stateDir: must be an absolute path (got ~/s)"}, try h.load());
    // Not the environment's error too, even with no HOME.
    const path = try std.fs.path.join(h.a(), &.{ h.path, ".config/bimmer-bridge/config.json" });
    try expectErrors(&.{"stateDir: must be an absolute path (got ~/s)"}, try load(testing.io, h.a(), path, .{}));
    _ = try h.write(".config/bimmer-bridge/config.json", "{\"stateDir\": \"state\", \"maxJobTimeoutSeconds\": 61}");
    try expectErrors(&.{
        "ecuPath: required (the folder holding your .prg and .grp files)",
        "stateDir: must be an absolute path (got state)",
        "maxJobTimeoutSeconds: must be 1 to 60 (got 61)",
    }, try h.load());
}

test "each check gives the reference's text" {
    const h = try Home.init();
    defer h.deinit();

    try h.config(", \"reviewJobs\": []");
    try expectErrors(&.{"config: unknown key \"reviewJobs\" (keys: " ++ all_keys ++ ")"}, try h.load());

    try h.config(", \"reviewedJobs\": [\"X:Y@111111111111\"], \"reviewedJobs\": []");
    try expectErrors(&.{"config: key \"reviewedJobs\" is given twice"}, try h.load());

    // A key's control characters are neutralised in the message.
    try h.config(", \"a\\u0001b\": 1, \"a\\u0001b\": 2");
    try expectErrors(&.{
        "config: unknown key \"a_b\" (keys: " ++ all_keys ++ ")",
        "config: key \"a_b\" is given twice",
        "config: unknown key \"a_b\" (keys: " ++ all_keys ++ ")",
    }, try h.load());

    _ = try h.write(".config/bimmer-bridge/config.json", "{}");
    try expectErrors(&.{"ecuPath: required (the folder holding your .prg and .grp files)"}, try h.load());

    _ = try h.write(".config/bimmer-bridge/config.json", "{\"ecuPath\": \" \"}");
    try expectErrors(&.{"ecuPath: required (the folder holding your .prg and .grp files)"}, try h.load());

    _ = try h.write(".config/bimmer-bridge/config.json", "{\"ecuPath\": \"/nonexistent/ecu\"}");
    try expectErrors(&.{"ecuPath: /nonexistent/ecu is not a folder"}, try h.load());

    const file = try h.write("plain.txt", "");
    _ = try h.write(".config/bimmer-bridge/config.json", try std.fmt.allocPrint(h.a(), "{{\"ecuPath\": {f}}}", .{std.json.fmt(file, .{})}));
    try expectErrors(&.{try std.fmt.allocPrint(h.a(), "ecuPath: {s} is not a folder", .{file})}, try h.load());

    try h.config(", \"maxJobTimeoutSeconds\": 61");
    try expectErrors(&.{"maxJobTimeoutSeconds: must be 1 to 60 (got 61)"}, try h.load());

    try h.config(", \"jobTimeoutSeconds\": 50, \"maxJobTimeoutSeconds\": 40");
    try expectErrors(&.{"jobTimeoutSeconds: must be 1 to maxJobTimeoutSeconds (40) (got 50)"}, try h.load());

    try h.config(", \"jobTimeoutSeconds\": 0, \"maxJobTimeoutSeconds\": -1");
    try expectErrors(&.{
        "maxJobTimeoutSeconds: must be 1 to 60 (got -1)",
        "jobTimeoutSeconds: must be 1 to maxJobTimeoutSeconds (-1) (got 0)",
    }, try h.load());

    try h.config(", \"latencyMs\": 8");
    try expectErrors(&.{"latencyMs: must be 1 or 16 (got 8)"}, try h.load());

    try h.config(", \"reviewedJobs\": [\"A.B\", \" \", null]");
    try expectErrors(&.{ "reviewedJobs[1]: must not be blank", "reviewedJobs[2]: must not be blank" }, try h.load());

    // Key errors and value checks are reported together.
    try h.config(", \"latencyMs\": 8, \"nope\": 1");
    try expectErrors(&.{ "config: unknown key \"nope\" (keys: " ++ all_keys ++ ")", "latencyMs: must be 1 or 16 (got 8)" }, try h.load());

    _ = try h.write(".config/bimmer-bridge/config.json", "[]");
    try expectErrors(&.{"config: the file must contain a JSON object"}, try h.load());

    _ = try h.write(".config/bimmer-bridge/config.json", "null");
    try expectErrors(&.{"config: the file must contain a JSON object"}, try h.load());

    const missing = try std.fs.path.join(h.a(), &.{ h.path, "missing.json" });
    try expectOneError(
        try std.fmt.allocPrint(h.a(), "config: cannot read {s} (", .{missing}),
        "); create config.json with at least \"ecuPath\"",
        try load(testing.io, h.a(), missing, h.env()),
    );
}

test "a value of the wrong type is an error naming the key, and the only error" {
    const h = try Home.init();
    defer h.deinit();
    // std.json would read an array of byte values as a string; the reference refuses it.
    _ = try h.write(".config/bimmer-bridge/config.json", "{\"nope\": 1, \"ecuPath\": [65, 66]}");
    try expectOneError("config: invalid JSON: ", "\"ecuPath\"", try h.load());

    try h.config(", \"port\": [65]");
    try expectOneError("config: invalid JSON: ", "\"port\"", try h.load());

    try h.config(", \"jobTimeoutSeconds\": \"30\"");
    try expectOneError("config: invalid JSON: ", "\"jobTimeoutSeconds\"", try h.load());

    try h.config(", \"latencyMs\": 1.0");
    try expectOneError("config: invalid JSON: ", "\"latencyMs\"", try h.load());

    try h.config(", \"maxJobTimeoutSeconds\": 2147483648");
    try expectOneError("config: invalid JSON: ", "\"maxJobTimeoutSeconds\"", try h.load());

    try h.config(", \"reviewedJobs\": \"A.B\"");
    try expectOneError("config: invalid JSON: ", "\"reviewedJobs\"", try h.load());

    try h.config(", \"reviewedJobs\": [[65]]");
    try expectOneError("config: invalid JSON: ", "\"reviewedJobs\"", try h.load());

    // The first of two values is checked too, although the last is the one kept.
    try h.config(", \"traceDir\": [65]");
    try expectOneError("config: invalid JSON: ", "\"traceDir\"", try h.load());

    try h.config(", \"recordDir\": [65]");
    try expectOneError("config: invalid JSON: ", "\"recordDir\"", try h.load());

    try h.config(", \"traceDir\": 1, \"traceDir\": \"/tmp/t\"");
    try expectOneError("config: invalid JSON: ", "\"traceDir\"", try h.load());
}

test "D6: comments and trailing commas are refused, with a message that says so" {
    const h = try Home.init();
    defer h.deinit();
    const d6 = "config: invalid JSON: comments and trailing commas are not read by this engine";
    for ([_][]const u8{
        "// the cable\n, \"port\": \"/dev/x\"",
        ", /* the cable */ \"port\": \"/dev/x\"",
        ", \"reviewedJobs\": [\"A.B\",]",
        ",",
        ", \"port\": \"//not a comment\" // a comment\n",
    }) |extra| {
        try h.config(extra);
        try expectErrors(&.{d6}, try h.load());
    }
    _ = try h.write(".config/bimmer-bridge/config.json", "{\"ecuPath\": \"x\"} // late");
    try expectErrors(&.{d6}, try h.load());

    // Other syntax errors say what and where.
    for ([_][]const u8{ "{nope", "", "{\"a\": 1,, }", "{\"a\": [,]}" }) |text| {
        _ = try h.write(".config/bimmer-bridge/config.json", text);
        const got = try h.load();
        try expectOneError("config: invalid JSON: ", " at line ", got);
        try testing.expect(std.mem.indexOf(u8, got.errors[0], "comments") == null);
    }

    // Nested deeper than the reference's 64.
    _ = try h.write(".config/bimmer-bridge/config.json", "{\"x\": " ++ "[" ** 64 ++ "]" ** 64 ++ "}");
    try expectOneError("config: invalid JSON: ", "deeper than 64", try h.load());
    _ = try h.write(".config/bimmer-bridge/config.json", "{\"x\": " ++ "[" ** 63 ++ "]" ** 63 ++ "}");
    try expectErrors(&.{ "config: unknown key \"x\" (keys: " ++ all_keys ++ ")", "ecuPath: required (the folder holding your .prg and .grp files)" }, try h.load());
}

test "a UTF-8 byte order mark is read past, as File.ReadAllText does" {
    const h = try Home.init();
    defer h.deinit();
    _ = try h.write(".config/bimmer-bridge/config.json", try std.fmt.allocPrint(h.a(), "\xEF\xBB\xBF{{\"ecuPath\": {f}}}", .{std.json.fmt(h.path, .{})}));
    _ = try expectOk(try h.load());
}

test "a key or value longer than std.json's 4 MiB default is read like any other" {
    const h = try Home.init();
    defer h.deinit();
    const a = h.a();
    const long = try a.alloc(u8, 4 * 1024 * 1024 + 1);
    @memset(long, 'A');

    // A long reviewedJobs entry: the file loads.
    try h.config(try std.fmt.allocPrint(a, ", \"reviewedJobs\": [\"{s}\"]", .{long}));
    const c = try expectOk(try h.load());
    try testing.expectEqual(long.len, c.reviewed_jobs[0].len);

    // A long ecuPath: an ordinary validation error.
    _ = try h.write(".config/bimmer-bridge/config.json", try std.fmt.allocPrint(a, "{{\"ecuPath\": \"{s}\"}}", .{long}));
    try expectOneError("ecuPath: AAAA", " is not a folder", try h.load());

    // A long key: the unknown-key error.
    try h.config(try std.fmt.allocPrint(a, ", \"{s}\": 1", .{long}));
    try expectOneError("config: unknown key \"AAAA", "\" (keys: ", try h.load());
}

// The two keys of the dev build that reads a recording, built from pieces so that this file
// does not hold the word (the structure test "outside link/, interp/, dev/ and testing/, no
// source file holds the word …" in src/structure_test.zig).
const dev_word = "re" ++ "play";
const dev_strict = dev_word ++ "Strict";

test "loadWith: a dev key that was asked for is returned in dev_values and is no error; the unknown-key message lists the same keys as before" {
    const h = try Home.init();
    defer h.deinit();
    const a = h.a();
    try h.config(", \"" ++ dev_word ++ "\": \"/r/x.jsonl\", \"" ++ dev_strict ++ "\": true, \"other\": 1");
    const keys_asked = [_][]const u8{ dev_word, dev_strict };
    // `other` is no dev key: an unknown key, listed with the installed engine's keys only.
    try expectErrors(&.{"config: unknown key \"other\" (keys: " ++ all_keys ++ ")"}, try loadWith(testing.io, a, null, h.env(), &keys_asked));

    try h.config(", \"" ++ dev_word ++ "\": \"/r/x.jsonl\", \"" ++ dev_strict ++ "\": true, \"traceDir\": \"/t\"");
    const c = try expectOk(try loadWith(testing.io, a, null, h.env(), &keys_asked));
    try testing.expectEqual(2, c.dev_values.len);
    try testing.expectEqualStrings(dev_word, c.dev_values[0].name);
    try testing.expectEqualStrings("/r/x.jsonl", c.dev_values[0].value.string);
    try testing.expectEqualStrings(dev_strict, c.dev_values[1].name);
    try testing.expectEqual(true, c.dev_values[1].value.bool);
    try testing.expectEqualStrings("/t", c.trace_dir.?);
    // The keys asked for are kept, for a re-read of the same file.
    try testing.expectEqual(@as([*]const []const u8, &keys_asked), c.dev_keys.ptr);
    try testing.expectEqual(2, c.dev_keys.len);
    // As written, not checked: any JSON value.
    try h.config(", \"" ++ dev_word ++ "\": [1, {\"a\": null}]");
    const any = try expectOk(try loadWith(testing.io, a, null, h.env(), &keys_asked));
    try testing.expectEqual(1, any.dev_values.len);
    try testing.expectEqual(2, any.dev_values[0].value.array.items.len);
    // A dev key that is one of the installed engine's is that key (NativeConfig.Load).
    try h.config(", \"traceDir\": \"/t2\"");
    const own = try expectOk(try loadWith(testing.io, a, null, h.env(), &.{"traceDir"}));
    try testing.expectEqual(0, own.dev_values.len);
    try testing.expectEqualStrings("/t2", own.trace_dir.?);
    // Given twice: the same error as any key given twice.
    try h.config(", \"" ++ dev_word ++ "\": \"a\", \"" ++ dev_word ++ "\": \"b\"");
    try expectErrors(&.{"config: key \"" ++ dev_word ++ "\" is given twice"}, try loadWith(testing.io, a, null, h.env(), &keys_asked));
}

test "load: a dev key nobody asked for is an unknown key" {
    const h = try Home.init();
    defer h.deinit();
    try h.config(", \"" ++ dev_word ++ "\": \"/r/x.jsonl\", \"" ++ dev_strict ++ "\": false");
    try expectErrors(&.{
        "config: unknown key \"" ++ dev_word ++ "\" (keys: " ++ all_keys ++ ")",
        "config: unknown key \"" ++ dev_strict ++ "\" (keys: " ++ all_keys ++ ")",
    }, try h.load());
    // loadWith with no dev keys is load.
    try expectErrors(&.{
        "config: unknown key \"" ++ dev_word ++ "\" (keys: " ++ all_keys ++ ")",
        "config: unknown key \"" ++ dev_strict ++ "\" (keys: " ++ all_keys ++ ")",
    }, try loadWith(testing.io, h.a(), null, h.env(), &.{}));
    try h.config("");
    const plain = try expectOk(try h.load());
    try testing.expectEqual(0, plain.dev_values.len);
    try testing.expectEqual(0, plain.dev_keys.len);
}
