//! The coverage comparison's record model, as dev/coverage/CoverageModel.cs has it: job strings,
//! the job list (dev/coverage/jobs.json), one JSONL record per job as `coverage run` writes it, and
//! `coverage compare --exact`'s rule for two records. The Zig runner writes these records to be
//! compared with the golden files dev/golden/coverage-offline.jsonl and coverage-replay.jsonl.
//!
//! Reading follows src/policy.zig: a string field takes a JSON string token only (std.json would
//! also fill one from an array of byte values), a number field a number token only.

const std = @import("std");

/// One job string as upstream's EdiabasTest reads it: `job#args#results#stdargs#sgbd`; an
/// argument starting with `|` is hex binary. Parts after the fifth are ignored.
pub const JobSpec = struct { job: []const u8, args: ?[]const u8, args_binary: ?[]const u8, results: []const u8, std_args: ?[]const u8, std_args_binary: ?[]const u8, sgbd: ?[]const u8 };

/// As JobString.Parse: the sgbd part is its file name without the extension (`/` separates
/// folders, as .NET has it on the Mac).
pub fn parseJobString(arena: std.mem.Allocator, s: []const u8) error{ EmptyJobName, BadHex, OutOfMemory }!JobSpec {
    var parts = std.mem.splitScalar(u8, s, '#');
    var spec: JobSpec = .{ .job = parts.first(), .args = null, .args_binary = null, .results = "", .std_args = null, .std_args_binary = null, .sgbd = null };
    if (spec.job.len == 0) return error.EmptyJobName;
    if (parts.next()) |p| try argument(arena, p, &spec.args, &spec.args_binary);
    if (parts.next()) |p| spec.results = p;
    if (parts.next()) |p| try argument(arena, p, &spec.std_args, &spec.std_args_binary);
    if (parts.next()) |p| {
        const name = p[if (std.mem.lastIndexOfScalar(u8, p, '/')) |i| i + 1 else 0..];
        spec.sgbd = name[0 .. std.mem.lastIndexOfScalar(u8, name, '.') orelse name.len];
    }
    return spec;
}

fn argument(arena: std.mem.Allocator, text: []const u8, s: *?[]const u8, bin: *?[]const u8) error{ BadHex, OutOfMemory }!void {
    if (text.len == 0 or text[0] != '|') {
        s.* = text;
        return;
    }
    const hex = text[1..];
    if (hex.len % 2 != 0) return error.BadHex;
    const out = try arena.alloc(u8, hex.len / 2);
    bin.* = std.fmt.hexToBytes(out, hex) catch return error.BadHex;
}

/// A JSON number with no fraction or exponent is integer; JSON null is none. A real that is not
/// finite is written as the text "NaN", "Infinity" or "-Infinity", so a result of type real can
/// hold text; one read back is text.
pub const Value = union(enum) { integer: i64, real: f64, text: []const u8, none };
/// One entry of a result's `formatted` object, in the order written; text null when formatting failed.
pub const Formatted = struct { format: []const u8, text: ?[]const u8 };
pub const ResultValue = struct { name: []const u8, type: []const u8, value: Value, formatted: []const Formatted };
pub const ErrorInfo = struct { code: i64, text: []const u8 };
/// One job of one run; index is the job's position in its run (job strings repeat).
pub const JobRecord = struct { run: []const u8, index: u32, sgbd: []const u8, job: []const u8, ok: bool, @"error": ?ErrorInfo, sets: []const []const ResultValue };

// Reading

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

/// A number token as written.
fn number(arena: std.mem.Allocator, source: anytype, options: std.json.ParseOptions) ![]const u8 {
    if (try source.peekNextTokenType() != .number) return error.UnexpectedToken;
    return switch (try source.nextAllocMax(arena, .alloc_always, options.max_value_len.?)) {
        .allocated_number => |d| d,
        else => error.UnexpectedToken,
    };
}

fn Int(comptime T: type) type {
    return struct {
        value: T,

        pub fn jsonParse(arena: std.mem.Allocator, source: anytype, options: std.json.ParseOptions) !@This() {
            const digits = try number(arena, source, options);
            if (!std.json.isNumberFormattedLikeAnInteger(digits)) return error.InvalidNumber;
            return .{ .value = try std.fmt.parseInt(T, digits, 10) };
        }
    };
}

const RawValue = struct {
    value: Value,

    pub fn jsonParse(arena: std.mem.Allocator, source: anytype, options: std.json.ParseOptions) !RawValue {
        switch (try source.peekNextTokenType()) {
            .null => {
                _ = try source.next();
                return .{ .value = .none };
            },
            .string => return .{ .value = .{ .text = try string(arena, source, options) } },
            .number => {
                const digits = try number(arena, source, options);
                if (std.json.isNumberFormattedLikeAnInteger(digits)) return .{ .value = .{ .integer = try std.fmt.parseInt(i64, digits, 10) } };
                return .{ .value = .{ .real = try std.fmt.parseFloat(f64, digits) } };
            },
            else => return error.UnexpectedToken,
        }
    }
};

