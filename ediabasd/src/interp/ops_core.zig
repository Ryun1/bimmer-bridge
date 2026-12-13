//! The Core opcodes: moves, jumps, flags, the stack and the trap state. Each handler is a 1:1
//! port of its EdOperations.cs function, quirks included, named in its doc comment.

const std = @import("std");
const machine = @import("machine.zig");
const operand = @import("operand.zig");
const errors = @import("errors.zig");
const Machine = machine.Machine;
const OpError = machine.OpError;
const Instruction = operand.Instruction;

const Reg = machine.Reg;
const Operand = operand.Operand;

/// .NET's message when a null OpData1 (mode None) is asked its type.
const null_reference = "Object reference not set to an instance of an object.";
/// .NET's message for an unboxing cast of an object of another type.
const invalid_cast = "Specified cast is not valid.";

/// `argN.OpData1.GetType() != typeof(Register)` then upstream's ArgumentOutOfRangeException:
/// the operand's register. Mode None's OpData1 is null, and asking its type is a
/// NullReferenceException.
pub fn register(m: *Machine, a: *const Operand, comptime message: []const u8) OpError!Reg {
    return switch (a.data1) {
        .reg => |r| r,
        .none => m.fail(null_reference),
        .value, .bytes => m.fail(message),
    };
}

/// `(EdValueType)argN.OpDataX`: an immediate's value; a register there is an invalid cast and
/// nothing (null) a NullReferenceException.
pub fn castValue(m: *Machine, d: operand.Data) OpError!u32 {
    return switch (d) {
        .value => |v| v,
        .none => m.fail(null_reference),
        .reg, .bytes => m.fail(invalid_cast),
    };
}

/// OpMove (EdOperations.cs:1289). A value target takes the source read at the target's length
/// (GetArgsValueLength) and Z and S by that length. A string target takes a value as one byte
/// through its index (Z and S by one byte), or bytes: a plain string register keeps the longer
/// of its old and new lengths (the old bytes past the new ones stay), anything else takes the
/// source's raw data, which upstream reads a second time (an indexed source past ArrayMaxSize
/// sets BIP_0001 twice). C and V are cleared; for bytes, every flag.
pub fn move(m: *Machine, ins: *const Instruction) OpError!void {
    const a0 = &ins.a0;
    const a1 = &ins.a1;
    _ = try register(m, a0, "OpMove: Invalid type");
    // A value target, or a value into a string target: the flags by the target's length, or by
    // the one byte the string takes.
    const target_is_value = !a0.isArrayType();
    if (target_is_value or !a1.isArrayType()) {
        const len = try operand.argsValueLength(a0, a1, m);
        const value = try a1.valueLen(m, len);
        try a0.setValue(m, value);
        m.flags.carry = false;
        m.flags.overflow = false;
        return m.updateFlags(value, if (target_is_value) len else 1);
    }
    const source = try a1.raw(m);
    if (a0.mode == .reg_s and source == .bytes) {
        // destArray = arg0.GetArrayData() (the string, a copy), resized to the source's length
        // when shorter, the source copied over its start, written back with SetRawData: that is
        // the source at the buffer's start and the longer of the two lengths. Done in place: the
        // bytes past the source's end are the old string's.
        const old_len = (try a0.array(m)).len;
        const r = a0.data1.reg; // register() above
        const s = &m.strings[r.index]; // a0.array() succeeded: a string register
        const fits = source.bytes.len <= s.data.len;
        try r.setArray(m, source.bytes, false);
        if (fits and old_len > source.bytes.len) s.length = @intCast(old_len); // <= s.data.len
    } else {
        try a0.setRaw(m, try a1.raw(m), 1);
    }
    m.flags = .{};
}

/// OpClear (EdOperations.cs:343): the register's whole buffer zeroed for a string, 0.0 for a
/// float, 0 for the rest; Z set, C, S and V cleared.
pub fn clear(m: *Machine, ins: *const Instruction) OpError!void {
    const r = try register(m, &ins.a0, "OpClear: Invalid type");
    switch (r.kind) {
        .s => try r.clear(m),
        .f => try r.setFloat(m, 0),
        .ab, .i, .l => try r.setValue(m, 0),
    }
    m.flags = .{ .carry = false, .zero = true, .sign = false, .overflow = false };
}

/// OpSwap (EdOperations.cs:2406): reverses OpData3 bytes from OpData2 in the register's whole
/// buffer, in place; the string's length stays. start + len (as uint) past ArrayMaxSize is
/// SetError(BIP_0001) and nothing changes. No flag.
pub fn swap(m: *Machine, ins: *const Instruction) OpError!void {
    const a0 = &ins.a0;
    const r = try register(m, a0, "OpSwap: Invalid type");
    _ = try r.array(m, true);
    const start = try castValue(m, a0.data2);
    const len = try castValue(m, a0.data3);
    if (start +% len > m.arrayMaxSize()) return m.setError(errors.bip_0001);
    // Array.Reverse(dataArrayDest, (int)startIdx, (int)dataLen).
    const data = m.strings[r.index].data;
    if (start > std.math.maxInt(i32) or len > std.math.maxInt(i32)) return m.fail("Non-negative number required.");
    if (@as(u64, start) + len > data.len) return m.fail("Offset and length were out of bounds for the array or count is greater than the number of elements from index to the end of the source collection.");
    std.mem.reverse(u8, data[start..][0..len]);
    // SetArrayData(dataArrayDest, true): the buffer onto itself.
    try r.setArray(m, data, true);
}

/// OpNop (EdOperations.cs:1749).
pub fn nop(m: *Machine, ins: *const Instruction) OpError!void {
    _ = m;
    _ = ins;
}

/// OpEoj (EdOperations.cs:958): ends the job. An operand is the job status, read with
/// GetStringData into _resultJobStatus (set 0's JOBSTATUS): copied into Machine.job_status, as
/// the operand's bytes live only until the next instruction (ruling R-jobstatus). With none,
/// the status stays as the job's start left it, empty.
pub fn eoj(m: *Machine, ins: *const Instruction) OpError!void {
    if (ins.a0.mode != .none) {
        const status = try ins.a0.string(m);
        m.job_status.clearRetainingCapacity();
        try m.job_status.appendSlice(m.arena, status);
    }
    m.job_end = true;
}

