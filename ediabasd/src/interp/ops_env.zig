//! The opcodes that read and write the job's surroundings: the config opcodes (cfgig cfgsg
//! cfgis) here; the clock (date time ticks), the waits (wait waitex) and the plugin opcodes
//! (plink plinkv ppush ppop ppushflt ppopflt ppushy ppopy pjtsr) come with task 6 and are
//! NotPorted until then. Each handler is a 1:1 port of its EdOperations.cs function, quirks
//! included, named in its doc comment.
//!
//! The config opcodes read and write props.zig's Props, the engine's, which the JobHost hands in.
//! An opcode only ever runs inside a job, so every set is made with the job running.

const std = @import("std");
const machine = @import("machine.zig");
const operand = @import("operand.zig");
const numbers = @import("numbers.zig");
const ops_core = @import("ops_core.zig");
const props = @import("props.zig");
const run = @import("run.zig");
const Machine = machine.Machine;
const OpError = machine.OpError;
const Instruction = operand.Instruction;

/// The engine's parts these opcodes use. Task 6 adds the clock.
pub const Ctx = struct { props: *props.Props };

pub const mnemonics = [_][]const u8{ "cfgig", "cfgsg", "cfgis", "date", "time", "ticks", "wait", "waitex", "plink", "plinkv", "ppush", "ppop", "ppushflt", "ppopflt", "ppushy", "ppopy", "pjtsr" };