/// The `formatted` object: format to text or null, in the order written; a format twice is refused.
const RawFormatted = struct {
    items: []const Formatted,

    pub fn jsonParse(arena: std.mem.Allocator, source: anytype, options: std.json.ParseOptions) !RawFormatted {
        if (try source.next() != .object_begin) return error.UnexpectedToken;
        var items: std.ArrayList(Formatted) = .empty;
        while (try source.peekNextTokenType() != .object_end) {
            const format = try string(arena, source, options);
            for (items.items) |f| {
                if (std.mem.eql(u8, f.format, format)) return error.DuplicateField;
            }
            const text: ?[]const u8 = if (try source.peekNextTokenType() == .null) blk: {
                _ = try source.next();
                break :blk null;
            } else try string(arena, source, options);
            try items.append(arena, .{ .format = format, .text = text });
        }
        _ = try source.next();
        return .{ .items = try items.toOwnedSlice(arena) };
    }
};

const RawResult = struct { name: Text, type: Text, value: RawValue, formatted: RawFormatted };
const RawRecord = struct {
    run: Text,
    index: Int(u32),
    sgbd: Text,
    job: Text,
    ok: bool,
    @"error": ?struct { code: Int(i64), text: Text },
    sets: []const []const RawResult,
};

/// One line of a golden file (or of the runner's output). Everything is allocated in `arena`.
pub fn readRecord(arena: std.mem.Allocator, line: []const u8) !JobRecord {
    const raw = try std.json.parseFromSliceLeaky(RawRecord, arena, line, .{});
    const sets = try arena.alloc([]const ResultValue, raw.sets.len);
    for (raw.sets, sets) |raw_set, *set| {
        const results = try arena.alloc(ResultValue, raw_set.len);
        for (raw_set, results) |v, *r| {
            r.* = .{ .name = v.name.text, .type = v.type.text, .value = v.value.value, .formatted = v.formatted.items };
        }
        set.* = results;
    }
    return .{
        .run = raw.run.text,
        .index = raw.index.value,
        .sgbd = raw.sgbd.text,
        .job = raw.job.text,
        .ok = raw.ok,
        .@"error" = if (raw.@"error") |e| .{ .code = e.code.value, .text = e.text.text } else null,
        .sets = sets,
    };
}

// Writing

/// The record as `coverage run` writes one line (without its newline): keys in the C# order,
/// System.Text.Json's spelling of numbers, .NET's relaxed escaping.
pub fn writeRecord(w: *std.Io.Writer, r: JobRecord) !void {
    try w.writeAll("{\"run\":");
    try writeString(w, r.run);
    try w.print(",\"index\":{d},\"sgbd\":", .{r.index});
    try writeString(w, r.sgbd);
    try w.writeAll(",\"job\":");
    try writeString(w, r.job);
    try w.writeAll(if (r.ok) ",\"ok\":true,\"error\":" else ",\"ok\":false,\"error\":");
    if (r.@"error") |e| {
        try w.print("{{\"code\":{d},\"text\":", .{e.code});
        try writeString(w, e.text);
        try w.writeByte('}');
    } else {
        try w.writeAll("null");
    }
    try w.writeAll(",\"sets\":");
    try writeSets(w, r.sets);
    try w.writeByte('}');
}

/// A record's `sets`, as the records' writer (Jsonl) writes them: also each row of `census
/// concepts --rows` and `ediabasd-run init-census` (dev/init_census.zig).
pub fn writeSets(w: *std.Io.Writer, sets: []const []const ResultValue) !void {
    try w.writeByte('[');
    for (sets, 0..) |set, i| {
        if (i > 0) try w.writeByte(',');
        try w.writeByte('[');
        for (set, 0..) |v, j| {
            if (j > 0) try w.writeByte(',');
            try w.writeAll("{\"name\":");
            try writeString(w, v.name);
            try w.writeAll(",\"type\":");
            try writeString(w, v.type);
            try w.writeAll(",\"value\":");
            switch (v.value) {
                .integer => |n| try w.print("{d}", .{n}),
                .real => |x| try writeReal(w, x),
                .text => |t| try writeString(w, t),
                .none => try w.writeAll("null"),
            }
            try w.writeAll(",\"formatted\":{");
            for (v.formatted, 0..) |f, k| {
                if (k > 0) try w.writeByte(',');
                try writeString(w, f.format);
                try w.writeByte(':');
                if (f.text) |t| try writeString(w, t) else try w.writeAll("null");
            }
            try w.writeAll("}}");
        }
        try w.writeByte(']');
    }
    try w.writeByte(']');
}