/// `_pcCounter = arg0.GetValueData()`: a near imm32 already holds the absolute address.
fn jumpTo(m: *Machine, ins: *const Instruction) OpError!void {
    m.pc = try ins.a0.value(m);
}

/// OpJump (EdOperations.cs:1549).
pub fn jump(m: *Machine, ins: *const Instruction) OpError!void {
    return jumpTo(m, ins);
}

/// OpJc (EdOperations.cs:1427): carry.
pub fn jc(m: *Machine, ins: *const Instruction) OpError!void {
    if (m.flags.carry) return jumpTo(m, ins);
}

/// OpJae (EdOperations.cs:1409): no carry.
pub fn jae(m: *Machine, ins: *const Instruction) OpError!void {
    if (!m.flags.carry) return jumpTo(m, ins);
}

/// OpJz (EdOperations.cs:1603).
pub fn jz(m: *Machine, ins: *const Instruction) OpError!void {
    if (m.flags.zero) return jumpTo(m, ins);
}

/// OpJnz (EdOperations.cs:1531).
pub fn jnz(m: *Machine, ins: *const Instruction) OpError!void {
    if (!m.flags.zero) return jumpTo(m, ins);
}

/// OpJv (EdOperations.cs:1594).
pub fn jv(m: *Machine, ins: *const Instruction) OpError!void {
    if (m.flags.overflow) return jumpTo(m, ins);
}

/// OpJnv (EdOperations.cs:1522).
pub fn jnv(m: *Machine, ins: *const Instruction) OpError!void {
    if (!m.flags.overflow) return jumpTo(m, ins);
}

/// OpJmi (EdOperations.cs:1472).
pub fn jmi(m: *Machine, ins: *const Instruction) OpError!void {
    if (m.flags.sign) return jumpTo(m, ins);
}

/// OpJpl (EdOperations.cs:1540).
pub fn jpl(m: *Machine, ins: *const Instruction) OpError!void {
    if (!m.flags.sign) return jumpTo(m, ins);
}

/// OpJg (EdOperations.cs:1436): S == V and not Z.
pub fn jg(m: *Machine, ins: *const Instruction) OpError!void {
    if (m.flags.sign == m.flags.overflow and !m.flags.zero) return jumpTo(m, ins);
}

/// OpJge (EdOperations.cs:1445): Z or S == V.
pub fn jge(m: *Machine, ins: *const Instruction) OpError!void {
    if (m.flags.zero or m.flags.sign == m.flags.overflow) return jumpTo(m, ins);
}

/// OpJl (EdOperations.cs:1454): not Z and S != V.
pub fn jl(m: *Machine, ins: *const Instruction) OpError!void {
    if (!m.flags.zero and m.flags.sign != m.flags.overflow) return jumpTo(m, ins);
}

/// OpJle (EdOperations.cs:1463): S != V or Z.
pub fn jle(m: *Machine, ins: *const Instruction) OpError!void {
    if (m.flags.sign != m.flags.overflow or m.flags.zero) return jumpTo(m, ins);
}

/// OpJa (EdOperations.cs:1400): neither C nor Z.
pub fn ja(m: *Machine, ins: *const Instruction) OpError!void {
    if (!m.flags.carry and !m.flags.zero) return jumpTo(m, ins);
}

/// OpJbe (EdOperations.cs:1418): C or Z.
pub fn jbe(m: *Machine, ins: *const Instruction) OpError!void {
    if (m.flags.carry or m.flags.zero) return jumpTo(m, ins);
}

/// Whether the trap bit is the one jt and jnt name (EdOperations.cs:1559 and :1485): a bit
/// number above 0 is that bit, and #32 is also bit 0 (the bit an error with no _trapBitDict
/// entry sets); #0 is sett #0's 0x40000000 and up.
fn trapNamed(m: *Machine, bit_arg: *const Operand) OpError!bool {
    const test_bit = try bit_arg.valueLen(m, 1);
    if (test_bit > 0) {
        return m.trap_bit == @as(i32, @bitCast(test_bit)) or (m.trap_bit == 0 and test_bit == 32);
    }
    return m.trap_bit >= 0x40000000;
}

/// OpJt (EdOperations.cs:1555): jumps when the trap bit is the one named, or with no bit named
/// when any is set.
pub fn jt(m: *Machine, ins: *const Instruction) OpError!void {
    const detected = if (ins.a1.mode != .none) try trapNamed(m, &ins.a1) else m.trap_bit >= 0;
    if (detected) return jumpTo(m, ins);
}

/// OpJnt (EdOperations.cs:1481): jumps when the trap bit is not the one named. Quirk, upstream's
/// own "Ediabas failure" comment: with no bit named it tests only 0x40000000 and up (sett #0),
/// not any trap as jt does, so after an ordinary error it still jumps.
pub fn jnt(m: *Machine, ins: *const Instruction) OpError!void {
    const detected = if (ins.a1.mode != .none) try trapNamed(m, &ins.a1) else m.trap_bit >= 0x40000000;
    if (!detected) return jumpTo(m, ins);
}

/// OpClrc (EdOperations.cs:406).
pub fn clrc(m: *Machine, ins: *const Instruction) OpError!void {
    _ = ins;
    m.flags.carry = false;
}

/// OpSetc (EdOperations.cs:2100).
pub fn setc(m: *Machine, ins: *const Instruction) OpError!void {
    _ = ins;
    m.flags.carry = true;
}

/// OpClrv (EdOperations.cs:418).
pub fn clrv(m: *Machine, ins: *const Instruction) OpError!void {
    _ = ins;
    m.flags.overflow = false;
}

