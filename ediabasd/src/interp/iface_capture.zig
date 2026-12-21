//! reference/engine/EdiabasLib.Native/CaptureInterface.cs in Zig: an in-memory interface that opens
//! nothing. It reports itself connected after InterfaceConnect, so xsetpar and the other opcodes
//! that check Connected reach it; it keeps the parameters and answer lengths a job sets, and
//! stops the job (fails it with CaptureStopException's message) at the first member that would
//! reach a car: any transmit, reset, boot, port, loop test, programming voltage or SI relay.
//! Battery and ignition voltage read as 12000 mV, key bytes and state as empty, and stopping
//! frequent mode succeeds. Member by member against the C# class.
//!
//! What it exposes is what the C# class exposes and the `--calls` lines carry (rulings F1 and F1
//! extended), nothing more: the calls in order, by the C# class's names (InterfaceConnect and
//! the three setters are not calls); how many times the parameters were set; the last parameter
//! array and the last answer-length array, each a copy as given, null until set.
//!
//! Memory: the two arrays are kept in buffers reused from one set to the next, so a job that sets
//! them in a loop holds one of each. The calls are capped at max_calls (README D23), a bound the
//! C# class lacks: past it a recorded call fails the job.

const std = @import("std");
const iface = @import("iface.zig");
const machine = @import("machine.zig");
const Machine = machine.Machine;
const Error = iface.Error;

pub const Capture = struct {
    arena: std.mem.Allocator,
    /// CaptureInterface.Calls: the names of the calls in the order they were made. Each is a
    /// static string.
    calls: std.ArrayList([]const u8) = .empty,
    /// CaptureInterface.ParameterSets: how many times the parameters were set (C#'s int, which
    /// wraps; here a u32 that wraps).
    parameter_sets: u32 = 0,
    /// _connected.
    is_connected: bool = false,
    comm_parameter: std.ArrayList(u32) = .empty,
    comm_parameter_set: bool = false,
    comm_answer_len: std.ArrayList(i16) = .empty,
    comm_answer_len_set: bool = false,

    /// The most calls a Capture holds (README D23): 65,536 over its whole life (one Capture per
    /// run, as the runners make it), not per job; 1 MiB of names. The C# class's list grows
    /// without end; a job that loops on xkeyb or xbatt would make this one do the same.
    pub const max_calls = 1 << 16;

    /// The job's failure past max_calls.
    pub const too_many_calls = "capture interface: more than 65536 calls recorded";

    /// `arena` holds the calls and the two arrays; it outlives the Capture.
    pub fn init(arena: std.mem.Allocator) Capture {
        return .{ .arena = arena };
    }

    pub fn interface(self: *Capture) iface.Interface {
        return .{ .ctx = self, .vtable = &vtable };
    }

    /// LastCommParameter: the last parameter array xsetpar set, or null. The capture's own copy,
    /// made when it was set: valid until the next set rewrites it in place (C#'s property
    /// returns a clone that never changes; read it, or copy it, before the next xsetpar).
    pub fn lastCommParameter(self: *const Capture) ?[]const u32 {
        return if (self.comm_parameter_set) self.comm_parameter.items else null;
    }

    /// LastCommAnswerLen: the last answer-length array xawlen set, as given (the base class keeps
    /// only the first two), or null. The capture's own copy: valid until the next set rewrites
    /// it in place, as lastCommParameter.
    pub fn lastCommAnswerLen(self: *const Capture) ?[]const i16 {
        return if (self.comm_answer_len_set) self.comm_answer_len.items else null;
    }

    /// Where a job starts: the runner takes one before each job and reads the job's calls and
    /// parameter sets from it when the job is over (reference/harness/coverage/Program.cs's callsBefore and
    /// setsBefore). A call made after the last job's line is taken (upstream's ENDE when the
    /// engine is disposed) is on no line.
    pub const Mark = struct { calls: usize, parameter_sets: u32 };

    pub fn mark(self: *const Capture) Mark {
        return .{ .calls = self.calls.items.len, .parameter_sets = self.parameter_sets };
    }

    /// The calls made since `from`: valid until the next call is recorded.
    pub fn callsSince(self: *const Capture, from: Mark) []const []const u8 {
        return self.calls.items[@min(from.calls, self.calls.items.len)..];
    }

    /// The parameter sets since `from` (ParameterSets - setsBefore).
    pub fn parameterSetsSince(self: *const Capture, from: Mark) u32 {
        return self.parameter_sets -% from.parameter_sets;
    }

    /// Record(what).
    fn record(self: *Capture, m: *Machine, comptime what: []const u8) Error!void {
        if (self.calls.items.len >= max_calls) return m.fail(too_many_calls);
        try self.calls.append(self.arena, what);
    }

    /// Stop(what): Record(what), then CaptureStopException, which fails the job.
    fn stop(self: *Capture, m: *Machine, comptime what: []const u8) Error {
        try self.record(m, what);
        return m.fail(stopMessage(what));
    }
};

