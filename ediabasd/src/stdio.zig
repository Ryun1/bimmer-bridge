//! JSON lines on stdin and stdout, as reference/engine/ediabasd-net/StdioServer.cs: a request
//! `{"id", "method", "params"}` per line, a response `{"id", "ok", "result"}` or
//! `{"id", "ok", "error": {"code", "message", "details"}}` per line, flushed. A line that is
//! not a request gets `bad_request` with `"id": null` (or the id, once it could be read), and
//! the server carries on. A line ends at `\n`, `\r` or `\r\n`, as TextReader.ReadLine reads.

const std = @import("std");
const audit = @import("audit.zig");
const config = @import("config.zig");
const describe = @import("describe.zig");
const front_mod = @import("front.zig");
const Allocator = std.mem.Allocator;
const Value = std.json.Value;

/// RequestParsing.MaxBodyBytes: the longest request line, in bytes.
pub const max_line = 64 * 1024;

/// JsonDocument's default MaxDepth.
const max_depth = 64;

const not_a_request = "each line must be one JSON object: {\"id\", \"method\", \"params\"}.";

/// StdioServer.StuckExitCode: a job did not stop; the process exits so a fresh one is started.
pub const exit_stuck = 3;

/// Serves until end of input; returns the process exit code: 0, or `exit_stuck` once a request
/// left the front stuck (ruling P5-R18): that request is answered, a refusal is latched from
/// the cable once more, the reference's warning goes to stderr and nothing more is read. A
/// line is held in a buffer of `max_line` bytes: a longer one is read past, never kept whole.
pub fn run(gpa: Allocator, front: *front_mod.Front, in: *std.Io.Reader, out: *std.Io.Writer) !u8 {
    const buf = try gpa.alloc(u8, max_line);
    defer gpa.free(buf);
    var lines: Lines = .{ .in = in, .buf = buf };
    while (try lines.next()) |line| {
        if (line.blank) continue;
        var arena = std.heap.ArenaAllocator.init(gpa);
        defer arena.deinit();
        const a = arena.allocator();
        // The stuck check comes before the line's error: an answer that cannot be made (no
        // memory) or written still leaves the latch backstop and exit 3 to a stuck request.
        const answered = answerLine(a, front, line, out);
        if (front.stuck()) {
            // StdioServer.cs:31-38.
            front.latchIfRefused();
            front.warn("a job did not stop after Break; exiting so a fresh ediabasd is started", .{});
            return exit_stuck;
        }
        try answered;
    }
    return 0;
}

/// One line's answer, made and written.
fn answerLine(arena: Allocator, front: *front_mod.Front, line: Line, out: *std.Io.Writer) !void {
    const answer = if (line.too_long)
        Answer{ .id = .null, .response = try bad(arena, std.fmt.comptimePrint("a request line must be at most {d} bytes.", .{max_line})) }
    else
        try handleLine(arena, front, line.text);
    return write(arena, out, answer);
}

const Line = struct { text: []const u8, too_long: bool, blank: bool };

/// Reads lines from `in` into `buf`, keeping at most buf.len bytes of each.
const Lines = struct {
    in: *std.Io.Reader,
    buf: []u8,
    /// The last line ended at `\r`: a `\n` right after it ends nothing.
    skip_lf: bool = false,

    fn next(self: *Lines) std.Io.Reader.Error!?Line {
        var len: usize = 0;
        var too_long = false;
        var blank = true;
        var started = false;
        while (true) {
            const chunk = self.in.peekGreedy(1) catch |e| switch (e) {
                error.EndOfStream => {
                    if (!started) return null;
                    return .{ .text = self.buf[0..len], .too_long = too_long, .blank = blank };
                },
                error.ReadFailed => return error.ReadFailed,
            };
            if (self.skip_lf) {
                self.skip_lf = false;
                if (chunk[0] == '\n') {
                    self.in.toss(1);
                    continue;
                }
            }
            started = true;
            const end = std.mem.indexOfAny(u8, chunk, "\r\n");
            const part = chunk[0 .. end orelse chunk.len];
            for (part) |c| {
                if (!std.ascii.isWhitespace(c)) blank = false;
            }
            if (!too_long) {
                if (len + part.len > self.buf.len) {
                    too_long = true;
                } else {
                    @memcpy(self.buf[len..][0..part.len], part);
                    len += part.len;
                }
            }
            if (end) |i| {
                self.skip_lf = chunk[i] == '\r';
                self.in.toss(i + 1);
                return .{ .text = self.buf[0..len], .too_long = too_long, .blank = blank };
            }
            self.in.toss(chunk.len);
        }
    }
};

const Answer = struct { id: Value, response: front_mod.Response };

/// StdioServer.HandleLine.
fn handleLine(arena: Allocator, front: *front_mod.Front, line: []const u8) Allocator.Error!Answer {
    if (tooDeep(arena, line)) return .{ .id = .null, .response = try bad(arena, not_a_request) };
    // Numbers are kept as written, so the id is echoed exactly; a key given twice is read as
    // its last value, as JsonElement.TryGetProperty reads it.
    // A lone surrogate escape is read here as U+FFFD, at the same offsets, so the line is a
    // request and job's and jobs' parser is given the line's own text, which it judges as the
    // reference's does. Elsewhere (method, id, a root key, other methods' params) this is not
    // the reference's reading: its process ends, or it answers internal_error (README D64).
    const readable = try withoutLoneSurrogates(arena, line);
    const root = std.json.parseFromSliceLeaky(Value, arena, readable, .{ .duplicate_field_behavior = .use_last, .parse_numbers = false }) catch |e| switch (e) {
        error.OutOfMemory => return error.OutOfMemory,
        else => return .{ .id = .null, .response = try bad(arena, not_a_request) },
    };
    const o = switch (root) {
        .object => |o| o,
        else => return .{ .id = .null, .response = try bad(arena, not_a_request) },
    };
    const id = o.get("id") orelse .null;
    for (o.keys()) |key| {
        if (!std.mem.eql(u8, key, "id") and !std.mem.eql(u8, key, "method") and !std.mem.eql(u8, key, "params")) {
            const message = try std.fmt.allocPrint(arena, "unknown key \"{s}\" in the request.", .{try audit.neutralise(arena, key)});
            return .{ .id = id, .response = try bad(arena, message) };
        }
    }
    const method = o.get("method") orelse return .{ .id = id, .response = try bad(arena, "method is required (a string).") };
    if (method != .string) return .{ .id = id, .response = try bad(arena, "method is required (a string).") };
    return .{ .id = id, .response = try front.handle(arena, method.string, o.get("params"), try rawParams(arena, readable, line)) };
}

