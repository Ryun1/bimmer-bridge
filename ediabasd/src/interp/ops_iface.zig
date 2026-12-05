//! The 23 interface opcodes, each a 1:1 port of its EdOperations.cs function, quirks included,
//! named in its doc comment. They call the job's interface (iface.zig), which the JobHost owns
//! and hands in. Upstream's `interfaceClass == null` branches are not ported: an interface is
//! never null here (xconnect and xhangup would throw "No communication class present", the rest
//! SetError(IFH-0056)).
//!
//! Ten of them check Connected first and SetError(IFH-0056) without calling the interface:
//! xawlen xraw xreps xrequf xsend xsendf xsetpar xstopf xtype xvers. The other thirteen call it
//! whatever its state. An opcode whose first operand must be a register checks that before
//! anything else, with upstream's message ("OpXbat", upstream's spelling, for xbatt).
//!
//! A member that fails the job (an exception upstream) is not caught by a trap mask (ruling F3).
//! error.Canceled from a member is handed on as it is: the job was cancelled, nothing is stored
//! and no EDIABAS error is set (ruling R-cancelcable; iface.zig says who ends the job).

const std = @import("std");
const machine = @import("machine.zig");
const operand = @import("operand.zig");
const errors = @import("errors.zig");
const iface = @import("iface.zig");
const ops_core = @import("ops_core.zig");
const run = @import("run.zig");
const Machine = machine.Machine;
const Instruction = operand.Instruction;
const Error = iface.Error;

/// Buffers xsetpar and xawlen build their arrays in, reused from one call to the next, so a job
/// that sets them in a loop holds one of each (in the machine's arena).
pub const Buffers = struct {
    params: std.ArrayList(u32) = .empty,
    lens: std.ArrayList(i16) = .empty,
};

/// The engine's part these opcodes use: the job's interface, and the buffers.
pub const Ctx = struct { interface: iface.Interface, buffers: *Buffers };

pub const mnemonics = [_][]const u8{ "xconnect", "xhangup", "xsetpar", "xawlen", "xsend", "xsendf", "xrequf", "xstopf", "xkeyb", "xstate", "xboot", "xreset", "xtype", "xvers", "xreps", "xbatt", "xgetport", "xignit", "xloopt", "xprog", "xraw", "xsetport", "xsireset" };

const Fn = *const fn (ctx: Ctx, m: *Machine, ins: *const Instruction) Error!void;
/// The handler of each of `mnemonics`, in its order.
const handlers = [mnemonics.len]Fn{ xconnect, xhangup, xsetpar, xawlen, xsend, xsendf, xrequf, xstopf, xkeyb, xstate, xboot, xreset, xtype, xvers, xreps, xbatt, xgetport, xignit, xloopt, xprog, xraw, xsetport, xsireset };

/// Runs `op` if it is one of `mnemonics`; any other opcode is NotPorted.
pub fn exec(ctx: Ctx, m: *Machine, op: *const run.Opcode, ins: *const Instruction) Error!void {
    inline for (mnemonics, handlers) |name, h| {
        if (std.mem.eql(u8, op.mnemonic, name)) return h(ctx, m, ins);
    }
    return error.NotPorted;
}

/// `if (!interfaceClass.Connected) SetError(EDIABAS_IFH_0056)`: whether the opcode goes on.
/// SetError raises unless IFH-0056's trap is masked.
fn connectedOrIfh0056(ctx: Ctx, m: *Machine) Error!bool {
    if (ctx.interface.connected()) return true;
    try m.setError(errors.ifh_0056);
    return false;
}

/// `(EdValueType)longValue`: the low 32 bits, as C#'s unchecked cast takes them.
fn low32(v: i64) u32 {
    return @truncate(@as(u64, @bitCast(v)));
}

/// OpXsetpar's parsing (EdOperations.cs:3099), into `out` (cleared first): the element width
/// comes from byte 1 of a block of two or more (00 a word, 01 a long, FF a byte, anything else
/// none); each element little-endian. No width, or a length the width does not divide, is an
/// empty array (upstream's `new EdValueType[0]`). Valid until `out` is next used.
pub fn commParams(arena: std.mem.Allocator, out: *std.ArrayList(u32), block: []const u8) error{OutOfMemory}![]const u32 {
    out.clearRetainingCapacity();
    var width: usize = 0;
    if (block.len >= 2) {
        width = switch (block[1]) {
            0x00 => 2, // integer
            0x01 => 4, // long
            0xFF => 1, // byte
            else => 0,
        };
    }
    if (width > 0 and block.len % width == 0) {
        const n = block.len / width;
        try out.ensureTotalCapacity(arena, n);
        for (0..n) |i| {
            const e = block[i * width ..][0..width];
            var v: u32 = e[0];
            if (width >= 2) v |= @as(u32, e[1]) << 8;
            if (width >= 4) v |= (@as(u32, e[2]) << 16) | (@as(u32, e[3]) << 24);
            out.appendAssumeCapacity(v);
        }
    }
    return out.items;
}

/// OpXawlen's parsing (EdOperations.cs:2783) of a block of even length, into `out` (cleared
/// first): `(Int16)(b0 | (b1 << 8))` per pair, a signed little-endian word. Valid until `out`
/// is next used.
pub fn answerLens(arena: std.mem.Allocator, out: *std.ArrayList(i16), block: []const u8) error{OutOfMemory}![]const i16 {
    out.clearRetainingCapacity();
    const n = block.len / 2;
    try out.ensureTotalCapacity(arena, n);
    for (0..n) |i| {
        const w = @as(u16, block[2 * i]) | (@as(u16, block[2 * i + 1]) << 8);
        out.appendAssumeCapacity(@bitCast(w));
    }
    return out.items;
}