/// CaptureStopException's message (CaptureInterface.cs), for member `what`.
pub fn stopMessage(comptime what: []const u8) []const u8 {
    return "capture interface: stopped at '" ++ what ++ "', which would reach the vehicle";
}

/// VoltageMillivolts.
pub const voltage_mv: i64 = 12000;

const vtable: iface.VTable = .{
    .interface_type = interfaceType,
    .interface_name = interfaceName,
    .interface_ver_name = interfaceVerName,
    .interface_version = interfaceVersion,
    .connected = connected,
    .connect = connect,
    .disconnect = disconnect,
    .reset = stopBool("InterfaceReset"),
    .boot = stopBool("InterfaceBoot"),
    .transmit_cancel = transmitCancel,
    .set_comm_parameter = setCommParameter,
    .set_comm_repeats = setCommRepeats,
    .set_comm_answer_len = setCommAnswerLen,
    .transmit_data = stopRequest("TransmitData"),
    .transmit_frequent = transmitFrequent,
    .receive_frequent = receiveFrequent,
    .stop_frequent = stopFrequent,
    .raw_data = stopRequest("RawData"),
    .key_bytes = recordEmpty("KeyBytes"),
    .state = recordEmpty("State"),
    .battery_voltage = recordVoltage("BatteryVoltage"),
    .ignition_voltage = recordVoltage("IgnitionVoltage"),
    .loop_test = loopTest,
    .get_port = getPort,
    .set_port = setPort,
    .set_program_voltage = stopValue("SetProgramVoltage"),
    .switch_si_relais = stopValue("SwitchSiRelais"),
};

fn self_(ctx: *anyopaque) *Capture {
    return @ptrCast(@alignCast(ctx));
}

/// InterfaceType: "CAPTURE".
fn interfaceType(_: *anyopaque) []const u8 {
    return "CAPTURE";
}

/// InterfaceName: "CAPTURE".
fn interfaceName(_: *anyopaque) []const u8 {
    return "CAPTURE";
}

/// InterfaceVerName: "census capture interface (no IFH)".
fn interfaceVerName(_: *anyopaque) []const u8 {
    return "census capture interface (no IFH)";
}

/// InterfaceVersion: 0.
fn interfaceVersion(_: *anyopaque) u32 {
    return 0;
}

/// Connected: _connected.
fn connected(ctx: *anyopaque) bool {
    return self_(ctx).is_connected;
}

/// InterfaceConnect: _connected = true, true. Not a call, and not the base's (which would reset
/// the repeats, parameters and answer lengths and load simulation files).
fn connect(ctx: *anyopaque, _: *Machine) Error!bool {
    self_(ctx).is_connected = true;
    return true;
}

/// InterfaceDisconnect: _connected = false, true. Not a call.
fn disconnect(ctx: *anyopaque, _: *Machine) Error!bool {
    self_(ctx).is_connected = false;
    return true;
}

/// TransmitCancel: true, not a call.
fn transmitCancel(_: *anyopaque, _: bool) bool {
    return true;
}

/// CommParameter's setter: the array kept, a copy of it as LastCommParameter, ParameterSets + 1.
/// Not a call. The array kept and its copy are one buffer here: nothing reads the getter.
fn setCommParameter(ctx: *anyopaque, _: *Machine, params: []const u32) Error!void {
    const self = self_(ctx);
    self.comm_parameter.clearRetainingCapacity();
    try self.comm_parameter.appendSlice(self.arena, params);
    self.comm_parameter_set = true;
    self.parameter_sets +%= 1;
}

/// CommRepeats' setter, inherited from EdInterfaceBase (:672): it keeps the count, which nothing
/// reads and no `--calls` line carries; kept nowhere here. Not a call.
fn setCommRepeats(_: *anyopaque, _: u32) void {}

