//! The link's golden files: policy/cases/golden/concept-cases.json, every communication concept's answer
//! from the .NET engine (EdiabasLib on libkline), which `link/params.zig`'s `parse` and
//! `link/obd.zig`'s setter are held to; and policy/cases/golden/link-cases.json, the BMW-FAST and KWP2000*
//! link cases (written by reference/engine/EdiabasLib.Native.Tests/LinkCasesTests.cs), which the link's
//! layers are held to by strict replay of each case's recorded calls.
//!
//! Reading follows src/policy.zig and src/testing/coverage_model.zig: a string field takes a JSON
//! string token only (std.json would also fill one from an array of byte values), a number field
//! an integer token only, and an unknown key is refused.

const std = @import("std");
const clock = @import("../interp/clock.zig");
const errors = @import("../interp/errors.zig");
const obd = @import("../link/obd.zig");
const live = @import("../link/live.zig");
const params = @import("../link/params.zig");
const machine = @import("../interp/machine.zig");
const iface = @import("../interp/iface.zig");
const props = @import("../interp/props.zig");
const replay = @import("replay.zig");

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

/// One call of a link case (LinkCasesTests.Run): a TransmitData of the request (bytes; empty is a
/// receive only), a parameter setter after the case's own block (its result `{value: "set"}` or
/// its error), or a read of the battery voltage, the ignition voltage or the state.
pub const Call = union(enum) { transmit: []const u8, params: []const u32, battery, ignition, state };

/// One answer of a link case, as the golden file spells it: a transmit's response (hex) or its
/// error's name, or a reading's value as text.
pub const Result = union(enum) { ok: []const u8, @"error": []const u8, value: []const u8 };

/// One case of link-cases.json: `given` and `expect`.
pub const LinkCase = struct {
    name: []const u8,
    params: []const u32,
    /// CommRepeats.
    repeats: u32,
    /// The hand-written recording, replayed leniently by the .NET test.
    recording: []const std.json.Value,
    calls: []const Call,
    results: []const Result,
    /// The transport's last reason, as KlineReason spells it (`obd.reasonName`).
    last_reason: []const u8,
    /// Every cable call the .NET engine made, which replays strictly.
    strict: []const std.json.Value,
};

/// An integer token from 0 to 0xFFFFFFFF only (std.json would also take a string).
const U32 = struct {
    value: u32,

    pub fn jsonParse(arena: std.mem.Allocator, source: anytype, options: std.json.ParseOptions) !U32 {
        if (try source.peekNextTokenType() != .number) return error.UnexpectedToken;
        const digits = switch (try source.nextAllocMax(arena, .alloc_always, options.max_value_len.?)) {
            .allocated_number => |d| d,
            else => return error.UnexpectedToken,
        };
        if (!std.json.isNumberFormattedLikeAnInteger(digits)) return error.InvalidNumber;
        return .{ .value = try std.fmt.parseInt(u32, digits, 10) };
    }
};

/// A call: an object with exactly one of its five keys.
const RawCall = struct {
    transmit: ?Text = null,
    params: ?U32List = null,
    battery: ?bool = null,
    ignition: ?bool = null,
    state: ?bool = null,
};

/// A result: `{ok: true, hex}`, `{ok: false, error}` or `{value}`.
const RawResult = struct {
    ok: ?bool = null,
    hex: ?Text = null,
    @"error": ?Text = null,
    value: ?Text = null,
};

const RawLinkCase = struct {
    name: Text,
    given: struct { params: U32List, repeats: U32, recording: []const std.json.Value, calls: []const RawCall },
    expect: struct { results: []const RawResult, lastReason: Text, strict: []const std.json.Value },
};

fn call(arena: std.mem.Allocator, r: RawCall) !Call {
    const set = @as(u3, @intFromBool(r.transmit != null)) + @intFromBool(r.params != null) +
        @intFromBool(r.battery != null) + @intFromBool(r.ignition != null) + @intFromBool(r.state != null);
    if (set != 1) return error.UnexpectedToken;
    if (r.transmit) |t| return .{ .transmit = try hexBytes(arena, t.text) };
    if (r.params) |p| return .{ .params = p.items };
    // A reading is written `true`; `false` is no call the .NET test knows.
    if (r.battery) |b| return if (b) .battery else error.UnexpectedToken;
    if (r.ignition) |b| return if (b) .ignition else error.UnexpectedToken;
    if (r.state) |b| return if (b) .state else error.UnexpectedToken;
    return error.UnexpectedToken;
}

fn result(r: RawResult) !Result {
    if (r.value) |v| {
        if (r.ok != null or r.hex != null or r.@"error" != null) return error.UnexpectedToken;
        return .{ .value = v.text };
    }
    const ok = r.ok orelse return error.UnexpectedToken;
    if (ok) {
        if (r.@"error" != null) return error.UnexpectedToken;
        return .{ .ok = (r.hex orelse return error.UnexpectedToken).text };
    }
    if (r.hex != null) return error.UnexpectedToken;
    return .{ .@"error" = (r.@"error" orelse return error.UnexpectedToken).text };
}

/// Hex digits to bytes; an odd count or a non-hex digit is refused.
fn hexBytes(arena: std.mem.Allocator, hex: []const u8) ![]const u8 {
    if (hex.len % 2 != 0) return error.InvalidCharacter;
    const out = try arena.alloc(u8, hex.len / 2);
    return std.fmt.hexToBytes(out, hex);
}

/// link-cases.json's cases, in the file's order.
pub fn readLinkCases(arena: std.mem.Allocator, json: []const u8) ![]const LinkCase {
    const raw = try std.json.parseFromSliceLeaky(struct { comment: Text, cases: []const RawLinkCase }, arena, json, .{});
    const cases = try arena.alloc(LinkCase, raw.cases.len);
    for (raw.cases, cases) |r, *c| {
        const calls = try arena.alloc(Call, r.given.calls.len);
        for (r.given.calls, calls) |rc, *out| out.* = try call(arena, rc);
        const results = try arena.alloc(Result, r.expect.results.len);
        for (r.expect.results, results) |rr, *out| out.* = try result(rr);
        c.* = .{
            .name = r.name.text,
            .params = r.given.params.items,
            .repeats = r.given.repeats.value,
            .recording = r.given.recording,
            .calls = calls,
            .results = results,
            .last_reason = r.expect.lastReason.text,
            .strict = r.expect.strict,
        };
    }
    return cases;
}