/// OpXawlen (EdOperations.cs:2783), BEST2 set_answer_length: needs a connection (IFH-0056).
/// Arg 0's array read as signed little-endian words, handed to CommAnswerLen. Quirk: an odd
/// length throws ArgumentOutOfRangeException ("OpXawlen: Invalid data length"), which fails the
/// job whatever the trap mask.
pub fn xawlen(ctx: Ctx, m: *Machine, ins: *const Instruction) Error!void {
    if (!try connectedOrIfh0056(ctx, m)) return;
    const data = try ins.a0.array(m);
    if (data.len & 1 != 0) return m.fail("OpXawlen: Invalid data length");
    const lens = try answerLens(m.arena, &ctx.buffers.lens, data);
    return ctx.interface.setCommAnswerLen(m, lens);
}

/// OpXbatt (EdOperations.cs:2812), BEST2 get_battery_voltage: arg 0 must be a register
/// ("OpXbat: Invalid type", upstream's spelling). BatteryVoltage, whatever the connection; no
/// value (Int64.MinValue) leaves the register, a value is stored as `(EdValueType)voltage`.
pub fn xbatt(ctx: Ctx, m: *Machine, ins: *const Instruction) Error!void {
    _ = try ops_core.register(m, &ins.a0, "OpXbat: Invalid type");
    if (try ctx.interface.batteryVoltage(m)) |v| try ins.a0.setValue(m, low32(v));
}

/// OpXboot (EdOperations.cs:2834), BEST2 ifboot: InterfaceBoot, whatever the connection; its
/// answer is ignored.
pub fn xboot(ctx: Ctx, m: *Machine, ins: *const Instruction) Error!void {
    _ = ins;
    _ = try ctx.interface.boot(m);
}

/// OpXconnect (EdOperations.cs:2848), BEST2 open_communication: InterfaceConnect; its answer is
/// ignored.
pub fn xconnect(ctx: Ctx, m: *Machine, ins: *const Instruction) Error!void {
    _ = ins;
    _ = try ctx.interface.connect(m);
}

/// OpXgetport (EdOperations.cs:2860), BEST2 ifgetport: arg 0 must be a register. GetPort of arg
/// 1's value masked to 8 bits, whatever the connection; the answer stored as
/// `(EdValueType)portValue`.
pub fn xgetport(ctx: Ctx, m: *Machine, ins: *const Instruction) Error!void {
    _ = try ops_core.register(m, &ins.a0, "OpXgetport: Invalid type");
    const index = (try ins.a1.value(m)) & 0xFF;
    const v = try ctx.interface.getPort(m, index);
    return ins.a0.setValue(m, low32(v));
}

/// OpXhangup (EdOperations.cs:2880), BEST2 close_communication: InterfaceDisconnect; its answer
/// is ignored.
pub fn xhangup(ctx: Ctx, m: *Machine, ins: *const Instruction) Error!void {
    _ = ins;
    _ = try ctx.interface.disconnect(m);
}

/// OpXignit (EdOperations.cs:2892), BEST2 get_ignition_voltage: as xbatt, IgnitionVoltage
/// ("OpXignit: Invalid type").
pub fn xignit(ctx: Ctx, m: *Machine, ins: *const Instruction) Error!void {
    _ = try ops_core.register(m, &ins.a0, "OpXignit: Invalid type");
    if (try ctx.interface.ignitionVoltage(m)) |v| try ins.a0.setValue(m, low32(v));
}

/// OpXkeyb (EdOperations.cs:2914), BEST2 recv_keybytes: arg 0 must be a register. KeyBytes,
/// whatever the connection; null leaves the register, an array is SetRawData'd into it (an
/// empty one empties a string register).
pub fn xkeyb(ctx: Ctx, m: *Machine, ins: *const Instruction) Error!void {
    _ = try ops_core.register(m, &ins.a0, "OpXkeyb: Invalid type");
    if (try ctx.interface.keyBytes(m)) |b| try ins.a0.setRaw(m, .{ .bytes = b }, 1);
}

/// OpXloopt (EdOperations.cs:2936), BEST2 ifloopt: arg 0 must be a register. LoopTest,
/// whatever the connection, stored.
pub fn xloopt(ctx: Ctx, m: *Machine, ins: *const Instruction) Error!void {
    _ = try ops_core.register(m, &ins.a0, "OpXloopt: Invalid type");
    const v = try ctx.interface.loopTest(m);
    return ins.a0.setValue(m, v);
}

/// OpXprog (EdOperations.cs:2968), BEST2 set_program_voltage: SetProgramVoltage of arg 0's
/// value, whatever the connection.
pub fn xprog(ctx: Ctx, m: *Machine, ins: *const Instruction) Error!void {
    const v = try ins.a0.value(m);
    return ctx.interface.setProgramVoltage(m, v);
}

/// OpXraw (EdOperations.cs:2983), BEST2 ifrawmode: arg 0 must be a register; needs a connection
/// (IFH-0056). RawData of arg 1's array; the answer SetRawData'd into arg 0 only when there is
/// one (true), else the register is left.
pub fn xraw(ctx: Ctx, m: *Machine, ins: *const Instruction) Error!void {
    _ = try ops_core.register(m, &ins.a0, "OpXraw: Invalid type");
    if (!try connectedOrIfh0056(ctx, m)) return;
    const request = try ins.a1.array(m);
    if (try ctx.interface.rawData(m, request)) |r| try ins.a0.setRaw(m, .{ .bytes = r }, 1);
}

/// OpXreps (EdOperations.cs:3007), BEST2 set_repeat_counter: needs a connection (IFH-0056).
/// CommRepeats = arg 0's value.
pub fn xreps(ctx: Ctx, m: *Machine, ins: *const Instruction) Error!void {
    if (!try connectedOrIfh0056(ctx, m)) return;
    ctx.interface.setCommRepeats(try ins.a0.value(m));
}

/// OpXrequf (EdOperations.cs:3021), BEST2 recv_frequent: arg 0 must be a register; needs a
/// connection (IFH-0056). ReceiveFrequent; the answer SetRawData'd into arg 0 only when there is
/// one.
pub fn xrequf(ctx: Ctx, m: *Machine, ins: *const Instruction) Error!void {
    _ = try ops_core.register(m, &ins.a0, "OpXrequf: Invalid type");
    if (!try connectedOrIfh0056(ctx, m)) return;
    if (try ctx.interface.receiveFrequent(m)) |r| try ins.a0.setRaw(m, .{ .bytes = r }, 1);
}