/// CommAnswerLen's setter: a copy as given as LastCommAnswerLen, then the base's setter, which
/// keeps the first two of two or more (nothing reads them) and logs them at the Ifh level (no
/// trace here carries it). Not a call.
fn setCommAnswerLen(ctx: *anyopaque, _: *Machine, lens: []const i16) Error!void {
    const self = self_(ctx);
    self.comm_answer_len.clearRetainingCapacity();
    try self.comm_answer_len.appendSlice(self.arena, lens);
    self.comm_answer_len_set = true;
}

/// TransmitFrequent: Stop.
fn transmitFrequent(ctx: *anyopaque, m: *Machine, _: []const u8) Error!bool {
    return self_(ctx).stop(m, "TransmitFrequent");
}

/// ReceiveFrequent: Stop.
fn receiveFrequent(ctx: *anyopaque, m: *Machine) Error!?[]const u8 {
    return self_(ctx).stop(m, "ReceiveFrequent");
}

/// StopFrequent: recorded, true. BMW INITs run xstopf before xsetpar; on K+DCAN it sends
/// nothing (the C# class's comment, EdInterfaceObd.cs:2179-2222).
fn stopFrequent(ctx: *anyopaque, m: *Machine) Error!bool {
    try self_(ctx).record(m, "StopFrequent");
    return true;
}

/// LoopTest: Stop.
fn loopTest(ctx: *anyopaque, m: *Machine) Error!u32 {
    return self_(ctx).stop(m, "LoopTest");
}

/// GetPort: Stop.
fn getPort(ctx: *anyopaque, m: *Machine, _: u32) Error!i64 {
    return self_(ctx).stop(m, "GetPort");
}

/// SetPort: Stop.
fn setPort(ctx: *anyopaque, m: *Machine, _: u32, _: u32) Error!void {
    return self_(ctx).stop(m, "SetPort");
}

/// A member with no arguments returning bool, Stop (InterfaceReset, InterfaceBoot).
fn stopBool(comptime what: []const u8) *const fn (*anyopaque, *Machine) Error!bool {
    return struct {
        fn f(ctx: *anyopaque, m: *Machine) Error!bool {
            return self_(ctx).stop(m, what);
        }
    }.f;
}

/// A member sending a request, Stop (TransmitData, RawData).
fn stopRequest(comptime what: []const u8) *const fn (*anyopaque, *Machine, []const u8) Error!?[]const u8 {
    return struct {
        fn f(ctx: *anyopaque, m: *Machine, _: []const u8) Error!?[]const u8 {
            return self_(ctx).stop(m, what);
        }
    }.f;
}

/// A member taking one value, Stop (SetProgramVoltage, SwitchSiRelais).
fn stopValue(comptime what: []const u8) *const fn (*anyopaque, *Machine, u32) Error!void {
    return struct {
        fn f(ctx: *anyopaque, m: *Machine, _: u32) Error!void {
            return self_(ctx).stop(m, what);
        }
    }.f;
}

/// KeyBytes, State: recorded, an empty array (Array.Empty<byte>()).
fn recordEmpty(comptime what: []const u8) *const fn (*anyopaque, *Machine) Error!?[]const u8 {
    return struct {
        fn f(ctx: *anyopaque, m: *Machine) Error!?[]const u8 {
            try self_(ctx).record(m, what);
            return "";
        }
    }.f;
}

/// BatteryVoltage, IgnitionVoltage: recorded, VoltageMillivolts.
fn recordVoltage(comptime what: []const u8) *const fn (*anyopaque, *Machine) Error!?i64 {
    return struct {
        fn f(ctx: *anyopaque, m: *Machine) Error!?i64 {
            try self_(ctx).record(m, what);
            return voltage_mv;
        }
    }.f;
}

// ---- tests ---------------------------------------------------------------------------------

const testing = std.testing;
const operand = @import("operand.zig");

test "capture: its type, name, version name and version are CaptureInterface.cs's" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var c: Capture = .init(arena.allocator());
    const i = c.interface();
    try testing.expectEqualStrings("CAPTURE", i.interfaceType());
    try testing.expectEqualStrings("CAPTURE", i.interfaceName());
    try testing.expectEqualStrings("census capture interface (no IFH)", i.interfaceVerName());
    try testing.expectEqual(0, i.interfaceVersion());
}