/// A recording file of `events` in `dir`, as LinkCasesTests.JsonLines writes one: each event an
/// object, written as a JSON line with `"t_us": 0` first. Returns the file's absolute path (for
/// libkline, which opens it by path).
pub fn writeRecording(arena: std.mem.Allocator, io: std.Io, dir: std.Io.Dir, name: []const u8, events: []const std.json.Value) ![]const u8 {
    var out: std.Io.Writer.Allocating = .init(arena);
    for (events) |e| {
        if (e != .object) return error.UnexpectedToken;
        var line: std.json.ObjectMap = .empty;
        try line.put(arena, "t_us", .{ .integer = 0 });
        var it = e.object.iterator();
        while (it.next()) |kv| {
            if (std.mem.eql(u8, kv.key_ptr.*, "t_us")) continue;
            try line.put(arena, kv.key_ptr.*, kv.value_ptr.*);
        }
        try std.json.Stringify.value(std.json.Value{ .object = line }, .{}, &out.writer);
        try out.writer.writeByte('\n');
    }
    try dir.writeFile(io, .{ .sub_path = name, .data = out.written() });
    return dir.realPathFileAlloc(io, name, arena);
}

/// For tests: an `obd.Obd` whose opener is a replay of `events` (written to `dir` as `name`), on
/// a fixed clock. `create` connects nothing; `deinit` disconnects and closes the replay.
pub const Rig = struct {
    fixed: clock.Fixed,
    replay: replay.Replay,
    obd: obd.Obd,

    /// `arena` holds the Rig, the recording's path and the Obd's copy of a block; `gpa` is what
    /// libkline's session allocates with.
    pub fn create(gpa: std.mem.Allocator, arena: std.mem.Allocator, io: std.Io, dir: std.Io.Dir, name: []const u8, events: []const std.json.Value, strict: bool) !*Rig {
        const path = try writeRecording(arena, io, dir, name, events);
        const r = try arena.create(Rig);
        r.fixed = .{ .gpa = arena, .local = .{ .year = 2026, .month = 1, .day = 1, .hour = 0, .minute = 0, .second = 0, .ticks_ms = 0 } };
        r.replay = .init(gpa, io, path, .{ .strict = strict });
        r.obd = .init(arena, r.replay.opener(), r.fixed.clock());
        return r;
    }

    pub fn deinit(self: *Rig) void {
        _ = self.obd.disconnect();
        self.replay.deinit();
    }
};

/// For tests: the live interface (link/live.zig) over a replay of `events` (written to `dir` as
/// `name`), on a fixed clock, with the engine's default config properties and a machine to run
/// its members on. `create` connects nothing; `deinit` closes the Live and the replay.
pub const LiveRig = struct {
    fixed: clock.Fixed,
    replay: replay.Replay,
    props: props.Props,
    shared: machine.SharedMemory,
    m: machine.Machine,
    live: live.Live,

    /// `arena` holds the Rig, the recording's path, the machine and the Live's copies; `gpa` is
    /// what libkline's session allocates with.
    pub fn create(gpa: std.mem.Allocator, arena: std.mem.Allocator, io: std.Io, dir: std.Io.Dir, name: []const u8, events: []const std.json.Value, strict: bool) !*LiveRig {
        const path = try writeRecording(arena, io, dir, name, events);
        const r = try arena.create(LiveRig);
        r.fixed = .{ .gpa = arena, .local = .{ .year = 2026, .month = 1, .day = 1, .hour = 0, .minute = 0, .second = 0, .ticks_ms = 0 } };
        r.replay = .init(gpa, io, path, .{ .strict = strict });
        r.props = try .init(arena, "");
        r.shared = .init(arena);
        r.m = try .init(arena, &r.shared);
        r.live = .init(arena, r.replay.opener(), r.fixed.clock(), &r.props);
        return r;
    }

    pub fn interface(self: *LiveRig) iface.Interface {
        return self.live.interface();
    }

    pub fn deinit(self: *LiveRig) void {
        self.live.close();
        self.replay.deinit();
    }
};

/// Which interface a case runs through: the link's `Obd`, or the live interface's table over it.
pub const Through = enum { obd, live };

/// What one run of a case gives, as LinkCasesTests.Run's Outcome: the results, spelled as the
/// golden file spells them; the transport's last reason (KlineReason's spelling), read before
/// the disconnect; and the replay's first mismatch, remaining events and opens, read after it.
pub const Outcome = struct {
    results: []const Result,
    last_reason: []const u8,
    mismatch: ?[]const u8,
    remaining: usize,
    opens: u32,
};

/// Runs one case's calls against an Obd over a replay of `events` (written to `dir` as `name`),
/// as LinkCasesTests.Run does against KlineInterface: connect, the case's block, its CommRepeats,
/// then each call. A transmit is TransmitData as BEST's xsend calls it in that test: the request
/// with one byte of room for the checksum (LinkCasesTests.Transmit), with RetryComm unset (so
/// repeated); an empty request is a receive only. A reading is the property's value as the test
/// prints it: BatteryVoltage and IgnitionVoltage are the fixed value while the DSR line is high
/// and 0 otherwise (Obd:1128, :1152), State its two bytes in hex (Obd:1082); an error a failed
/// DSR read sets is not part of the result, as it is not of the .NET test's. Everything is
/// allocated in `arena`. A case whose block does not pass is an error.
pub fn runCase(arena: std.mem.Allocator, io: std.Io, dir: std.Io.Dir, name: []const u8, c: LinkCase, events: []const std.json.Value, strict: bool, through: Through) !Outcome {
    return switch (through) {
        .obd => runObd(arena, io, dir, name, c, events, strict),
        .live => runLive(arena, io, dir, name, c, events, strict),
    };
}

