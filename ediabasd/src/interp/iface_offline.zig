//! reference/engine/EdiabasLib.Native/OfflineInterface.cs in Zig: the interface the .NET reference runs
//! with no cable (corpus a, `coverage run --interface offline`). It opens nothing. Connected is
//! always false, so the ten opcodes that check it raise IFH-0056 before they reach it; every
//! member that would need the cable fails the job with OfflineInterfaceException's message, which
//! the job record shows as SYS-0000. Member by member against the C# class; what it inherits
//! from EdInterfaceBase unchanged is said where it is.

const std = @import("std");
const iface = @import("iface.zig");
const machine = @import("machine.zig");
const Machine = machine.Machine;
const Error = iface.Error;

pub const Offline = struct {
    /// Nothing: the C# class has no state of its own. A byte, so the pointer is a real one.
    _: u8 = 0,

    pub fn interface(self: *Offline) iface.Interface {
        return .{ .ctx = self, .vtable = &vtable };
    }
};

const vtable: iface.VTable = .{
    .interface_type = interfaceType,
    .interface_name = interfaceName,
    .interface_ver_name = interfaceVerName,
    .interface_version = interfaceVersion,
    .connected = connected,
    .connect = connect,
    .disconnect = disconnect,
    .reset = refuseBool("InterfaceReset"),
    .boot = refuseBool("InterfaceBoot"),
    .transmit_cancel = transmitCancel,
    .set_comm_parameter = setCommParameter,
    .set_comm_repeats = setCommRepeats,
    .set_comm_answer_len = setCommAnswerLen,
    .transmit_data = refuseRequest("TransmitData"),
    .transmit_frequent = transmitFrequent,
    .receive_frequent = refuseBytes("ReceiveFrequent"),
    .stop_frequent = refuseBool("StopFrequent"),
    .raw_data = refuseRequest("RawData"),
    .key_bytes = refuseBytes("KeyBytes"),
    .state = refuseBytes("State"),
    .battery_voltage = refuseVoltage("BatteryVoltage"),
    .ignition_voltage = refuseVoltage("IgnitionVoltage"),
    .loop_test = loopTest,
    .get_port = getPort,
    .set_port = setPort,
    .set_program_voltage = refuseValue("SetProgramVoltage"),
    .switch_si_relais = refuseValue("SwitchSiRelais"),
};

/// OfflineInterfaceException's message (OfflineInterface.cs), for member `what`.
pub fn refusal(comptime what: []const u8) []const u8 {
    return "offline interface: '" ++ what ++ "' would need the vehicle or cable; refused";
}

/// Refuse(what): the exception, which fails the job.
fn refuse(m: *Machine, comptime what: []const u8) Error {
    return m.fail(refusal(what));
}

/// InterfaceType: "OFFLINE".
fn interfaceType(_: *anyopaque) []const u8 {
    return "OFFLINE";
}

/// InterfaceName: "OFFLINE".
fn interfaceName(_: *anyopaque) []const u8 {
    return "OFFLINE";
}

/// InterfaceVerName: "offline interface (no IFH)".
fn interfaceVerName(_: *anyopaque) []const u8 {
    return "offline interface (no IFH)";
}

/// InterfaceVersion: 0.
fn interfaceVersion(_: *anyopaque) u32 {
    return 0;
}

/// Connected: always false.
fn connected(_: *anyopaque) bool {
    return false;
}

/// InterfaceConnect: false, opening nothing (the base's would load simulation files), so
/// Connected stays false.
fn connect(_: *anyopaque, _: *Machine) Error!bool {
    return false;
}

/// InterfaceDisconnect: true, nothing to close.
fn disconnect(_: *anyopaque, _: *Machine) Error!bool {
    return true;
}

/// TransmitCancel: true (EdiabasNet calls it at each job's start and on abort; harmless).
fn transmitCancel(_: *anyopaque, _: bool) bool {
    return true;
}

/// CommParameter's setter, inherited from EdInterfaceBase (:678, an auto-property): it keeps the
/// array, which nothing reads; kept nowhere here. Unreachable from a job on offline (xsetpar
/// checks Connected first).
fn setCommParameter(_: *anyopaque, _: *Machine, _: []const u32) Error!void {}

/// CommRepeats' setter, inherited (:672): it keeps the count, which nothing reads; kept nowhere
/// here. Unreachable from a job on offline (xreps checks Connected).
fn setCommRepeats(_: *anyopaque, _: u32) void {}

/// CommAnswerLen's setter, inherited (:680): it keeps the first two of two or more and logs them
/// at the Ifh level, which no trace here carries; kept nowhere here. Unreachable from a job on
/// offline (xawlen checks Connected).
fn setCommAnswerLen(_: *anyopaque, _: *Machine, _: []const i16) Error!void {}

/// TransmitFrequent: refused.
fn transmitFrequent(_: *anyopaque, m: *Machine, _: []const u8) Error!bool {
    return refuse(m, "TransmitFrequent");
}

/// LoopTest: refused.
fn loopTest(_: *anyopaque, m: *Machine) Error!u32 {
    return refuse(m, "LoopTest");
}