/// OpPush (EdOperations.cs:1897): the value's GetDataLen bytes, low byte first. No flag.
pub fn push(m: *Machine, ins: *const Instruction) OpError!void {
    var value = try ins.a0.value(m);
    const len = try ins.a0.dataLen(m, false);
    var i: u32 = 0;
    while (i < len) : (i += 1) {
        try m.push(@truncate(value));
        value >>= 8;
    }
}

/// OpPushf (EdOperations.cs:1909): Flags.ToValue as four bytes, low byte first.
pub fn pushf(m: *Machine, ins: *const Instruction) OpError!void {
    _ = ins;
    var value = m.flags.toValue();
    for (0..4) |_| {
        try m.push(@truncate(value));
        value >>= 8;
    }
}

/// OpPop (EdOperations.cs:1919): the target's length in bytes, the first popped the highest;
/// fewer on the stack is SetError(BIP_0005) and 0. V cleared, Z and S by the length.
pub fn pop(m: *Machine, ins: *const Instruction) OpError!void {
    const a0 = &ins.a0;
    _ = try register(m, a0, "OpPop: Invalid type");
    if (a0.isArrayType()) return m.fail("OpPop: Invalid data type");
    var value: u32 = 0;
    const len = try a0.dataLen(m, false);
    if (m.stack.items.len < len) {
        try m.setError(errors.bip_0005);
    } else {
        var i: u32 = 0;
        while (i < len) : (i += 1) value = (value << 8) | try m.pop();
    }
    try a0.setValue(m, value);
    m.flags.overflow = false;
    return m.updateFlags(value, len);
}

/// OpPopf (EdOperations.cs:1950): four bytes as Flags.FromValue; fewer on the stack is
/// SetError(BIP_0005) and every flag cleared.
pub fn popf(m: *Machine, ins: *const Instruction) OpError!void {
    _ = ins;
    var value: u32 = 0;
    if (m.stack.items.len < 4) {
        try m.setError(errors.bip_0005);
    } else {
        for (0..4) |_| value = (value << 8) | try m.pop();
    }
    m.flags.fromValue(value);
}

/// OpAtsp (EdOperations.cs:299): reads the target's length in bytes from the stack without
/// popping, from position pos - len of `_stackList.ToArray()` (the top first), the first byte
/// the highest; fewer bytes on the stack than the length is SetError(BIP_0005) and 0. Z and S
/// by the length. Quirk: `long index = pos - length` subtracts as uint, so upstream's
/// `index < 0` check can never hold: a position below the length is an index far past the
/// array's end, .NET's IndexOutOfRangeException.
pub fn atsp(m: *Machine, ins: *const Instruction) OpError!void {
    const a0 = &ins.a0;
    _ = try register(m, a0, "OpAtsp: Invalid type");
    if (a0.isArrayType()) return m.fail("OpAtsp: Invalid data type");
    var value: u32 = 0;
    const len = try a0.dataLen(m, false);
    const pos = try ins.a1.value(m);
    const stack = m.stack.items;
    if (stack.len < len) {
        try m.setError(errors.bip_0005);
    } else {
        var index: u64 = pos -% len;
        var i: u32 = 0;
        while (i < len) : (i += 1) {
            if (index >= stack.len) return m.fail("Index was outside the bounds of the array.");
            value = (value << 8) | stack[stack.len - 1 - @as(usize, @intCast(index))];
            index += 1;
        }
    }
    try a0.setValue(m, value);
    return m.updateFlags(value, len);
}

/// OpGettmr (EdOperations.cs:1279): the trap mask into the target (its low bytes), then Z and S
/// from the target read back at its length.
pub fn gettmr(m: *Machine, ins: *const Instruction) OpError!void {
    const a0 = &ins.a0;
    _ = try register(m, a0, "OpGettmr: Invalid type");
    try a0.setValue(m, m.trap_mask);
    return m.updateFlags(try a0.value(m), try a0.dataLen(m, false));
}

/// OpSettmr (EdOperations.cs:2130).
pub fn settmr(m: *Machine, ins: *const Instruction) OpError!void {
    m.trap_mask = try ins.a0.value(m);
}

/// OpSett (EdOperations.cs:2119): the trap bit number, 0 stored as 0x40000000, as `(int)` of
/// the uint (so 0x80000000 and up are negative: no trap).
pub fn sett(m: *Machine, ins: *const Instruction) OpError!void {
    var bit = try ins.a0.value(m);
    if (bit == 0) bit = 0x40000000;
    m.trap_bit = @bitCast(bit);
}

/// OpClrt (EdOperations.cs:412).
pub fn clrt(m: *Machine, ins: *const Instruction) OpError!void {
    _ = ins;
    m.trap_bit = -1;
}

/// OpEerr (EdOperations.cs:526): with a trap bit set, raises (RaiseError: whatever the mask)
/// the error _trapBitDict has for that bit, or BIP_0000 when none has it.
pub fn eerr(m: *Machine, ins: *const Instruction) OpError!void {
    _ = ins;
    if (m.trap_bit >= 0) {
        if (errors.trapCode(m.trap_bit)) |code| return m.raise(code);
        return m.raise(errors.bip_0000);
    }
}

/// OpGenerr (EdOperations.cs:1265): raises (RaiseError) the error numbered by the operand when
/// it is a RUN error (EDIABAS_RUN_0000 to EDIABAS_ERROR_LAST), else BIP_0001.
pub fn generr(m: *Machine, ins: *const Instruction) OpError!void {
    const n = try ins.a0.value(m);
    if (n < @intFromEnum(errors.run_0000) or n > @intFromEnum(errors.error_last)) return m.raise(errors.bip_0001);
    return m.raise(@enumFromInt(n));
}

/// OpBreak (EdOperations.cs:338): SetError(BIP_0008), trap bit 0.
pub fn @"break"(m: *Machine, ins: *const Instruction) OpError!void {
    _ = ins;
    return m.setError(errors.bip_0008);
}

const testing = std.testing;
const run = @import("run.zig");
const best_asm = @import("../testing/best_asm.zig");
const reg = best_asm.reg;
const TestRig = operand.TestRig;