test "capture: connects in memory, records each call by CaptureInterface.cs's name, and stops where it stops" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const t = try operand.TestRig.create(&.{}, 16);
    defer t.destroy();
    const m = &t.m;
    var c: Capture = .init(arena.allocator());
    const i = c.interface();
    try testing.expect(!i.connected());
    try testing.expect(try i.connect(m));
    try testing.expect(i.connected());
    try testing.expect(i.transmitCancel(true));
    // Not calls: connect, disconnect, TransmitCancel and the three setters.
    try testing.expectEqual(0, c.calls.items.len);

    // The five that answer: StopFrequent true; KeyBytes and State empty; both voltages 12000.
    try testing.expect(try i.stopFrequent(m));
    try testing.expectEqualStrings("", (try i.keyBytes(m)).?);
    try testing.expectEqualStrings("", (try i.state(m)).?);
    try testing.expectEqual(12000, (try i.batteryVoltage(m)).?);
    try testing.expectEqual(12000, (try i.ignitionVoltage(m)).?);

    // The eleven Stop members: each recorded, then the job fails with its message.
    try expectStopped(m, "InterfaceReset", i.reset(m));
    try expectStopped(m, "InterfaceBoot", i.boot(m));
    try expectStopped(m, "TransmitData", i.transmitData(m, "\x12\x34"));
    try expectStopped(m, "TransmitFrequent", i.transmitFrequent(m, "\x12\x34"));
    try expectStopped(m, "ReceiveFrequent", i.receiveFrequent(m));
    try expectStopped(m, "RawData", i.rawData(m, "\x12\x34"));
    try expectStopped(m, "LoopTest", i.loopTest(m));
    try expectStopped(m, "GetPort", i.getPort(m, 3));
    try expectStopped(m, "SetPort", i.setPort(m, 3, 1));
    try expectStopped(m, "SetProgramVoltage", i.setProgramVoltage(m, 5000));
    try expectStopped(m, "SwitchSiRelais", i.switchSiRelais(m, 100));
    try testing.expectEqualStrings("capture interface: stopped at 'GetPort', which would reach the vehicle", stopMessage("GetPort"));

    const want = [_][]const u8{
        "StopFrequent",   "KeyBytes",      "State",        "BatteryVoltage",   "IgnitionVoltage",
        "InterfaceReset", "InterfaceBoot", "TransmitData", "TransmitFrequent", "ReceiveFrequent",
        "RawData",        "LoopTest",      "GetPort",      "SetPort",          "SetProgramVoltage",
        "SwitchSiRelais",
    };
    try testing.expectEqual(want.len, c.calls.items.len);
    for (want, c.calls.items) |w, g| try testing.expectEqualStrings(w, g);

    try testing.expect(try i.disconnect(m));
    try testing.expect(!i.connected());
    try testing.expectEqual(want.len, c.calls.items.len);
}

test "capture: the parameters and answer lengths a job sets are kept as given, each set counted, null until set" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const t = try operand.TestRig.create(&.{}, 16);
    defer t.destroy();
    const m = &t.m;
    var c: Capture = .init(arena.allocator());
    const i = c.interface();
    try testing.expectEqual(null, c.lastCommParameter());
    try testing.expectEqual(null, c.lastCommAnswerLen());
    try i.setCommParameter(m, &.{ 5, 255, 10 });
    try testing.expectEqualSlices(u32, &.{ 5, 255, 10 }, c.lastCommParameter().?);
    try i.setCommParameter(m, &.{});
    // An empty array is set, not null (fixtures-capture-calls.jsonl: `[]` after a bad block).
    try testing.expectEqualSlices(u32, &.{}, c.lastCommParameter().?);
    try testing.expectEqual(2, c.parameter_sets);
    // The answer lengths as given, all of them and signed (the base keeps the first two only).
    try i.setCommAnswerLen(m, &.{ 1, -1, 7 });
    try testing.expectEqualSlices(i16, &.{ 1, -1, 7 }, c.lastCommAnswerLen().?);
    try i.setCommAnswerLen(m, &.{});
    try testing.expectEqualSlices(i16, &.{}, c.lastCommAnswerLen().?);
    i.setCommRepeats(3);
    // Connecting again resets nothing (the C# class does not call the base's InterfaceConnect).
    _ = try i.connect(m);
    try testing.expectEqual(2, c.parameter_sets);
    try testing.expectEqualSlices(u32, &.{}, c.lastCommParameter().?);
    try testing.expectEqual(0, c.calls.items.len);
}