/// OpXreset (EdOperations.cs:3044), BEST2 ifreset: InterfaceReset, whatever the connection; its
/// answer is ignored.
pub fn xreset(ctx: Ctx, m: *Machine, ins: *const Instruction) Error!void {
    _ = ins;
    _ = try ctx.interface.reset(m);
}

/// OpXsend (EdOperations.cs:3058), BEST2 send_and_receive: arg 0 must be a register; needs a
/// connection (IFH-0056). TransmitData of arg 1's array; the answer SetRawData'd into arg 0 only
/// when there is one (true), else (a refusal) the register is left. Upstream's time measure
/// (_timeMeas) feeds nothing a job sees and is not ported.
pub fn xsend(ctx: Ctx, m: *Machine, ins: *const Instruction) Error!void {
    _ = try ops_core.register(m, &ins.a0, "OpXsend: Invalid type");
    if (!try connectedOrIfh0056(ctx, m)) return;
    const request = try ins.a1.array(m);
    if (try ctx.interface.transmitData(m, request)) |r| try ins.a0.setRaw(m, .{ .bytes = r }, 1);
}

/// OpXsendf (EdOperations.cs:3084), BEST2 send_frequent: needs a connection (IFH-0056).
/// TransmitFrequent of arg 0's array; its answer is ignored.
pub fn xsendf(ctx: Ctx, m: *Machine, ins: *const Instruction) Error!void {
    if (!try connectedOrIfh0056(ctx, m)) return;
    const request = try ins.a0.array(m);
    _ = try ctx.interface.transmitFrequent(m, request);
}

/// OpXsetpar (EdOperations.cs:3099), BEST2 set_communication_pars: needs a connection
/// (IFH-0056). CommParameter = arg 0's array parsed by commParams (an empty array when it does
/// not parse).
pub fn xsetpar(ctx: Ctx, m: *Machine, ins: *const Instruction) Error!void {
    if (!try connectedOrIfh0056(ctx, m)) return;
    const block = try ins.a0.array(m);
    const params = try commParams(m.arena, &ctx.buffers.params, block);
    return ctx.interface.setCommParameter(m, params);
}

/// OpXsetport (EdOperations.cs:3156), BEST2 ifsetport: SetPort, whatever the connection; the
/// index is byte 0 of arg 0's array (0 for an empty one), the value arg 1's.
pub fn xsetport(ctx: Ctx, m: *Machine, ins: *const Instruction) Error!void {
    const data = try ins.a0.array(m);
    const index: u32 = if (data.len >= 1) data[0] else 0;
    const v = try ins.a1.value(m);
    return ctx.interface.setPort(m, index, v);
}

/// OpXsireset (EdOperations.cs:3179), BEST2 ifsireset: SwitchSiRelais of arg 0's value,
/// whatever the connection.
pub fn xsireset(ctx: Ctx, m: *Machine, ins: *const Instruction) Error!void {
    const v = try ins.a0.value(m);
    return ctx.interface.switchSiRelais(m, v);
}

/// OpXstate (EdOperations.cs:3194), BEST2 ifrequeststate: arg 0 must be a register. State,
/// whatever the connection; null leaves the register, an array is SetRawData'd into it.
pub fn xstate(ctx: Ctx, m: *Machine, ins: *const Instruction) Error!void {
    _ = try ops_core.register(m, &ins.a0, "OpXstate: Invalid type");
    if (try ctx.interface.state(m)) |b| try ins.a0.setRaw(m, .{ .bytes = b }, 1);
}

/// OpXstopf (EdOperations.cs:3216), BEST2 stop_frequent: needs a connection (IFH-0056).
/// StopFrequent; its answer is ignored.
pub fn xstopf(ctx: Ctx, m: *Machine, ins: *const Instruction) Error!void {
    _ = ins;
    if (!try connectedOrIfh0056(ctx, m)) return;
    _ = try ctx.interface.stopFrequent(m);
}

/// OpXtype (EdOperations.cs:3230), BEST2 iftype: arg 0 must be a register; needs a connection
/// (IFH-0056). SetStringData(InterfaceType): the type as a string, its terminator added.
pub fn xtype(ctx: Ctx, m: *Machine, ins: *const Instruction) Error!void {
    _ = try ops_core.register(m, &ins.a0, "OpXtype: Invalid type");
    if (!try connectedOrIfh0056(ctx, m)) return;
    return ins.a0.setString(m, ctx.interface.interfaceType());
}

/// OpXvers (EdOperations.cs:3248), BEST2 ifvers: arg 0 must be a register; needs a connection
/// (IFH-0056). InterfaceVersion stored as a value.
pub fn xvers(ctx: Ctx, m: *Machine, ins: *const Instruction) Error!void {
    _ = try ops_core.register(m, &ins.a0, "OpXvers: Invalid type");
    if (!try connectedOrIfh0056(ctx, m)) return;
    return ins.a0.setValue(m, ctx.interface.interfaceVersion());
}

// ---- tests ---------------------------------------------------------------------------------

const testing = std.testing;
const best_asm = @import("../testing/best_asm.zig");
const iface_offline = @import("iface_offline.zig");
const iface_capture = @import("iface_capture.zig");
const reg = best_asm.reg;
const TestRig = operand.TestRig;

/// IFH-0056's trap bit, for settmr: a mask that keeps its SetError from ending the job.
const ifh_0056_mask: u32 = @as(u32, 1) << errors.trapBit(errors.ifh_0056);