test "move to a value register: the source read at the target's length, C and V cleared, Z and S by that length (EdOperations.cs:1289)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("move", .{ .reg_ab = reg.B0 }, .{ .imm16 = 0x1280 }) // B0 = $80: S
        .op("move", .{ .reg_l = reg.L1 }, .{ .imm8 = 0xFF }) // an imm8 masks by its own length
        .op("move", .{ .reg_i = reg.I4 }, .{ .reg_l = reg.L1 }) // I4 = $FF
        .op("move", .{ .reg_ab = reg.B1 }, .{ .imm8 = 0 }) // Z
        .op("move", .{ .reg_l = reg.L2 }, .{ .imm_str = "\x01\x02\x03" }); // 4 bytes read, zero past the end
    const t = try TestRig.of(&a);
    defer t.destroy();
    const m = &t.m;
    m.flags = TestRig.flagsOf(true, true, false, true);
    try t.step(move);
    try testing.expectEqual(0x80, m.ints[0]);
    try testing.expectEqual(TestRig.flagsOf(false, false, true, false), m.flags);
    try t.step(move);
    try testing.expectEqual(0xFF, try machine.Reg.fromOpcode(reg.L1).?.value(m));
    try testing.expectEqual(TestRig.flagsOf(false, false, false, false), m.flags);
    try t.step(move);
    try testing.expectEqual(0xFF, try machine.Reg.fromOpcode(reg.I4).?.value(m));
    try t.step(move);
    try testing.expectEqual(TestRig.flagsOf(false, true, false, false), m.flags);
    try t.step(move);
    try testing.expectEqual(0x030201, try machine.Reg.fromOpcode(reg.L2).?.value(m));
}

test "move bytes into a string register keeps the longer length (EdOperations.cs:1320); every flag cleared" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("move", .{ .reg_s = reg.S1 }, .{ .imm_str = "AB\x00" })
        .op("move", .{ .reg_s = reg.S1 }, .{ .imm_str = "X\x00" }) // "X\0\0": the third byte stays
        .op("move", .{ .reg_s = reg.S2 }, .{ .reg_s = reg.S1 })
        .op("move", .{ .reg_s = reg.S1 }, .{ .reg_s = reg.S1 }); // onto itself
    const t = try TestRig.of(&a);
    defer t.destroy();
    const m = &t.m;
    try t.step(move);
    m.flags = TestRig.flagsOf(true, true, true, true);
    try t.step(move);
    try testing.expectEqualStrings("X\x00\x00", t.content(reg.S1));
    try testing.expectEqual(TestRig.flagsOf(false, false, false, false), m.flags);
    try t.step(move);
    try testing.expectEqualStrings("X\x00\x00", t.content(reg.S2));
    try t.step(move);
    try testing.expectEqualStrings("X\x00\x00", t.content(reg.S1));
}

test "move a value into a string through an index writes one byte; Z and S by one byte (EdOperations.cs:1310)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("move", .{ .idx_imm = .{ .r = reg.S7, .idx = 0 } }, .{ .imm16 = 0x3534 })
        .op("move", .{ .idx_imm = .{ .r = reg.S7, .idx = 1 } }, .{ .imm16 = 0x0080 });
    const t = try TestRig.of(&a);
    defer t.destroy();
    const m = &t.m;
    try t.step(move);
    try testing.expectEqualStrings("\x34", t.content(reg.S7)); // fix_core's CORE_INDEXED: $34
    try testing.expectEqual(TestRig.flagsOf(false, false, false, false), m.flags);
    try t.step(move);
    try testing.expectEqualStrings("\x34\x80", t.content(reg.S7));
    try testing.expectEqual(TestRig.flagsOf(false, false, true, false), m.flags);
}

test "move bytes through an index, or from a float register; a float into a value register fails" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("move", .{ .idx_imm = .{ .r = reg.S1, .idx = 2 } }, .{ .imm_str = "xy" })
        .op("move", .{ .reg_s = reg.F1 }, .{ .reg_s = reg.F0 }) // SetRawData(float) to a float register
        .op("move", .{ .reg_s = reg.S1 }, .{ .reg_s = reg.F0 }); // a float into a string: the register's failure
    const t = try TestRig.of(&a);
    defer t.destroy();
    const m = &t.m;
    try t.s(reg.S1, "AB");
    try t.step(move);
    try testing.expectEqualStrings("ABxy", t.content(reg.S1));
    m.floats[0] = 2.5;
    try t.step(move);
    try testing.expectEqual(2.5, m.floats[1]);
    try testing.expectError(error.Failed, t.step(move));
    try testing.expectEqualStrings("Register.SetRawData: Invalid type", m.failure);
}

test "quirk: move reads an indexed source twice into an indexed target, so a read past ArrayMaxSize sets BIP_0001 twice (EdOperations.cs:1319, :1333)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("move", .{ .idx_imm = .{ .r = reg.S2, .idx = 0 } }, .{ .idx_imm = .{ .r = reg.S1, .idx = 0x3FF } })
        .op("move", .{ .reg_s = reg.S2 }, .{ .idx_imm = .{ .r = reg.S1, .idx = 0x3FF } });
    const t = try TestRig.of(&a);
    defer t.destroy();
    const m = &t.m;
    var out: std.Io.Writer.Allocating = .init(testing.allocator);
    defer out.deinit();
    m.trace = &out.writer;
    m.trap_mask = 1;
    try t.s(reg.S2, "AB");
    try t.step(move);
    try testing.expectEqualStrings("SetError: EDIABAS_BIP_0001\nSetError: EDIABAS_BIP_0001\n", out.written());
    try testing.expectEqualStrings("AB", t.content(reg.S2)); // no bytes written
    // Into a plain string register it is read once (and no bytes copied: the length stays).
    out.clearRetainingCapacity();
    try t.step(move);
    try testing.expectEqualStrings("SetError: EDIABAS_BIP_0001\n", out.written());
    try testing.expectEqualStrings("AB", t.content(reg.S2));
}