/// How System.Text.Json escapes a string: which BMP code points an encoder escapes, as
/// dev/golden/json-escaping.txt records them (written by dev/coverage.Tests/JsonEscapingTests.cs
/// from the very writers `coverage run` uses), and how it writes a quote. Every code point above
/// U+FFFF is escaped as a surrogate pair by both.
pub const Escaper = struct {
    ranges: []const Range,
    /// `\"` (relaxed) or `\u0022` (default).
    short_quote: bool,

    pub const Range = struct { from: u16, to: u16 };

    fn escapes(self: Escaper, cp: u21) bool {
        if (cp > 0xFFFF) return true;
        var lo: usize = 0;
        var hi: usize = self.ranges.len;
        while (lo < hi) {
            const mid = lo + (hi - lo) / 2;
            const r = self.ranges[mid];
            if (cp < r.from) hi = mid else if (cp > r.to) lo = mid + 1 else return true;
        }
        return false;
    }
};

/// The golden file's ranges of one writer (`calls` or `record`), read at compile time.
fn escapingRanges(comptime writer: []const u8) []const Escaper.Range {
    comptime {
        @setEvalBranchQuota(2_000_000);
        const text = @embedFile("json_escaping");
        const prefix = writer ++ " ";
        var n: usize = 0;
        var it = std.mem.splitScalar(u8, text, '\n');
        while (it.next()) |l| {
            if (std.mem.startsWith(u8, l, prefix)) n += 1;
        }
        var out: [n]Escaper.Range = undefined;
        var i: usize = 0;
        it = std.mem.splitScalar(u8, text, '\n');
        while (it.next()) |l| {
            if (!std.mem.startsWith(u8, l, prefix)) continue;
            const range = l[prefix.len..];
            const dash = std.mem.indexOfScalar(u8, range, '-') orelse @compileError("json-escaping.txt: bad range " ++ l);
            out[i] = .{ .from = std.fmt.parseInt(u16, range[0..dash], 16) catch @compileError(l), .to = std.fmt.parseInt(u16, range[dash + 1 ..], 16) catch @compileError(l) };
            if (i > 0 and out[i].from <= out[i - 1].to) @compileError("json-escaping.txt: ranges out of order at " ++ l);
            i += 1;
        }
        const final = out;
        return &final;
    }
}

/// JavaScriptEncoder.UnsafeRelaxedJsonEscaping, the records' encoder (Jsonl.Write).
pub const relaxed: Escaper = .{ .ranges = escapingRanges("record"), .short_quote = true };
/// JavaScriptEncoder.Default, the calls file's (Program.CallsOptions sets no encoder).
pub const default_encoder: Escaper = .{ .ranges = escapingRanges("calls"), .short_quote = false };

/// A string as System.Text.Json writes it with escaper `e`: backslash and \b \t \n \f \r short,
/// a quote as `e` writes it, any other code point the encoder escapes as \uXXXX (upper-case hex;
/// a surrogate pair above U+FFFF), everything else as UTF-8. Text that is not UTF-8 is
/// InvalidUtf8 (.NET would have read it as U+FFFD).
pub fn writeJsonString(w: *std.Io.Writer, s: []const u8, e: Escaper) !void {
    try w.writeByte('"');
    var i: usize = 0;
    while (i < s.len) {
        const n = std.unicode.utf8ByteSequenceLength(s[i]) catch return error.InvalidUtf8;
        if (i + n > s.len) return error.InvalidUtf8;
        const cp = std.unicode.utf8Decode(s[i..][0..n]) catch return error.InvalidUtf8;
        if (!e.escapes(cp)) {
            try w.writeAll(s[i..][0..n]);
        } else switch (cp) {
            '"' => try w.writeAll(if (e.short_quote) "\\\"" else "\\u0022"),
            '\\' => try w.writeAll("\\\\"),
            0x08 => try w.writeAll("\\b"),
            '\t' => try w.writeAll("\\t"),
            '\n' => try w.writeAll("\\n"),
            0x0C => try w.writeAll("\\f"),
            '\r' => try w.writeAll("\\r"),
            0x10000...0x10FFFF => {
                const v = cp - 0x10000;
                try w.print("\\u{X:0>4}\\u{X:0>4}", .{ 0xD800 + (v >> 10), 0xDC00 + (v & 0x3FF) });
            },
            else => try w.print("\\u{X:0>4}", .{cp}),
        }
        i += n;
    }
    try w.writeByte('"');
}

fn writeString(w: *std.Io.Writer, s: []const u8) !void {
    return writeJsonString(w, s, relaxed);
}