fn runObd(arena: std.mem.Allocator, io: std.Io, dir: std.Io.Dir, name: []const u8, c: LinkCase, events: []const std.json.Value, strict: bool) !Outcome {
    const r = try Rig.create(arena, arena, io, dir, name, events, strict);
    var closed = false;
    defer if (!closed) r.deinit();
    if (!r.obd.connect()) return error.ConnectFailed;
    if (try r.obd.setCommParameter(c.params) != .ok) return error.SetterFailed;
    r.obd.setCommRepeats(c.repeats);
    const results = try arena.alloc(Result, c.calls.len);
    for (c.calls, results) |call_, *out| {
        const request = switch (call_) {
            .transmit => |t| t,
            .params => |p| {
                out.* = switch (try r.obd.setCommParameter(p)) {
                    .ok => .{ .value = "set" },
                    .raise => |code| .{ .@"error" = errors.name(code) orelse return error.UnknownCode },
                    // A .NET exception: no EDIABAS error the golden file could hold.
                    .failed => return error.NotAnEdiabasError,
                };
                continue;
            },
            .battery, .ignition => {
                const high = switch (r.obd.dsr()) {
                    .state => |on| on,
                    .raise => false,
                };
                const value: i64 = if (!high) 0 else if (call_ == .battery) obd.battery_voltage_value else obd.ignition_voltage_value;
                out.* = .{ .value = try std.fmt.allocPrint(arena, "{d}", .{value}) };
                continue;
            },
            .state => {
                out.* = .{ .value = try upperHex(arena, &r.obd.stateBytes().bytes) };
                continue;
            },
        };
        const buf = if (request.len == 0) request else try std.mem.concat(arena, u8, &.{ request, &.{0} });
        out.* = switch (r.obd.transmit(buf, true)) {
            .response => |bytes| .{ .ok = try upperHex(arena, bytes) },
            .raise => |code| .{ .@"error" = errors.name(code) orelse return error.UnknownCode },
            // Neither is an EDIABAS error the golden file could hold.
            .failed, .canceled => return error.NotAnEdiabasError,
        };
    }
    const last_reason = obd.reasonName(r.obd.lastReason());
    _ = r.obd.disconnect();
    return finish(arena, r, &closed, results, last_reason);
}

/// A run's Outcome, read from `r`'s replay after the disconnect; then `r` is closed.
fn finish(arena: std.mem.Allocator, r: anytype, closed: *bool, results: []const Result, last_reason: []const u8) !Outcome {
    const mismatch = if (r.replay.mismatch()) |m| try arena.dupe(u8, m) else null;
    const outcome: Outcome = .{
        .results = results,
        .last_reason = last_reason,
        .mismatch = mismatch,
        .remaining = r.replay.remaining(),
        .opens = r.replay.opens(),
    };
    closed.* = true;
    r.deinit();
    return outcome;
}

/// `runCase` through the live interface's table, as LinkCasesTests.Run drives KlineInterface:
/// InterfaceConnect, CommParameter, CommRepeats, then each call through the table, then
/// InterfaceDisconnect. A transmit's EDIABAS error is the machine's last error, as that test reads
/// `ed.ErrorCodeLast` after catching EdiabasNetException (no error is trapped, so every one
/// raises). A reading that raises fails the run, as it would the .NET test. RetryComm is the
/// default config's (unset: repeated).
fn runLive(arena: std.mem.Allocator, io: std.Io, dir: std.Io.Dir, name: []const u8, c: LinkCase, events: []const std.json.Value, strict: bool) !Outcome {
    const r = try LiveRig.create(arena, arena, io, dir, name, events, strict);
    var closed = false;
    defer if (!closed) r.deinit();
    const i = r.interface();
    const m = &r.m;
    if (!try i.connect(m)) return error.ConnectFailed;
    try i.setCommParameter(m, c.params);
    i.setCommRepeats(c.repeats);
    const results = try arena.alloc(Result, c.calls.len);
    for (c.calls, results) |call_, *out| {
        switch (call_) {
            .transmit => |request| {
                const buf = if (request.len == 0) request else try std.mem.concat(arena, u8, &.{ request, &.{0} });
                const answer = i.transmitData(m, buf) catch |e| switch (e) {
                    error.Raised => {
                        out.* = .{ .@"error" = errors.name(m.error_last) orelse return error.UnknownCode };
                        continue;
                    },
                    else => return e,
                };
                // With no error trapped a refusal raises; upstream's false never returns here.
                out.* = .{ .ok = try upperHex(arena, answer orelse return error.NoAnswer) };
            },
            .params => |p| {
                i.setCommParameter(m, p) catch |e| switch (e) {
                    error.Raised => {
                        out.* = .{ .@"error" = errors.name(m.error_last) orelse return error.UnknownCode };
                        continue;
                    },
                    else => return e,
                };
                out.* = .{ .value = "set" };
            },
            .battery, .ignition => {
                const v = (if (call_ == .battery) try i.batteryVoltage(m) else try i.ignitionVoltage(m)) orelse return error.NoValue;
                out.* = .{ .value = try std.fmt.allocPrint(arena, "{d}", .{v}) };
            },
            .state => out.* = .{ .value = try upperHex(arena, (try i.state(m)) orelse return error.NoValue) },
        }
    }
    const last_reason = obd.reasonName(r.live.lastReason());
    if (!try i.disconnect(m)) return error.DisconnectFailed;
    return finish(arena, r, &closed, results, last_reason);
}

/// Bytes as Convert.ToHexString writes them: upper-case hex digits, no separators.
fn upperHex(arena: std.mem.Allocator, bytes: []const u8) ![]const u8 {
    const digits = "0123456789ABCDEF";
    const out = try arena.alloc(u8, bytes.len * 2);
    for (bytes, 0..) |byte, i| {
        out[2 * i] = digits[byte >> 4];
        out[2 * i + 1] = digits[byte & 0x0F];
    }
    return out;
}

/// For tests: a JSON array of recording events.
pub fn parseEvents(arena: std.mem.Allocator, json: []const u8) ![]const std.json.Value {
    const v = try std.json.parseFromSliceLeaky(std.json.Value, arena, json, .{});
    if (v != .array) return error.UnexpectedToken;
    return v.array.items;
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
    /// Decision J on a block shorter than upstream's 30 values: the reference answers IFH-0041
    /// before any line call (Obd:829-833); `parse` answers IFH-0014 (final review C, Minor 5).
    decision_j_short,
};