/// GetPort: refused.
fn getPort(_: *anyopaque, m: *Machine, _: u32) Error!i64 {
    return refuse(m, "GetPort");
}

/// SetPort: refused.
fn setPort(_: *anyopaque, m: *Machine, _: u32, _: u32) Error!void {
    return refuse(m, "SetPort");
}

/// A member with no arguments returning bool, refused (InterfaceReset, InterfaceBoot,
/// StopFrequent).
fn refuseBool(comptime what: []const u8) *const fn (*anyopaque, *Machine) Error!bool {
    return struct {
        fn f(_: *anyopaque, m: *Machine) Error!bool {
            return refuse(m, what);
        }
    }.f;
}

/// A member returning bytes, refused (ReceiveFrequent, KeyBytes, State).
fn refuseBytes(comptime what: []const u8) *const fn (*anyopaque, *Machine) Error!?[]const u8 {
    return struct {
        fn f(_: *anyopaque, m: *Machine) Error!?[]const u8 {
            return refuse(m, what);
        }
    }.f;
}

/// A member sending a request, refused (TransmitData, RawData).
fn refuseRequest(comptime what: []const u8) *const fn (*anyopaque, *Machine, []const u8) Error!?[]const u8 {
    return struct {
        fn f(_: *anyopaque, m: *Machine, _: []const u8) Error!?[]const u8 {
            return refuse(m, what);
        }
    }.f;
}

/// A voltage, refused (BatteryVoltage, IgnitionVoltage).
fn refuseVoltage(comptime what: []const u8) *const fn (*anyopaque, *Machine) Error!?i64 {
    return struct {
        fn f(_: *anyopaque, m: *Machine) Error!?i64 {
            return refuse(m, what);
        }
    }.f;
}

/// A member taking one value, refused (SetProgramVoltage, SwitchSiRelais).
fn refuseValue(comptime what: []const u8) *const fn (*anyopaque, *Machine, u32) Error!void {
    return struct {
        fn f(_: *anyopaque, m: *Machine, _: u32) Error!void {
            return refuse(m, what);
        }
    }.f;
}

// ---- tests ---------------------------------------------------------------------------------

const testing = std.testing;
const operand = @import("operand.zig");

test "offline: its type, name, version name and version are OfflineInterface.cs's" {
    var o: Offline = .{};
    const i = o.interface();
    try testing.expectEqualStrings("OFFLINE", i.interfaceType());
    try testing.expectEqualStrings("OFFLINE", i.interfaceName());
    try testing.expectEqualStrings("offline interface (no IFH)", i.interfaceVerName());
    try testing.expectEqual(0, i.interfaceVersion());
}

test "offline: never connected; connect answers false; every member that would need the cable fails the job with OfflineInterface.cs's message" {
    const t = try operand.TestRig.create(&.{}, 16);
    defer t.destroy();
    const m = &t.m;
    var o: Offline = .{};
    const i = o.interface();
    try testing.expect(!i.connected());
    try testing.expect(!try i.connect(m));
    try testing.expect(!i.connected());
    try testing.expect(try i.disconnect(m));
    try testing.expect(i.transmitCancel(true));
    try testing.expect(i.transmitCancel(false));
    // The three setters the base keeps a value for: no failure.
    try i.setCommParameter(m, &.{ 1, 2 });
    i.setCommRepeats(3);
    try i.setCommAnswerLen(m, &.{ 4, 5 });
    // Each call is made before its message is read: the message is the one that call left.
    try testing.expectEqualStrings("offline interface: 'InterfaceReset' would need the vehicle or cable; refused", refusal("InterfaceReset"));
    try expectRefused(m, "InterfaceReset", i.reset(m));
    try expectRefused(m, "InterfaceBoot", i.boot(m));
    try expectRefused(m, "TransmitData", i.transmitData(m, "\x12"));
    try expectRefused(m, "TransmitFrequent", i.transmitFrequent(m, "\x12"));
    try expectRefused(m, "ReceiveFrequent", i.receiveFrequent(m));
    try expectRefused(m, "StopFrequent", i.stopFrequent(m));
    try expectRefused(m, "RawData", i.rawData(m, "\x12"));
    try expectRefused(m, "KeyBytes", i.keyBytes(m));
    try expectRefused(m, "State", i.state(m));
    try expectRefused(m, "BatteryVoltage", i.batteryVoltage(m));
    try expectRefused(m, "IgnitionVoltage", i.ignitionVoltage(m));
    try expectRefused(m, "LoopTest", i.loopTest(m));
    try expectRefused(m, "GetPort", i.getPort(m, 3));
    try expectRefused(m, "SetPort", i.setPort(m, 3, 1));
    try expectRefused(m, "SetProgramVoltage", i.setProgramVoltage(m, 5000));
    try expectRefused(m, "SwitchSiRelais", i.switchSiRelais(m, 100));
    try testing.expect(!i.connected());
}

fn expectRefused(m: *Machine, comptime what: []const u8, result: anytype) !void {
    try testing.expectError(error.Failed, result);
    try testing.expectEqualStrings(refusal(what), m.failure);
}