const Fn = *const fn (ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void;
/// The handlers of the first `ported` mnemonics; the rest are NotPorted.
const handlers = [_]Fn{ cfgig, cfgsg, cfgis };

/// Runs `op` if it is one of `mnemonics` this file has ported; any other opcode is NotPorted.
pub fn exec(ctx: Ctx, m: *Machine, op: *const run.Opcode, ins: *const Instruction) OpError!void {
    inline for (mnemonics[0..handlers.len], handlers) |name, h| {
        if (std.mem.eql(u8, op.mnemonic, name)) return h(ctx, m, ins);
    }
    return error.NotPorted;
}

/// OpCfgig (EdOperations.cs:370): arg 0 must be a register; arg 1's string names the property,
/// read as an SGBD reads it (Simulation hidden). A name with no value leaves the register as it
/// was; a value is `(EdValueType)StringToValue(value)`, its low 32 bits, 0 when it is not a number
/// ("7.7.3" is 7, a path 0), written with SetRawData(value) (one byte through an index). No flag.
pub fn cfgig(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    _ = try ops_core.register(m, &ins.a0, "OpCfgig: Invalid type");
    const name = try ins.a1.string(m);
    const value = ctx.props.get(name, .operation) orelse return;
    const v: u32 = @truncate(@as(u64, @bitCast(numbers.stringToValue(value).value)));
    return ins.a0.setValue(m, v);
}

/// OpCfgsg (EdOperations.cs:391): as cfgig, but the value's bytes go into arg 0 with
/// SetArrayData (a string register in mode reg_s only; no terminating zero is added). A name
/// with no value leaves the register as it was.
pub fn cfgsg(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    _ = try ops_core.register(m, &ins.a0, "OpCfgsg: Invalid type");
    const name = try ins.a1.string(m);
    const value = ctx.props.get(name, .operation) orelse return;
    return ins.a0.setArray(m, value);
}

/// OpCfgis (EdOperations.cs:384): `string.Format(Culture, "{0}", arg1.GetValueData())`, the
/// value as an unsigned decimal, read before arg 0's string, which names the property;
/// SetConfigProperty with the job running. EcuPath, Simulation and SimulationPath are stored and
/// then refused (props.set's JobRunning), which fails the job. Machine.compat_mode follows the
/// CompatMode property after every set, refused or not, so the instructions after it see the new
/// value as a2flt's GetConfigProperty would.
pub fn cfgis(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    const v = try ins.a1.value(m);
    var buf: [10]u8 = undefined; // a u32 has at most 10 digits
    const text = buf[0..std.fmt.printInt(&buf, v, 10, .lower, .{})];
    const name = try ins.a0.string(m);
    defer m.compat_mode = ctx.props.compatMode();
    ctx.props.set(name, text, true) catch |e| return switch (e) {
        error.OutOfMemory => error.OutOfMemory,
        error.JobRunning => m.fail(props.job_running_message),
        error.TooLarge => m.fail(too_large_message),
        // text is never null.
        error.NullValue => m.fail("Object reference not set to an instance of an object."),
    };
}

/// The failure of the config cap (D19).
pub const too_large_message = std.fmt.comptimePrint("config: more than {d} names or {d} bytes of config properties", .{ props.Props.max_names, props.Props.max_bytes });

const testing = std.testing;
const errors = @import("errors.zig");
const best_asm = @import("../testing/best_asm.zig");
const reg = best_asm.reg;
const TestRig = operand.TestRig;

/// A rig and its config properties, for one test.
const Rig = struct {
    t: *TestRig,
    props: props.Props,

    fn create(a: *best_asm.Asm) !*Rig {
        const r = try testing.allocator.create(Rig);
        errdefer testing.allocator.destroy(r);
        const t = try TestRig.create(a.bytes(), 1024);
        errdefer t.destroy();
        r.* = .{ .t = t, .props = try .init(t.arena.allocator(), "/ecu") };
        return r;
    }

    fn destroy(r: *Rig) void {
        r.t.destroy();
        testing.allocator.destroy(r);
    }

    /// Runs the instruction at m.pc as the run loop does: decode, pc past it, then a core
    /// opcode's handler or this file's exec.
    fn step(r: *Rig) !void {
        const m = &r.t.m;
        const i = try operand.decode(m, run.isNear);
        m.pc = i.next;
        const op = run.opcode(i.opcode).?;
        switch (op.kind) {
            .core => |h| try h(m, &i),
            .host => try exec(.{ .props = &r.props }, m, op, &i),
            .unimplemented => return error.TestUnexpectedResult,
        }
    }
};

fn str(comptime s: []const u8) best_asm.Arg {
    return .{ .imm_str = s ++ "\x00" };
}

test "exec: the 17 mnemonics are run.zig's host entries; the 14 of task 6 are NotPorted" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("wait", .{ .imm8 = 1 }, .none).op("move", .{ .reg_l = reg.L0 }, .{ .imm8 = 1 });
    const r = try Rig.create(&a);
    defer r.destroy();
    var found: usize = 0;
    for (0..operand.opcode_count) |c| {
        const op = run.opcode(@intCast(c)).?;
        for (mnemonics) |n| {
            if (std.mem.eql(u8, n, op.mnemonic)) {
                try testing.expect(op.kind == .host);
                found += 1;
            }
        }
    }
    try testing.expectEqual(17, found);
    const m = &r.t.m;
    for (mnemonics[handlers.len..]) |n| {
        for (0..operand.opcode_count) |c| {
            const op = run.opcode(@intCast(c)).?;
            if (!std.mem.eql(u8, n, op.mnemonic)) continue;
            const i: Instruction = .{ .addr = 0, .next = 0, .opcode = @intCast(c), .a0 = .{}, .a1 = .{} };
            try testing.expectError(error.NotPorted, exec(.{ .props = &r.props }, m, op, &i));
        }
    }
    try testing.expectError(error.NotPorted, r.step()); // wait: task 6's
}