const not_parse_s = [_]struct { name: []const u8, owner: Owner }{
    .{ .name = "0x010F, baud 0", .owner = .binding },
    .{ .name = "0x0005, long enough", .owner = .latched_line },
    .{ .name = "0x0006, long enough", .owner = .latched_line },
    .{ .name = "0x010C, long enough", .owner = .latched_line },
    .{ .name = "0x0110, short", .owner = .decision_j_short },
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
        // The record is the reference's own length check.
        .decision_j_short => if (code == errors.ifh_0041 and c.failed and c.refusal == null) .{ .raise = errors.ifh_0014 } else null,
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
        .failed => {
            try testing.expect(got == .failed);
            // The one block that throws is the 7-value KWP2000* block, and what the throw leaves
            // is held as well as its tag (final review A1, Minor 5): upstream's reset, then
            // ParTransmitFunc and the four timeouts from elements 2 to 5 (Obd:780-794); the read
            // of element 7 (Obd:795) threw before RetryNr78 and TimeoutNr78 were set.
            try testing.expectEqual(@as(usize, 7), c.params.len);
            try testing.expectEqual(@as(u32, 0x010D), c.params[0]);
            try testing.expectEqualStrings(params.index_out_of_range, got.failed.exception);
            var left = params.cleared;
            left.transmit = .kwp2000_star;
            left.timeout_std = @bitCast(c.params[2]);
            left.regen_time = @bitCast(c.params[3]);
            left.timeout_tel_end = @bitCast(c.params[4]);
            left.interbyte_time = @bitCast(c.params[5]);
            try testing.expectEqual(left, got.failed.left);
        },
        .upstream_only => try testing.expect(got == .upstream_only),
        .raise => |code| try testing.expectEqual(Parsed{ .raise = code }, got),
    }
    const owner = ownerOf(c.name);
    const line = findOp(c.strict, "line");
    if (owner != null and owner.? == .decision_j) return;
    if (got == .params and owner == null) {
        // The line the setter asked for is the one parse gives (Obd:871, :886, :892).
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

/// A refusal's `what` and `concept` are the golden `refused` event's, as its reason is the case's
/// `refusal` (final review A2, Minor 7): the reference's strict calls hold all three.
fn expectRefusalRecorded(c: ConceptCase, what: []const u8, concept: ?u32) !void {
    const e = findOp(c.strict, "refused") orelse return error.TestUnexpectedResult;
    try testing.expectEqualStrings(try field(e, "what", .string), what);
    try testing.expectEqual(try field(e, "concept", .integer), @as(i64, concept orelse return error.TestUnexpectedResult));
}

test "parse: every block of concept-cases.json answers what the .NET engine answers" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const cases = try readConceptCases(arena.allocator(), @embedFile("concept_cases"));
    // The .NET side pins the same count (ConceptCasesTests.Every_case_name_is_unique).
    try testing.expectEqual(42, cases.len);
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
    // KWP2000* block fails, the gate's three are upstream_only, the rest raise (both D-CAN blocks
    // among them).
    try testing.expectEqual(14, by_tag.get(.params));
    try testing.expectEqual(1, by_tag.get(.failed));
    try testing.expectEqual(3, by_tag.get(.upstream_only));
    try testing.expectEqual(24, by_tag.get(.raise));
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

/// LinkCasesTests.Names, in its order.
const link_case_names = [_][]const u8{
    "ident answered",
    "800 ms module",
    "no echo",
    "wrong echo",
    "no answer",
    "short answer",
    "bad checksum",
    "length in byte 3",
    "16-bit length",
    "response pending, then the answer",
    "response pending three times (RetryNr78 2)",
    "response pending four times (RetryNr78 2)",
    "pending from another address",
    "two functional answers",
    "a retry that succeeds",
    "a retry that is not made after an echo failure",
    "header that is not a response",
    "DSR high",
    "DSR low",
    "refused write",
    "KWP2000*: answered",
    "KWP2000*: no answer",
    "KWP2000*: wrong echo",
    "KWP2000*: bad checksum",
    "KWP2000*: response pending, then the answer",
    "checksum flags 0: the request is sent as given",
    "checksum flags 2: a wrong checksum is taken",
    "a refused block after a block: no transmit",
};

fn linkCase(cases: []const LinkCase, name: []const u8) !LinkCase {
    for (cases) |c| if (std.mem.eql(u8, c.name, name)) return c;
    std.debug.print("no link case \"{s}\"\n", .{name});
    return error.TestUnexpectedResult;
}

/// A recorded event's "op".
fn opOf(e: std.json.Value) ?[]const u8 {
    if (e != .object) return null;
    const o = e.object.get("op") orelse return null;
    return if (o == .string) o.string else null;
}

/// The setter's five calls, in the order Obd:869-905 makes them after the declaration.
const setter_ops = [_][]const u8{ "concept", "line", "dtr", "rts", "interbyte" };

test "link-cases.json reads: 28 cases, the names in LinkCasesTests' order" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const cases = try readLinkCases(arena.allocator(), @embedFile("link_cases"));
    try testing.expectEqual(link_case_names.len, cases.len);
    for (link_case_names, cases) |name, c| try testing.expectEqualStrings(name, c.name);
    // Spot checks of each part.
    const ident = cases[0];
    try testing.expectEqualSlices(u32, &.{ 0x010F, 115200, 1200, 20, 10, 2, 5000 }, ident.params);
    try testing.expectEqual(0, ident.repeats);
    try testing.expectEqual(3, ident.recording.len);
    try testing.expectEqualSlices(u8, &.{ 0x82, 0x12, 0xF1, 0x1A, 0x80 }, ident.calls[0].transmit);
    try testing.expectEqualStrings("82F1125A805F", ident.results[0].ok);
    try testing.expectEqualStrings("Ok", ident.last_reason);
    try testing.expectEqual(11, ident.strict.len);
    const dsr = try linkCase(cases, "DSR low");
    try testing.expectEqualDeep(&[_]Call{ .battery, .ignition, .state }, dsr.calls);
    try testing.expectEqualStrings("0030", dsr.results[2].value);
    const two = try linkCase(cases, "two functional answers");
    try testing.expectEqual(0, two.calls[1].transmit.len);
    const refused = try linkCase(cases, "refused write");
    try testing.expectEqualStrings("EDIABAS_IFH_0003", refused.results[0].@"error");
    try testing.expectEqualStrings("GateRefused", refused.last_reason);
    const again = try linkCase(cases, "a refused block after a block: no transmit");
    try testing.expectEqualSlices(u32, &.{ 0x010F, 115200, 1200 }, again.calls[0].params);
}

