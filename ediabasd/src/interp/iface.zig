//! The interface table: EdInterfaceBase (EdInterfaceBase.cs) as the 23 interface opcodes
//! (ops_iface.zig) and the job loop use it, one entry per member they call. Two implementations
//! here touch no hardware: iface_offline.zig (what the .NET engine runs with no cable,
//! reference/engine/EdiabasLib.Native/OfflineInterface.cs) and iface_capture.zig (CaptureInterface.cs:
//! connected in memory, it records what a job asks for). The third, link/live.zig, is the
//! cable's (EdInterfaceObd over libkline), handed a recording in place of the cable in this plan.
//!
//! Upstream's `EdInterfaceClass == null` branches are not ported: an interface is never null here.
//!
//! Errors. A member that takes the machine may set an EDIABAS error on it (Machine.setError, as
//! upstream's EdiabasProtected.SetError) or fail the job (Machine.fail, as an exception does: no
//! trap mask catches it, ruling F3). It may also return error.Canceled: the job was cancelled
//! while the member used the cable. link/live.zig looks at the job's std.Io cancel before each
//! cable call, not during one: on that alone a receive already waiting runs its whole timeout
//! (which an SGBD sets). What ends it sooner is a cancel of the cable session: the interface's
//! own transmit_cancel, or `Live.cancel` from another thread (the engine runner's cancel, under
//! the link's handle lock, ruling P5-R26). Canceled is never a cable failure
//! (ruling R-cancelcable): the opcodes hand it on untouched, nothing stored and no EDIABAS error
//! set, and whoever runs the job (the JobHost) ends the job as cancelled. The offline and
//! capture implementations never return it; link/live.zig does.
//!
//! A masked error. Machine.setError returns normally when the error's trap bit is masked (the
//! job's `settmr`). A member that set it then goes on as upstream's does after SetError: it
//! returns what upstream's member returns on that path (false, null for a telegram, a reading or
//! a voltage, nothing stored), never an error of its own, and the opcode carries on.
//!
//! Sizes a member may be handed. A request (transmitData, transmitFrequent, rawData) is an opcode
//! operand: a whole string register, up to 1 MiB (README D13), or an immediate string of the
//! code, and may be empty. A parameter array (setCommParameter) may hold up to 1,048,576
//! elements (xsetpar, a byte per element, on a full register); an answer-length array
//! (setCommAnswerLen) up to 524,288. Nothing before the member bounds them further. Upstream's
//! interfaces each check against their own telegram buffer; an implementation bounds what it
//! will send and refuses beyond it (setError, or Machine.fail), never allocating to a size it
//! was handed unchecked.
//!
//! CommRepeats. The offline and capture implementations do not keep the count `xreps` sets
//! (setCommRepeats does nothing in both, as their C# classes keep it only in an inherited field
//! nothing reads), so no reference run on them holds its value. link/live.zig, which retries a
//! telegram, keeps it.
//!
//! Lifetime. The engine borrows the interface (engine.Options.interface): it never connects,
//! disconnects or frees it on its own, and the table has no Dispose. Upstream's Dispose runs
//! CloseSgbdFs, whose ENDE may still use the cable, and only then disposes the interface
//! (EdiabasNet.cs:3380-3394). Here the owner does the second half: it disconnects and frees the
//! interface after Engine.close has returned (Engine.deinit runs no ENDE: close first), never
//! before it, so ENDE still has its cable, and never not at all.

const std = @import("std");
const machine = @import("machine.zig");
const Machine = machine.Machine;
const OpError = machine.OpError;

/// What a member that may reach the cable returns: OpError, or Canceled (see the file comment).
pub const Error = OpError || error{Canceled};