/// The text of the request's `params` member as the line holds it (the last, when given twice,
/// as the parse above reads it), which `job` and `jobs` parse as the reference parses the
/// params' raw text (Front.Body); null when absent. Called on a line that parsed.
fn rawParams(arena: Allocator, readable: []const u8, line: []const u8) Allocator.Error!?[]const u8 {
    var scanner = std.json.Scanner.initCompleteInput(arena, readable);
    defer scanner.deinit();
    const first = scanner.next() catch |e| return scanFailed(e);
    if (first != .object_begin) return null;
    var found: ?[]const u8 = null;
    while (true) {
        const token = scanner.nextAllocMax(arena, .alloc_if_needed, readable.len) catch |e| return scanFailed(e);
        const key = switch (token) {
            .string, .allocated_string => |k| k,
            else => return found,
        };
        const from = scanner.cursor;
        scanner.skipValue() catch |e| return scanFailed(e);
        if (std.mem.eql(u8, key, "params")) found = std.mem.trim(u8, line[from..scanner.cursor], " \t\r\n:");
    }
}

fn scanFailed(e: anyerror) Allocator.Error!?[]const u8 {
    return if (e == error.OutOfMemory) error.OutOfMemory else null;
}

/// `line` with each `\u` escape of a lone surrogate (a high one not followed by a low one's
/// escape, or a low one not after a high one) written `\ufffd`: the same length, so offsets
/// into one are offsets into the other. `line` itself when it holds none.
fn withoutLoneSurrogates(arena: Allocator, line: []const u8) Allocator.Error![]const u8 {
    var out: ?[]u8 = null;
    var in_string = false;
    var i: usize = 0;
    while (i < line.len) : (i += 1) {
        const c = line[i];
        if (!in_string) {
            if (c == '"') in_string = true;
            continue;
        }
        if (c == '"') {
            in_string = false;
            continue;
        }
        if (c != '\\' or i + 1 >= line.len) continue;
        if (line[i + 1] != 'u') {
            i += 1;
            continue;
        }
        const unit = escapeUnit(line, i) orelse {
            i += 1;
            continue;
        };
        const high = unit >= 0xD800 and unit <= 0xDBFF;
        const low = unit >= 0xDC00 and unit <= 0xDFFF;
        if (high) {
            if (escapeUnit(line, i + 6)) |next| if (next >= 0xDC00 and next <= 0xDFFF) {
                i += 11;
                continue;
            };
        }
        if (high or low) {
            const o = out orelse blk: {
                const copy = try arena.dupe(u8, line);
                out = copy;
                break :blk copy;
            };
            @memcpy(o[i .. i + 6], "\\ufffd");
        }
        i += 5;
    }
    return out orelse line;
}

/// The code unit of the `\uXXXX` escape at `i`, or null.
fn escapeUnit(line: []const u8, i: usize) ?u16 {
    if (i + 6 > line.len or line[i] != '\\' or line[i + 1] != 'u') return null;
    return std.fmt.parseInt(u16, line[i + 2 .. i + 6], 16) catch null;
}

/// Whether `line` nests arrays and objects deeper than JsonDocument reads. Text that does not
/// scan is left to the parser to refuse.
fn tooDeep(arena: Allocator, line: []const u8) bool {
    var scanner = std.json.Scanner.initCompleteInput(arena, line);
    defer scanner.deinit();
    var depth: usize = 0;
    while (true) {
        const token = scanner.next() catch return false;
        switch (token) {
            .object_begin, .array_begin => {
                depth += 1;
                if (depth > max_depth) return true;
            },
            .object_end, .array_end => depth -|= 1,
            .end_of_document => return false,
            else => {},
        }
    }
}

/// RequestParsing.Bad("request", message).
fn bad(arena: Allocator, message: []const u8) Allocator.Error!front_mod.Response {
    var details: std.json.ObjectMap = .empty;
    try details.put(arena, "parameter", .{ .string = "request" });
    return .{ .body = .{ .failure = .{ .code = "bad_request", .message = message, .details = .{ .object = details } } } };
}

/// One response line, flushed: `sent` last, when the answer has one (job and jobs, S5).
fn write(arena: Allocator, out: *std.Io.Writer, answer: Answer) !void {
    var o: std.json.ObjectMap = .empty;
    try o.put(arena, "id", answer.id);
    switch (answer.response.body) {
        .ok => |result| {
            try o.put(arena, "ok", .{ .bool = true });
            try o.put(arena, "result", result);
        },
        .failure => |f| {
            try o.put(arena, "ok", .{ .bool = false });
            try o.put(arena, "error", try errorValue(arena, f));
        },
    }
    if (answer.response.sent) |sent| try o.put(arena, "sent", sent);
    try writeJson(arena, .{ .object = o }, .{}, out);
    try out.writeByte('\n');
    try out.flush();
}

/// Writes `v` as JSON with every string and every key a JSON string: one that is not UTF-8 (a
/// process or file name, a path from argv or the environment) has each ill-formed sequence
/// replaced by U+FFFD, by maximal subparts, as .NET's UTF8Encoding decodes it. std.json would
/// write it as an array of byte values. Every answer, `serve`'s and the command line's, is
/// written through here.
pub fn writeJson(arena: Allocator, v: Value, options: std.json.Stringify.Options, out: *std.Io.Writer) !void {
    // Nearly every answer is UTF-8 throughout: it is written as it is, and only a value that
    // holds an ill-formed string or key is copied.
    const w = if (isWellFormed(v)) v else try wellFormed(arena, v);
    try std.json.Stringify.value(w, options, out);
}

/// Whether every string and key of `v` is well-formed UTF-8: wellFormed would keep them all.
fn isWellFormed(v: Value) bool {
    switch (v) {
        .string => |s| return std.unicode.utf8ValidateSlice(s),
        .array => |items| {
            for (items.items) |item| {
                if (!isWellFormed(item)) return false;
            }
            return true;
        },
        .object => |o| {
            var it = o.iterator();
            while (it.next()) |e| {
                if (!std.unicode.utf8ValidateSlice(e.key_ptr.*) or !isWellFormed(e.value_ptr.*)) return false;
            }
            return true;
        },
        .null, .bool, .integer, .float, .number_string => return true,
    }
}