test "move to an operand that is not a register fails: OpMove: Invalid type (EdOperations.cs:1291)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("move", .{ .imm8 = 1 }, .{ .imm8 = 2 })
        .op("move", .none, .{ .imm8 = 2 });
    const t = try TestRig.of(&a);
    defer t.destroy();
    try testing.expectError(error.Failed, t.step(move));
    try testing.expectEqualStrings("OpMove: Invalid type", t.m.failure);
    // OpData1 null: GetType() is a NullReferenceException.
    try testing.expectError(error.Failed, t.step(move));
    try testing.expectEqualStrings("Object reference not set to an instance of an object.", t.m.failure);
}

test "clear: a string emptied and zeroed, a float 0, a value 0; Z set, C S V clear (EdOperations.cs:343)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("clear", .{ .reg_s = reg.S1 }, .none)
        .op("clear", .{ .reg_s = reg.F2 }, .none)
        .op("clear", .{ .reg_l = reg.L1 }, .none)
        .op("clear", .{ .idx_imm = .{ .r = reg.S3, .idx = 1 } }, .none) // the indexed register, whole
        .op("clear", .{ .imm8 = 1 }, .none);
    const t = try TestRig.of(&a);
    defer t.destroy();
    const m = &t.m;
    try t.s(reg.S1, "ABC");
    try t.s(reg.S3, "XYZ");
    m.floats[2] = 1.5;
    try t.setReg(reg.L1, 0xFFFFFFFF);
    m.flags = TestRig.flagsOf(true, false, true, true);
    try t.step(clear);
    try testing.expectEqualStrings("", t.content(reg.S1));
    try testing.expect(std.mem.allEqual(u8, m.strings[1].data, 0));
    try testing.expectEqual(TestRig.flagsOf(false, true, false, false), m.flags);
    try t.step(clear);
    try testing.expectEqual(0, m.floats[2]);
    try t.step(clear);
    try testing.expectEqual(0, try machine.Reg.fromOpcode(reg.L1).?.value(m));
    try t.step(clear);
    try testing.expectEqualStrings("", t.content(reg.S3));
    try testing.expectError(error.Failed, t.step(clear));
    try testing.expectEqualStrings("OpClear: Invalid type", m.failure);
}

test "swap reverses a range in place; past ArrayMaxSize it is BIP_0001 and nothing changes (EdOperations.cs:2406)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("swap", .{ .idx_imm_len_imm = .{ .r = reg.S1, .idx = 1, .len = 4 } }, .none)
        .op("swap", .{ .idx_imm_len_imm = .{ .r = reg.S1, .idx = 1020, .len = 4 } }, .none)
        .op("swap", .{ .idx_imm_len_imm = .{ .r = reg.S1, .idx = 1019, .len = 4 } }, .none)
        .op("swap", .{ .idx_imm_len_reg = .{ .r = reg.S1, .idx = 0, .rl = reg.B0 } }, .none)
        .op("swap", .{ .reg_s = reg.S1 }, .none);
    const t = try TestRig.of(&a);
    defer t.destroy();
    const m = &t.m;
    try t.s(reg.S1, "ABCDEF");
    m.flags = TestRig.flagsOf(true, true, true, true);
    try t.step(swap);
    try testing.expectEqualStrings("AEDCBF", t.content(reg.S1)); // fix_core's SWAPPED
    try testing.expectEqual(TestRig.flagsOf(true, true, true, true), m.flags); // no flag
    m.trap_mask = 1;
    try t.step(swap); // 1024 > 1023
    try testing.expectEqual(0, m.trap_bit);
    try testing.expectEqualStrings("AEDCBF", t.content(reg.S1));
    // 1023 fits: the buffer past the string's length is reversed too; the length stays.
    m.strings[1].data[1019] = 'z';
    try t.step(swap);
    try testing.expectEqual('z', m.strings[1].data[1022]);
    try testing.expectEqual(6, m.strings[1].length);
    // The length from a register: (EdValueType)OpData3 is an invalid cast.
    try testing.expectError(error.Failed, t.step(swap));
    try testing.expectEqualStrings("Specified cast is not valid.", m.failure);
    // A plain string register has no OpData2: unboxing null.
    try testing.expectError(error.Failed, t.step(swap));
    try testing.expectEqualStrings("Object reference not set to an instance of an object.", m.failure);
    // A start and length past int.MaxValue whose sum wraps inside ArrayMaxSize: Array.Reverse's
    // ArgumentOutOfRangeException, nothing reversed. The file's 16-bit immediates cannot say
    // such values, so the decoded instruction is given them here.
    m.pc = 0;
    var big = try t.next();
    big.a0.data2 = .{ .value = 0x80000000 };
    big.a0.data3 = .{ .value = 0x80000000 };
    const before = try arena.allocator().dupe(u8, m.strings[1].data);
    try testing.expectError(error.Failed, swap(m, &big));
    try testing.expectEqualStrings("Non-negative number required.", m.failure);
    try testing.expectEqualSlices(u8, before, m.strings[1].data);
}

test "nop does nothing; eoj ends the job, reading a status string when it has one (EdOperations.cs:1749, :958)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("nop", .none, .none)
        .op("eoj", .none, .none)
        .op("eoj", .{ .imm_str = "OKAY\x00" }, .none)
        .op("eoj", .{ .imm8 = 1 }, .none);
    const t = try TestRig.of(&a);
    defer t.destroy();
    const m = &t.m;
    m.flags = TestRig.flagsOf(true, false, true, false);
    try t.step(nop);
    try testing.expectEqual(TestRig.flagsOf(true, false, true, false), m.flags);
    try testing.expect(!m.job_end);
    try t.step(eoj);
    try testing.expect(m.job_end);
    m.job_end = false;
    try t.step(eoj);
    try testing.expect(m.job_end);
    m.job_end = false;
    // GetStringData of a value.
    try testing.expectError(error.Failed, t.step(eoj));
    try testing.expectEqualStrings("Operand.GetArrayData: Invalid data type", m.failure);
    try testing.expect(!m.job_end);
}