test "cfgsg: a missing name leaves the register as it was" {
    // The trace (corpus a): `cfgsg S4: "-", #"Dummy"` leaves S4 "-". fix_host's HOST_CFG: a value
    // is written without a terminating zero ("7.7.3" is five bytes), a name is found in any case.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("cfgsg", .{ .reg_s = reg.S4 }, str("Dummy"))
        .op("cfgsg", .{ .reg_s = reg.S1 }, str("ediabasversion"))
        .op("cfgsg", .{ .reg_s = reg.S2 }, str("EcuPath"))
        .op("cfgsg", .{ .reg_s = reg.S3 }, .{ .reg_s = reg.S5 }) // the name from a register
        .op("cfgsg", .{ .imm8 = 1 }, str("EcuPath")) // arg 0 not a register
        .op("cfgsg", .{ .reg_l = reg.L0 }, str("EcuPath")) // a register, but not in mode reg_s
        .op("cfgsg", .{ .reg_l = reg.L0 }, str("Dummy")); // nothing to write: no failure
    const r = try Rig.create(&a);
    defer r.destroy();
    const t = r.t;
    const m = &t.m;
    try t.s(reg.S4, "-\x00");
    try t.s(reg.S1, "unset\x00");
    try t.s(reg.S5, "CompatMode\x00junk");
    const flags = m.flags;
    for (0..4) |_| try r.step();
    try testing.expectEqualSlices(u8, "-\x00", t.content(reg.S4));
    try testing.expectEqualSlices(u8, "7.7.3", t.content(reg.S1));
    try testing.expectEqualSlices(u8, "/ecu", t.content(reg.S2));
    try testing.expectEqualSlices(u8, "1", t.content(reg.S3));
    try testing.expectEqual(flags, m.flags);
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings("OpCfgsg: Invalid type", m.failure);
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings("Operand.SetArrayData: Invalid address mode", m.failure);
    try r.step();
}

test "cfgig: a missing name leaves the register; a value is read with StringToValue" {
    // The trace (corpus a): I8 $AAAA stays for "Dummy" and is 0 for BipDebugLevel. fix_host's
    // HOST_CFG: EdiabasVersion "7.7.3" is 7 (cut at the '.'), a path is 0 (not a number), and a
    // value is cut to 32 bits ("-1" is $FFFFFFFF). SetRawData(value) on an I register keeps 16.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("cfgig", .{ .reg_i = reg.I8 }, str("Dummy"))
        .op("cfgig", .{ .reg_i = reg.I8 }, str("BipDebugLevel"))
        .op("cfgig", .{ .reg_l = reg.L0 }, str("EdiabasVersion"))
        .op("cfgig", .{ .reg_l = reg.L1 }, str("EcuPath"))
        .op("cfgig", .{ .reg_l = reg.L2 }, str("FixNeg"))
        .op("cfgig", .{ .reg_l = reg.L3 }, str("FixWide"))
        .op("cfgig", .{ .reg_i = reg.I0 }, str("FixWide"))
        .op("cfgig", .{ .imm32 = 1 }, str("Dummy")); // arg 0 not a register
    const r = try Rig.create(&a);
    defer r.destroy();
    const t = r.t;
    const m = &t.m;
    try r.props.set("FixNeg", "-1", false);
    try r.props.set("FixWide", "0x123456789", false);
    try t.setReg(reg.I8, 0xAAAA);
    for ([_]u8{ reg.L1, reg.L2, reg.L3 }) |l| try t.setReg(l, 0x7FFFFFFF);
    try r.step();
    try testing.expectEqual(0xAAAA, m.ints[16] | @as(u32, m.ints[17]) << 8);
    try r.step();
    try testing.expectEqual(0, m.ints[16] | @as(u32, m.ints[17]) << 8);
    const L = struct {
        fn of(mm: *Machine, i: usize) u32 {
            return std.mem.readInt(u32, mm.ints[i * 4 ..][0..4], .little);
        }
    };
    try t.setReg(reg.L0, 0xFFFFFFFF);
    try r.step();
    try testing.expectEqual(7, L.of(m, 0));
    for (0..3) |_| try r.step();
    try testing.expectEqual(0, L.of(m, 1));
    try testing.expectEqual(0xFFFFFFFF, L.of(m, 2));
    try testing.expectEqual(0x23456789, L.of(m, 3));
    try r.step(); // I0, the low half of L0: 16 bits of the value
    try testing.expectEqual(0x6789, L.of(m, 0));
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings("OpCfgig: Invalid type", m.failure);
}