/// `v` with every string and key well-formed UTF-8; well-formed ones are kept as they are.
fn wellFormed(arena: Allocator, v: Value) Allocator.Error!Value {
    switch (v) {
        .string => |s| return .{ .string = try wellFormedText(arena, s) },
        .array => |items| {
            var copy = try std.json.Array.initCapacity(arena, items.items.len);
            for (items.items) |item| copy.appendAssumeCapacity(try wellFormed(arena, item));
            return .{ .array = copy };
        },
        .object => |o| {
            var copy: std.json.ObjectMap = .empty;
            try copy.ensureTotalCapacity(arena, o.count());
            var it = o.iterator();
            while (it.next()) |e| try copy.put(arena, try wellFormedText(arena, e.key_ptr.*), try wellFormed(arena, e.value_ptr.*));
            return .{ .object = copy };
        },
        .null, .bool, .integer, .float, .number_string => return v,
    }
}

fn wellFormedText(arena: Allocator, s: []const u8) Allocator.Error![]const u8 {
    if (std.unicode.utf8ValidateSlice(s)) return s;
    return std.fmt.allocPrint(arena, "{f}", .{std.unicode.fmtUtf8(s)});
}

/// ErrorDetail: `{ code, message, details }`.
pub fn errorValue(arena: Allocator, f: describe.Failure) Allocator.Error!Value {
    var e: std.json.ObjectMap = .empty;
    try e.put(arena, "code", .{ .string = f.code });
    try e.put(arena, "message", .{ .string = f.message });
    try e.put(arena, "details", f.details);
    return .{ .object = e };
}

// ---- tests ---------------------------------------------------------------------------------

const testing = std.testing;

/// A Front over a temp folder (an empty Ecu folder), and `serve` to run input through it.
const Fixture = struct {
    tmp: testing.TmpDir,
    arena: std.heap.ArenaAllocator,
    front: front_mod.Front,
    log: std.Io.Writer.Allocating,

    fn init() !*Fixture {
        return initWith(.{ .cable = unused_cable.cable() }, testing.allocator);
    }

    /// A front given `options`, allocating with `gpa` (a stuck front frees nothing, so a stuck
    /// test gives one that does not count leaks).
    fn initWith(options: front_mod.Options, gpa: Allocator) !*Fixture {
        const f = try testing.allocator.create(Fixture);
        errdefer testing.allocator.destroy(f);
        f.tmp = testing.tmpDir(.{});
        f.arena = std.heap.ArenaAllocator.init(testing.allocator);
        const a = f.arena.allocator();
        const root = try f.tmp.dir.realPathFileAlloc(testing.io, ".", a);
        try f.tmp.dir.createDirPath(testing.io, "ecu");
        const config_path = try std.fs.path.join(a, &.{ root, "config.json" });
        const text = try std.fmt.allocPrint(a, "{{\"ecuPath\": \"{s}/ecu\", \"port\": \"/dev/does-not-exist-ediabasd\"}}", .{root});
        try std.Io.Dir.cwd().writeFile(testing.io, .{ .sub_path = config_path, .data = text });
        const env: config.Env = .{ .home = root, .xdg_state_home = try std.fs.path.join(a, &.{ root, "state" }) };
        const cfg = switch (try config.load(testing.io, a, config_path, env)) {
            .ok => |c| c,
            .errors => return error.ConfigError,
        };
        f.front = try front_mod.Front.init(testing.io, gpa, cfg, env, "zig-stdio", options);
        f.log = .init(testing.allocator);
        f.front.logTo(&f.log.writer);
        return f;
    }

    fn deinit(f: *Fixture) void {
        f.front.deinit();
        f.log.deinit();
        f.tmp.cleanup();
        f.arena.deinit();
        testing.allocator.destroy(f);
    }

    /// The response lines for `input`, each parsed.
    fn serve(f: *Fixture, input: []const u8) ![]const Value {
        var in: std.Io.Reader = .fixed(input);
        const got = try f.serveFrom(&in);
        try testing.expectEqual(@as(u8, 0), got.code);
        return got.lines;
    }

    fn serveFrom(f: *Fixture, in: *std.Io.Reader) !struct { code: u8, lines: []const Value } {
        var out: std.Io.Writer.Allocating = .init(f.arena.allocator());
        const code = try run(testing.allocator, &f.front, in, &out.writer);
        const text = out.written();
        if (text.len > 0) try testing.expect(text[text.len - 1] == '\n');
        var lines: std.ArrayList(Value) = .empty;
        var it = std.mem.splitScalar(u8, text, '\n');
        while (it.next()) |line| {
            if (line.len == 0) continue;
            try lines.append(f.arena.allocator(), try std.json.parseFromSliceLeaky(Value, f.arena.allocator(), line, .{}));
        }
        return .{ .code = code, .lines = lines.items };
    }
};

fn get(v: Value, key: []const u8) !Value {
    if (v != .object) return error.NotAnObject;
    return v.object.get(key) orelse error.MissingKey;
}

fn expectKeys(want: []const []const u8, v: Value) !void {
    if (v != .object) return error.NotAnObject;
    const keys = v.object.keys();
    try testing.expectEqual(want.len, keys.len);
    for (want, keys) |w, k| try testing.expectEqualStrings(w, k);
}

fn expectBadRequest(message: []const u8, line: Value) !void {
    try expectKeys(&.{ "id", "ok", "error" }, line);
    try testing.expect(!(try get(line, "ok")).bool);
    const e = try get(line, "error");
    try expectKeys(&.{ "code", "message", "details" }, e);
    try testing.expectEqualStrings("bad_request", (try get(e, "code")).string);
    try testing.expectEqualStrings(message, (try get(e, "message")).string);
}

test "each request gets one line with its id, whatever JSON value the id is" {
    const f = try Fixture.init();
    defer f.deinit();
    const lines = try f.serve(
        \\{"id": 1, "method": "health"}
        \\{"id": "b", "method": "ecus", "params": {}}
        \\{"id": {"n": [1, 2.50]}, "method": "health", "params": null}
        \\{"method": "health"}
        \\
    );
    try testing.expectEqual(4, lines.len);
    try expectKeys(&.{ "id", "ok", "result" }, lines[0]);
    try testing.expectEqual(@as(i64, 1), (try get(lines[0], "id")).integer);
    try testing.expect((try get(lines[0], "ok")).bool);
    try testing.expectEqualStrings("ediabasd-zig", (try get(try get(lines[0], "result"), "engine")).string);
    try testing.expectEqualStrings("b", (try get(lines[1], "id")).string);
    try testing.expectEqual(@as(i64, 0), (try get(try get(lines[1], "result"), "count")).integer);
    const id = try get(lines[2], "id");
    try testing.expectEqual(@as(i64, 2), @as(i64, @intCast((try get(id, "n")).array.items.len)));
    try testing.expect((try get(lines[3], "id")) == .null);
    try testing.expect((try get(lines[3], "ok")).bool);
}

