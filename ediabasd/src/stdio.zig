//! JSON lines on stdin and stdout, as engine/ediabasd-net/StdioServer.cs: a request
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

/// Serves until end of input; returns the process exit code (0). A line is held in a buffer
/// of `max_line` bytes: a longer one is read past, never kept whole.
pub fn run(gpa: Allocator, front: *front_mod.Front, in: *std.Io.Reader, out: *std.Io.Writer) !u8 {
    const buf = try gpa.alloc(u8, max_line);
    defer gpa.free(buf);
    var lines: Lines = .{ .in = in, .buf = buf };
    while (try lines.next()) |line| {
        if (line.blank) continue;
        var arena = std.heap.ArenaAllocator.init(gpa);
        defer arena.deinit();
        const a = arena.allocator();
        const answer = if (line.too_long)
            Answer{ .id = .null, .response = try bad(a, std.fmt.comptimePrint("a request line must be at most {d} bytes.", .{max_line})) }
        else
            try handleLine(a, front, line.text);
        try write(a, out, answer);
    }
    return 0;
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
    const root = std.json.parseFromSliceLeaky(Value, arena, line, .{ .duplicate_field_behavior = .use_last, .parse_numbers = false }) catch |e| switch (e) {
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
    return .{ .id = id, .response = try front.handle(arena, method.string, o.get("params")) };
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
    return .{ .failure = .{ .code = "bad_request", .message = message, .details = .{ .object = details } } };
}

/// One response line, flushed.
fn write(arena: Allocator, out: *std.Io.Writer, answer: Answer) !void {
    var o: std.json.ObjectMap = .empty;
    try o.put(arena, "id", answer.id);
    switch (answer.response) {
        .ok => |result| {
            try o.put(arena, "ok", .{ .bool = true });
            try o.put(arena, "result", result);
        },
        .failure => |f| {
            try o.put(arena, "ok", .{ .bool = false });
            try o.put(arena, "error", try errorValue(arena, f));
        },
    }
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
    try std.json.Stringify.value(try wellFormed(arena, v), options, out);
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
        f.front = try front_mod.Front.init(testing.io, testing.allocator, cfg, env, "zig-stdio");
        f.log = .init(testing.allocator);
        f.front.log = &f.log.writer;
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
        var out: std.Io.Writer.Allocating = .init(f.arena.allocator());
        try testing.expectEqual(@as(u8, 0), try run(testing.allocator, &f.front, &in, &out.writer));
        const text = out.written();
        if (text.len > 0) try testing.expect(text[text.len - 1] == '\n');
        var lines: std.ArrayList(Value) = .empty;
        var it = std.mem.splitScalar(u8, text, '\n');
        while (it.next()) |line| {
            if (line.len == 0) continue;
            try lines.append(f.arena.allocator(), try std.json.parseFromSliceLeaky(Value, f.arena.allocator(), line, .{}));
        }
        return lines.items;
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
    try testing.expect(std.mem.startsWith(u8, out.written(), "{\"id\":12345678901234567890.50,\"ok\":false,\"error\":{\"code\":\"ediabas_unavailable\","));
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

test "a response line holding a string that is not UTF-8 is still all strings" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var details: std.json.ObjectMap = .empty;
    try details.put(a, "ecu", .{ .string = "A\xFFB" });
    var out: std.Io.Writer.Allocating = .init(a);
    try write(a, &out.writer, .{ .id = .{ .integer = 1 }, .response = .{ .failure = .{ .code = "x", .message = "m\xFF", .details = .{ .object = details } } } });
    try testing.expectEqualStrings("{\"id\":1,\"ok\":false,\"error\":{\"code\":\"x\",\"message\":\"m\u{FFFD}\",\"details\":{\"ecu\":\"A\u{FFFD}B\"}}}\n", out.written());
}