/// A double as System.Text.Json writes it: the shortest text that reads back the same, fixed
/// unless the decimal exponent is 17 or more or below -4 (then d.dddE+XX); not finite, as the
/// text the coverage runner writes in its place.
fn writeReal(w: *std.Io.Writer, x: f64) !void {
    if (std.math.isNan(x)) return w.writeAll("\"NaN\"");
    if (std.math.isInf(x)) return w.writeAll(if (x > 0) "\"Infinity\"" else "\"-Infinity\"");
    // Ryu's shortest digits, as d.ddde-x or d.ddde+x.
    var buf: [std.fmt.float.min_buffer_size]u8 = undefined;
    const sci = try std.fmt.float.render(&buf, x, .{ .mode = .scientific });
    const negative = sci[0] == '-';
    const e = std.mem.indexOfScalar(u8, sci, 'e') orelse return error.UnexpectedFloatText;
    const exponent = std.fmt.parseInt(i32, sci[e + 1 ..], 10) catch return error.UnexpectedFloatText;
    var digit_buf: [24]u8 = undefined;
    var n: usize = 0;
    for (sci[@intFromBool(negative)..e]) |c| {
        if (c == '.') continue;
        if (n == digit_buf.len) return error.UnexpectedFloatText;
        digit_buf[n] = c;
        n += 1;
    }
    const digits = digit_buf[0..n];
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

// Comparing

/// `coverage compare --exact`'s rule for two records of the same job: ok, the error's code and
/// text, the sets in order, each set's names in order as spelled, and per result its type, its
/// value (a result of type real as a double, whichever variant its number parsed to; anything
/// else exactly) and each formatted text, by format in any order (an absent format counts as a
/// null text). The C# pairs records by run and index and does not compare sgbd or job; this
/// compares run, index, sgbd and job too.
pub fn same(a: JobRecord, b: JobRecord) bool {
    if (!eql(a.run, b.run) or a.index != b.index or !eql(a.sgbd, b.sgbd) or !eql(a.job, b.job) or a.ok != b.ok) return false;
    if ((a.@"error" == null) != (b.@"error" == null)) return false;
    if (a.@"error") |ea| {
        const eb = b.@"error".?;
        if (ea.code != eb.code or !eql(ea.text, eb.text)) return false;
    }
    if (a.sets.len != b.sets.len) return false;
    for (a.sets, b.sets) |sa, sb| {
        if (sa.len != sb.len) return false;
        for (sa, sb) |va, vb| {
            if (!eql(va.name, vb.name) or !eql(va.type, vb.type)) return false;
            if (!sameValue(va, vb)) return false;
            if (!sameFormatted(va.formatted, vb.formatted) or !sameFormatted(vb.formatted, va.formatted)) return false;
        }
    }
    return true;
}

fn eql(a: []const u8, b: []const u8) bool {
    return std.mem.eql(u8, a, b);
}

/// A value as the record writes it: a real that is not finite is its text.
fn asWritten(v: Value) Value {
    return switch (v) {
        .real => |x| if (std.math.isNan(x)) .{ .text = "NaN" } else if (std.math.isInf(x)) .{ .text = if (x > 0) "Infinity" else "-Infinity" } else v,
        else => v,
    };
}

fn asDouble(v: Value) ?f64 {
    return switch (v) {
        .integer => |n| @floatFromInt(n),
        .real => |x| x,
        else => null,
    };
}

fn sameValue(a: ResultValue, b: ResultValue) bool {
    const x = asWritten(a.value);
    const y = asWritten(b.value);
    if (eql(a.type, "real")) {
        if (asDouble(x)) |dx| if (asDouble(y)) |dy| return dx == dy;
    }
    return switch (x) {
        .integer => |n| y == .integer and y.integer == n,
        .real => |r| y == .real and y.real == r,
        .text => |t| y == .text and eql(t, y.text),
        .none => y == .none,
    };
}

/// Every format of `a` has the same text in `b` (absent in `b`: null).
fn sameFormatted(a: []const Formatted, b: []const Formatted) bool {
    for (a) |fa| {
        const tb: ?[]const u8 = for (b) |fb| {
            if (eql(fa.format, fb.format)) break fb.text;
        } else null;
        if ((fa.text == null) != (tb == null)) return false;
        if (fa.text) |t| if (!eql(t, tb.?)) return false;
    }
    return true;
}

// The job list

pub const Setting = struct { name: []const u8, value: []const u8 };
/// One run of dev/coverage/jobs.json: a fresh engine on which its jobs run in order. formats are
/// `NAME=FORMAT` entries, config the engine's settings, volatile the result names written as
/// "<volatile>"; absent lists are empty. trace (default true) false: the run is executed and
/// recorded, but not traced, so it is in no steps file (fix_clock, whose steps hold the clock).
pub const CoverageRun = struct { run: []const u8, sgbd: []const u8, jobs: []const []const u8, formats: []const []const u8, config: []const Setting, note: ?[]const u8, @"volatile": []const []const u8, trace: bool };

const RawRun = struct {
    run: Text,
    sgbd: Text,
    jobs: TextList,
    formats: TextList = .{ .items = &.{} },
    config: std.json.ArrayHashMap(Text) = .{},
    note: ?Text = null,
    @"volatile": TextList = .{ .items = &.{} },
    /// A JSON boolean only (std.json's bool takes no other token).
    trace: bool = true,
};

/// The job list. Unlike the C#, which ignores them, an unknown key is refused (beside the top
/// level's "comment"), so a key this model does not know is noticed.
pub fn readJobList(arena: std.mem.Allocator, json: []const u8) ![]const CoverageRun {
    const raw = try std.json.parseFromSliceLeaky(struct { comment: ?Text = null, runs: []const RawRun }, arena, json, .{});
    const runs = try arena.alloc(CoverageRun, raw.runs.len);
    for (raw.runs, runs) |r, *run| {
        const config = try arena.alloc(Setting, r.config.map.count());
        for (r.config.map.keys(), r.config.map.values(), config) |k, v, *setting| setting.* = .{ .name = k, .value = v.text };
        run.* = .{
            .run = r.run.text,
            .sgbd = r.sgbd.text,
            .jobs = r.jobs.items,
            .formats = r.formats.items,
            .config = config,
            .note = if (r.note) |t| t.text else null,
            .@"volatile" = r.@"volatile".items,
            .trace = r.trace,
        };
    }
    return runs;
}

// Tests

const testing = std.testing;

test "job strings parse as the C# reads them" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();

    const bin = try parseJobString(a, "TEST_PARY#|12131415A1A2A3A4A5");
    try testing.expectEqualStrings("TEST_PARY", bin.job);
    try testing.expectEqual(null, bin.args);
    try testing.expectEqualSlices(u8, &.{ 0x12, 0x13, 0x14, 0x15, 0xA1, 0xA2, 0xA3, 0xA4, 0xA5 }, bin.args_binary.?);
    try testing.expectEqualStrings("", bin.results);
    try testing.expectEqual(null, bin.std_args);
    try testing.expectEqual(null, bin.sgbd);

    const empty_bin = try parseJobString(a, "TEST_PARY#|");
    try testing.expectEqual(null, empty_bin.args);
    try testing.expectEqual(0, empty_bin.args_binary.?.len);

    const both = try parseJobString(a, "TEST_SHMID#ARGS##STDARGS");
    try testing.expectEqualStrings("ARGS", both.args.?);
    try testing.expectEqual(null, both.args_binary);
    try testing.expectEqualStrings("", both.results);
    try testing.expectEqualStrings("STDARGS", both.std_args.?);
    try testing.expectEqual(null, both.std_args_binary);
    try testing.expectEqual(null, both.sgbd);

    const std_only = try parseJobString(a, "TEST_SHMID###STDARG1");
    try testing.expectEqualStrings("", std_only.args.?);
    try testing.expectEqualStrings("STDARG1", std_only.std_args.?);

    const full = try parseJobString(a, "JOB#A#R#S#dir/cmd_test2.prg");
    try testing.expectEqualStrings("JOB", full.job);
    try testing.expectEqualStrings("A", full.args.?);
    try testing.expectEqualStrings("R", full.results);
    try testing.expectEqualStrings("S", full.std_args.?);
    try testing.expectEqualStrings("cmd_test2", full.sgbd.?);

    const bare = try parseJobString(a, "_JOBS");
    try testing.expectEqualStrings("_JOBS", bare.job);
    try testing.expectEqual(null, bare.args);
    try testing.expectEqual(null, bare.args_binary);

    // A binary standard argument, lower-case hex, and a sixth part (ignored, as Split's extra parts are).
    const std_bin = try parseJobString(a, "J###|0aFf#base1.grp#extra");
    try testing.expectEqualSlices(u8, &.{ 0x0A, 0xFF }, std_bin.std_args_binary.?);
    try testing.expectEqual(null, std_bin.std_args);
    try testing.expectEqualStrings("base1", std_bin.sgbd.?);

    try testing.expectError(error.EmptyJobName, parseJobString(a, "#x"));
    try testing.expectError(error.EmptyJobName, parseJobString(a, ""));
    try testing.expectError(error.BadHex, parseJobString(a, "J#|1"));
    try testing.expectError(error.BadHex, parseJobString(a, "J#|0G"));
    try testing.expectError(error.BadHex, parseJobString(a, "J###|123"));
}