test "the id is echoed exactly as written" {
    const f = try Fixture.init();
    defer f.deinit();
    var in: std.Io.Reader = .fixed("{\"id\": 12345678901234567890.50, \"method\": \"job\"}\n");
    var out: std.Io.Writer.Allocating = .init(testing.allocator);
    defer out.deinit();
    _ = try run(testing.allocator, &f.front, &in, &out.writer);
    try testing.expect(std.mem.startsWith(u8, out.written(), "{\"id\":12345678901234567890.50,\"ok\":false,\"error\":{\"code\":\"bad_request\","));
}

test "a line that is not a request is bad_request and the next line is still answered" {
    const f = try Fixture.init();
    defer f.deinit();
    const lines = try f.serve(
        \\not json
        \\{"id": 1, "method": "health"}
        \\[1]
        \\{"id": 2, "method": "health", "extra": 1}
        \\{"id": 3}
        \\{"id": 4, "method": 5}
        \\{"id": 5, "method": "health", "params": {"x": 1}}
        \\{"id": 6, "method": "health"}
        \\
    );
    try testing.expectEqual(8, lines.len);
    try expectBadRequest(not_a_request, lines[0]);
    try testing.expect((try get(lines[0], "id")) == .null);
    try testing.expectEqualStrings("request", (try get(try get(try get(lines[0], "error"), "details"), "parameter")).string);
    try testing.expect((try get(lines[1], "ok")).bool);
    try expectBadRequest(not_a_request, lines[2]);
    try testing.expect((try get(lines[2], "id")) == .null);
    try expectBadRequest("unknown key \"extra\" in the request.", lines[3]);
    try testing.expectEqual(@as(i64, 2), (try get(lines[3], "id")).integer);
    try expectBadRequest("method is required (a string).", lines[4]);
    try testing.expectEqual(@as(i64, 3), (try get(lines[4], "id")).integer);
    try expectBadRequest("method is required (a string).", lines[5]);
    try expectBadRequest("unknown parameter \"x\".", lines[6]);
    try testing.expectEqual(@as(i64, 5), (try get(lines[6], "id")).integer);
    try testing.expect((try get(lines[7], "ok")).bool);
}

test "a line over 65536 bytes is bad_request, unread, and the next line is answered" {
    const f = try Fixture.init();
    defer f.deinit();
    const a = f.arena.allocator();
    const long_request = try std.fmt.allocPrint(a, "{{\"id\": 1, \"method\": \"health\", \"params\": {{\"x\": \"{s}\"}}}}", .{"a" ** 70000});
    const at_limit = try std.fmt.allocPrint(a, "{{\"id\": 2, \"method\": \"ecus\", \"params\": {{\"filter\": \"a\"}}{s}}}", .{" " ** (65536 - 54)});
    try testing.expectEqual(65536, at_limit.len);
    const input = try std.mem.concat(a, u8, &.{ long_request, "\n", at_limit, "\r\n", "{\"id\": 3, \"method\": \"health\"}\n" });
    const lines = try f.serve(input);
    try testing.expectEqual(3, lines.len);
    try expectBadRequest("a request line must be at most 65536 bytes.", lines[0]);
    try testing.expect((try get(lines[0], "id")) == .null);
    try testing.expectEqual(@as(i64, 2), (try get(lines[1], "id")).integer);
    try testing.expect((try get(lines[1], "ok")).bool);
    try testing.expectEqual(@as(i64, 3), (try get(lines[2], "id")).integer);
}

test "blank lines are skipped, CR LF ends a line, and a last line without a newline is answered" {
    const f = try Fixture.init();
    defer f.deinit();
    const lines = try f.serve("\n   \n\t\r\n{\"id\": 1, \"method\": \"health\"}\r\n\n{\"id\": 2, \"method\": \"health\"}");
    try testing.expectEqual(2, lines.len);
    try testing.expectEqual(@as(i64, 1), (try get(lines[0], "id")).integer);
    try testing.expectEqual(@as(i64, 2), (try get(lines[1], "id")).integer);
}

test "JSON nested deeper than 64 is not a request" {
    const f = try Fixture.init();
    defer f.deinit();
    const deep = "{\"id\": " ++ "[" ** 64 ++ "]" ** 64 ++ ", \"method\": \"health\"}\n";
    const ok_depth = "{\"id\": " ++ "[" ** 63 ++ "]" ** 63 ++ ", \"method\": \"health\"}\n";
    const lines = try f.serve(deep ++ ok_depth);
    try expectBadRequest(not_a_request, lines[0]);
    try testing.expect((try get(lines[1], "ok")).bool);
}

test "end of input returns 0 with nothing written" {
    const f = try Fixture.init();
    defer f.deinit();
    try testing.expectEqual(0, (try f.serve("")).len);
}

test "requests are audited, lines that are not requests are not" {
    const f = try Fixture.init();
    defer f.deinit();
    _ = try f.serve("not json\n{\"id\": 1, \"method\": \"health\"}\n");
    const audit_path = try std.fs.path.join(f.arena.allocator(), &.{ f.front.cfg.state_dir, "audit.log" });
    const text = try std.Io.Dir.cwd().readFileAlloc(testing.io, audit_path, f.arena.allocator(), .unlimited);
    try testing.expectEqual(1, std.mem.count(u8, text, "\n"));
    try testing.expect(std.mem.indexOf(u8, text, "\tzig-stdio\thealth\thealth\t200\t") != null);
}