test "readLinkCases: a call has one key, a result one of its three shapes, numbers are integers" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const good =
        \\{"comment": "c", "cases": [{"name": "n", "given": {"params": [271], "repeats": 1, "recording": [], "calls": [{"transmit": "0aFF"}, {"state": true}]},
        \\ "expect": {"results": [{"ok": true, "hex": "00"}, {"ok": false, "error": "E"}, {"value": "1"}], "lastReason": "Ok", "strict": []}}]}
    ;
    const cases = try readLinkCases(a, good);
    try testing.expectEqualSlices(u8, &.{ 0x0A, 0xFF }, cases[0].calls[0].transmit);
    try testing.expectEqual(Call.state, cases[0].calls[1]);
    try testing.expectEqual(1, cases[0].repeats);
    try testing.expectEqualStrings("E", cases[0].results[1].@"error");
    for ([_][2][]const u8{
        // Two keys in one call; none; an unknown one; a reading written false; odd hex; not hex.
        .{ "{\"transmit\": \"00\", \"state\": true}", "{\"value\": \"1\"}" },
        .{ "{}", "{\"value\": \"1\"}" },
        .{ "{\"xsend\": \"00\"}", "{\"value\": \"1\"}" },
        .{ "{\"battery\": false}", "{\"value\": \"1\"}" },
        .{ "{\"transmit\": \"0\"}", "{\"value\": \"1\"}" },
        .{ "{\"transmit\": \"0g\"}", "{\"value\": \"1\"}" },
        // A setter's block as a string, or holding a string.
        .{ "{\"params\": \"271\"}", "{\"value\": \"set\"}" },
        .{ "{\"params\": [\"271\"]}", "{\"value\": \"set\"}" },
        // A result mixing shapes, or missing its half; hex as a byte array.
        .{ "{\"state\": true}", "{\"ok\": true, \"value\": \"1\"}" },
        .{ "{\"state\": true}", "{\"ok\": true, \"error\": \"E\"}" },
        .{ "{\"state\": true}", "{\"ok\": false, \"hex\": \"00\"}" },
        .{ "{\"state\": true}", "{\"ok\": true}" },
        .{ "{\"state\": true}", "{\"ok\": true, \"hex\": [0]}" },
    }) |pair| {
        const json = try std.fmt.allocPrint(a,
            \\{{"comment": "c", "cases": [{{"name": "n", "given": {{"params": [], "repeats": 0, "recording": [], "calls": [{s}]}},
            \\ "expect": {{"results": [{s}], "lastReason": "Ok", "strict": []}}}}]}}
        , .{ pair[0], pair[1] });
        if (readLinkCases(a, json)) |_| {
            std.debug.print("accepted: {s}\n", .{json});
            return error.TestUnexpectedResult;
        } else |_| {}
    }
    // repeats as a string, or negative.
    for ([_][]const u8{ "\"1\"", "-1" }) |n| {
        const json = try std.fmt.allocPrint(a,
            \\{{"comment": "c", "cases": [{{"name": "n", "given": {{"params": [], "repeats": {s}, "recording": [], "calls": []}},
            \\ "expect": {{"results": [], "lastReason": "Ok", "strict": []}}}}]}}
        , .{n});
        if (readLinkCases(a, json)) |_| return error.TestUnexpectedResult else |_| {}
    }
}

/// Runs the setter of `c` on a strict replay of the first five of its recorded calls.
fn setterOnly(c: LinkCase, want_line: []const u8) !void {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    // The reference's first five calls are the setter's, in its order.
    for (setter_ops, c.strict[0..setter_ops.len]) |op, e| try testing.expectEqualStrings(op, opOf(e).?);
    const line = c.strict[1].object;
    const got_line = try std.fmt.allocPrint(a, "{d} {d}{s}", .{ line.get("baud").?.integer, line.get("bits").?.integer, line.get("parity").?.string });
    try testing.expectEqualStrings(want_line, got_line);
    const r = try Rig.create(testing.allocator, a, testing.io, tmp.dir, "setter.jsonl", c.strict[0..setter_ops.len], true);
    defer r.deinit();
    try testing.expect(r.obd.connect());
    try testing.expectEqual(obd.SetResult.ok, try r.obd.setCommParameter(c.params));
    try testing.expectEqual(null, r.replay.mismatch());
    try testing.expectEqual(0, r.replay.remaining());
    try testing.expectEqualStrings("Ok", obd.reasonName(r.obd.lastReason()));
    try testing.expectEqual(params.parse(c.params).params.par(), r.obd.par());
    try testing.expectEqualSlices(u32, c.params, r.obd.commParameter().?);
}

test "setCommParameter, BMW-FAST: concept, line 115200 8N1, DTR on, RTS off, inter-byte 0, in that order" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const c = try linkCase(try readLinkCases(arena.allocator(), @embedFile("link_cases")), "ident answered");
    try testing.expectEqual(true, c.strict[2].object.get("on").?.bool);
    try testing.expectEqual(false, c.strict[3].object.get("on").?.bool);
    try testing.expectEqual(0, c.strict[4].object.get("ms").?.integer);
    try setterOnly(c, "115200 8none");
}

test "setCommParameter, KWP2000*: concept, line 9600 8E1, DTR off, RTS off, inter-byte 0" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const c = try linkCase(try readLinkCases(arena.allocator(), @embedFile("link_cases")), "KWP2000*: answered");
    try testing.expectEqual(false, c.strict[2].object.get("on").?.bool);
    try testing.expectEqual(false, c.strict[3].object.get("on").?.bool);
    // The line's inter-byte time is 0 (Obd:900); the block's 5 is the transmit's own.
    try testing.expectEqual(0, c.strict[4].object.get("ms").?.integer);
    try setterOnly(c, "9600 8even");
}

/// The setter's answer as concept-cases.json records it: ErrorCodeLast's name, and whether the
/// setter threw.
fn answerOf(r: obd.SetResult) struct { @"error": []const u8, failed: bool } {
    return switch (r) {
        .ok => .{ .@"error" = "EDIABAS_ERR_NONE", .failed = false },
        .raise => |code| .{ .@"error" = errors.name(code) orelse "?", .failed = true },
        // A .NET exception: no EDIABAS error.
        .failed => .{ .@"error" = "EDIABAS_ERR_NONE", .failed = true },
    };
}