/// An interface for these tests: every member counted, the connection and each answer set by
/// the test, the last arguments kept. `fail` makes every member that takes the machine return
/// it instead.
const Script = struct {
    calls: u32 = 0,
    last: []const u8 = "",
    is_connected: bool = false,
    fail: ?iface.Error = null,
    answer: ?[]const u8 = null,
    voltage: ?i64 = null,
    port: i64 = 0,
    loop: u32 = 0,
    bool_answer: bool = true,
    index: ?u32 = null,
    value: ?u32 = null,
    request: []const u8 = "",
    params: []const u32 = &.{},
    lens: []const i16 = &.{},
    repeats: ?u32 = null,
    buf: [64]u8 = undefined,

    fn interface(self: *Script) iface.Interface {
        return .{ .ctx = self, .vtable = &script_vtable };
    }

    fn of(ctx: *anyopaque) *Script {
        return @ptrCast(@alignCast(ctx));
    }

    fn hit(ctx: *anyopaque, comptime name: []const u8) *Script {
        const s = of(ctx);
        s.calls += 1;
        s.last = name;
        return s;
    }

    fn check(s: *Script) iface.Error!void {
        if (s.fail) |e| return e;
    }

    fn keep(s: *Script, request: []const u8) void {
        const n = @min(request.len, s.buf.len);
        @memcpy(s.buf[0..n], request[0..n]);
        s.request = s.buf[0..n];
    }
};

const script_vtable: iface.VTable = .{
    .interface_type = struct {
        fn f(ctx: *anyopaque) []const u8 {
            _ = Script.hit(ctx, "InterfaceType");
            return "SCRIPT";
        }
    }.f,
    .interface_name = struct {
        fn f(ctx: *anyopaque) []const u8 {
            _ = Script.hit(ctx, "InterfaceName");
            return "SCRIPT";
        }
    }.f,
    .interface_ver_name = struct {
        fn f(ctx: *anyopaque) []const u8 {
            _ = Script.hit(ctx, "InterfaceVerName");
            return "script";
        }
    }.f,
    .interface_version = struct {
        fn f(ctx: *anyopaque) u32 {
            _ = Script.hit(ctx, "InterfaceVersion");
            return 0x0123_4567;
        }
    }.f,
    // Connected is what the opcodes ask first; it is not counted, so `calls` counts the rest.
    .connected = struct {
        fn f(ctx: *anyopaque) bool {
            return Script.of(ctx).is_connected;
        }
    }.f,
    .connect = struct {
        fn f(ctx: *anyopaque, _: *Machine) iface.Error!bool {
            const s = Script.hit(ctx, "InterfaceConnect");
            try s.check();
            return s.bool_answer;
        }
    }.f,
    .disconnect = struct {
        fn f(ctx: *anyopaque, _: *Machine) iface.Error!bool {
            const s = Script.hit(ctx, "InterfaceDisconnect");
            try s.check();
            return s.bool_answer;
        }
    }.f,
    .reset = struct {
        fn f(ctx: *anyopaque, _: *Machine) iface.Error!bool {
            const s = Script.hit(ctx, "InterfaceReset");
            try s.check();
            return s.bool_answer;
        }
    }.f,
    .boot = struct {
        fn f(ctx: *anyopaque, _: *Machine) iface.Error!bool {
            const s = Script.hit(ctx, "InterfaceBoot");
            try s.check();
            return s.bool_answer;
        }
    }.f,
    .transmit_cancel = struct {
        fn f(ctx: *anyopaque, _: bool) bool {
            _ = Script.hit(ctx, "TransmitCancel");
            return true;
        }
    }.f,
    .set_comm_parameter = struct {
        fn f(ctx: *anyopaque, _: *Machine, params: []const u32) iface.Error!void {
            const s = Script.hit(ctx, "CommParameter");
            try s.check();
            s.params = params;
        }
    }.f,
    .set_comm_repeats = struct {
        fn f(ctx: *anyopaque, repeats: u32) void {
            Script.hit(ctx, "CommRepeats").repeats = repeats;
        }
    }.f,
    .set_comm_answer_len = struct {
        fn f(ctx: *anyopaque, _: *Machine, lens: []const i16) iface.Error!void {
            const s = Script.hit(ctx, "CommAnswerLen");
            try s.check();
            s.lens = lens;
        }
    }.f,
    .transmit_data = struct {
        fn f(ctx: *anyopaque, _: *Machine, request: []const u8) iface.Error!?[]const u8 {
            const s = Script.hit(ctx, "TransmitData");
            try s.check();
            s.keep(request);
            return s.answer;
        }
    }.f,
    .transmit_frequent = struct {
        fn f(ctx: *anyopaque, _: *Machine, request: []const u8) iface.Error!bool {
            const s = Script.hit(ctx, "TransmitFrequent");
            try s.check();
            s.keep(request);
            return s.bool_answer;
        }
    }.f,
    .receive_frequent = struct {
        fn f(ctx: *anyopaque, _: *Machine) iface.Error!?[]const u8 {
            const s = Script.hit(ctx, "ReceiveFrequent");
            try s.check();
            return s.answer;
        }
    }.f,
    .stop_frequent = struct {
        fn f(ctx: *anyopaque, _: *Machine) iface.Error!bool {
            const s = Script.hit(ctx, "StopFrequent");
            try s.check();
            return s.bool_answer;
        }
    }.f,
    .raw_data = struct {
        fn f(ctx: *anyopaque, _: *Machine, request: []const u8) iface.Error!?[]const u8 {
            const s = Script.hit(ctx, "RawData");
            try s.check();
            s.keep(request);
            return s.answer;
        }
    }.f,
    .key_bytes = struct {
        fn f(ctx: *anyopaque, _: *Machine) iface.Error!?[]const u8 {
            const s = Script.hit(ctx, "KeyBytes");
            try s.check();
            return s.answer;
        }
    }.f,
    .state = struct {
        fn f(ctx: *anyopaque, _: *Machine) iface.Error!?[]const u8 {
            const s = Script.hit(ctx, "State");
            try s.check();
            return s.answer;
        }
    }.f,
    .battery_voltage = struct {
        fn f(ctx: *anyopaque, _: *Machine) iface.Error!?i64 {
            const s = Script.hit(ctx, "BatteryVoltage");
            try s.check();
            return s.voltage;
        }
    }.f,
    .ignition_voltage = struct {
        fn f(ctx: *anyopaque, _: *Machine) iface.Error!?i64 {
            const s = Script.hit(ctx, "IgnitionVoltage");
            try s.check();
            return s.voltage;
        }
    }.f,
    .loop_test = struct {
        fn f(ctx: *anyopaque, _: *Machine) iface.Error!u32 {
            const s = Script.hit(ctx, "LoopTest");
            try s.check();
            return s.loop;
        }
    }.f,
    .get_port = struct {
        fn f(ctx: *anyopaque, _: *Machine, index: u32) iface.Error!i64 {
            const s = Script.hit(ctx, "GetPort");
            try s.check();
            s.index = index;
            return s.port;
        }
    }.f,
    .set_port = struct {
        fn f(ctx: *anyopaque, _: *Machine, index: u32, value: u32) iface.Error!void {
            const s = Script.hit(ctx, "SetPort");
            try s.check();
            s.index = index;
            s.value = value;
        }
    }.f,
    .set_program_voltage = struct {
        fn f(ctx: *anyopaque, _: *Machine, value: u32) iface.Error!void {
            const s = Script.hit(ctx, "SetProgramVoltage");
            try s.check();
            s.value = value;
        }
    }.f,
    .switch_si_relais = struct {
        fn f(ctx: *anyopaque, _: *Machine, time: u32) iface.Error!void {
            const s = Script.hit(ctx, "SwitchSiRelais");
            try s.check();
            s.value = time;
        }
    }.f,
};