test "lines read in small pieces: a line split across reads, CR and LF apart, an over-long line" {
    const f = try Fixture.init();
    defer f.deinit();
    const a = f.arena.allocator();
    const long = try std.fmt.allocPrint(a, "{{\"id\": 9, \"x\": \"{s}\"}}", .{"a" ** 70000});
    var calls: std.ArrayList(std.testing.Reader.Call) = .empty;
    try calls.append(a, .{ .buffer = "{\"id\": 1, \"met" });
    try calls.append(a, .{ .buffer = "hod\": \"health\"}\r" });
    try calls.append(a, .{ .buffer = "\n{\"id\": 2, \"method\": \"health\"}\n" });
    var i: usize = 0;
    while (i < long.len) : (i += 1000) try calls.append(a, .{ .buffer = long[i..@min(i + 1000, long.len)] });
    try calls.append(a, .{ .buffer = "\n{\"id\": 3, \"method\": \"health\"}" });
    var buf: [16]u8 = undefined;
    var in: std.testing.Reader = .init(&buf, calls.items);
    var out: std.Io.Writer.Allocating = .init(a);
    try testing.expectEqual(@as(u8, 0), try run(testing.allocator, &f.front, &in.interface, &out.writer));
    var lines: std.ArrayList(Value) = .empty;
    var it = std.mem.splitScalar(u8, std.mem.trimEnd(u8, out.written(), "\n"), '\n');
    while (it.next()) |line| try lines.append(a, try std.json.parseFromSliceLeaky(Value, a, line, .{}));
    try testing.expectEqual(4, lines.items.len);
    try testing.expectEqual(@as(i64, 1), (try get(lines.items[0], "id")).integer);
    try testing.expectEqual(@as(i64, 2), (try get(lines.items[1], "id")).integer);
    try expectBadRequest("a request line must be at most 65536 bytes.", lines.items[2]);
    try testing.expect((try get(lines.items[2], "id")) == .null);
    try testing.expectEqual(@as(i64, 3), (try get(lines.items[3], "id")).integer);
}

test "strings and keys that are not UTF-8 are written as strings, each bad sequence as U+FFFD" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var inner: std.json.ObjectMap = .empty;
    try inner.put(a, "name", .{ .string = "kline\xE2\x82" });
    try inner.put(a, "k\xFF", .{ .bool = true });
    var list = std.json.Array.init(a);
    try list.append(.{ .string = "A\xFFB" });
    try list.append(.{ .object = inner });
    try list.append(.{ .string = "\xC0\xAF\xE0\x80\xBF\xF0\x81\x82A" });
    try list.append(.{ .string = "ok ü" });
    var o: std.json.ObjectMap = .empty;
    try o.put(a, "path", .{ .string = "/x/\xED\xA0\x80" });
    try o.put(a, "list", .{ .array = list });

    var compact: std.Io.Writer.Allocating = .init(a);
    try writeJson(a, .{ .object = o }, .{}, &compact.writer);
    try testing.expectEqualStrings(
        "{\"path\":\"/x/\u{FFFD}\u{FFFD}\u{FFFD}\",\"list\":[\"A\u{FFFD}B\",{\"name\":\"kline\u{FFFD}\",\"k\u{FFFD}\":true}," ++
            "\"" ++ "\u{FFFD}" ** 8 ++ "A\",\"ok ü\"]}",
        compact.written(),
    );
    var indented: std.Io.Writer.Allocating = .init(a);
    try writeJson(a, .{ .object = o }, .{ .whitespace = .indent_2 }, &indented.writer);
    try testing.expect(std.mem.indexOf(u8, indented.written(), "\"A\u{FFFD}B\"") != null);
}

test "a value whose strings and keys are all UTF-8 is written as it is, with nothing allocated" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var inner: std.json.ObjectMap = .empty;
    try inner.put(a, "name", .{ .string = "Kühlmitteltemperatur €" });
    try inner.put(a, "wert", .{ .float = 87.5 });
    try inner.put(a, "leer", .null);
    var list = std.json.Array.init(a);
    try list.append(.{ .string = "" });
    try list.append(.{ .object = inner });
    try list.append(.{ .integer = -3 });
    try list.append(.{ .number_string = "18446744073709551616" });
    var o: std.json.ObjectMap = .empty;
    try o.put(a, "schlüssel", .{ .array = list });
    try o.put(a, "ok", .{ .bool = true });
    const v: Value = .{ .object = o };

    // The copy every answer used to be written from, and std.json's own writing of the value.
    var copied: std.Io.Writer.Allocating = .init(a);
    try std.json.Stringify.value(try wellFormed(a, v), .{}, &copied.writer);
    var direct: std.Io.Writer.Allocating = .init(a);
    try std.json.Stringify.value(v, .{}, &direct.writer);
    try testing.expectEqualStrings(direct.written(), copied.written());

    var none = std.testing.FailingAllocator.init(a, .{ .fail_index = 0 });
    var written: std.Io.Writer.Allocating = .init(a);
    try writeJson(none.allocator(), v, .{}, &written.writer);
    try testing.expectEqualStrings(direct.written(), written.written());
    try testing.expectEqual(0, none.allocations);

    // The same value around one ill-formed key, deep in: it is copied, as before.
    var ill_keyed: std.json.ObjectMap = .empty;
    try ill_keyed.put(a, "k\xFF", .{ .bool = false });
    var bad_list = std.json.Array.init(a);
    try bad_list.append(v);
    try bad_list.append(.{ .object = ill_keyed });
    var outer: std.json.ObjectMap = .empty;
    try outer.put(a, "list", .{ .array = bad_list });
    const ill: Value = .{ .object = outer };
    try testing.expectError(error.OutOfMemory, writeJson(none.allocator(), ill, .{}, &written.writer));
    var fixed: std.Io.Writer.Allocating = .init(a);
    try writeJson(a, ill, .{}, &fixed.writer);
    const want = try std.mem.concat(a, u8, &.{ "{\"list\":[", direct.written(), ",{\"k\u{FFFD}\":false}]}" });
    try testing.expectEqualStrings(want, fixed.written());
}

test "a response line holding a string that is not UTF-8 is still all strings" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var details: std.json.ObjectMap = .empty;
    try details.put(a, "ecu", .{ .string = "A\xFFB" });
    var out: std.Io.Writer.Allocating = .init(a);
    try write(a, &out.writer, .{ .id = .{ .integer = 1 }, .response = .{ .body = .{ .failure = .{ .code = "x", .message = "m\xFF", .details = .{ .object = details } } } } });
    try testing.expectEqualStrings("{\"id\":1,\"ok\":false,\"error\":{\"code\":\"x\",\"message\":\"m\u{FFFD}\",\"details\":{\"ecu\":\"A\u{FFFD}B\"}}}\n", out.written());
}

const cable_rig = @import("testing/cable_rig.zig");

/// The cable of the fixtures whose requests reach no cable (every front is given one).
var unused_cable: cable_rig.NeverCable = .{};
const scripted_runner = @import("testing/scripted_runner.zig");

/// This engine's answer to a line D63 refuses (ill-formed UTF-8) and to one D60 refuses (over
/// 65,536 bytes): a line-level bad_request with id null.
const d63_answer = "[{\"id\":null,\"ok\":false,\"error\":{\"code\":\"bad_request\",\"message\":\"each line must be one JSON object: {\\\"id\\\", \\\"method\\\", \\\"params\\\"}.\",\"details\":{\"parameter\":\"request\"}}}]";
const d60_answer = "[{\"id\":null,\"ok\":false,\"error\":{\"code\":\"bad_request\",\"message\":\"a request line must be at most 65536 bytes.\",\"details\":{\"parameter\":\"request\"}}}]";