test "setCommParameter: every block of concept-cases.json makes the reference's calls and gives its error" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const cases = try readConceptCases(a, @embedFile("concept_cases"));
    try testing.expectEqual(42, cases.len);
    var decision_j: usize = 0;
    var decision_j_short: usize = 0;
    var upstream_only: usize = 0;
    for (cases, 0..) |c, i| {
        errdefer std.debug.print("concept case \"{s}\"\n", .{c.name});
        const name = try std.fmt.allocPrint(a, "case-{d}.jsonl", .{i});
        const r = try Rig.create(testing.allocator, a, testing.io, tmp.dir, name, c.strict, true);
        defer r.deinit();
        try testing.expect(r.obd.connect());
        const answer = answerOf(try r.obd.setCommParameter(c.params));
        const refusal: ?[]const u8 = if (r.obd.refusal()) |info| @tagName(info.reason) else null;
        if (ownerOf(c.name) == .decision_j) {
            // Decision J: the reference accepts D-CAN and sets its line; this engine declares the
            // block (the gate accepts D-CAN, nothing latches) and answers IFH-0014 with no line
            // call: the reference's other four calls are left.
            decision_j += 1;
            try testing.expectEqualStrings("EDIABAS_ERR_NONE", c.@"error");
            try testing.expectEqualStrings("EDIABAS_IFH_0014", answer.@"error");
            try testing.expect(answer.failed);
            try testing.expectEqual(4, r.replay.remaining());
            for (setter_ops[1..], c.strict[1..]) |op, e| try testing.expectEqualStrings(op, opOf(e).?);
        } else if (ownerOf(c.name) == .decision_j_short) {
            // The reference's length check answers IFH-0041 after the declaration; this engine
            // answers IFH-0014 there. Both raise, and neither makes a line call.
            decision_j_short += 1;
            try testing.expectEqualStrings("EDIABAS_IFH_0041", c.@"error");
            try testing.expectEqualStrings("EDIABAS_IFH_0014", answer.@"error");
            try testing.expect(answer.failed and c.failed);
            try testing.expectEqual(0, r.replay.remaining());
        } else {
            try testing.expectEqualStrings(c.@"error", answer.@"error");
            try testing.expectEqual(c.failed, answer.failed);
            try testing.expectEqual(0, r.replay.remaining());
        }
        try testing.expectEqual(null, r.replay.mismatch());
        try testing.expectEqualStrings(c.last_reason, obd.reasonName(r.obd.lastReason()));
        if (c.refusal) |want| try testing.expectEqualStrings(want, refusal.?) else try testing.expectEqual(null, refusal);
        if (r.obd.refusal()) |info| try expectRefusalRecorded(c, @tagName(info.what), info.concept);
        if (params.parse(c.params) == .upstream_only) {
            // The link answers a concept it has no transport for by trusting libkline's gate to
            // latch on its declaration (obd.zig's lineRefused, which otherwise records Io): every
            // such concept here is refused at the declaration, so the gate accepting one fails
            // this test, not the link silently.
            upstream_only += 1;
            try testing.expect(r.obd.isLatched());
            try testing.expectEqual(.concept, r.obd.refusal().?.what);
            try testing.expectEqual(.gate_refused, r.obd.lastReason());
        }
    }
    try testing.expectEqual(1, decision_j);
    try testing.expectEqual(1, decision_j_short);
    try testing.expectEqual(3, upstream_only);
}

test "concept cases: every one through the interface table" {
    // Task 8: each block of concept-cases.json set through link/live.zig's table on a connected
    // strict replay of the reference's calls, read as ConceptCasesTests.Run reads the .NET
    // engine: ErrorCodeLast afterwards (the machine's last error: none is trapped, so every
    // EDIABAS error raises), and whether the setter threw (an EDIABAS error, or .NET's exception,
    // which fails the job). The reference's calls are used up with no mismatch; D-CAN (decision
    // J) leaves the reference's four line calls, as the link test above says.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const cases = try readConceptCases(a, @embedFile("concept_cases"));
    try testing.expectEqual(42, cases.len);
    var decision_j: usize = 0;
    var decision_j_short: usize = 0;
    var exceptions: usize = 0;
    for (cases, 0..) |c, n| {
        errdefer std.debug.print("concept case \"{s}\"\n", .{c.name});
        const name = try std.fmt.allocPrint(a, "live-case-{d}.jsonl", .{n});
        const r = try LiveRig.create(testing.allocator, a, testing.io, tmp.dir, name, c.strict, true);
        defer r.deinit();
        const i = r.interface();
        try testing.expect(try i.connect(&r.m));
        try testing.expectEqual(errors.err_none, r.m.error_last);
        var failed = false;
        i.setCommParameter(&r.m, c.params) catch |e| switch (e) {
            error.Raised => failed = true,
            error.Failed => {
                failed = true;
                exceptions += 1;
                try testing.expectEqualStrings("Index was outside the bounds of the array.", r.m.failure);
            },
            else => return e,
        };
        const got_error = errors.name(r.m.error_last) orelse return error.UnknownCode;
        if (ownerOf(c.name) == .decision_j) {
            decision_j += 1;
            try testing.expectEqualStrings("EDIABAS_ERR_NONE", c.@"error");
            try testing.expectEqualStrings("EDIABAS_IFH_0014", got_error);
            try testing.expect(failed);
            try testing.expectEqual(4, r.replay.remaining());
        } else if (ownerOf(c.name) == .decision_j_short) {
            decision_j_short += 1;
            try testing.expectEqualStrings("EDIABAS_IFH_0041", c.@"error");
            try testing.expectEqualStrings("EDIABAS_IFH_0014", got_error);
            try testing.expect(failed and c.failed);
            try testing.expectEqual(0, r.replay.remaining());
        } else {
            try testing.expectEqualStrings(c.@"error", got_error);
            try testing.expectEqual(c.failed, failed);
            try testing.expectEqual(0, r.replay.remaining());
        }
        try testing.expectEqual(null, r.replay.mismatch());
        try testing.expectEqualStrings(c.last_reason, obd.reasonName(r.live.lastReason()));
        const refusal: ?[]const u8 = if (r.live.refusal()) |info| @tagName(info.reason) else null;
        if (c.refusal) |want| try testing.expectEqualStrings(want, refusal.?) else try testing.expectEqual(null, refusal);
        if (r.live.refusal()) |info| try expectRefusalRecorded(c, @tagName(info.what), info.concept);
        // Connected after the setter whatever it answered: only a connect or a disconnect moves it.
        try testing.expect(i.connected());
        try testing.expectEqual(1, r.replay.opens());
    }
    try testing.expectEqual(1, decision_j);
    try testing.expectEqual(1, decision_j_short);
    // The 7-value KWP2000* block is the only one that throws .NET's exception.
    try testing.expectEqual(1, exceptions);
}