/// A rig: the assembled code, a machine, the interface and the buffers.
const Rig = struct {
    t: *TestRig,
    buffers: Buffers = .{},
    interface: iface.Interface,

    fn create(a: *best_asm.Asm, i: iface.Interface) !Rig {
        return .{ .t = try TestRig.create(a.bytes(), 64), .interface = i };
    }

    fn destroy(r: *Rig) void {
        r.t.destroy();
    }

    /// Runs the instruction at m.pc as the run loop does.
    fn step(r: *Rig) iface.Error!void {
        const m = &r.t.m;
        const i = try operand.decode(m, run.isNear);
        m.pc = i.next;
        const op = run.opcode(i.opcode).?;
        switch (op.kind) {
            .core => |h| try h(m, &i),
            .host => try exec(.{ .interface = r.interface, .buffers = &r.buffers }, m, op, &i),
            .unimplemented => return error.NotPorted,
        }
    }

    fn long(r: *Rig, l: usize) u32 {
        return std.mem.readInt(u32, r.t.m.ints[l * 4 ..][0..4], .little);
    }
};

test "exec: the 23 mnemonics are run.zig's host entries, each one ported" {
    try testing.expectEqual(23, mnemonics.len);
    var found: usize = 0;
    for (0..operand.opcode_count) |c| {
        const op = run.opcode(@intCast(c)).?;
        const listed = for (mnemonics) |n| {
            if (std.mem.eql(u8, n, op.mnemonic)) break true;
        } else false;
        if (listed) {
            try testing.expect(op.kind == .host);
            found += 1;
        } else if (op.mnemonic[0] == 'x') {
            // xor is a core opcode; the other x… are upstream's unimplemented ones (xopen,
            // xsendr, …), which stay unimplemented.
            try testing.expect(op.kind != .host);
        }
    }
    try testing.expectEqual(23, found);
}

test "the ten opcodes that need a connection raise IFH-0056 on an interface that is not connected, and call nothing" {
    // Ops:2783 to :3266: xawlen xraw xreps xrequf xsend xsendf xsetpar xstopf xtype xvers check
    // Connected before anything else but the register check; IFH-0056 raises (its trap not
    // masked) and no member is called. With the trap masked each goes on to its next instruction
    // and the registers are as they were.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    const bytes: best_asm.Arg = .{ .imm_str = "\x12\x34" };
    const ten = [_]struct { []const u8, best_asm.Arg, best_asm.Arg }{
        .{ "xawlen", bytes, .none },
        .{ "xraw", .{ .reg_s = reg.S1 }, bytes },
        .{ "xreps", .{ .imm8 = 3 }, .none },
        .{ "xrequf", .{ .reg_s = reg.S1 }, .none },
        .{ "xsend", .{ .reg_s = reg.S1 }, bytes },
        .{ "xsendf", bytes, .none },
        .{ "xsetpar", bytes, .none },
        .{ "xstopf", .none, .none },
        .{ "xtype", .{ .reg_s = reg.S1 }, .none },
        .{ "xvers", .{ .reg_l = reg.L1 }, .none },
    };
    for (ten) |o| _ = a.op(o[0], o[1], o[2]);
    _ = a.op("settmr", .{ .imm32 = ifh_0056_mask }, .none);
    for (ten) |o| _ = a.op(o[0], o[1], o[2]);
    var s: Script = .{ .answer = "answer", .is_connected = false };
    var r = try Rig.create(&a, s.interface());
    defer r.destroy();
    const m = &r.t.m;
    try r.t.s(reg.S1, "unset");
    try r.t.setReg(reg.L1, 0x7FFF_FFFF);
    for (ten) |o| {
        errdefer std.debug.print("{s}\n", .{o[0]});
        try testing.expectError(error.Raised, r.step());
        try testing.expectEqual(errors.ifh_0056, m.raised);
        m.raised = errors.err_none;
    }
    try r.step(); // settmr
    for (ten) |o| {
        errdefer std.debug.print("{s}\n", .{o[0]});
        try r.step();
        try testing.expectEqual(errors.trapBit(errors.ifh_0056), m.trap_bit);
    }
    try testing.expectEqual(0, s.calls);
    try testing.expectEqualStrings("unset", r.t.content(reg.S1));
    try testing.expectEqual(0x7FFF_FFFF, r.long(1));
}