/// The golden file's lines, without the empty one after the last newline.
fn goldenLines(arena: std.mem.Allocator, text: []const u8) ![]const []const u8 {
    var lines: std.ArrayList([]const u8) = .empty;
    var it = std.mem.splitScalar(u8, text, '\n');
    while (it.next()) |line| {
        if (line.len > 0) try lines.append(arena, line);
    }
    return lines.toOwnedSlice(arena);
}

fn written(arena: std.mem.Allocator, r: JobRecord) ![]const u8 {
    var out: std.Io.Writer.Allocating = .init(arena);
    try writeRecord(&out.writer, r);
    return out.written();
}

test "every record of both golden files survives reading and writing" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const files = [_]struct { name: []const u8, text: []const u8 }{
        .{ .name = "coverage-offline.jsonl", .text = @embedFile("coverage_offline") },
        .{ .name = "coverage-replay.jsonl", .text = @embedFile("coverage_replay") },
    };
    for (files) |f| {
        const lines = try goldenLines(a, f.text);
        try testing.expectEqual(217, lines.len);
        for (lines, 1..) |line, n| {
            const r = readRecord(a, line) catch |e| {
                std.debug.print("{s} line {d}: {s}\n", .{ f.name, n, @errorName(e) });
                return e;
            };
            const w = try written(a, r);
            // What .NET wrote, byte for byte: the Zig runner can write the same file.
            testing.expectEqualStrings(line, w) catch |e| {
                std.debug.print("{s} line {d} is written differently\n", .{ f.name, n });
                return e;
            };
            try testing.expect(same(r, try readRecord(a, w)));
        }
    }
}