/// The stdio cases whose answer here differs from the reference's, each with its reason and the
/// answer this engine gives (the README's), compact, with the Ecu folder's path redacted.
const stdio_differs = [_]struct { name: []const u8, reason: []const u8, zig: []const u8 }{
    // P5-R8, P5-R9 c (README D63): a line holding ill-formed UTF-8 is not a request here; the
    // reference reads each bad sequence as U+FFFD and answers the request.
    .{ .name = "job: invalid UTF-8: overlong slash", .reason = "D63: ill-formed UTF-8 refuses the line", .zig = d63_answer },
    .{ .name = "job: invalid UTF-8: encoded surrogate", .reason = "D63: ill-formed UTF-8 refuses the line", .zig = d63_answer },
    .{ .name = "job: invalid UTF-8: above U+10FFFF", .reason = "D63: ill-formed UTF-8 refuses the line", .zig = d63_answer },
    .{ .name = "job: invalid UTF-8: overlong 3-byte slash in a string", .reason = "D63: ill-formed UTF-8 refuses the line (the reference: job_not_allowed)", .zig = d63_answer },
    .{ .name = "job: invalid UTF-8: overlong 4-byte slash in a string", .reason = "D63: ill-formed UTF-8 refuses the line (the reference: job_not_allowed)", .zig = d63_answer },
    .{ .name = "job: invalid UTF-8: stray continuation byte in a string", .reason = "D63: ill-formed UTF-8 refuses the line (the reference: job_not_allowed)", .zig = d63_answer },
    // P5-F18 (README D60): the line limit is in bytes, the reference's in UTF-16 units.
    .{ .name = "line: 40,000 \u{E9} in args (80,000 bytes)", .reason = "D60: the line is over 65,536 bytes", .zig = d60_answer },
    .{ .name = "line: params of 65,536 bytes, mostly \u{E9} (65,569 bytes)", .reason = "D60: the line is over 65,536 bytes", .zig = d60_answer },
    .{ .name = "line: C0 AF (ill-formed UTF-8) in the args of a well-formed job", .reason = "D63: ill-formed UTF-8 refuses the line (the reference: job_not_allowed, shape.args)", .zig = d63_answer },
    // README D64: a lone surrogate escape outside a job's params. The reference's process ends
    // on the first three (an unhandled InvalidOperationException) and answers internal_error to
    // the fourth; this engine reads U+FFFD there and answers.
    .{ .name = "line: lone surrogate escape in method", .reason = "D64: the reference's process ends", .zig = "[{\"id\":7,\"ok\":false,\"error\":{\"code\":\"bad_request\",\"message\":\"unknown method \\\"\u{FFFD}\\\"; use ecus, describe, describeFile, job, jobs or health.\",\"details\":{\"parameter\":\"method\"}}}]" },
    .{ .name = "line: lone surrogate escape in id", .reason = "D64: the reference's process ends", .zig = "[{\"id\":\"\u{FFFD}\",\"ok\":true,\"result\":{\"ecuPath\":\"(the Ecu folder)\",\"count\":0,\"truncated\":false,\"files\":[]}}]" },
    .{ .name = "line: lone surrogate escape in a root key", .reason = "D64: the reference's process ends", .zig = "[{\"id\":7,\"ok\":false,\"error\":{\"code\":\"bad_request\",\"message\":\"unknown key \\\"\u{FFFD}\\\" in the request.\",\"details\":{\"parameter\":\"request\"}}}]" },
    .{ .name = "line: lone surrogate escape in describe's ecu", .reason = "D64: the reference answers internal_error", .zig = "[{\"id\":7,\"ok\":false,\"error\":{\"code\":\"job_not_allowed\",\"message\":\"The job policy refuses this job (rule shape.ecu).\",\"details\":{\"ecu\":\"\u{FFFD}\",\"job\":\"_JOBS\",\"rule\":\"shape.ecu\"}}}]" },
};

test "stdio-cases.json: every line gets the reference's answer whole, and the named differences this engine's own" {
    // StdioCasesTests' host: an empty Ecu folder, the latch (none), this engine's own gate, and
    // a cable and holder lookup that are never asked for (counted here).
    var never: cable_rig.NeverCable = .{};
    const f = try Fixture.initWith(.{ .cable = never.cable() }, testing.allocator);
    defer f.deinit();
    const a = f.arena.allocator();
    const root = try std.json.parseFromSliceLeaky(Value, a, @embedFile("stdio_cases"), .{});
    const cases = (try get(root, "cases")).array.items;
    // Task 1's count, and StdioCasesTests.LineLevelRefusals: the cases the reader or the line
    // parse refuses (the first answer's id null and details.parameter "request").
    // 162, and fix round 1's five (P5-R8's C0 AF case; four lone surrogate escapes, B5 b).
    try testing.expectEqual(167, cases.len);
    var line_level: usize = 0;
    var differing: std.ArrayList([]const u8) = .empty;
    var named_changed: usize = 0;
    for (cases) |c| {
        const name = (try get(c, "name")).string;
        const expect = (try get(c, "expect")).array.items;
        const first_error = expect[0].object.get("error");
        const first_id = expect[0].object.get("id");
        if (first_id != null and first_id.? == .null and first_error != null and first_error.? == .object) {
            if (first_error.?.object.get("details")) |d| if (d == .object) if (d.object.get("parameter")) |p| if (p == .string and std.mem.eql(u8, p.string, "request")) {
                line_level += 1;
            };
        }
        const bytes: []const u8 = if (c.object.get("line")) |l| l.string else blk: {
            const hex = (try get(c, "lineHex")).string;
            const out = try a.alloc(u8, hex.len / 2);
            break :blk try std.fmt.hexToBytes(out, hex);
        };
        const input = try std.mem.concat(a, u8, &.{ bytes, "\n" });
        var in: std.Io.Reader = .fixed(input);
        const served = try f.serveFrom(&in);
        // StdioCasesTests.cs:223: every case's run ends 0 (none leaves the front stuck).
        try testing.expectEqual(0, served.code);
        // Each answer whole, its durations removed (the C# writer nulls them).
        var got_v: Value = .{ .array = .fromOwnedSlice(a, try a.dupe(Value, served.lines)) };
        withoutDurations(&got_v);
        // The temp Ecu folder's path (no reference answer on file holds one).
        for (got_v.array.items) |*line| if (line.object.getPtr("result")) |r| if (r.* == .object) if (r.object.getPtr("ecuPath")) |e| {
            e.* = .{ .string = "(the Ecu folder)" };
        };
        var want_v: Value = .{ .array = .fromOwnedSlice(a, try a.dupe(Value, expect)) };
        withoutDurations(&want_v);
        const want = try std.json.Stringify.valueAlloc(a, want_v, .{});
        const got = try std.json.Stringify.valueAlloc(a, got_v, .{});
        if (std.mem.eql(u8, want, got)) continue;
        try differing.append(a, name);
        const named = for (stdio_differs) |d| {
            if (std.mem.eql(u8, d.name, name)) break d;
        } else null;
        if (named) |d| {
            // A named difference is held to the answer the README gives this engine.
            if (!std.mem.eql(u8, d.zig, got)) {
                std.debug.print("stdio case \"{s}\" (named): this engine's answer changed:\n  named {s}\n  zig   {s}\n", .{ name, d.zig, got });
                named_changed += 1;
            }
        } else std.debug.print("stdio case \"{s}\" differs:\n  reference {s}\n  zig       {s}\n", .{ name, want, got });
    }
    try testing.expectEqual(0, named_changed);
    try testing.expectEqual(60, line_level);
    try testing.expectEqual(stdio_differs.len, differing.items.len);
    for (stdio_differs, differing.items) |d, n| try testing.expectEqualStrings(d.name, n);
    try testing.expectEqual(0, never.opens);
    try testing.expectEqual(0, never.holder_checks);
}