test "the thirteen others call the interface whether it is connected or not" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    const thirteen = [_]struct { []const u8, best_asm.Arg, best_asm.Arg, []const u8 }{
        .{ "xbatt", .{ .reg_l = reg.L1 }, .none, "BatteryVoltage" },
        .{ "xboot", .none, .none, "InterfaceBoot" },
        .{ "xconnect", .none, .none, "InterfaceConnect" },
        .{ "xgetport", .{ .reg_l = reg.L1 }, .{ .imm8 = 1 }, "GetPort" },
        .{ "xhangup", .none, .none, "InterfaceDisconnect" },
        .{ "xignit", .{ .reg_l = reg.L1 }, .none, "IgnitionVoltage" },
        .{ "xkeyb", .{ .reg_s = reg.S1 }, .none, "KeyBytes" },
        .{ "xloopt", .{ .reg_l = reg.L1 }, .none, "LoopTest" },
        .{ "xprog", .{ .imm16 = 5000 }, .none, "SetProgramVoltage" },
        .{ "xreset", .none, .none, "InterfaceReset" },
        .{ "xsetport", .{ .imm_str = "\x03" }, .{ .imm8 = 1 }, "SetPort" },
        .{ "xsireset", .{ .imm8 = 100 }, .none, "SwitchSiRelais" },
        .{ "xstate", .{ .reg_s = reg.S1 }, .none, "State" },
    };
    for (thirteen) |o| _ = a.op(o[0], o[1], o[2]);
    var s: Script = .{ .is_connected = false };
    var r = try Rig.create(&a, s.interface());
    defer r.destroy();
    for (thirteen, 1..) |o, n| {
        errdefer std.debug.print("{s}\n", .{o[0]});
        try r.step();
        try testing.expectEqual(n, s.calls);
        try testing.expectEqualStrings(o[3], s.last);
    }
    try testing.expectEqual(errors.err_none, r.t.m.raised);
}

test "an opcode whose first operand must be a register fails, with upstream's message, before it asks anything" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    const eleven = [_]struct { []const u8, []const u8 }{
        .{ "xbatt", "OpXbat: Invalid type" }, // upstream's spelling
        .{ "xgetport", "OpXgetport: Invalid type" },
        .{ "xignit", "OpXignit: Invalid type" },
        .{ "xkeyb", "OpXkeyb: Invalid type" },
        .{ "xloopt", "OpXloopt: Invalid type" },
        .{ "xraw", "OpXraw: Invalid type" },
        .{ "xrequf", "OpXrequf: Invalid type" },
        .{ "xsend", "OpXsend: Invalid type" },
        .{ "xstate", "OpXstate: Invalid type" },
        .{ "xtype", "OpXtype: Invalid type" },
        .{ "xvers", "OpXvers: Invalid type" },
    };
    for (eleven) |o| _ = a.op(o[0], .{ .imm8 = 1 }, .{ .imm8 = 1 });
    var s: Script = .{ .is_connected = false };
    var r = try Rig.create(&a, s.interface());
    defer r.destroy();
    for (eleven) |o| {
        try testing.expectError(error.Failed, r.step());
        try testing.expectEqualStrings(o[1], r.t.m.failure);
    }
    try testing.expectEqual(0, s.calls);
    try testing.expectEqual(errors.err_none, r.t.m.raised);
}

test "xsetpar: the element width comes from byte 1; a block that does not divide is an empty array" {
    // Review Focus 5, Ops:3099: 00 two bytes, 01 four, FF one; then empty, one byte, width 02,
    // and 7 bytes of width 2: each an empty array, still handed to the interface. The arrays are
    // fixtures-capture-calls.jsonl's for the same blocks.
    var list: std.ArrayList(u32) = .empty;
    defer list.deinit(testing.allocator);
    const al = testing.allocator;
    try testing.expectEqualSlices(u32, &.{ 5, 255, 10 }, try commParams(al, &list, "\x05\xFF\x0A"));
    try testing.expectEqualSlices(u32, &.{ 16, 0x1234 }, try commParams(al, &list, "\x10\x00\x34\x12"));
    try testing.expectEqualSlices(u32, &.{ 0x110, 0x1234_5678 }, try commParams(al, &list, "\x10\x01\x00\x00\x78\x56\x34\x12"));
    try testing.expectEqualSlices(u32, &.{0x8000_01FF}, try commParams(al, &list, "\xFF\x01\x00\x80"));
    for ([_][]const u8{ "", "\xFF", "\x00\x02", "\x01\x00\x02", "\x00\x01\x00\x00\x00\x00", "\x01\x00\x02\x03\x04\x05\x06" }) |block| {
        errdefer std.debug.print("block {x}\n", .{block});
        try testing.expectEqual(0, (try commParams(al, &list, block)).len);
    }

    // Through the opcode, on a connected interface: the interface gets the array, an empty one
    // too.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("xsetpar", .{ .imm_str = "\x05\xFF\x0A" }, .none).op("xsetpar", .{ .imm_str = "\x00\x02" }, .none)
        .op("xsetpar", .{ .reg_s = reg.S1 }, .none);
    var s: Script = .{ .is_connected = true };
    var r = try Rig.create(&a, s.interface());
    defer r.destroy();
    try r.step();
    try testing.expectEqualSlices(u32, &.{ 5, 255, 10 }, s.params);
    try r.step();
    try testing.expectEqual(0, s.params.len);
    try testing.expectEqual(2, s.calls);
    // An empty string register is an empty block.
    try r.step();
    try testing.expectEqual(0, s.params.len);
    try testing.expectEqualStrings("CommParameter", s.last);
}

test "xawlen: little-endian 16-bit pairs; an odd length fails the job as upstream's exception does" {
    // Ops:2783: `(Int16)(b0 | (b1 << 8))`, so FFFF is -1; an odd length throws
    // ArgumentOutOfRangeException, which no trap mask catches, and the interface is not called.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("xawlen", .{ .imm_str = "\x01\x00\xFF\xFF\x00\x80" }, .none).op("xawlen", .{ .reg_s = reg.S1 }, .none)
        .op("settmr", .{ .imm32 = 0xFFFF_FFFF }, .none).op("xawlen", .{ .imm_str = "\x01\x02\x03" }, .none);
    var s: Script = .{ .is_connected = true };
    var r = try Rig.create(&a, s.interface());
    defer r.destroy();
    try r.step();
    try testing.expectEqualSlices(i16, &.{ 1, -1, -32768 }, s.lens);
    try r.step();
    try testing.expectEqual(0, s.lens.len);
    try r.step();
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings("OpXawlen: Invalid data length", r.t.m.failure);
    try testing.expectEqual(2, s.calls);
}