/// One record with one set holding `results`, in the golden files' spelling.
fn record(a: std.mem.Allocator, results: []const u8) !JobRecord {
    return readRecord(a, try std.fmt.allocPrint(a,
        \\{{"run":"r","index":0,"sgbd":"cmd_test1","job":"J","ok":true,"error":null,"sets":[[{s}]]}}
    , .{results}));
}

fn sameResults(a: std.mem.Allocator, x: []const u8, y: []const u8) !bool {
    return same(try record(a, x), try record(a, y));
}

test "same: a real compares as a number, a name by its exact spelling, sets in order" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const R =
        \\{{"name":"R","type":"real","value":{s},"formatted":{{}}}}
    ;
    const real = struct {
        fn f(al: std.mem.Allocator, v: []const u8) ![]const u8 {
            return std.fmt.allocPrint(al, R, .{v});
        }
    }.f;

    // A real as a double, whichever variant its number parsed to.
    try testing.expect(try sameResults(a, try real(a, "1E+20"), try real(a, "1e20")));
    try testing.expect(try sameResults(a, try real(a, "9"), try real(a, "9.0")));
    try testing.expect(!try sameResults(a, try real(a, "0.1"), try real(a, "0.10000000000000002")));
    // A non-finite real is written as text and compared as text.
    try testing.expect(try sameResults(a, try real(a, "\"NaN\""), try real(a, "\"NaN\"")));
    try testing.expect(!try sameResults(a, try real(a, "\"NaN\""), try real(a, "\"Infinity\"")));
    try testing.expect(!try sameResults(a, try real(a, "1"), try real(a, "\"1\"")));
    // Any other type as written: 1 and 1.0 differ.
    try testing.expect(!try sameResults(a,
        \\{"name":"X","type":"long","value":1,"formatted":{}}
    ,
        \\{"name":"X","type":"long","value":1.0,"formatted":{}}
    ));
    try testing.expect(!try sameResults(a,
        \\{"name":"X","type":"long","value":1,"formatted":{}}
    ,
        \\{"name":"X","type":"word","value":1,"formatted":{}}
    ));

    // Names in order and as spelled.
    const x =
        \\{"name":"X","type":"long","value":1,"formatted":{}}
    ;
    const y =
        \\{"name":"Y","type":"long","value":2,"formatted":{}}
    ;
    const xy = x ++ "," ++ y;
    try testing.expect(try sameResults(a, xy, xy));
    try testing.expect(!try sameResults(a, xy, y ++ "," ++ x));
    try testing.expect(!try sameResults(a,
        \\{"name":"Done","type":"text","value":"","formatted":{}}
    ,
        \\{"name":"DONE","type":"text","value":"","formatted":{}}
    ));
    try testing.expect(!try sameResults(a, xy, x));

    // Formatted texts by format, in any order; an absent format counts as a null text.
    try testing.expect(try sameResults(a,
        \\{"name":"X","type":"long","value":1,"formatted":{"D":"1","T":null}}
    ,
        \\{"name":"X","type":"long","value":1,"formatted":{"D":"1"}}
    ));
    try testing.expect(try sameResults(a,
        \\{"name":"X","type":"long","value":1,"formatted":{"D":"1","X":"01"}}
    ,
        \\{"name":"X","type":"long","value":1,"formatted":{"X":"01","D":"1"}}
    ));
    try testing.expect(!try sameResults(a,
        \\{"name":"X","type":"long","value":1,"formatted":{"D":"1"}}
    ,
        \\{"name":"X","type":"long","value":1,"formatted":{"D":"01"}}
    ));

    // Sets in order: two sets swapped differ.
    const two = try readRecord(a,
        \\{"run":"r","index":0,"sgbd":"s","job":"J","ok":true,"error":null,"sets":[[{"name":"X","type":"long","value":1,"formatted":{}}],[{"name":"Y","type":"long","value":2,"formatted":{}}]]}
    );
    const swapped = try readRecord(a,
        \\{"run":"r","index":0,"sgbd":"s","job":"J","ok":true,"error":null,"sets":[[{"name":"Y","type":"long","value":2,"formatted":{}}],[{"name":"X","type":"long","value":1,"formatted":{}}]]}
    );
    try testing.expect(same(two, two));
    try testing.expect(!same(two, swapped));

    // The error: its code and its exact text.
    const failed =
        \\{"run":"r","index":0,"sgbd":"s","job":"J","ok":false,"error":{"code":71,"text":"BIP-0011: REAL ERROR"},"sets":[]}
    ;
    const reworded =
        \\{"run":"r","index":0,"sgbd":"s","job":"J","ok":false,"error":{"code":71,"text":"BIP-0011: Real error"},"sets":[]}
    ;
    const none =
        \\{"run":"r","index":0,"sgbd":"s","job":"J","ok":false,"error":null,"sets":[]}
    ;
    try testing.expect(same(try readRecord(a, failed), try readRecord(a, failed)));
    try testing.expect(!same(try readRecord(a, failed), try readRecord(a, reworded)));
    try testing.expect(!same(try readRecord(a, failed), try readRecord(a, none)));
}