/// Removes every durationMs (JobCasesTests.WithoutDurations; testing/job_cases.zig's copy).
fn withoutDurations(v: *Value) void {
    switch (v.*) {
        .object => |*o| {
            _ = o.orderedRemove("durationMs");
            for (o.values()) |*x| withoutDurations(x);
        },
        .array => |*l| for (l.items) |*x| withoutDurations(x),
        else => {},
    }
}

/// A front on a scripted runner whose IDENT never stops, even after its break, on a fixed
/// clock: the service judges the request stuck after the timeout and the grace.
fn stuckFixture(arena: *std.heap.ArenaAllocator) !struct { f: *Fixture, scripted: *scripted_runner.Scripted } {
    const a = arena.allocator();
    const fixed = try a.create(scripted_runner.clock.Fixed);
    fixed.* = .{ .gpa = a, .local = scripted_runner.clock.localAt(0, 0) };
    const sc = try a.create(scripted_runner.Scripted);
    sc.* = try .init(a, try std.json.parseFromSliceLeaky(Value, a, "{\"E1 IDENT\": {\"busyMs\": null, \"stopsAfterBreakMs\": null}}", .{ .parse_numbers = false }), try std.json.parseFromSliceLeaky(Value, a, "[\"E1\"]", .{}), fixed);
    // The front frees nothing once stuck: its allocations go to the arena.
    const f = try Fixture.initWith(.{ .cable = unused_cable.cable(), .runner = sc.runner(), .source = sc.sources(), .clock = fixed.clock() }, a);
    return .{ .f = f, .scripted = sc };
}

test "a job request points the engine runner at the front's own policy, not the one init was given (README D70)" {
    // Front.init gives the runner the policy of the Front it is building, which is moved once
    // init returns: the D70 check would read a dead stack frame if each request did not point
    // it at the front's policy again.
    var never: cable_rig.NeverCable = .{};
    const f = try Fixture.initWith(.{ .cable = never.cable() }, testing.allocator);
    defer f.deinit();
    const lines = try f.serve("{\"id\": 1, \"method\": \"job\", \"params\": {\"ecu\": \"X\", \"job\": \"J\"}}\n");
    try testing.expectEqual(1, lines.len);
    try testing.expect(f.front.jobs.engine.?.options.policy == &f.front.policy);
}

test "stdio: a job that does not stop is answered, any refusal is latched, and run returns 3" {
    var arena: std.heap.ArenaAllocator = .init(std.heap.page_allocator);
    defer arena.deinit();
    const t = try stuckFixture(&arena);
    defer t.f.deinit();
    var in: std.Io.Reader = .fixed("{\"id\": 1, \"method\": \"job\", \"params\": {\"ecu\": \"E1\", \"job\": \"IDENT\", \"timeoutSeconds\": 1}}\n");
    const got = try t.f.serveFrom(&in);
    try testing.expectEqual(exit_stuck, got.code);
    try testing.expectEqual(1, got.lines.len);
    try testing.expectEqual(@as(i64, 1), (try get(got.lines[0], "id")).integer);
    try testing.expect(t.f.front.stuck());
    // The service broke the job off once, judged it stuck, and never ended the request.
    try testing.expectEqual(1, t.scripted.breaks);
    try testing.expectEqual(1, t.scripted.begun);
    try testing.expectEqual(0, t.scripted.ended);
    try testing.expect(std.mem.indexOf(u8, t.f.log.written(), "ediabasd: warning: a job did not stop after Break; exiting so a fresh ediabasd is started\n") != null);
    // S5: what a stuck request sent cannot be read (its worker owns the session).
    try expectKeys(&.{ "id", "ok", "error", "sent" }, got.lines[0]);
    try expectNotComplete(try get(got.lines[0], "sent"));
    // The backstop ran once, before run returned (StdioServer.cs:34). Its effect on a refused
    // frame: testing/job_cases.zig's "stdio: a stuck job whose cable refused …".
    try testing.expectEqual(@as(?u32, 1), t.f.front.latch_backstops);
}

test "stdio: a stuck request whose answer cannot be written still latches and returns 3 (sweep M14)" {
    var arena: std.heap.ArenaAllocator = .init(std.heap.page_allocator);
    defer arena.deinit();
    const t = try stuckFixture(&arena);
    defer t.f.deinit();
    var in: std.Io.Reader = .fixed("{\"id\": 1, \"method\": \"job\", \"params\": {\"ecu\": \"E1\", \"job\": \"IDENT\", \"timeoutSeconds\": 1}}\n");
    var out: std.Io.Writer = .failing;
    try testing.expectEqual(exit_stuck, try run(testing.allocator, &t.f.front, &in, &out));
    try testing.expect(t.f.front.stuck());
    try testing.expectEqual(@as(?u32, 1), t.f.front.latch_backstops);
    try testing.expect(std.mem.indexOf(u8, t.f.log.written(), "ediabasd: warning: a job did not stop after Break; exiting so a fresh ediabasd is started\n") != null);
}