test "xsend: the answer is stored only when the interface gives one; a refusal leaves the register" {
    // Ops:3058: TransmitData's false leaves arg 0 as it was; true SetRawData's the answer (a
    // string register takes the bytes as they are, no terminator added).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("xsend", .{ .reg_s = reg.S1 }, .{ .imm_str = "\x12\x34" }).op("xsend", .{ .reg_s = reg.S1 }, .{ .imm_str = "\x56" })
        .op("xraw", .{ .reg_s = reg.S2 }, .{ .imm_str = "\x78" }).op("xrequf", .{ .reg_s = reg.S3 }, .none);
    var s: Script = .{ .is_connected = true, .answer = null };
    var r = try Rig.create(&a, s.interface());
    defer r.destroy();
    try r.t.s(reg.S1, "unset");
    try r.t.s(reg.S2, "unset");
    try r.t.s(reg.S3, "unset");
    try r.step();
    try testing.expectEqualStrings("\x12\x34", s.request);
    try testing.expectEqualStrings("unset", r.t.content(reg.S1));
    s.answer = "\x01\x02";
    try r.step();
    try testing.expectEqualStrings("\x56", s.request);
    try testing.expectEqualStrings("\x01\x02", r.t.content(reg.S1));
    // xraw and xrequf the same: an answer is stored.
    try r.step();
    try testing.expectEqualStrings("\x78", s.request);
    try testing.expectEqualStrings("\x01\x02", r.t.content(reg.S2));
    s.answer = null;
    try r.step();
    try testing.expectEqualStrings("unset", r.t.content(reg.S3));
}

test "xbatt, xignit: a null voltage leaves the register; a value is stored" {
    // Ops:2812, :2892: Int64.MinValue (null here) leaves arg 0; anything else is stored as
    // `(EdValueType)voltage`, its low 32 bits (-1 is $FFFFFFFF; 2^32 + 5 is 5).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("xbatt", .{ .reg_l = reg.L1 }, .none).op("xignit", .{ .reg_l = reg.L2 }, .none)
        .op("xbatt", .{ .reg_l = reg.L1 }, .none).op("xignit", .{ .reg_l = reg.L2 }, .none)
        .op("xbatt", .{ .reg_l = reg.L1 }, .none).op("xignit", .{ .reg_i = reg.I0 }, .none);
    var s: Script = .{ .voltage = null };
    var r = try Rig.create(&a, s.interface());
    defer r.destroy();
    try r.t.setReg(reg.L1, 0x7FFF_FFFF);
    try r.t.setReg(reg.L2, 0x7FFF_FFFF);
    try r.step();
    try r.step();
    try testing.expectEqual(0x7FFF_FFFF, r.long(1));
    try testing.expectEqual(0x7FFF_FFFF, r.long(2));
    s.voltage = 12000;
    try r.step();
    try r.step();
    try testing.expectEqual(12000, r.long(1));
    try testing.expectEqual(12000, r.long(2));
    s.voltage = -1;
    try r.step();
    try testing.expectEqual(0xFFFF_FFFF, r.long(1));
    s.voltage = (1 << 32) + 0x10005;
    try r.step();
    // A word register keeps the low 16 bits of the value.
    try testing.expectEqual(5, std.mem.readInt(u16, r.t.m.ints[0..2], .little));
}

test "xgetport masks the port index to 8 bits; xsetport takes the index from byte 0 of its array, 0 for an empty one" {
    // Ops:2860: `arg1.GetValueData() & 0xFF`; GetPort's answer stored as its low 32 bits. Ops:3156:
    // byte 0 of arg 0's array, 0 for an empty one; the value is arg 1's.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("xgetport", .{ .reg_l = reg.L1 }, .{ .imm32 = 0x1234 })
        .op("xsetport", .{ .imm_str = "\x07\x09" }, .{ .imm32 = 0xABCD })
        .op("xsetport", .{ .reg_s = reg.S1 }, .{ .imm8 = 2 });
    var s: Script = .{ .port = -2 };
    var r = try Rig.create(&a, s.interface());
    defer r.destroy();
    try r.step();
    try testing.expectEqual(0x34, s.index.?);
    try testing.expectEqual(0xFFFF_FFFE, r.long(1));
    try r.step();
    try testing.expectEqual(7, s.index.?);
    try testing.expectEqual(0xABCD, s.value.?);
    try r.step();
    try testing.expectEqual(0, s.index.?);
    try testing.expectEqual(2, s.value.?);
}

test "xconnect and xhangup ignore what the interface answers" {
    // Ops:2848, :2880: the answer is not read; nothing is stored and no error set.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("xconnect", .none, .none).op("xhangup", .none, .none).op("xconnect", .none, .none).op("xhangup", .none, .none)
        .op("xreset", .none, .none).op("xboot", .none, .none).op("xstopf", .none, .none).op("xsendf", .{ .imm_str = "\x01" }, .none);
    var s: Script = .{ .bool_answer = false, .is_connected = true };
    var r = try Rig.create(&a, s.interface());
    defer r.destroy();
    const before = r.t.m.flags;
    try r.step();
    try r.step();
    s.bool_answer = true;
    try r.step();
    try r.step();
    // The same for xreset, xboot, xstopf and xsendf, which ignore theirs too.
    s.bool_answer = false;
    for (0..4) |_| try r.step();
    try testing.expectEqual(8, s.calls);
    try testing.expectEqual(errors.err_none, r.t.m.raised);
    try testing.expectEqual(-1, r.t.m.trap_bit);
    try testing.expectEqual(before, r.t.m.flags);
}