test "link case: refused write" {
    // IFH-0003 is the transmit's (task 5); here the setter, then the send of the refused frame as
    // the transmit sends it (checksum included): the calls end at the refusal, and the latch and
    // the refusal outlive the session.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const c = try linkCase(try readLinkCases(a, @embedFile("link_cases")), "refused write");
    const last = c.strict[c.strict.len - 1].object;
    try testing.expectEqualStrings("refused", last.get("op").?.string);
    const frame = try hexBytes(a, last.get("hex").?.string);
    const r = try Rig.create(testing.allocator, a, testing.io, tmp.dir, "refused.jsonl", c.strict, true);
    defer r.deinit();
    try testing.expect(r.obd.connect());
    try testing.expectEqual(obd.SetResult.ok, try r.obd.setCommParameter(c.params));
    try testing.expectEqual(obd.Done.failed, r.obd.sendData(frame, r.obd.par().interbyte_time));
    try testing.expectEqual(null, r.replay.mismatch());
    try testing.expectEqual(0, r.replay.remaining());
    try testing.expectEqualStrings(c.last_reason, obd.reasonName(r.obd.lastReason()));
    const info = r.obd.refusal().?;
    try testing.expectEqualStrings(last.get("what").?.string, @tagName(info.what));
    try testing.expectEqualStrings(last.get("reason").?.string, @tagName(info.reason));
    try testing.expectEqual(last.get("concept").?.integer, info.concept.?);
    try testing.expectEqualSlices(u8, frame, info.frame[0..info.frame_len]);
    // A disconnect and a connect: nothing is opened, the refusal and the reason are kept.
    try testing.expect(r.obd.disconnect());
    try testing.expect(!r.obd.connect());
    try testing.expectEqual(1, r.replay.opens());
    try testing.expectEqualStrings("GateRefused", obd.reasonName(r.obd.lastReason()));
    try testing.expectEqual(info, r.obd.refusal().?);
}

/// The layer that completes each link case, after the setter's five calls (this layer's).
const Layer = enum {
    /// Completed here: "link case: refused write", and a second setter (its declaration; the
    /// refused block leaves no transmit, so the transmit after it makes no call).
    l2_link,
    /// Task 5: the BMW-FAST transact loop.
    l3_transact,
    /// Task 6: the retries, DSR and the state.
    l4_retries,
    /// Task 7: KWP2000*.
    l5_kwp2000_star,
};

const layer_of = [_]struct { name: []const u8, layer: Layer }{
    .{ .name = "ident answered", .layer = .l3_transact },
    .{ .name = "800 ms module", .layer = .l3_transact },
    .{ .name = "no echo", .layer = .l3_transact },
    .{ .name = "wrong echo", .layer = .l3_transact },
    .{ .name = "no answer", .layer = .l3_transact },
    .{ .name = "short answer", .layer = .l3_transact },
    .{ .name = "bad checksum", .layer = .l3_transact },
    .{ .name = "length in byte 3", .layer = .l3_transact },
    .{ .name = "16-bit length", .layer = .l3_transact },
    .{ .name = "response pending, then the answer", .layer = .l3_transact },
    .{ .name = "response pending three times (RetryNr78 2)", .layer = .l3_transact },
    .{ .name = "response pending four times (RetryNr78 2)", .layer = .l3_transact },
    .{ .name = "pending from another address", .layer = .l3_transact },
    .{ .name = "two functional answers", .layer = .l3_transact },
    .{ .name = "header that is not a response", .layer = .l3_transact },
    .{ .name = "a retry that succeeds", .layer = .l4_retries },
    .{ .name = "a retry that is not made after an echo failure", .layer = .l4_retries },
    .{ .name = "DSR high", .layer = .l4_retries },
    .{ .name = "DSR low", .layer = .l4_retries },
    .{ .name = "refused write", .layer = .l2_link },
    .{ .name = "KWP2000*: answered", .layer = .l5_kwp2000_star },
    .{ .name = "KWP2000*: no answer", .layer = .l5_kwp2000_star },
    .{ .name = "KWP2000*: wrong echo", .layer = .l5_kwp2000_star },
    .{ .name = "KWP2000*: bad checksum", .layer = .l5_kwp2000_star },
    .{ .name = "KWP2000*: response pending, then the answer", .layer = .l5_kwp2000_star },
    .{ .name = "checksum flags 0: the request is sent as given", .layer = .l3_transact },
    .{ .name = "checksum flags 2: a wrong checksum is taken", .layer = .l3_transact },
    .{ .name = "a refused block after a block: no transmit", .layer = .l2_link },
};

test "link cases: on a strict replay of each case's calls the setter makes its first five; the layer that makes the rest is named per case" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const cases = try readLinkCases(a, @embedFile("link_cases"));
    var placed: [layer_of.len]usize = @splat(0);
    var per_layer: std.enums.EnumArray(Layer, usize) = .initFill(0);
    for (cases, 0..) |c, i| {
        errdefer std.debug.print("link case \"{s}\"\n", .{c.name});
        const layer = for (layer_of, &placed) |l, *n| {
            if (std.mem.eql(u8, l.name, c.name)) {
                n.* += 1;
                break l.layer;
            }
        } else {
            std.debug.print("cannot place: no layer is named for this case\n", .{});
            return error.TestUnexpectedResult;
        };
        per_layer.getPtr(layer).* += 1;
        for (setter_ops, c.strict[0..setter_ops.len]) |op, e| try testing.expectEqualStrings(op, opOf(e).?);
        const name = try std.fmt.allocPrint(a, "link-{d}.jsonl", .{i});
        const r = try Rig.create(testing.allocator, a, testing.io, tmp.dir, name, c.strict, true);
        defer r.deinit();
        try testing.expect(r.obd.connect());
        try testing.expectEqual(obd.SetResult.ok, try r.obd.setCommParameter(c.params));
        try testing.expectEqual(null, r.replay.mismatch());
        // What is left is the named layer's: every later call (a refusal is a record of the
        // latch, not a call, and a strict replay skips it).
        var calls_left: usize = 0;
        for (c.strict[setter_ops.len..]) |e| {
            if (!std.mem.eql(u8, opOf(e).?, "refused")) calls_left += 1;
        }
        try testing.expectEqual(calls_left, r.replay.remaining());
        try testing.expect(calls_left > 0);
    }
    // Every named case is in the file, once.
    for (layer_of, placed) |l, n| {
        if (n != 1) std.debug.print("\"{s}\" is in the file {d} times\n", .{ l.name, n });
        try testing.expectEqual(1, n);
    }
    // 25 until the final review (A1, Minor 2) added the checksum flags (L3) and a setter after
    // a setter (L2).
    try testing.expectEqual(2, per_layer.get(.l2_link));
    try testing.expectEqual(17, per_layer.get(.l3_transact));
    try testing.expectEqual(4, per_layer.get(.l4_retries));
    try testing.expectEqual(5, per_layer.get(.l5_kwp2000_star));
}