test "cfgig into a string register fails as Register.SetRawData: Invalid type" {
    // Ops:370: a string register passes OpCfgig's register check; SetRawData(value) then refuses
    // a number for a string register (Net:441). With no value there is nothing to write.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("cfgig", .{ .reg_s = reg.S1 }, str("Dummy"))
        .op("cfgig", .{ .reg_s = reg.S1 }, str("EdiabasVersion"));
    const r = try Rig.create(&a);
    defer r.destroy();
    const t = r.t;
    const m = &t.m;
    try t.s(reg.S1, "-\x00");
    try r.step();
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings("Register.SetRawData: Invalid type", m.failure);
    try testing.expectEqualSlices(u8, "-\x00", t.content(reg.S1));
}

test "cfgis writes the value as {0} of the number" {
    // Ops:384: the operand's value (masked to its own width) as an unsigned decimal. fix_host's
    // HOST_CFG: cfgis "FixHostNew", $2A.I reads back "42" and 42. A string's GetValueData() has
    // length 0, upstream's failure. EcuPath during the job: stored, then refused.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("cfgis", str("FixHostNew"), .{ .imm16 = 0x2A })
        .op("cfgis", .{ .reg_s = reg.S0 }, .{ .reg_l = reg.L0 })
        .op("cfgis", str("FixByte"), .{ .reg_ab = reg.B4 })
        .op("cfgis", str("FixText"), str("12"))
        .op("cfgis", str("EcuPath"), .{ .imm8 = 1 });
    const r = try Rig.create(&a);
    defer r.destroy();
    const t = r.t;
    const m = &t.m;
    try t.s(reg.S0, "fixLong\x00");
    try t.setReg(reg.L0, 0xFFFFFFFF);
    try t.setReg(reg.L1, 0x1FF); // B4 is 0xFF
    for (0..3) |_| try r.step();
    try testing.expectEqualStrings("42", r.props.get("FixHostNew", .operation).?);
    try testing.expectEqualStrings("4294967295", r.props.get("FIXLONG", .operation).?);
    try testing.expectEqualStrings("255", r.props.get("FixByte", .operation).?);
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings("Operand.GetValueData: Invalid data length", m.failure);
    try testing.expectEqual(null, r.props.get("FixText", .api));
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings("SetConfigProperty: Job is running", m.failure);
    try testing.expectEqualStrings("1", r.props.get("EcuPath", .api).?);
    try testing.expectEqualStrings("/ecu", r.props.ecu_path);
}

test "cfgis CompatMode changes Machine.compat_mode for the instructions that follow" {
    // fix_host's HOST_CFG sets CompatMode 0 and reads it back. a2flt (EdOperations.cs:59) reads
    // the property at each call: with 0, text that is not a number raises BIP-0011; with 1 it
    // does not.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("a2flt", .{ .reg_s = reg.F0 }, str("x1"))
        .op("cfgis", str("compatmode"), .{ .imm8 = 0 })
        .op("a2flt", .{ .reg_s = reg.F0 }, str("x1"))
        .op("cfgis", str("CompatMode"), .{ .imm8 = 1 })
        .op("a2flt", .{ .reg_s = reg.F0 }, str("x1"));
    const r = try Rig.create(&a);
    defer r.destroy();
    const m = &r.t.m;
    try testing.expectEqual(1, m.compat_mode);
    try r.step();
    try r.step();
    try testing.expectEqual(0, m.compat_mode);
    try testing.expectEqualStrings("0", r.props.get("CompatMode", .api).?);
    try testing.expectError(error.Raised, r.step());
    try testing.expectEqual(errors.bip_0011, m.raised);
    m.pc = try nextOf(m, 0, 3);
    try r.step();
    try testing.expectEqual(1, m.compat_mode);
    try r.step();
}

/// The address after the first `n` instructions from `start`.
fn nextOf(m: *Machine, start: u32, n: usize) !u32 {
    var pc = start;
    for (0..n) |_| pc = (try operand.decode(withPc(m, pc), run.isNear)).next;
    return pc;
}

fn withPc(m: *Machine, pc: u32) *Machine {
    m.pc = pc;
    return m;
}