test "xtype stores the interface type as a string; xvers its version as a value" {
    // Ops:3230: SetStringData(InterfaceType), its terminator added; Ops:3248: SetRawData of
    // InterfaceVersion into the register (a word register keeps its low 16 bits).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("xtype", .{ .reg_s = reg.S1 }, .none).op("xvers", .{ .reg_l = reg.L1 }, .none).op("xvers", .{ .reg_i = reg.I0 }, .none);
    var s: Script = .{ .is_connected = true };
    var r = try Rig.create(&a, s.interface());
    defer r.destroy();
    try r.step();
    try testing.expectEqualStrings("SCRIPT\x00", r.t.content(reg.S1));
    try r.step();
    try testing.expectEqual(0x0123_4567, r.long(1));
    try r.step();
    try testing.expectEqual(0x4567, std.mem.readInt(u16, r.t.m.ints[0..2], .little));
    // On the two interfaces of this plan.
    var o: iface_offline.Offline = .{};
    var c: iface_capture.Capture = .init(arena.allocator());
    _ = try c.interface().connect(&r.t.m);
    for ([_]iface.Interface{ o.interface(), c.interface() }, [_][]const u8{ "OFFLINE", "CAPTURE" }) |i, want| {
        try testing.expectEqualStrings(want, i.interfaceType());
        try testing.expectEqual(0, i.interfaceVersion());
    }
}

test "xkeyb, xstate: an array is stored, an empty one empties the register; null leaves it" {
    // Ops:2914, :3194: `if (keyBytes != null) arg0.SetRawData(keyBytes)`.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("xkeyb", .{ .reg_s = reg.S1 }, .none).op("xstate", .{ .reg_s = reg.S2 }, .none)
        .op("xkeyb", .{ .reg_s = reg.S1 }, .none).op("xstate", .{ .reg_s = reg.S2 }, .none);
    var s: Script = .{ .answer = null };
    var r = try Rig.create(&a, s.interface());
    defer r.destroy();
    try r.t.s(reg.S1, "unset");
    try r.t.s(reg.S2, "unset");
    try r.step();
    try r.step();
    try testing.expectEqualStrings("unset", r.t.content(reg.S1));
    try testing.expectEqualStrings("unset", r.t.content(reg.S2));
    s.answer = "";
    try r.step();
    try r.step();
    try testing.expectEqualStrings("", r.t.content(reg.S1));
    try testing.expectEqualStrings("", r.t.content(reg.S2));
}

test "xreps, xprog, xsireset, xloopt hand on and store values as they are" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("xreps", .{ .imm8 = 3 }, .none).op("xprog", .{ .imm16 = 5000 }, .none).op("xsireset", .{ .imm32 = 0xFFFF_FFFF }, .none)
        .op("xloopt", .{ .reg_l = reg.L1 }, .none);
    var s: Script = .{ .is_connected = true, .loop = 0x8000_0001 };
    var r = try Rig.create(&a, s.interface());
    defer r.destroy();
    try r.step();
    try testing.expectEqual(3, s.repeats.?);
    try r.step();
    try testing.expectEqual(5000, s.value.?);
    try r.step();
    try testing.expectEqual(0xFFFF_FFFF, s.value.?);
    try r.step();
    try testing.expectEqual(0x8000_0001, r.long(1));
}

test "a member that fails the job is not caught by a trap mask (F3)" {
    // settmr masks every trap; the offline interface's refusal is an exception, not an EDIABAS
    // error, so the job fails all the same. On capture, a Stop member does the same.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("settmr", .{ .imm32 = 0xFFFF_FFFF }, .none).op("xkeyb", .{ .reg_s = reg.S1 }, .none);
    var o: iface_offline.Offline = .{};
    var r = try Rig.create(&a, o.interface());
    defer r.destroy();
    try r.t.s(reg.S1, "unset");
    try r.step();
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings(iface_offline.refusal("KeyBytes"), r.t.m.failure);
    try testing.expectEqualStrings("unset", r.t.content(reg.S1));
}

test "xsend: a Canceled from the interface is the job cancelled, never a cable failure: it is handed on, nothing stored, no error set" {
    // Ruling R-cancelcable: a cancel re-armed during a wait surfaces at the cable's next read or
    // write. The opcode returns error.Canceled as it is (not Failed, not Raised): the register
    // keeps its value, no EDIABAS error is set and no failure message is written. The same for
    // a member that stores nothing (xsetpar) and one that answers a value (xbatt).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("xsend", .{ .reg_s = reg.S1 }, .{ .imm_str = "\x12\x34" }).op("xsetpar", .{ .imm_str = "\x05\xFF" }, .none)
        .op("xbatt", .{ .reg_l = reg.L1 }, .none);
    var s: Script = .{ .is_connected = true, .answer = "answer", .voltage = 1, .fail = error.Canceled };
    var r = try Rig.create(&a, s.interface());
    defer r.destroy();
    const m = &r.t.m;
    try r.t.s(reg.S1, "unset");
    try r.t.setReg(reg.L1, 0x7FFF_FFFF);
    for (0..3) |_| try testing.expectError(error.Canceled, r.step());
    try testing.expectEqual(3, s.calls);
    try testing.expectEqualStrings("unset", r.t.content(reg.S1));
    try testing.expectEqual(0x7FFF_FFFF, r.long(1));
    try testing.expectEqual(errors.err_none, m.raised);
    try testing.expectEqual(-1, m.trap_bit);
    try testing.expectEqualStrings("", m.failure);
}

test "xsetpar and xawlen in a loop hold one array each, not one per call" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("xsetpar", .{ .reg_s = reg.S1 }, .none).op("xawlen", .{ .reg_s = reg.S1 }, .none);
    var c: iface_capture.Capture = .init(arena.allocator());
    var r = try Rig.create(&a, c.interface());
    defer r.destroy();
    const m = &r.t.m;
    _ = try c.interface().connect(m);
    try r.t.s(reg.S1, &([_]u8{ 0x10, 0x00 } ** 16));
    try r.step();
    try r.step();
    const held = r.t.arena.queryCapacity();
    const held_capture = arena.queryCapacity();
    for (0..10_000) |_| {
        m.pc = 0;
        try r.step();
        try r.step();
    }
    try testing.expectEqual(held, r.t.arena.queryCapacity());
    try testing.expectEqual(held_capture, arena.queryCapacity());
    try testing.expectEqual(10_001, c.parameter_sets);
    try testing.expectEqual(16, c.lastCommParameter().?.len);
    try testing.expectEqual(16, c.lastCommAnswerLen().?.len);
}