/// The page allocator until `front` is stuck, then out of memory: what a request that left a
/// stuck job meets when nothing more can be allocated.
pub const DryOnceStuck = struct {
    front: *front_mod.Front,
    refused: usize = 0,

    pub fn allocator(self: *DryOnceStuck) Allocator {
        return .{ .ptr = self, .vtable = &.{ .alloc = alloc, .resize = Allocator.noResize, .remap = Allocator.noRemap, .free = free } };
    }

    fn alloc(ctx: *anyopaque, len: usize, alignment: std.mem.Alignment, ra: usize) ?[*]u8 {
        const self: *DryOnceStuck = @ptrCast(@alignCast(ctx));
        if (self.front.stuck()) {
            self.refused += 1;
            return null;
        }
        return std.heap.page_allocator.rawAlloc(len, alignment, ra);
    }

    fn free(_: *anyopaque, memory: []u8, alignment: std.mem.Alignment, ra: usize) void {
        std.heap.page_allocator.rawFree(memory, alignment, ra);
    }
};

test "stdio: a stuck request that then runs out of memory still latches and returns 3" {
    var arena: std.heap.ArenaAllocator = .init(std.heap.page_allocator);
    defer arena.deinit();
    const t = try stuckFixture(&arena);
    defer t.f.deinit();
    var dry: DryOnceStuck = .{ .front = &t.f.front };
    var in: std.Io.Reader = .fixed("{\"id\": 1, \"method\": \"job\", \"params\": {\"ecu\": \"E1\", \"job\": \"IDENT\", \"timeoutSeconds\": 1}}\n");
    var out: std.Io.Writer.Discarding = .init(&.{});
    try testing.expectEqual(exit_stuck, try run(dry.allocator(), &t.f.front, &in, &out.writer));
    try testing.expect(dry.refused > 0);
    try testing.expectEqual(@as(?u32, 1), t.f.front.latch_backstops);
}

test "stdio: an answer that cannot be written, with nothing stuck, ends the run with the write's error" {
    const f = try Fixture.init();
    defer f.deinit();
    var in: std.Io.Reader = .fixed("{\"id\": 1, \"method\": \"health\"}\n");
    var out: std.Io.Writer = .failing;
    try testing.expectError(error.WriteFailed, run(testing.allocator, &f.front, &in, &out));
    try testing.expectEqual(@as(?u32, null), f.front.latch_backstops);
}

test "stdio: after a stuck request nothing more is read" {
    var arena: std.heap.ArenaAllocator = .init(std.heap.page_allocator);
    defer arena.deinit();
    const t = try stuckFixture(&arena);
    defer t.f.deinit();
    const first = "{\"id\": 1, \"method\": \"job\", \"params\": {\"ecu\": \"E1\", \"job\": \"IDENT\", \"timeoutSeconds\": 1}}\n";
    var in: std.Io.Reader = .fixed(first ++ "{\"id\": 2, \"method\": \"health\"}\n{\"id\": 3, \"method\": \"ecus\"}\n");
    const got = try t.f.serveFrom(&in);
    try testing.expectEqual(exit_stuck, got.code);
    try testing.expectEqual(1, got.lines.len);
    // The reader stopped at the end of the stuck request's line.
    try testing.expectEqual(first.len, in.seek);
    try testing.expectEqual(0, t.scripted.ended);
}

fn expectNothingSent(sent: Value) !void {
    try expectKeys(&.{ "live", "complete", "frames" }, sent);
    try testing.expect(!(try get(sent, "live")).bool);
    try testing.expect((try get(sent, "complete")).bool);
    try testing.expectEqual(0, (try get(sent, "frames")).array.items.len);
}

fn expectNotComplete(sent: Value) !void {
    try expectKeys(&.{ "live", "complete", "frames" }, sent);
    try testing.expect((try get(sent, "live")).bool);
    try testing.expect(!(try get(sent, "complete")).bool);
    try testing.expectEqual(0, (try get(sent, "frames")).array.items.len);
}

test "sent: a latched job and jobs answer that nothing was sent; describe, ecus, health and a bad line carry no sent" {
    // S5 (README D73): every job and jobs answer, the front's own refusals included; no other.
    var never: cable_rig.NeverCable = .{};
    const f = try Fixture.initWith(.{ .cable = never.cable() }, testing.allocator);
    defer f.deinit();
    f.front.jobs.latch.set(.{ .at = "2026-12-09T10:00:00Z", .what = "send", .reason = "service", .frame = "" });
    const lines = try f.serve(
        \\{"id": 1, "method": "job", "params": {"ecu": "X", "job": "J"}}
        \\{"id": 2, "method": "jobs", "params": {"items": [{"ecu": "X", "job": "J"}]}}
        \\{"id": 3, "method": "describe", "params": {"ecu": "X"}}
        \\{"id": 4, "method": "ecus"}
        \\{"id": 5, "method": "health"}
        \\not a request
        \\
    );
    try testing.expectEqual(6, lines.len);
    for (lines[0..2]) |line| {
        try expectKeys(&.{ "id", "ok", "error", "sent" }, line);
        try testing.expectEqualStrings("frame_refused", (try get(try get(line, "error"), "code")).string);
        try expectNothingSent(try get(line, "sent"));
    }
    for (lines[2..]) |line| try testing.expect(line.object.get("sent") == null);
    try testing.expectEqual(1, (try get(try get(lines[4], "result"), "sentLog")).integer);
    try testing.expectEqual(0, never.opens);
}

test "sent: a job the front refuses after the latch (its params) answers that nothing was sent" {
    var never: cable_rig.NeverCable = .{};
    const f = try Fixture.initWith(.{ .cable = never.cable() }, testing.allocator);
    defer f.deinit();
    const lines = try f.serve(
        \\{"id": 1, "method": "job", "params": {"ecu": "X"}}
        \\{"id": 2, "method": "job", "params": {"ecu": "X", "job": "J"}}
        \\
    );
    try testing.expectEqual(2, lines.len);
    try expectKeys(&.{ "id", "ok", "error", "sent" }, lines[0]);
    try testing.expectEqualStrings("bad_request", (try get(try get(lines[0], "error"), "code")).string);
    try expectNothingSent(try get(lines[0], "sent"));
    // A job the service answers without the cable (no such file): nothing sent.
    try expectKeys(&.{ "id", "ok", "error", "sent" }, lines[1]);
    try expectNothingSent(try get(lines[1], "sent"));
}