/// The two cases in which no echo ever comes: this engine's calls hold one more receive (README D80).
const late_echo_cases = [_][]const u8{ "no echo", "a retry that is not made after an echo failure" };

/// `c.strict` as this engine makes it: in the `late_echo_cases`, after the echo's receive that got
/// nothing, the same receive with D80's 180 ms. The file keeps the .NET engine's calls.
fn strictHere(a: std.mem.Allocator, c: LinkCase) ![]const std.json.Value {
    for (late_echo_cases) |name| {
        if (std.mem.eql(u8, name, c.name)) break;
    } else return c.strict;
    const at = for (c.strict, 0..) |e, i| {
        if (std.mem.eql(u8, opOf(e).?, "recv")) break i;
    } else return error.TestUnexpectedResult;
    try testing.expectEqual(120, c.strict[at].object.get("timeout_ms").?.integer);
    try testing.expectEqualStrings("", c.strict[at].object.get("hex").?.string);
    var again: std.json.ObjectMap = try c.strict[at].object.clone(a);
    try again.put(a, "timeout_ms", .{ .integer = 180 });
    return std.mem.concat(a, std.json.Value, &.{ c.strict[0 .. at + 1], &.{.{ .object = again }}, c.strict[at + 1 ..] });
}

/// LinkCasesTests.Build's checks of one case, on this engine's link: on a strict replay of its
/// expect.strict and on a lenient replay of its given.recording, the .NET engine's results and
/// last reason, no mismatch, every event used, one open. One exception, as that test makes it
/// (LinkCasesTests.cs:137-139): a refused send consumes no event, so "refused write" leaves its
/// recording's one send unused on the lenient replay.
fn expectCase(a: std.mem.Allocator, dir: std.Io.Dir, c: LinkCase, index: usize, through: Through) !void {
    errdefer std.debug.print("link case \"{s}\" through {s}\n", .{ c.name, @tagName(through) });
    for ([_]bool{ true, false }) |strict| {
        errdefer std.debug.print("on a {s} replay\n", .{if (strict) "strict" else "lenient"});
        const name = try std.fmt.allocPrint(a, "case-{s}-{d}-{}.jsonl", .{ @tagName(through), index, strict });
        const out = try runCase(a, testing.io, dir, name, c, if (strict) try strictHere(a, c) else c.recording, strict, through);
        try testing.expectEqualDeep(c.results, out.results);
        try testing.expectEqualStrings(c.last_reason, out.last_reason);
        try testing.expectEqual(null, out.mismatch);
        const unused: usize = if (!strict and std.mem.eql(u8, c.name, "refused write")) 1 else 0;
        try testing.expectEqual(unused, out.remaining);
        try testing.expectEqual(1, out.opens);
    }
}

/// The cases named for `layer` above, each run by `expectCase`; the number run.
fn expectLayer(layer: Layer) !usize {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const cases = try readLinkCases(a, @embedFile("link_cases"));
    var ran: usize = 0;
    for (layer_of) |l| {
        if (l.layer != layer) continue;
        try expectCase(a, tmp.dir, try linkCase(cases, l.name), ran, .obd);
        ran += 1;
    }
    return ran;
}

test "link cases, L3: the seventeen, each on a strict replay of its expect.strict and on a lenient replay of its given.recording" {
    // The cases are those named for this layer above, so a case nobody placed still fails the
    // placement test.
    try testing.expectEqual(17, try expectLayer(.l3_transact));
}

test "link cases, L4: a retry that succeeds; a retry that is not made after an echo failure; DSR high; DSR low" {
    // Strict and lenient, as the L3 cases.
    try testing.expectEqual(4, try expectLayer(.l4_retries));
}

test "link cases, L5: the five KWP2000* cases, strict and lenient" {
    try testing.expectEqual(5, try expectLayer(.l5_kwp2000_star));
}

test "link cases: all 28" {
    // The whole file, by concept: every case whose block is BMW-FAST (0x010F) or KWP2000*
    // (0x010D) runs through the link, whatever layer it is named for, so none is left out by a
    // name list. A case of any other concept has no transport here and fails the test.
    try expectAll(.obd);
}

test "link cases: all 28 through the interface table, strict and lenient" {
    // Task 8: the same 28, each through link/live.zig's table (connect, set_comm_parameter,
    // set_comm_repeats, the calls, disconnect), strict and lenient, with the .NET engine's results.
    try expectAll(.live);
}

/// Every case of link-cases.json through `through`, by concept (see "link cases: all 28").
fn expectAll(through: Through) !void {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const cases = try readLinkCases(a, @embedFile("link_cases"));
    var per_concept: std.enums.EnumArray(params.Concept, usize) = .initFill(0);
    for (cases, 0..) |c, i| {
        const concept: ?params.Concept = if (c.params.len == 0) null else std.enums.fromInt(params.Concept, c.params[0]);
        const known = concept orelse {
            std.debug.print("link case \"{s}\": no concept this engine has a transport for\n", .{c.name});
            return error.TestUnexpectedResult;
        };
        try expectCase(a, tmp.dir, c, i, through);
        per_concept.getPtr(known).* += 1;
    }
    try testing.expectEqual(28, cases.len);
    try testing.expectEqual(23, per_concept.get(.bmw_fast));
    try testing.expectEqual(5, per_concept.get(.kwp2000_star));
}

test "runCase: a result the golden file does not hold is told apart from a match" {
    // The comparison above is not vacuous: a case run against another case's recording differs.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const cases = try readLinkCases(a, @embedFile("link_cases"));
    const ident = try linkCase(cases, "ident answered");
    const bad = try linkCase(cases, "bad checksum");
    const out = try runCase(a, testing.io, tmp.dir, "cross.jsonl", ident, bad.recording, false, .obd);
    try testing.expectEqualDeep(bad.results, out.results);
    try testing.expectEqualStrings("EDIABAS_IFH_0009", out.results[0].@"error");
    // Strict: a different request is a mismatch, named.
    const other = try linkCase(cases, "length in byte 3");
    const s = try runCase(a, testing.io, tmp.dir, "cross-strict.jsonl", other, ident.strict, true, .obd);
    try testing.expect(s.mismatch != null);
}