test "a record is written as .NET writes it: relaxed escaping, a real as System.Text.Json spells it" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();

    // Each text's bytes as .NET's UnsafeRelaxedJsonEscaping writes them (checked with dotnet 10):
    // the Win1252 repertoire plain but for controls, U+007F to U+00A0, quote and backslash.
    const sets = [_][]const ResultValue{&.{
        .{ .name = "T", .type = "text", .value = .{ .text = "<ECU>\"\\\x08\t\n\x0c\r\x01\x1f\x7f\u{81}\u{a0}\u{ff}\u{20ac}\u{2122}\u{2028}\u{1f600}" }, .formatted = &.{ .{ .format = "T", .text = "x" }, .{ .format = "-T", .text = null } } },
        .{ .name = "N", .type = "real", .value = .{ .real = std.math.nan(f64) }, .formatted = &.{} },
        .{ .name = "I", .type = "real", .value = .{ .real = -std.math.inf(f64) }, .formatted = &.{} },
        .{ .name = "E", .type = "real", .value = .{ .real = -1.2e308 }, .formatted = &.{} },
        .{ .name = "Y", .type = "binary", .value = .none, .formatted = &.{} },
        .{ .name = "L", .type = "long", .value = .{ .integer = -5 }, .formatted = &.{} },
    }};
    const r: JobRecord = .{ .run = "r", .index = 3, .sgbd = "cmd_test1", .job = "J#|A1", .ok = false, .@"error" = .{ .code = 71, .text = "BIP-0011: REAL ERROR" }, .sets = &sets };
    try testing.expectEqualStrings(
        \\{"run":"r","index":3,"sgbd":"cmd_test1","job":"J#|A1","ok":false,"error":{"code":71,"text":"BIP-0011: REAL ERROR"},"sets":[[{"name":"T","type":"text","value":"<ECU>\"\\\b\t\n\f\r\u0001\u001F\u007F\u0081\u00A0
    ++ "\u{ff}\u{20ac}\u{2122}" ++
        \\\u2028\uD83D\uDE00","formatted":{"T":"x","-T":null}},{"name":"N","type":"real","value":"NaN","formatted":{}},{"name":"I","type":"real","value":"-Infinity","formatted":{}},{"name":"E","type":"real","value":-1.2E+308,"formatted":{}},{"name":"Y","type":"binary","value":null,"formatted":{}},{"name":"L","type":"long","value":-5,"formatted":{}}]]}
    , try written(a, r));

    // System.Text.Json's text for each double in dev/golden/numeric-cases.json.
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

test "the job list names 217 jobs in 125 runs" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const runs = try readJobList(a, @embedFile("coverage_jobs"));
    try testing.expectEqual(125, runs.len);
    var jobs: usize = 0;
    for (runs) |run| {
        for (run.jobs) |j| _ = try parseJobString(a, j);
        jobs += run.jobs.len;
    }
    try testing.expectEqual(217, jobs);
    try testing.expectEqualStrings("results10", runs[0].run);
    try testing.expectEqualStrings("cmd_test1", runs[0].sgbd);
    try testing.expectEqualStrings("CFGSG_ECUPATH_Y", runs[0].@"volatile"[0]);
    try testing.expect(runs[0].note != null);
}

test "the job list refuses a trace key that is not a boolean" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const runs = try readJobList(a,
        \\{"runs":[{"run":"a","sgbd":"s","jobs":["J"]},{"run":"b","sgbd":"s","jobs":["J"],"trace":false},{"run":"c","sgbd":"s","jobs":["J"],"trace":true}]}
    );
    try testing.expectEqual(3, runs.len);
    try testing.expect(runs[0].trace);
    try testing.expect(!runs[1].trace);
    try testing.expect(runs[2].trace);
    for ([_][]const u8{
        \\{"runs":[{"run":"a","sgbd":"s","jobs":["J"],"trace":"false"}]}
        ,
        \\{"runs":[{"run":"a","sgbd":"s","jobs":["J"],"trace":0}]}
        ,
        \\{"runs":[{"run":"a","sgbd":"s","jobs":["J"],"trace":null}]}
        ,
        \\{"runs":[{"run":"a","sgbd":"s","jobs":["J"],"trace":[]}]}
        ,
    }) |json| {
        try testing.expectError(error.UnexpectedToken, readJobList(a, json));
    }
}

test "a record that is not as written is refused" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const good =
        \\{"run":"r","index":0,"sgbd":"s","job":"J","ok":true,"error":null,"sets":[[{"name":"X","type":"long","value":1,"formatted":{"D":"1"}}]]}
    ;
    _ = try readRecord(a, good);
    // A string field from an array of byte values, a number as a string, an unknown key, a
    // duplicate format, a value that is an object, trailing text.
    try testing.expectError(error.UnexpectedToken, readRecord(a,
        \\{"run":[114],"index":0,"sgbd":"s","job":"J","ok":true,"error":null,"sets":[]}
    ));
    try testing.expectError(error.UnexpectedToken, readRecord(a,
        \\{"run":"r","index":"0","sgbd":"s","job":"J","ok":true,"error":null,"sets":[]}
    ));
    try testing.expectError(error.UnknownField, readRecord(a,
        \\{"run":"r","index":0,"sgbd":"s","job":"J","ok":true,"error":null,"sets":[],"x":1}
    ));
    try testing.expectError(error.DuplicateField, readRecord(a,
        \\{"run":"r","index":0,"sgbd":"s","job":"J","ok":true,"error":null,"sets":[[{"name":"X","type":"long","value":1,"formatted":{"D":"1","D":"2"}}]]}
    ));
    try testing.expectError(error.UnexpectedToken, readRecord(a,
        \\{"run":"r","index":0,"sgbd":"s","job":"J","ok":true,"error":null,"sets":[[{"name":"X","type":"long","value":{},"formatted":{}}]]}
    ));
    try testing.expectError(error.SyntaxError, readRecord(a, good ++ "x"));
}

test "both JSON writers give .NET's text for every case of json-escaping.txt" {
    // dev/golden/json-escaping.txt (JsonEscapingTests.cs): each case's string, then the calls
    // writer's text (the default encoder) and the record writer's (relaxed), as .NET wrote them.
    // Every ASCII character, a sample beyond it, and a mixed string. The two lone surrogates are
    // left out: UTF-8 cannot hold one, so no job list or SGBD text gives this writer one.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    // The ranges as measured from .NET 10's encoders: 9 for the default, 345 for the relaxed.
    try testing.expectEqual(9, default_encoder.ranges.len);
    try testing.expectEqual(345, relaxed.ranges.len);
    var cases: usize = 0;
    var skipped: usize = 0;
    var lines = std.mem.splitScalar(u8, @embedFile("json_escaping"), '\n');
    while (lines.next()) |l| {
        if (!std.mem.startsWith(u8, l, "case ")) continue;
        var fields = std.mem.splitScalar(u8, l["case ".len..], '\t');
        const hex = fields.next().?;
        const calls = fields.next().?;
        const rec = fields.next().?;
        try testing.expectEqual(null, fields.next());
        const units = try a.alloc(u16, hex.len / 4);
        for (units, 0..) |*u, k| u.* = try std.fmt.parseInt(u16, hex[k * 4 ..][0..4], 16);
        const utf8 = std.unicode.utf16LeToUtf8Alloc(a, units) catch |e| switch (e) {
            error.DanglingSurrogateHalf, error.ExpectedSecondSurrogateHalf, error.UnexpectedSecondSurrogateHalf => {
                skipped += 1;
                continue;
            },
            else => return e,
        };
        for ([_]struct { Escaper, []const u8 }{ .{ default_encoder, calls }, .{ relaxed, rec } }) |k| {
            var out: std.Io.Writer.Allocating = .init(a);
            try writeJsonString(&out.writer, utf8, k[0]);
            testing.expectEqualStrings(k[1], out.written()) catch |e| {
                std.debug.print("case {s}\n", .{hex});
                return e;
            };
        }
        cases += 1;
    }
    try testing.expectEqual(143, cases);
    try testing.expectEqual(2, skipped);
    var out: std.Io.Writer.Allocating = .init(a);
    try testing.expectError(error.InvalidUtf8, writeJsonString(&out.writer, "\xff", relaxed));
}