test "each conditional jump against all 16 flag states (EdOperations.cs:1400 to :1610)" {
    const Case = struct { name: []const u8, h: run.Handler, taken: *const fn (machine.Flags) bool };
    const cases = [_]Case{
        .{ .name = "jump", .h = jump, .taken = struct {
            fn f(_: machine.Flags) bool {
                return true;
            }
        }.f },
        .{ .name = "jc", .h = jc, .taken = struct {
            fn f(x: machine.Flags) bool {
                return x.carry;
            }
        }.f },
        .{ .name = "jae", .h = jae, .taken = struct {
            fn f(x: machine.Flags) bool {
                return !x.carry;
            }
        }.f },
        .{ .name = "jz", .h = jz, .taken = struct {
            fn f(x: machine.Flags) bool {
                return x.zero;
            }
        }.f },
        .{ .name = "jnz", .h = jnz, .taken = struct {
            fn f(x: machine.Flags) bool {
                return !x.zero;
            }
        }.f },
        .{ .name = "jv", .h = jv, .taken = struct {
            fn f(x: machine.Flags) bool {
                return x.overflow;
            }
        }.f },
        .{ .name = "jnv", .h = jnv, .taken = struct {
            fn f(x: machine.Flags) bool {
                return !x.overflow;
            }
        }.f },
        .{ .name = "jmi", .h = jmi, .taken = struct {
            fn f(x: machine.Flags) bool {
                return x.sign;
            }
        }.f },
        .{ .name = "jpl", .h = jpl, .taken = struct {
            fn f(x: machine.Flags) bool {
                return !x.sign;
            }
        }.f },
        .{ .name = "jg", .h = jg, .taken = struct {
            fn f(x: machine.Flags) bool {
                return x.sign == x.overflow and !x.zero;
            }
        }.f },
        .{ .name = "jge", .h = jge, .taken = struct {
            fn f(x: machine.Flags) bool {
                return x.zero or x.sign == x.overflow;
            }
        }.f },
        .{ .name = "jl", .h = jl, .taken = struct {
            fn f(x: machine.Flags) bool {
                return !x.zero and x.sign != x.overflow;
            }
        }.f },
        .{ .name = "jle", .h = jle, .taken = struct {
            fn f(x: machine.Flags) bool {
                return x.sign != x.overflow or x.zero;
            }
        }.f },
        .{ .name = "ja", .h = ja, .taken = struct {
            fn f(x: machine.Flags) bool {
                return !x.carry and !x.zero;
            }
        }.f },
        .{ .name = "jbe", .h = jbe, .taken = struct {
            fn f(x: machine.Flags) bool {
                return x.carry or x.zero;
            }
        }.f },
    };
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    for (cases) |c| {
        var a: best_asm.Asm = .init(arena.allocator());
        _ = a.op(c.name, .{ .imm32 = 0x100 }, .none); // near: 6 + 0x100
        const t = try TestRig.of(&a);
        defer t.destroy();
        for (0..16) |v| {
            t.m.pc = 0;
            t.m.flags.fromValue(@intCast(v));
            const before = t.m.flags;
            const i = try operand.decode(&t.m, run.isNear);
            t.m.pc = i.next;
            try c.h(&t.m, &i);
            const expected: u32 = if (c.taken(before)) 0x106 else 6;
            testing.expectEqual(expected, t.m.pc) catch |e| {
                std.debug.print("{s} with flags {d}\n", .{ c.name, v });
                return e;
            };
            try testing.expectEqual(before, t.m.flags);
        }
    }
    // A target from a register: its value, not a near address.
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("jump", .{ .reg_l = reg.L0 }, .none).op("jump", .{ .imm_str = "x" }, .none);
    const t = try TestRig.of(&a);
    defer t.destroy();
    try t.setReg(reg.L0, 0x1234);
    try t.step(jump);
    try testing.expectEqual(0x1234, t.m.pc);
    t.m.pc = 3;
    try testing.expectError(error.Failed, t.step(jump));
}

test "jt and jnt: a bit number, #32 for bit 0, 0 for sett #0's 0x40000000; with no bit jt any trap, jnt only 0x40000000 and up (EdOperations.cs:1555, :1481)" {
    const Case = struct { trap: i32, bit: ?u8, jt: bool };
    // jt's taken column; jnt is taken exactly when jt is not, except with no bit.
    const cases = [_]Case{
        .{ .trap = -1, .bit = 5, .jt = false },
        .{ .trap = 5, .bit = 5, .jt = true },
        .{ .trap = 5, .bit = 6, .jt = false },
        .{ .trap = 0, .bit = 32, .jt = true },
        .{ .trap = 32, .bit = 32, .jt = true },
        .{ .trap = 0, .bit = 0, .jt = false },
        .{ .trap = 0x40000000, .bit = 0, .jt = true },
        .{ .trap = 0x7FFFFFFF, .bit = 0, .jt = true },
        .{ .trap = -1, .bit = 0, .jt = false },
        .{ .trap = -1, .bit = null, .jt = false },
        .{ .trap = 0, .bit = null, .jt = true },
        .{ .trap = 6, .bit = null, .jt = true },
        .{ .trap = 0x40000000, .bit = null, .jt = true },
    };
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    for (cases) |c| {
        for ([_]bool{ true, false }) |is_jt| {
            var a: best_asm.Asm = .init(arena.allocator());
            const bit: best_asm.Arg = if (c.bit) |b| .{ .imm8 = b } else .none;
            const code = a.op(if (is_jt) "jt" else "jnt", .{ .imm32 = 0x100 }, bit).bytes();
            const t = try TestRig.create(code, 1024);
            defer t.destroy();
            t.m.trap_bit = c.trap;
            if (is_jt) try t.step(jt) else try t.step(jnt);
            const next: u32 = @intCast(code.len);
            const jnt_taken = if (c.bit == null) c.trap < 0x40000000 else !c.jt;
            const taken = if (is_jt) c.jt else jnt_taken;
            testing.expectEqual(if (taken) next + 0x100 else next, t.m.pc) catch |e| {
                std.debug.print("{s} trap {d} bit {?d}\n", .{ if (is_jt) "jt" else "jnt", c.trap, c.bit });
                return e;
            };
        }
    }
    // The quirk fix_core pins: after a bit-0 error, jnt with no bit jumps as if there were none.
    var a: best_asm.Asm = .init(arena.allocator());
    const t = try TestRig.create(a.op("jnt", .{ .imm32 = 0x10 }, .none).bytes(), 1024);
    defer t.destroy();
    t.m.trap_bit = 0;
    try t.step(jnt);
    try testing.expectEqual(6 + 0x10, t.m.pc);
}