/// EdInterfaceBase as the 23 interface opcodes and the job loop use it. A slice a function
/// returns stays valid until the next call on the same interface.
///
/// Slices passed in (the parameters, the answer lengths, a request) are valid only during the
/// call: they point into the machine (a register, the code) or into buffers the next xsetpar or
/// xawlen rewrites in place. An implementation that keeps one, as upstream's interfaces keep
/// CommParameter for later telegrams, copies it (the capture does). Upstream hands over a fresh
/// array each time, so a kept copy is what it sees.
pub const Interface = struct {
    ctx: *anyopaque,
    vtable: *const VTable,

    pub fn interfaceType(self: Interface) []const u8 {
        return self.vtable.interface_type(self.ctx);
    }
    pub fn interfaceName(self: Interface) []const u8 {
        return self.vtable.interface_name(self.ctx);
    }
    pub fn interfaceVerName(self: Interface) []const u8 {
        return self.vtable.interface_ver_name(self.ctx);
    }
    pub fn interfaceVersion(self: Interface) u32 {
        return self.vtable.interface_version(self.ctx);
    }
    pub fn connected(self: Interface) bool {
        return self.vtable.connected(self.ctx);
    }
    pub fn connect(self: Interface, m: *Machine) Error!bool {
        return self.vtable.connect(self.ctx, m);
    }
    pub fn disconnect(self: Interface, m: *Machine) Error!bool {
        return self.vtable.disconnect(self.ctx, m);
    }
    pub fn reset(self: Interface, m: *Machine) Error!bool {
        return self.vtable.reset(self.ctx, m);
    }
    pub fn boot(self: Interface, m: *Machine) Error!bool {
        return self.vtable.boot(self.ctx, m);
    }
    pub fn transmitCancel(self: Interface, cancel: bool) bool {
        return self.vtable.transmit_cancel(self.ctx, cancel);
    }
    pub fn setCommParameter(self: Interface, m: *Machine, params: []const u32) Error!void {
        return self.vtable.set_comm_parameter(self.ctx, m, params);
    }
    pub fn setCommRepeats(self: Interface, repeats: u32) void {
        self.vtable.set_comm_repeats(self.ctx, repeats);
    }
    pub fn setCommAnswerLen(self: Interface, m: *Machine, lens: []const i16) Error!void {
        return self.vtable.set_comm_answer_len(self.ctx, m, lens);
    }
    pub fn transmitData(self: Interface, m: *Machine, request: []const u8) Error!?[]const u8 {
        return self.vtable.transmit_data(self.ctx, m, request);
    }
    pub fn transmitFrequent(self: Interface, m: *Machine, request: []const u8) Error!bool {
        return self.vtable.transmit_frequent(self.ctx, m, request);
    }
    pub fn receiveFrequent(self: Interface, m: *Machine) Error!?[]const u8 {
        return self.vtable.receive_frequent(self.ctx, m);
    }
    pub fn stopFrequent(self: Interface, m: *Machine) Error!bool {
        return self.vtable.stop_frequent(self.ctx, m);
    }
    pub fn rawData(self: Interface, m: *Machine, request: []const u8) Error!?[]const u8 {
        return self.vtable.raw_data(self.ctx, m, request);
    }
    pub fn keyBytes(self: Interface, m: *Machine) Error!?[]const u8 {
        return self.vtable.key_bytes(self.ctx, m);
    }
    pub fn state(self: Interface, m: *Machine) Error!?[]const u8 {
        return self.vtable.state(self.ctx, m);
    }
    pub fn batteryVoltage(self: Interface, m: *Machine) Error!?i64 {
        return self.vtable.battery_voltage(self.ctx, m);
    }
    pub fn ignitionVoltage(self: Interface, m: *Machine) Error!?i64 {
        return self.vtable.ignition_voltage(self.ctx, m);
    }
    pub fn loopTest(self: Interface, m: *Machine) Error!u32 {
        return self.vtable.loop_test(self.ctx, m);
    }
    pub fn getPort(self: Interface, m: *Machine, index: u32) Error!i64 {
        return self.vtable.get_port(self.ctx, m, index);
    }
    pub fn setPort(self: Interface, m: *Machine, index: u32, value: u32) Error!void {
        return self.vtable.set_port(self.ctx, m, index, value);
    }
    pub fn setProgramVoltage(self: Interface, m: *Machine, value: u32) Error!void {
        return self.vtable.set_program_voltage(self.ctx, m, value);
    }
    pub fn switchSiRelais(self: Interface, m: *Machine, time: u32) Error!void {
        return self.vtable.switch_si_relais(self.ctx, m, time);
    }
};