test "capture: the parameters and answer lengths are copied when set, never the caller's slice kept" {
    // The seam's rule (iface.zig): a slice passed in is valid only during the call. ops_iface
    // passes buffers the next xsetpar or xawlen rewrites in place; the capture keeps its own copy.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const t = try operand.TestRig.create(&.{}, 16);
    defer t.destroy();
    const m = &t.m;
    var c: Capture = .init(arena.allocator());
    const i = c.interface();
    var params = [_]u32{ 5, 255, 10 };
    var lens = [_]i16{ 1, -1 };
    try i.setCommParameter(m, &params);
    try i.setCommAnswerLen(m, &lens);
    @memset(&params, 0xDEAD);
    @memset(&lens, 7);
    try testing.expectEqualSlices(u32, &.{ 5, 255, 10 }, c.lastCommParameter().?);
    try testing.expectEqualSlices(i16, &.{ 1, -1 }, c.lastCommAnswerLen().?);
    try testing.expect(c.lastCommParameter().?.ptr != &params);
    try testing.expect(c.lastCommAnswerLen().?.ptr != &lens);
}

test "capture: a job that sets the parameters in a loop holds one array, not one per set" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const t = try operand.TestRig.create(&.{}, 16);
    defer t.destroy();
    const m = &t.m;
    var c: Capture = .init(arena.allocator());
    const i = c.interface();
    const block = [_]u32{0xAB} ** 256;
    try i.setCommParameter(m, &block);
    try i.setCommAnswerLen(m, &[_]i16{1} ** 256);
    const held = arena.queryCapacity();
    for (0..10_000) |_| {
        try i.setCommParameter(m, &block);
        try i.setCommAnswerLen(m, &[_]i16{1} ** 256);
    }
    try testing.expectEqual(held, arena.queryCapacity());
    try testing.expectEqual(10_001, c.parameter_sets);
}

test "capture: past 65536 calls a recorded call fails the job (D23), and nothing more is held" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const t = try operand.TestRig.create(&.{}, 16);
    defer t.destroy();
    const m = &t.m;
    var c: Capture = .init(arena.allocator());
    const i = c.interface();
    for (0..Capture.max_calls) |_| _ = try i.batteryVoltage(m);
    try testing.expectError(error.Failed, i.batteryVoltage(m));
    try testing.expectEqualStrings(Capture.too_many_calls, m.failure);
    try testing.expectError(error.Failed, i.stopFrequent(m));
    // A Stop member past the cap fails with the cap's message: nothing recorded, nothing reached.
    try testing.expectError(error.Failed, i.transmitData(m, "\x12"));
    try testing.expectEqualStrings(Capture.too_many_calls, m.failure);
    try testing.expectEqual(Capture.max_calls, c.calls.items.len);
}

test "capture: calls made after a job's line is taken (upstream's ENDE when the engine is disposed) are on no job's line" {
    // reference/harness/coverage/Program.cs takes each job's calls as those made since the job began, when the
    // job is over; the engine's Dispose runs ENDE after the last job, whose calls no line holds.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const t = try operand.TestRig.create(&.{}, 16);
    defer t.destroy();
    const m = &t.m;
    var c: Capture = .init(arena.allocator());
    const i = c.interface();
    _ = try i.stopFrequent(m); // a job before
    const job = c.mark();
    _ = try i.keyBytes(m);
    try i.setCommParameter(m, &.{1});
    // The line is taken when the job is over: a copy, as the runner writes it out.
    const line = try arena.allocator().dupe([]const u8, c.callsSince(job));
    const sets = c.parameterSetsSince(job);
    // Dispose: ENDE runs and calls the interface again.
    _ = try i.state(m);
    _ = try i.batteryVoltage(m);
    try testing.expectEqual(1, line.len);
    try testing.expectEqualStrings("KeyBytes", line[0]);
    try testing.expectEqual(1, sets);
    try testing.expectEqual(4, c.calls.items.len);
}

fn expectStopped(m: *Machine, comptime what: []const u8, result: anytype) !void {
    try testing.expectError(error.Failed, result);
    try testing.expectEqualStrings(stopMessage(what), m.failure);
}