test "clrc, setc, clrv: the one flag (EdOperations.cs:406, :2100, :418)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("setc", .none, .none).op("clrc", .none, .none).op("clrv", .none, .none);
    const t = try TestRig.of(&a);
    defer t.destroy();
    const m = &t.m;
    m.flags = TestRig.flagsOf(false, true, true, true);
    try t.step(setc);
    try testing.expectEqual(TestRig.flagsOf(true, true, true, true), m.flags);
    try t.step(clrc);
    try testing.expectEqual(TestRig.flagsOf(false, true, true, true), m.flags);
    try t.step(clrv);
    try testing.expectEqual(TestRig.flagsOf(false, true, true, false), m.flags);
}

test "push writes the value low byte first; pop reads it back high byte first, V cleared, Z and S (EdOperations.cs:1897, :1919)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("push", .{ .imm16 = 0x8012 }, .none)
        .op("push", .{ .reg_l = reg.L0 }, .none)
        .op("pop", .{ .reg_l = reg.L1 }, .none)
        .op("pop", .{ .reg_i = reg.I4 }, .none)
        .op("pop", .{ .reg_ab = reg.B0 }, .none) // empty: BIP_0005, 0
        .op("pop", .{ .reg_s = reg.S0 }, .none)
        .op("pop", .{ .imm8 = 0 }, .none)
        .op("push", .{ .imm_str = "AB" }, .none);
    const t = try TestRig.of(&a);
    defer t.destroy();
    const m = &t.m;
    try t.setReg(reg.L0, 0x01020304);
    try t.step(push);
    try testing.expectEqualSlices(u8, &.{ 0x12, 0x80 }, m.stack.items);
    try t.step(push);
    try testing.expectEqualSlices(u8, &.{ 0x12, 0x80, 0x04, 0x03, 0x02, 0x01 }, m.stack.items);
    m.flags = TestRig.flagsOf(true, true, true, true);
    try t.step(pop);
    try testing.expectEqual(0x01020304, try machine.Reg.fromOpcode(reg.L1).?.value(m));
    try testing.expectEqual(TestRig.flagsOf(true, false, false, false), m.flags); // C kept
    try t.step(pop);
    try testing.expectEqual(0x8012, try machine.Reg.fromOpcode(reg.I4).?.value(m));
    try testing.expectEqual(TestRig.flagsOf(true, false, true, false), m.flags);
    m.trap_mask = 1 << 5; // BIP_0005 has no trap bit of its own: bit 0
    m.ints[0] = 0x55;
    try testing.expectError(error.Raised, t.step(pop));
    try testing.expectEqual(errors.bip_0005, m.raised);
    m.pc -= 3;
    m.trap_mask = 1;
    try t.step(pop);
    try testing.expectEqual(0, m.ints[0]);
    try testing.expectEqual(0, m.trap_bit);
    try testing.expectEqual(TestRig.flagsOf(true, true, false, false), m.flags);
    try testing.expectError(error.Failed, t.step(pop));
    try testing.expectEqualStrings("OpPop: Invalid data type", m.failure);
    try testing.expectError(error.Failed, t.step(pop));
    try testing.expectEqualStrings("OpPop: Invalid type", m.failure);
    // GetValueData() of bytes: length 0.
    try testing.expectError(error.Failed, t.step(push));
    try testing.expectEqualStrings("Operand.GetValueData: Invalid data length", m.failure);
}

test "pushf pushes the flags as four bytes; popf pops four, or BIP_0005 and all clear (EdOperations.cs:1909, :1950)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("pushf", .none, .none).op("popf", .none, .none).op("popf", .none, .none);
    const t = try TestRig.of(&a);
    defer t.destroy();
    const m = &t.m;
    m.flags = TestRig.flagsOf(true, false, true, false);
    try t.step(pushf);
    try testing.expectEqualSlices(u8, &.{ 5, 0, 0, 0 }, m.stack.items);
    m.flags = .{};
    try t.step(popf);
    try testing.expectEqual(TestRig.flagsOf(true, false, true, false), m.flags);
    try testing.expectEqual(0, m.stack.items.len);
    m.trap_mask = 1;
    try m.push(9); // fewer than four bytes: nothing popped
    try t.step(popf);
    try testing.expectEqual(machine.Flags{}, m.flags);
    try testing.expectEqual(0, m.trap_bit);
    try testing.expectEqual(1, m.stack.items.len);
}