/// The 27 members, as EdInterfaceBase declares them (its line in each comment). Every slice
/// passed into a member is valid only during the call; one kept is copied (see Interface).
pub const VTable = struct {
    // identity
    interface_type: *const fn (ctx: *anyopaque) []const u8, // InterfaceType (:696)
    interface_name: *const fn (ctx: *anyopaque) []const u8, // InterfaceName (:700), config "Interface"
    interface_ver_name: *const fn (ctx: *anyopaque) []const u8, // InterfaceVerName (:702), config "IfhVersion"
    interface_version: *const fn (ctx: *anyopaque) u32, // InterfaceVersion (:698)
    // connection
    connected: *const fn (ctx: *anyopaque) bool, // Connected (:737)
    connect: *const fn (ctx: *anyopaque, m: *Machine) Error!bool, // InterfaceConnect (:159)
    disconnect: *const fn (ctx: *anyopaque, m: *Machine) Error!bool, // InterfaceDisconnect (:170)
    reset: *const fn (ctx: *anyopaque, m: *Machine) Error!bool, // InterfaceReset (:626)
    boot: *const fn (ctx: *anyopaque, m: *Machine) Error!bool, // InterfaceBoot (:628)
    transmit_cancel: *const fn (ctx: *anyopaque, cancel: bool) bool, // TransmitCancel (:640)
    // communication settings: params and lens are valid only during the call; copy to keep
    set_comm_parameter: *const fn (ctx: *anyopaque, m: *Machine, params: []const u32) Error!void, // CommParameter = … (:678)
    set_comm_repeats: *const fn (ctx: *anyopaque, repeats: u32) void, // CommRepeats = … (:672)
    set_comm_answer_len: *const fn (ctx: *anyopaque, m: *Machine, lens: []const i16) Error!void, // CommAnswerLen = … (:680)
    // telegrams: null is upstream's false; a request is valid only during the call
    transmit_data: *const fn (ctx: *anyopaque, m: *Machine, request: []const u8) Error!?[]const u8, // TransmitData (:630)
    transmit_frequent: *const fn (ctx: *anyopaque, m: *Machine, request: []const u8) Error!bool, // TransmitFrequent (:632)
    receive_frequent: *const fn (ctx: *anyopaque, m: *Machine) Error!?[]const u8, // ReceiveFrequent (:634)
    stop_frequent: *const fn (ctx: *anyopaque, m: *Machine) Error!bool, // StopFrequent (:636)
    raw_data: *const fn (ctx: *anyopaque, m: *Machine, request: []const u8) Error!?[]const u8, // RawData (:638)
    // readings: null is upstream's null array, or Int64.MinValue for a voltage
    key_bytes: *const fn (ctx: *anyopaque, m: *Machine) Error!?[]const u8, // KeyBytes (:713)
    state: *const fn (ctx: *anyopaque, m: *Machine) Error!?[]const u8, // State (:715)
    battery_voltage: *const fn (ctx: *anyopaque, m: *Machine) Error!?i64, // BatteryVoltage (:719)
    ignition_voltage: *const fn (ctx: *anyopaque, m: *Machine) Error!?i64, // IgnitionVoltage (:721)
    loop_test: *const fn (ctx: *anyopaque, m: *Machine) Error!u32, // LoopTest (:717)
    // ports and voltages: void, as upstream's
    get_port: *const fn (ctx: *anyopaque, m: *Machine, index: u32) Error!i64, // GetPort (:729)
    set_port: *const fn (ctx: *anyopaque, m: *Machine, index: u32, value: u32) Error!void, // SetPort (:731)
    set_program_voltage: *const fn (ctx: *anyopaque, m: *Machine, value: u32) Error!void, // SetProgramVoltage (:733)
    switch_si_relais: *const fn (ctx: *anyopaque, m: *Machine, time: u32) Error!void, // SwitchSiRelais (:735)
};

/// A voltage as the opcodes read it: Int64.MinValue is upstream's "no value", null here.
pub fn voltage(v: i64) ?i64 {
    return if (v == std.math.minInt(i64)) null else v;
}

test "the table has the 27 members the opcodes and the job loop call" {
    try std.testing.expectEqual(27, @typeInfo(VTable).@"struct".fields.len);
}

test "voltage: Int64.MinValue is no value; anything else, negative too, is one" {
    try std.testing.expectEqual(null, voltage(std.math.minInt(i64)));
    try std.testing.expectEqual(-1, voltage(-1));
    try std.testing.expectEqual(12000, voltage(12000));
}