test "atsp reads the stack top-first at pos - len without popping; pos below len is an index out of range, not upstream's dead check (EdOperations.cs:299)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("atsp", .{ .reg_l = reg.L0 }, .{ .imm32 = 4 }) // cmd_test2's INITIALISIERUNG: L0 = 1
        .op("atsp", .{ .reg_i = reg.I4 }, .{ .imm32 = 3 }) // bytes [1] and [2] from the top
        .op("atsp", .{ .reg_ab = reg.B0 }, .{ .imm32 = 0 }) // 0 - 1 as a uint: index 0xFFFFFFFF
        .op("atsp", .{ .reg_s = reg.S0 }, .{ .imm32 = 0 })
        .op("atsp", .{ .reg_l = reg.L1 }, .{ .imm32 = 4 });
    const t = try TestRig.of(&a);
    defer t.destroy();
    const m = &t.m;
    for ([_]u8{ 1, 0x80, 0x22, 0x33 }) |b| try m.push(b); // top is 0x33
    try t.step(atsp);
    try testing.expectEqual(0x33228001, try machine.Reg.fromOpcode(reg.L0).?.value(m));
    try testing.expectEqual(4, m.stack.items.len);
    try testing.expectEqual(TestRig.flagsOf(false, false, false, false), m.flags);
    try t.step(atsp);
    try testing.expectEqual(0x2280, try machine.Reg.fromOpcode(reg.I4).?.value(m));
    try testing.expectError(error.Failed, t.step(atsp));
    try testing.expectEqualStrings("Index was outside the bounds of the array.", m.failure);
    try testing.expectError(error.Failed, t.step(atsp));
    try testing.expectEqualStrings("OpAtsp: Invalid data type", m.failure);
    // Fewer bytes than the length: BIP_0005, and 0 stored.
    m.stack.clearRetainingCapacity();
    try m.push(7);
    m.trap_mask = 1;
    try t.setReg(reg.L1, 0xFFFF);
    try t.step(atsp);
    try testing.expectEqual(0, try machine.Reg.fromOpcode(reg.L1).?.value(m));
    try testing.expectEqual(0, m.trap_bit);
    try testing.expectEqual(TestRig.flagsOf(false, true, false, false), m.flags);
}

test "settmr, gettmr (the low bytes, Z and S from them), sett (0 is 0x40000000), clrt (EdOperations.cs:2130, :1279, :2119, :412)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("settmr", .{ .imm32 = 0x12345678 }, .none)
        .op("gettmr", .{ .reg_l = reg.L5 }, .none)
        .op("gettmr", .{ .reg_ab = reg.B0 }, .none) // $78
        .op("settmr", .{ .imm32 = 0x80000000 }, .none)
        .op("gettmr", .{ .reg_l = reg.L5 }, .none) // S
        .op("gettmr", .{ .reg_i = reg.I4 }, .none) // Z
        .op("sett", .{ .imm8 = 5 }, .none)
        .op("sett", .{ .imm8 = 0 }, .none)
        .op("sett", .{ .imm32 = 0xFFFFFFFF }, .none) // (int)uint: -1
        .op("clrt", .none, .none)
        .op("gettmr", .{ .imm8 = 0 }, .none);
    const t = try TestRig.of(&a);
    defer t.destroy();
    const m = &t.m;
    try t.step(settmr);
    try testing.expectEqual(0x12345678, m.trap_mask);
    try t.step(gettmr);
    try testing.expectEqual(0x12345678, try machine.Reg.fromOpcode(reg.L5).?.value(m));
    try t.step(gettmr);
    try testing.expectEqual(0x78, m.ints[0]);
    try testing.expectEqual(TestRig.flagsOf(false, false, false, false), m.flags);
    try t.step(settmr);
    try t.step(gettmr);
    try testing.expectEqual(TestRig.flagsOf(false, false, true, false), m.flags);
    try t.step(gettmr);
    try testing.expectEqual(TestRig.flagsOf(false, true, false, false), m.flags);
    try t.step(sett);
    try testing.expectEqual(5, m.trap_bit);
    try t.step(sett);
    try testing.expectEqual(0x40000000, m.trap_bit);
    try t.step(sett);
    try testing.expectEqual(-1, m.trap_bit);
    m.trap_bit = 3;
    try t.step(clrt);
    try testing.expectEqual(-1, m.trap_bit);
    try testing.expectError(error.Failed, t.step(gettmr));
    try testing.expectEqualStrings("OpGettmr: Invalid type", m.failure);
}

test "eerr raises the error of the trap bit, BIP_0000 for a bit with none, nothing without one (EdOperations.cs:526)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    const t = try TestRig.of(a.op("eerr", .none, .none));
    defer t.destroy();
    const m = &t.m;
    try t.step(eerr);
    for ([_]struct { i32, errors.Code }{ .{ 2, errors.bip_0002 }, .{ 8, errors.bip_0011 }, .{ 26, errors.ifh_0016 }, .{ 0, errors.bip_0000 }, .{ 31, errors.bip_0000 }, .{ 0x40000000, errors.bip_0000 } }) |c| {
        m.pc = 0;
        m.trap_bit = c[0];
        m.trap_mask = 0xFFFFFFFF; // RaiseError: the mask does not matter
        try testing.expectError(error.Raised, t.step(eerr));
        try testing.expectEqual(c[1], m.raised);
        try testing.expectEqual(c[1], m.error_last);
    }
}

test "generr raises a RUN error as itself and anything else as BIP_0001 (EdOperations.cs:1265)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    const t = try TestRig.of(a.op("generr", .{ .reg_l = reg.L0 }, .none));
    defer t.destroy();
    const m = &t.m;
    var out: std.Io.Writer.Allocating = .init(testing.allocator);
    defer out.deinit();
    m.trace = &out.writer;
    for ([_]struct { u32, errors.Code }{ .{ 250, errors.run_0000 }, .{ 399, errors.error_last }, .{ 249, errors.bip_0001 }, .{ 400, errors.bip_0001 }, .{ 0xFFFFFFFF, errors.bip_0001 }, .{ 0, errors.bip_0001 } }) |c| {
        m.pc = 0;
        try t.setReg(reg.L0, c[0]);
        try testing.expectError(error.Raised, t.step(generr));
        try testing.expectEqual(c[1], m.raised);
    }
    // RaiseError, not SetError: no line, no trap bit.
    try testing.expectEqualStrings("", out.written());
    try testing.expectEqual(-1, m.trap_bit);
}

test "break: SetError(BIP_0008), bit 0, raised unless masked (EdOperations.cs:338)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    const t = try TestRig.of(a.op("break", .none, .none));
    defer t.destroy();
    const m = &t.m;
    m.trap_mask = 1;
    try t.step(@"break");
    try testing.expectEqual(0, m.trap_bit);
    m.pc = 0;
    m.trap_mask = 0xFFFFFFFE;
    try testing.expectError(error.Raised, t.step(@"break"));
    try testing.expectEqual(errors.bip_0008, m.raised);
}
