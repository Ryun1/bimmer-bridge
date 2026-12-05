//! The arithmetic, logic and shift opcodes: comp, subb, adds, mult, divs, addc, subc, test, and,
//! or, xor, not, asr, lsl, lsr and asl. Each handler is a 1:1 port of its EdOperations.cs
//! function, quirks included, named in its doc comment.

const std = @import("std");
const machine = @import("machine.zig");
const operand = @import("operand.zig");
const errors = @import("errors.zig");
const ops_core = @import("ops_core.zig");
const Machine = machine.Machine;
const OpError = machine.OpError;
const Instruction = operand.Instruction;
const Operand = operand.Operand;

const register = ops_core.register;
const updateFlags = ops_core.updateFlags;

/// .NET's message when a null OpData1 (mode None) is asked its type.
const null_reference = "Object reference not set to an instance of an object.";

/// `argN.OpData1.GetType() == typeof(Register)`: a register or indexed mode. Mode None's OpData1
/// is null, and asking its type is a NullReferenceException.
fn isRegister(m: *Machine, a: *const Operand) OpError!bool {
    return switch (a.data1) {
        .reg => true,
        .none => m.fail(null_reference),
        .value, .bytes => false,
    };
}

/// Flags.SetOverflow (EdiabasNet.cs:2204), with its message for a length other than 1, 2 or 4.
fn setOverflow(m: *Machine, v1: u32, v2: u32, result: u32, len: u32) OpError!void {
    m.flags.setOverflow(v1, v2, result, len) catch return m.fail("Flags.SetOverflow: Invalid length");
}

/// Flags.SetCarry (EdiabasNet.cs:2239), with its message for a length other than 1, 2 or 4.
fn setCarry(m: *Machine, value: u64, len: u32) OpError!void {
    m.flags.setCarry(value, len) catch return m.fail("Flags.SetCarry: Invalid length");
}

/// C#'s `(EdValueType)(1 << (int)n)`: an int shift, whose count .NET masks to its low 5 bits.
fn bitAt(n: i64) u32 {
    const count: u5 = @truncate(@as(u64, @bitCast(n)));
    return @as(u32, 1) << count;
}

/// C#'s uint `<<` and `>>` by an int count: the count masked to its low 5 bits.
fn shlMasked(v: u32, n: i64) u32 {
    const count: u5 = @truncate(@as(u64, @bitCast(n)));
    return v << count;
}

fn shrMasked(v: u32, n: i64) u32 {
    const count: u5 = @truncate(@as(u64, @bitCast(n)));
    return v >> count;
}

/// The body of OpAdds and OpAddc: GetArgsValueLength, both operands read at that length (a
/// value keeps its own width: GetValueData masks by the operand's own length), the sum as
/// UInt64, its low 32 bits written, Z and S of it, V by SetOverflow, C the bit just past the
/// length. `carry_in` is addc's: the second operand plus one as a uint (unchecked: all ones
/// wraps to 0 before the sum).
fn addOp(m: *Machine, ins: *const Instruction, comptime message: []const u8, comptime carry_in: bool) OpError!void {
    const a0 = &ins.a0;
    const a1 = &ins.a1;
    _ = try register(m, a0, message);
    const len = try operand.argsValueLength(a0, a1, m);
    const val0 = try a0.valueLen(m, len);
    var val1 = try a1.valueLen(m, len);
    if (carry_in and m.flags.carry) val1 +%= 1;
    const sum: u64 = @as(u64, val0) + val1;
    const low: u32 = @truncate(sum);
    try a0.setValue(m, low);
    try updateFlags(m, low, len);
    try setOverflow(m, val0, val1, low, len);
    return setCarry(m, sum, len);
}

/// The body of OpSubb, OpSubc and OpComp: the difference as UInt64 (it wraps: a borrow sets every
/// bit above), its low 32 bits written unless `write` is false (comp), Z and S of it, V by
/// SetOverflow with the second operand negated as a uint, C the bit just past the length.
/// `carry_in` is subc's, as addOp's. Quirk: the negated sign bit is itself, so sign - sign sets
/// V and 1 - sign does not.
fn subOp(m: *Machine, ins: *const Instruction, comptime message: ?[]const u8, comptime carry_in: bool) OpError!void {
    const a0 = &ins.a0;
    const a1 = &ins.a1;
    if (message) |msg| _ = try register(m, a0, msg);
    const len = try operand.argsValueLength(a0, a1, m);
    const val0 = try a0.valueLen(m, len);
    var val1 = try a1.valueLen(m, len);
    if (carry_in and m.flags.carry) val1 +%= 1;
    const diff: u64 = @as(u64, val0) -% val1;
    const low: u32 = @truncate(diff);
    if (message != null) try a0.setValue(m, low);
    try updateFlags(m, low, len);
    // (EdValueType)(-val1): C# negates a uint as a long; the cast keeps its low 32 bits.
    try setOverflow(m, val0, 0 -% val1, low, len);
    return setCarry(m, diff, len);
}

/// OpComp (EdOperations.cs:423): subb's flags, nothing written. No register check: an immediate
/// first operand is compared too.
pub fn comp(m: *Machine, ins: *const Instruction) OpError!void {
    return subOp(m, ins, null, false);
}

/// OpSubb (EdOperations.cs:2365): see subOp.
pub fn subb(m: *Machine, ins: *const Instruction) OpError!void {
    return subOp(m, ins, "OpSubb: Invalid type", false);
}

/// OpSubc (EdOperations.cs:2383): subb with the carry in. Quirk: the carry is added to the second
/// operand as a uint, so on L all ones and a carry subtract 0 (C clear), while on B and I they
/// subtract $100 or $10000 (C set).
pub fn subc(m: *Machine, ins: *const Instruction) OpError!void {
    return subOp(m, ins, "OpSubc: Invalid type", true);
}

/// OpAdds (EdOperations.cs:160): see addOp.
pub fn adds(m: *Machine, ins: *const Instruction) OpError!void {
    return addOp(m, ins, "OpAdds: Invalid type", false);
}

/// OpAddc (EdOperations.cs:138): adds with the carry in. Quirk: the carry is added to the second
/// operand as a uint, so on L all ones and a carry add 0 (the carry out is lost), while on B and
/// I they add $100 or $10000 (C set).
pub fn addc(m: *Machine, ins: *const Instruction) OpError!void {
    return addOp(m, ins, "OpAddc: Invalid type", true);
}

/// OpMult (EdOperations.cs:1701): both operands as signed in the length (SByte, Int16, Int32),
/// multiplied as int (unchecked: Int32 wraps, MinValue * -1 is MinValue), the product written,
/// V cleared, Z and S of it, C left alone. A register second operand takes
/// `(UInt64)(uint)product >> (len * 8)`: for B and I the product's high bits (sign-extended),
/// for L always 0 (upstream's comment: "If values are negative the result is unpredictiable").
/// Any other length is "OpMult mult failure" (the inner exception rethrown).
pub fn mult(m: *Machine, ins: *const Instruction) OpError!void {
    const a0 = &ins.a0;
    const a1 = &ins.a1;
    _ = try register(m, a0, "OpMult: Invalid type");
    const len = try operand.argsValueLength(a0, a1, m);
    const value1 = try a0.valueLen(m, len);
    const value2 = try a1.valueLen(m, len);
    // Products of two i8 or two i16 fit an i32.
    const product: i32 = switch (len) {
        1 => @as(i32, @as(i8, @bitCast(@as(u8, @truncate(value1))))) * @as(i8, @bitCast(@as(u8, @truncate(value2)))),
        2 => @as(i32, @as(i16, @bitCast(@as(u16, @truncate(value1))))) * @as(i16, @bitCast(@as(u16, @truncate(value2)))),
        4 => @as(i32, @bitCast(value1)) *% @as(i32, @bitCast(value2)),
        else => return m.fail("OpMult mult failure"),
    };
    const result: u32 = @bitCast(product);
    try a0.setValue(m, result);
    m.flags.overflow = false;
    try updateFlags(m, result, len);
    if (try isRegister(m, a1)) {
        // len is 1, 2 or 4 here: a shift of 8, 16 or 32 on a UInt64.
        const high: u32 = @truncate(@as(u64, result) >> @as(u6, @truncate(len << 3)));
        try a1.setValueLen(m, high, len);
    }
}

/// OpDivs (EdOperations.cs:459): both operands as Int32 (upstream's "DIVS failure in ediabas!":
/// B and I are not sign-extended, so $FE.B / 2 is 127; a second operand wider than the first
/// keeps its width, so a byte by an L register's -1 is negative), quotient and remainder as C#'s
/// `/` and `%` (toward zero; the remainder has the dividend's sign). Division by zero, Int32.MinValue
/// by -1 (.NET's OverflowException) and a length other than 1, 2 or 4 throw inside upstream's try,
/// and its catch raises BIP_0007 (RaiseError since IsMinVersion760, EdiabasVersion 0x773: the
/// trap mask does not stop it) before anything is written. Else V cleared, Z and S of the
/// quotient, C left alone, the quotient written, and the remainder into a register second
/// operand. (Upstream's re-read of the first operand after an error is dead: RaiseError throws.)
pub fn divs(m: *Machine, ins: *const Instruction) OpError!void {
    const a0 = &ins.a0;
    const a1 = &ins.a1;
    _ = try register(m, a0, "OpDivs: Invalid type");
    const len = try operand.argsValueLength(a0, a1, m);
    const value1: i32 = @bitCast(try a0.valueLen(m, len));
    const value2: i32 = @bitCast(try a1.valueLen(m, len));
    if (len != 1 and len != 2 and len != 4) return m.raise(errors.bip_0007);
    if (value2 == 0 or (value1 == std.math.minInt(i32) and value2 == -1)) return m.raise(errors.bip_0007);
    const result: u32 = @bitCast(@divTrunc(value1, value2));
    const remainder: u32 = @bitCast(@rem(value1, value2));
    m.flags.overflow = false;
    try updateFlags(m, result, len);
    try a0.setValue(m, result);
    if (try isRegister(m, a1)) try a1.setValueLen(m, remainder, len);
}

/// The body of OpAnd, OpOr, OpXor and OpTest: both operands at GetArgsValueLength, combined, the
/// result written unless `message` is null (test), V cleared, Z and S of it, C left alone.
fn logicOp(m: *Machine, ins: *const Instruction, comptime message: ?[]const u8, comptime f: fn (u32, u32) u32) OpError!void {
    const a0 = &ins.a0;
    const a1 = &ins.a1;
    if (message) |msg| _ = try register(m, a0, msg);
    const len = try operand.argsValueLength(a0, a1, m);
    const value = f(try a0.valueLen(m, len), try a1.valueLen(m, len));
    if (message != null) try a0.setValue(m, value);
    m.flags.overflow = false;
    return updateFlags(m, value, len);
}

fn bitAnd(a: u32, b: u32) u32 {
    return a & b;
}

fn bitOr(a: u32, b: u32) u32 {
    return a | b;
}

fn bitXor(a: u32, b: u32) u32 {
    return a ^ b;
}

/// OpTest (EdOperations.cs:2648): and's flags, nothing written. No register check.
pub fn @"test"(m: *Machine, ins: *const Instruction) OpError!void {
    return logicOp(m, ins, null, bitAnd);
}

/// OpAnd (EdOperations.cs:178).
pub fn @"and"(m: *Machine, ins: *const Instruction) OpError!void {
    return logicOp(m, ins, "OpAnd: Invalid type", bitAnd);
}

/// OpOr (EdOperations.cs:2015).
pub fn @"or"(m: *Machine, ins: *const Instruction) OpError!void {
    return logicOp(m, ins, "OpOr: Invalid type", bitOr);
}

/// OpXor (EdOperations.cs:2954).
pub fn xor(m: *Machine, ins: *const Instruction) OpError!void {
    return logicOp(m, ins, "OpXor: Invalid type", bitXor);
}

/// OpNot (EdOperations.cs:1753): the complement of GetValueData() (the operand's own length; for
/// bytes, length 0, upstream's failure), written; V cleared; Z and S of the operand read back,
/// at its GetDataLen(); C left alone.
pub fn not(m: *Machine, ins: *const Instruction) OpError!void {
    const a0 = &ins.a0;
    _ = try register(m, a0, "OpNot: Invalid type");
    try a0.setValue(m, ~try a0.value(m));
    m.flags.overflow = false;
    return updateFlags(m, try a0.value(m), try a0.dataLen(m, false));
}

const ShiftKind = enum { left, right, arithmetic_right };

/// The body of OpLsl, OpAsl (the same code), OpLsr and OpAsr. The count is the second operand
/// read at GetArgsValueLength, as an Int32. Upstream guards the width before it shifts, so C#'s
/// 5-bit shift-count mask is never seen for a length of 1, 2 or 4:
/// - a negative count leaves the value and C alone;
/// - 0 clears C;
/// - a count past the width (len * 8) clears C (asr: C is the sign bit); up to the width, C is
///   the last bit shifted out (lsl and asl: bit width - count; lsr and asr: bit count - 1);
/// - a count at or past the width gives 0 (asr: all ones when the sign bit is set);
/// - else the shift: logical, or for asr of the value as SByte, Int16 or Int32 (another length
///   is upstream's "OpAsr: Invalid length").
/// Then the value written, V cleared, Z and S of it. A string first operand has its length as
/// len, so a width that is not 8, 16 or 32: there the C# masks are kept (bitAt, shlMasked) and
/// the write or UpdateFlags fails as upstream's does.
fn shiftOp(m: *Machine, ins: *const Instruction, comptime message: []const u8, comptime kind: ShiftKind) OpError!void {
    const a0 = &ins.a0;
    const a1 = &ins.a1;
    _ = try register(m, a0, message);
    const len = try operand.argsValueLength(a0, a1, m);
    var value = try a0.valueLen(m, len);
    const shift: i64 = @as(i32, @bitCast(try a1.valueLen(m, len)));
    // `len * 8` as a uint, compared with the int count as long.
    const width: i64 = len *% 8;
    if (shift < 0) {
        // "don't touch carry here!"
    } else if (shift == 0) {
        m.flags.carry = false;
    } else {
        const sign_mask = bitAt(@as(u32, len *% 8) -% 1);
        if (shift > width) {
            m.flags.carry = if (kind == .arithmetic_right) (value & sign_mask) != 0 else false;
        } else {
            const carry_shift: i64 = if (kind == .left) width - shift else shift - 1;
            m.flags.carry = (value & bitAt(carry_shift)) != 0;
        }
        if (shift >= width) {
            value = if (kind == .arithmetic_right and (value & sign_mask) != 0) 0xFFFFFFFF else 0;
        } else {
            value = switch (kind) {
                .left => shlMasked(value, shift),
                .right => shrMasked(value, shift),
                // 0 < shift < width here: below 8, 16 or 32.
                .arithmetic_right => switch (len) {
                    1 => @bitCast(@as(i32, @as(i8, @bitCast(@as(u8, @truncate(value))))) >> @as(u5, @truncate(@as(u64, @bitCast(shift))))),
                    2 => @bitCast(@as(i32, @as(i16, @bitCast(@as(u16, @truncate(value))))) >> @as(u5, @truncate(@as(u64, @bitCast(shift))))),
                    4 => @bitCast(@as(i32, @bitCast(value)) >> @as(u5, @truncate(@as(u64, @bitCast(shift))))),
                    else => return m.fail("OpAsr: Invalid length"),
                },
            };
        }
    }
    try a0.setValue(m, value);
    m.flags.overflow = false;
    return updateFlags(m, value, len);
}

/// OpAsr (EdOperations.cs:236): see shiftOp.
pub fn asr(m: *Machine, ins: *const Instruction) OpError!void {
    return shiftOp(m, ins, "OpAsr: Invalid type", .arithmetic_right);
}

/// OpLsl (EdOperations.cs:1611): see shiftOp.
pub fn lsl(m: *Machine, ins: *const Instruction) OpError!void {
    return shiftOp(m, ins, "OpLsl: Invalid type", .left);
}

/// OpLsr (EdOperations.cs:1656): see shiftOp.
pub fn lsr(m: *Machine, ins: *const Instruction) OpError!void {
    return shiftOp(m, ins, "OpLsr: Invalid type", .right);
}

/// OpAsl (EdOperations.cs:191): the same code as OpLsl, with its own message.
pub fn asl(m: *Machine, ins: *const Instruction) OpError!void {
    return shiftOp(m, ins, "OpAsl: Invalid type", .left);
}

const testing = std.testing;
const run = @import("run.zig");
const best_asm = @import("../testing/best_asm.zig");
const reg = best_asm.reg;
const TestRig = operand.TestRig;

/// Runs the instruction at m.pc as the run loop does: decode, pc past it, the handler.
fn step(t: *TestRig, h: run.Handler) !void {
    const i = try operand.decode(&t.m, run.isNear);
    t.m.pc = i.next;
    try h(&t.m, &i);
}

fn rigOf(a: *best_asm.Asm) !*TestRig {
    return TestRig.create(a.bytes(), 1024);
}

fn regValue(t: *TestRig, r: u8) !u32 {
    return machine.Reg.fromOpcode(r).?.value(&t.m);
}

/// Flags as Flags.ToValue gives them (and fix_core's `*_FLAGS` results): C 1, Z 2, S 4, V 8.
const C = 1;
const Z = 2;
const S = 4;
const V = 8;

/// One operand width: the two registers an instruction names (not overlapping in the shared
/// byte file), its value mask and its sign bit.
const Width = struct { name: []const u8, a0: best_asm.Arg, a1: best_asm.Arg, r0: u8, r1: u8, mask: u32, sign: u32 };
const widths = [_]Width{
    .{ .name = "B", .a0 = .{ .reg_ab = reg.B0 }, .a1 = .{ .reg_ab = reg.B4 }, .r0 = reg.B0, .r1 = reg.B4, .mask = 0xFF, .sign = 0x80 },
    .{ .name = "I", .a0 = .{ .reg_i = reg.I0 }, .a1 = .{ .reg_i = reg.I2 }, .r0 = reg.I0, .r1 = reg.I2, .mask = 0xFFFF, .sign = 0x8000 },
    .{ .name = "L", .a0 = .{ .reg_l = reg.L0 }, .a1 = .{ .reg_l = reg.L1 }, .r0 = reg.L0, .r1 = reg.L1, .mask = 0xFFFFFFFF, .sign = 0x80000000 },
};

/// A value at the edges of a width: 0, the sign bit or all ones, plus a small offset.
const Base = enum { zero, sign, ones };
const Val = struct { Base, i8 };
const zero: Val = .{ .zero, 0 };
const one: Val = .{ .zero, 1 };
const sign: Val = .{ .sign, 0 };
const max: Val = .{ .sign, -1 };
const ones: Val = .{ .ones, 0 };

fn valueAt(x: Val, w: Width) u32 {
    const b: u32 = switch (x[0]) {
        .zero => 0,
        .sign => w.sign,
        .ones => w.mask,
    };
    return (b +% @as(u32, @bitCast(@as(i32, x[1])))) & w.mask;
}

/// `v0 op v1` with carry `c` before: the first operand becomes `r` (null: unchanged), the
/// second `r1` (null: unchanged), the flags `f`. Flags start as C = c and Z, S, V set, so a flag
/// the opcode leaves alone shows.
const Case = struct { v0: Val, v1: Val, c: bool = false, r: ?Val, r1: ?Val = null, f: u4 };

fn expectCases(comptime mnemonic: []const u8, h: run.Handler, cases: []const Case) !void {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    for (widths) |w| {
        var a: best_asm.Asm = .init(arena.allocator());
        const t = try rigOf(a.op(mnemonic, w.a0, w.a1));
        defer t.destroy();
        for (cases, 0..) |c, i| {
            t.m.pc = 0;
            try t.setReg(w.r0, valueAt(c.v0, w));
            try t.setReg(w.r1, valueAt(c.v1, w));
            t.m.flags = .{ .carry = c.c, .zero = true, .sign = true, .overflow = true };
            errdefer std.debug.print("{s} on {s}, case {d}\n", .{ mnemonic, w.name, i });
            try step(t, h);
            try testing.expectEqual(valueAt(c.r orelse c.v0, w), try regValue(t, w.r0));
            try testing.expectEqual(valueAt(c.r1 orelse c.v1, w), try regValue(t, w.r1));
            try testing.expectEqual(@as(u32, c.f), t.m.flags.toValue());
        }
    }
}

test "adds on B, I and L: the sum, Z and S of it, V on a sign change, C out of the width (EdOperations.cs:160)" {
    try expectCases("adds", adds, &.{
        .{ .v0 = zero, .v1 = zero, .r = zero, .f = Z },
        .{ .v0 = one, .v1 = ones, .r = zero, .f = C | Z },
        .{ .v0 = sign, .v1 = sign, .r = zero, .f = C | Z | V },
        .{ .v0 = max, .v1 = one, .r = sign, .f = S | V },
        .{ .v0 = ones, .v1 = ones, .r = .{ .ones, -1 }, .f = C | S },
        .{ .v0 = zero, .v1 = one, .c = true, .r = one, .f = 0 }, // the carry is not added
    });
}

test "addc and subc take the carry in" {
    // addc (EdOperations.cs:138): the second operand plus one when C is set.
    try expectCases("addc", addc, &.{
        .{ .v0 = zero, .v1 = zero, .c = true, .r = one, .f = 0 },
        .{ .v0 = ones, .v1 = zero, .c = true, .r = zero, .f = C | Z },
        .{ .v0 = max, .v1 = zero, .c = true, .r = sign, .f = S | V },
        .{ .v0 = sign, .v1 = sign, .c = false, .r = zero, .f = C | Z | V },
        .{ .v0 = one, .v1 = one, .c = false, .r = .{ .zero, 2 }, .f = 0 },
    });
    // subc (EdOperations.cs:2383): the second operand plus one subtracted when C is set.
    try expectCases("subc", subc, &.{
        .{ .v0 = zero, .v1 = zero, .c = true, .r = ones, .f = C | S },
        .{ .v0 = .{ .zero, 5 }, .v1 = .{ .zero, 3 }, .c = true, .r = one, .f = 0 },
        .{ .v0 = one, .v1 = zero, .c = true, .r = zero, .f = Z },
        .{ .v0 = sign, .v1 = zero, .c = true, .r = max, .f = V },
        .{ .v0 = one, .v1 = one, .c = false, .r = zero, .f = Z },
    });
}

test "quirk: addc and subc add the carry to the second operand as a uint, so on L all ones and a carry are 0 and the carry out is lost, on B and I it is not (EdOperations.cs:138, :2383)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    for (widths) |w| {
        for ([_][]const u8{ "addc", "subc" }) |mn| {
            var a: best_asm.Asm = .init(arena.allocator());
            const t = try rigOf(a.op(mn, w.a0, w.a1));
            defer t.destroy();
            try t.setReg(w.r0, 0);
            try t.setReg(w.r1, w.mask);
            t.m.flags = .{ .carry = true };
            if (mn[0] == 'a') try step(t, addc) else try step(t, subc);
            // B: 0 + $100 and 0 - $100 carry out of bit 8; L: $FFFFFFFF + 1 is 0 before the sum.
            const f: u32 = if (w.mask == 0xFFFFFFFF) Z else C | Z;
            testing.expectEqual(f, t.m.flags.toValue()) catch |e| {
                std.debug.print("{s} on {s}\n", .{ mn, w.name });
                return e;
            };
            try testing.expectEqual(0, try regValue(t, w.r0));
        }
    }
}

test "subb and comp on B, I and L: the difference, C on a borrow, V from SetOverflow with the second operand negated (EdOperations.cs:2365, :423)" {
    const cases = [_]Case{
        .{ .v0 = zero, .v1 = zero, .r = zero, .f = Z },
        .{ .v0 = zero, .v1 = one, .r = ones, .f = C | S },
        .{ .v0 = sign, .v1 = one, .r = max, .f = V },
        .{ .v0 = .{ .zero, 5 }, .v1 = .{ .zero, 3 }, .c = true, .r = .{ .zero, 2 }, .f = 0 }, // no carry in
        .{ .v0 = ones, .v1 = ones, .r = zero, .f = Z },
        .{ .v0 = max, .v1 = ones, .r = sign, .f = C | S | V },
    };
    try expectCases("subb", subb, &cases);
    // comp: the same flags, nothing written.
    var compare: [cases.len]Case = cases;
    for (&compare) |*c| c.r = null;
    try expectCases("comp", comp, &compare);
}

test "quirk: subb's overflow negates the sign bit to itself, so sign - sign sets V and 1 - sign does not (EdOperations.cs:2380)" {
    // SetOverflow(val0, (EdValueType)(-val1), diff): -$80 is $FFFFFF80, whose byte sign is set.
    try expectCases("subb", subb, &.{
        .{ .v0 = sign, .v1 = sign, .r = zero, .f = Z | V },
        .{ .v0 = one, .v1 = sign, .r = .{ .sign, 1 }, .f = C | S },
    });
}

test "and, or, xor and test: the bits, V cleared, Z and S by the width, C left alone (EdOperations.cs:178, :2015, :2954, :2648)" {
    try expectCases("and", @"and", &.{
        .{ .v0 = ones, .v1 = sign, .r = sign, .f = S },
        .{ .v0 = ones, .v1 = zero, .c = true, .r = zero, .f = C | Z },
        .{ .v0 = .{ .zero, 3 }, .v1 = .{ .zero, 6 }, .r = .{ .zero, 2 }, .f = 0 },
    });
    try expectCases("or", @"or", &.{
        .{ .v0 = zero, .v1 = zero, .r = zero, .f = Z },
        .{ .v0 = one, .v1 = sign, .c = true, .r = .{ .sign, 1 }, .f = C | S },
        .{ .v0 = .{ .zero, 3 }, .v1 = .{ .zero, 6 }, .r = .{ .zero, 7 }, .f = 0 },
    });
    try expectCases("xor", xor, &.{
        .{ .v0 = ones, .v1 = ones, .r = zero, .f = Z },
        .{ .v0 = ones, .v1 = one, .c = true, .r = .{ .ones, -1 }, .f = C | S },
        .{ .v0 = .{ .zero, 3 }, .v1 = .{ .zero, 6 }, .r = .{ .zero, 5 }, .f = 0 },
    });
    try expectCases("test", @"test", &.{
        .{ .v0 = ones, .v1 = sign, .r = null, .f = S },
        .{ .v0 = sign, .v1 = max, .c = true, .r = null, .f = C | Z },
        .{ .v0 = .{ .zero, 3 }, .v1 = .{ .zero, 6 }, .r = null, .f = 0 },
    });
}

test "not: the complement at the register's own width, V cleared, Z and S from it read back, C left alone (EdOperations.cs:1753)" {
    try expectCases("not", not, &.{
        .{ .v0 = zero, .v1 = zero, .r = ones, .f = S },
        .{ .v0 = ones, .v1 = zero, .c = true, .r = zero, .f = C | Z },
        .{ .v0 = sign, .v1 = zero, .r = max, .f = 0 },
    });
}

test "mult: where the high half goes, and its flags" {
    // OpMult (EdOperations.cs:1701): signed in the width; the product's low half into the first
    // operand (Z and S of it, V cleared, C left alone), and into a register second operand the
    // product's uint shifted right by the width: for B and I the sign-extended high bits, for L
    // always 0. fix_core's CORE_DIVS: MULT_B $FA high $FF flags S, MULT_B_WIDE $01 high $3F,
    // MULT_I 0 high $FFFF flags Z, MULT_L 0 high 0 flags Z, MULT_L_NEG -6 high 0.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const Mul = struct { a0: best_asm.Arg, a1: best_asm.Arg, r0: u8, r1: u8, v0: u32, v1: u32, lo: u32, hi: u32, f: u32 };
    const b0: best_asm.Arg = .{ .reg_ab = reg.B0 };
    const b4: best_asm.Arg = .{ .reg_ab = reg.B4 };
    const ri0: best_asm.Arg = .{ .reg_i = reg.I0 };
    const ri2: best_asm.Arg = .{ .reg_i = reg.I2 };
    const l0: best_asm.Arg = .{ .reg_l = reg.L0 };
    const l1: best_asm.Arg = .{ .reg_l = reg.L1 };
    const cases = [_]Mul{
        .{ .a0 = b0, .a1 = b4, .r0 = reg.B0, .r1 = reg.B4, .v0 = 0xFE, .v1 = 0x03, .lo = 0xFA, .hi = 0xFF, .f = S },
        .{ .a0 = b0, .a1 = b4, .r0 = reg.B0, .r1 = reg.B4, .v0 = 0x7F, .v1 = 0x7F, .lo = 0x01, .hi = 0x3F, .f = 0 },
        .{ .a0 = b0, .a1 = b4, .r0 = reg.B0, .r1 = reg.B4, .v0 = 0x80, .v1 = 0x80, .lo = 0x00, .hi = 0x40, .f = Z },
        .{ .a0 = b0, .a1 = b4, .r0 = reg.B0, .r1 = reg.B4, .v0 = 0xFF, .v1 = 0xFF, .lo = 0x01, .hi = 0x00, .f = 0 },
        .{ .a0 = ri0, .a1 = ri2, .r0 = reg.I0, .r1 = reg.I2, .v0 = 0x8000, .v1 = 0x0002, .lo = 0, .hi = 0xFFFF, .f = Z },
        .{ .a0 = ri0, .a1 = ri2, .r0 = reg.I0, .r1 = reg.I2, .v0 = 0x0100, .v1 = 0x0180, .lo = 0x8000, .hi = 0x0001, .f = S },
        .{ .a0 = l0, .a1 = l1, .r0 = reg.L0, .r1 = reg.L1, .v0 = 0x10000, .v1 = 0x10000, .lo = 0, .hi = 0, .f = Z },
        .{ .a0 = l0, .a1 = l1, .r0 = reg.L0, .r1 = reg.L1, .v0 = 0xFFFFFFFE, .v1 = 3, .lo = 0xFFFFFFFA, .hi = 0, .f = S },
        // Unchecked: MinValue * -1 wraps to MinValue, no exception.
        .{ .a0 = l0, .a1 = l1, .r0 = reg.L0, .r1 = reg.L1, .v0 = 0x80000000, .v1 = 0xFFFFFFFF, .lo = 0x80000000, .hi = 0, .f = S },
    };
    for (cases, 0..) |c, i| {
        var a: best_asm.Asm = .init(arena.allocator());
        const t = try rigOf(a.op("mult", c.a0, c.a1));
        defer t.destroy();
        try t.setReg(c.r0, c.v0);
        try t.setReg(c.r1, c.v1);
        t.m.flags = .{ .carry = true, .overflow = true };
        errdefer std.debug.print("mult case {d}\n", .{i});
        try step(t, mult);
        try testing.expectEqual(c.lo, try regValue(t, c.r0));
        try testing.expectEqual(c.hi, try regValue(t, c.r1));
        try testing.expectEqual(c.f | C, t.m.flags.toValue());
    }
    // An immediate factor gets no high half: MULT_B_IMM.
    var a: best_asm.Asm = .init(arena.allocator());
    const t = try rigOf(a.op("mult", b0, .{ .imm8 = 3 }));
    defer t.destroy();
    try t.setReg(reg.B0, 0xFE);
    try step(t, mult);
    try testing.expectEqual(0xFA, try regValue(t, reg.B0));
}

test "divs divides zero-extended operands (quirk)" {
    // OpDivs (EdOperations.cs:459, upstream's "DIVS failure in ediabas!" comments): B and I are
    // read zero-extended and divided as Int32, so $FE.B / 2 is 127 and $FF.B / 2 is 127
    // remainder 1; on L it is signed. The remainder goes into a register divisor. A divisor
    // read from a wider register keeps its width (GetValueData masks by the operand's own
    // length), so a byte by an L register's -1 is -200, stored as $38. V cleared, Z and S of
    // the quotient, C left alone. fix_core's CORE_DIVS.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const Div = struct { a0: best_asm.Arg, a1: best_asm.Arg, r0: u8, r1: u8, v0: u32, v1: u32, q: u32, rem: u32, f: u32 };
    const b0: best_asm.Arg = .{ .reg_ab = reg.B0 };
    const b4: best_asm.Arg = .{ .reg_ab = reg.B4 };
    const ri0: best_asm.Arg = .{ .reg_i = reg.I0 };
    const ri2: best_asm.Arg = .{ .reg_i = reg.I2 };
    const l0: best_asm.Arg = .{ .reg_l = reg.L0 };
    const l1: best_asm.Arg = .{ .reg_l = reg.L1 };
    const cases = [_]Div{
        .{ .a0 = b0, .a1 = b4, .r0 = reg.B0, .r1 = reg.B4, .v0 = 0xFE, .v1 = 2, .q = 127, .rem = 0, .f = 0 }, // DIVS_B
        .{ .a0 = b0, .a1 = b4, .r0 = reg.B0, .r1 = reg.B4, .v0 = 0xFF, .v1 = 2, .q = 127, .rem = 1, .f = 0 },
        .{ .a0 = b0, .a1 = b4, .r0 = reg.B0, .r1 = reg.B4, .v0 = 0xF9, .v1 = 0xFE, .q = 0, .rem = 0xF9, .f = Z }, // DIVS_B_NEG_NEG
        .{ .a0 = ri0, .a1 = ri2, .r0 = reg.I0, .r1 = reg.I2, .v0 = 0xFFF6, .v1 = 3, .q = 21842, .rem = 0, .f = 0 }, // DIVS_I
        .{ .a0 = l0, .a1 = l1, .r0 = reg.L0, .r1 = reg.L1, .v0 = 0xFFFFFFF6, .v1 = 3, .q = 0xFFFFFFFD, .rem = 0xFFFFFFFF, .f = S }, // DIVS_L
        .{ .a0 = b0, .a1 = l1, .r0 = reg.B0, .r1 = reg.L1, .v0 = 200, .v1 = 0xFFFFFFFF, .q = 0x38, .rem = 0, .f = 0 }, // DIVS_B_BY_L
        .{ .a0 = ri0, .a1 = l1, .r0 = reg.I0, .r1 = reg.L1, .v0 = 0x8000, .v1 = 0xFFFFFFFF, .q = 0x8000, .rem = 0, .f = S }, // DIVS_I_BY_L
        .{ .a0 = l0, .a1 = l1, .r0 = reg.L0, .r1 = reg.L1, .v0 = 0x80000000, .v1 = 1, .q = 0x80000000, .rem = 0, .f = S },
    };
    for (cases, 0..) |c, i| {
        var a: best_asm.Asm = .init(arena.allocator());
        const t = try rigOf(a.op("divs", c.a0, c.a1));
        defer t.destroy();
        try t.setReg(c.r0, c.v0);
        try t.setReg(c.r1, c.v1);
        t.m.flags = .{ .carry = true, .zero = true, .sign = true, .overflow = true };
        errdefer std.debug.print("divs case {d}\n", .{i});
        try step(t, divs);
        try testing.expectEqual(c.q, try regValue(t, c.r0));
        try testing.expectEqual(c.rem, try regValue(t, c.r1));
        try testing.expectEqual(c.f | C, t.m.flags.toValue());
    }
    // An immediate divisor gets no remainder: DIVS_L_IMM, -7 / 2 = -3.
    var a: best_asm.Asm = .init(arena.allocator());
    const t = try rigOf(a.op("divs", l0, .{ .imm8 = 2 }));
    defer t.destroy();
    try t.setReg(reg.L0, 0xFFFFFFF9);
    try step(t, divs);
    try testing.expectEqual(0xFFFFFFFD, try regValue(t, reg.L0));
}

test "divs by zero, and Int32.MinValue by -1, raise BIP_0007 whatever the trap mask; nothing is written (EdOperations.cs:493)" {
    // .NET throws DivideByZeroException and OverflowException; OpDivs catches both and, as
    // IsMinVersion760 holds (EdiabasVersion 0x773, EdiabasNet.cs:595), RaiseError(BIP_0007):
    // fix_core's CORE_DIV0 and CORE_DIVS_ERR, both run with settmr #$FFFFFFFF.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const Bad = struct { a0: best_asm.Arg, a1: best_asm.Arg, r0: u8, r1: u8, v0: u32, v1: u32 };
    for ([_]Bad{
        .{ .a0 = .{ .reg_ab = reg.B0 }, .a1 = .{ .reg_ab = reg.B4 }, .r0 = reg.B0, .r1 = reg.B4, .v0 = 5, .v1 = 0 },
        .{ .a0 = .{ .reg_i = reg.I0 }, .a1 = .{ .reg_i = reg.I2 }, .r0 = reg.I0, .r1 = reg.I2, .v0 = 5, .v1 = 0 },
        .{ .a0 = .{ .reg_l = reg.L0 }, .a1 = .{ .reg_l = reg.L1 }, .r0 = reg.L0, .r1 = reg.L1, .v0 = 0x80000000, .v1 = 0xFFFFFFFF },
        .{ .a0 = .{ .reg_l = reg.L0 }, .a1 = .{ .reg_l = reg.L1 }, .r0 = reg.L0, .r1 = reg.L1, .v0 = 0, .v1 = 0 },
    }) |c| {
        var a: best_asm.Asm = .init(arena.allocator());
        const t = try rigOf(a.op("divs", c.a0, c.a1));
        defer t.destroy();
        try t.setReg(c.r0, c.v0);
        try t.setReg(c.r1, c.v1);
        t.m.trap_mask = 0xFFFFFFFF;
        t.m.flags = .{ .carry = true };
        try testing.expectError(error.Raised, step(t, divs));
        try testing.expectEqual(errors.bip_0007, t.m.raised);
        try testing.expectEqual(-1, t.m.trap_bit); // RaiseError, not SetError
        try testing.expectEqual(c.v0, try regValue(t, c.r0));
        try testing.expectEqual(c.v1, try regValue(t, c.r1));
        try testing.expectEqual(machine.Flags{ .carry = true }, t.m.flags);
    }
}

/// One shift: the count in L1 (a register, so every 32-bit count reaches the handler; a value is
/// masked by its own length only), the value $80..01 and C set before.
const Shift = struct { count: u32, r: Val, f: u32 };

fn expectShifts(comptime mnemonic: []const u8, h: run.Handler, w: Width, cases: []const Shift) !void {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    const t = try rigOf(a.op(mnemonic, w.a0, .{ .reg_l = reg.L1 }));
    defer t.destroy();
    for (cases) |c| {
        t.m.pc = 0;
        try t.setReg(w.r0, w.sign | 1);
        try t.setReg(reg.L1, c.count);
        t.m.flags = .{ .carry = true, .zero = true, .overflow = true };
        errdefer std.debug.print("{s} on {s} by {d}\n", .{ mnemonic, w.name, c.count });
        try step(t, h);
        try testing.expectEqual(valueAt(c.r, w), try regValue(t, w.r0));
        try testing.expectEqual(c.f, t.m.flags.toValue());
    }
}

test "shift counts at or past the width are guarded before the shift, so C#'s 5-bit count mask never shows (quirk)" {
    // EdOperations.cs:191 (asl), :236 (asr), :1611 (lsl), :1656 (lsr): a negative count (here
    // -1) leaves the value and C alone, 0 clears C, a count past the width clears C (asr: C is
    // the sign), a count at or past the width gives 0 (asr: all ones for a set sign). The
    // results are fix_core's CORE_SHIFTS (each opcode on $80..01 at 0, width - 1, width,
    // width + 1, 31, 32, 33 and -1), and a large count reads as one past the width.
    const b = widths[0];
    const v = Val{ .sign, 1 };
    for (widths) |w| {
        const wb: u32 = @intCast(@ctz(w.sign) + 1);
        const lsl_cases = [_]Shift{
            .{ .count = 0, .r = v, .f = S },
            .{ .count = wb - 1, .r = sign, .f = S },
            .{ .count = wb, .r = zero, .f = C | Z },
            .{ .count = wb + 1, .r = zero, .f = Z },
            .{ .count = 31, .r = if (wb == 32) sign else zero, .f = if (wb == 32) S else Z },
            .{ .count = 32, .r = zero, .f = if (wb == 32) C | Z else Z },
            .{ .count = 33, .r = zero, .f = Z },
            .{ .count = 0x7FFFFFFF, .r = zero, .f = Z },
            .{ .count = 0xFFFFFFFF, .r = v, .f = C | S },
        };
        try expectShifts("lsl", lsl, w, &lsl_cases);
        try expectShifts("asl", asl, w, &lsl_cases);
        try expectShifts("lsr", lsr, w, &.{
            .{ .count = 0, .r = v, .f = S },
            .{ .count = wb - 1, .r = one, .f = 0 },
            .{ .count = wb, .r = zero, .f = C | Z },
            .{ .count = wb + 1, .r = zero, .f = Z },
            .{ .count = 31, .r = if (wb == 32) one else zero, .f = if (wb == 32) 0 else Z },
            .{ .count = 32, .r = zero, .f = if (wb == 32) C | Z else Z },
            .{ .count = 33, .r = zero, .f = Z },
            .{ .count = 0x7FFFFFFF, .r = zero, .f = Z },
            .{ .count = 0xFFFFFFFF, .r = v, .f = C | S },
        });
        try expectShifts("asr", asr, w, &.{
            .{ .count = 0, .r = v, .f = S },
            .{ .count = wb - 1, .r = ones, .f = S },
            .{ .count = wb, .r = ones, .f = C | S },
            .{ .count = wb + 1, .r = ones, .f = C | S },
            .{ .count = 31, .r = ones, .f = if (wb == 32) S else C | S },
            .{ .count = 32, .r = ones, .f = C | S },
            .{ .count = 33, .r = ones, .f = C | S },
            .{ .count = 0x7FFFFFFF, .r = ones, .f = C | S },
            .{ .count = 0xFFFFFFFF, .r = v, .f = C | S },
        });
    }
    // asr of a positive value past the width: 0, C clear (the sign).
    try expectAsrPositive(b);
}

fn expectAsrPositive(w: Width) !void {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    const t = try rigOf(a.op("asr", w.a0, .{ .imm8 = 9 }));
    defer t.destroy();
    try t.setReg(w.r0, 0x7F);
    t.m.flags = .{ .carry = true };
    try step(t, asr);
    try testing.expectEqual(0, try regValue(t, w.r0));
    try testing.expectEqual(@as(u32, Z), t.m.flags.toValue());
}

test "shifts inside the width: the bits, C the last bit shifted out (EdOperations.cs:191, :236, :1611, :1656)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const Sh = struct { mn: []const u8, h: run.Handler, a0: best_asm.Arg, r0: u8, v: u32, n: u8, r: u32, f: u32 };
    for ([_]Sh{
        .{ .mn = "lsl", .h = lsl, .a0 = .{ .reg_ab = reg.B0 }, .r0 = reg.B0, .v = 0x41, .n = 2, .r = 0x04, .f = C },
        .{ .mn = "lsl", .h = lsl, .a0 = .{ .reg_i = reg.I0 }, .r0 = reg.I0, .v = 0x4001, .n = 1, .r = 0x8002, .f = S },
        .{ .mn = "lsr", .h = lsr, .a0 = .{ .reg_ab = reg.B0 }, .r0 = reg.B0, .v = 0x82, .n = 2, .r = 0x20, .f = C },
        .{ .mn = "lsr", .h = lsr, .a0 = .{ .reg_l = reg.L0 }, .r0 = reg.L0, .v = 0x80000000, .n = 1, .r = 0x40000000, .f = 0 },
        .{ .mn = "asr", .h = asr, .a0 = .{ .reg_ab = reg.B0 }, .r0 = reg.B0, .v = 0x82, .n = 1, .r = 0xC1, .f = S },
        .{ .mn = "asr", .h = asr, .a0 = .{ .reg_i = reg.I0 }, .r0 = reg.I0, .v = 0x8003, .n = 2, .r = 0xE000, .f = C | S },
        .{ .mn = "asr", .h = asr, .a0 = .{ .reg_l = reg.L0 }, .r0 = reg.L0, .v = 0x40000000, .n = 30, .r = 1, .f = 0 },
        .{ .mn = "asl", .h = asl, .a0 = .{ .reg_l = reg.L0 }, .r0 = reg.L0, .v = 0xC0000000, .n = 1, .r = 0x80000000, .f = C | S },
    }) |c| {
        var a: best_asm.Asm = .init(arena.allocator());
        const t = try rigOf(a.op(c.mn, c.a0, .{ .imm8 = c.n }));
        defer t.destroy();
        try t.setReg(c.r0, c.v);
        t.m.flags = .{ .zero = true, .overflow = true };
        errdefer std.debug.print("{s} {x} by {d}\n", .{ c.mn, c.v, c.n });
        try step(t, c.h);
        try testing.expectEqual(c.r, try regValue(t, c.r0));
        try testing.expectEqual(c.f, t.m.flags.toValue());
    }
}

test "an immediate first operand is upstream's Invalid type failure; comp and test take one" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const Named = struct { []const u8, run.Handler, []const u8 };
    for ([_]Named{
        .{ "subb", subb, "OpSubb: Invalid type" }, .{ "adds", adds, "OpAdds: Invalid type" },
        .{ "mult", mult, "OpMult: Invalid type" }, .{ "divs", divs, "OpDivs: Invalid type" },
        .{ "addc", addc, "OpAddc: Invalid type" }, .{ "subc", subc, "OpSubc: Invalid type" },
        .{ "and", @"and", "OpAnd: Invalid type" }, .{ "or", @"or", "OpOr: Invalid type" },
        .{ "xor", xor, "OpXor: Invalid type" },    .{ "not", not, "OpNot: Invalid type" },
        .{ "asr", asr, "OpAsr: Invalid type" },    .{ "lsl", lsl, "OpLsl: Invalid type" },
        .{ "lsr", lsr, "OpLsr: Invalid type" },    .{ "asl", asl, "OpAsl: Invalid type" },
    }) |n| {
        var a: best_asm.Asm = .init(arena.allocator());
        const t = try rigOf(a.op(n[0], .{ .imm8 = 1 }, .{ .imm8 = 2 }).op(n[0], .none, .{ .imm8 = 2 }));
        defer t.destroy();
        const i = try operand.decode(&t.m, run.isNear);
        t.m.pc = i.next;
        try testing.expectError(error.Failed, n[1](&t.m, &i));
        try testing.expectEqualStrings(n[2], t.m.failure);
        // Mode None: OpData1 is null, and asking its type is a NullReferenceException.
        const j = try operand.decode(&t.m, run.isNear);
        try testing.expectError(error.Failed, n[1](&t.m, &j));
        try testing.expectEqualStrings("Object reference not set to an instance of an object.", t.m.failure);
    }
    // comp and test have no such check: #1 against #2.
    var a: best_asm.Asm = .init(arena.allocator());
    const t = try rigOf(a.op("comp", .{ .imm8 = 1 }, .{ .imm8 = 2 }).op("test", .{ .imm8 = 1 }, .{ .imm8 = 2 }));
    defer t.destroy();
    try step(t, comp);
    try testing.expectEqual(@as(u32, C | S), t.m.flags.toValue());
    try step(t, @"test");
    try testing.expectEqual(@as(u32, C | Z), t.m.flags.toValue());
}

test "an indexed first operand is one byte of the string, read and written through the index" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    const t = try rigOf(a.op("and", .{ .idx_imm = .{ .r = reg.S1, .idx = 1 } }, .{ .imm8 = 0x0F })
        .op("adds", .{ .idx_imm = .{ .r = reg.S1, .idx = 0 } }, .{ .imm16 = 0x1FF }));
    defer t.destroy();
    try t.s(reg.S1, "AB");
    try step(t, @"and");
    try testing.expectEqualStrings("A\x02", t.content(reg.S1));
    // $41 + $1FF (the immediate keeps its own width) is $240: the byte $40, and C is bit 8 of
    // the sum only, clear here.
    t.m.flags = .{ .carry = true, .zero = true, .sign = true, .overflow = true };
    try step(t, adds);
    try testing.expectEqualStrings("\x40\x02", t.content(reg.S1));
    try testing.expectEqual(@as(u32, 0), t.m.flags.toValue());
}

test "a string first operand's length is the width: other lengths fail as upstream does, divs raises BIP_0007, nothing crashes" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const Named = struct { []const u8, run.Handler };
    const all = [_]Named{
        .{ "comp", comp },  .{ "subb", subb }, .{ "adds", adds }, .{ "mult", mult },
        .{ "divs", divs },  .{ "addc", addc }, .{ "subc", subc }, .{ "test", @"test" },
        .{ "and", @"and" }, .{ "or", @"or" },  .{ "xor", xor },   .{ "not", not },
        .{ "asr", asr },    .{ "lsl", lsl },   .{ "lsr", lsr },   .{ "asl", asl },
    };
    // A 3-byte and a 100-byte string, by counts inside and past their "width" (24 and 800 bits).
    for ([_][]const u8{ "ABC", "x" ** 100 }) |text| {
        for ([_]u8{ 1, 40 }) |count| {
            for (all) |n| {
                var a: best_asm.Asm = .init(arena.allocator());
                const t = try rigOf(a.op(n[0], .{ .reg_s = reg.S1 }, .{ .imm8 = count }));
                defer t.destroy();
                try t.s(reg.S1, text);
                const got = step(t, n[1]);
                if (std.mem.eql(u8, n[0], "divs")) {
                    // The invalid length is thrown inside OpDivs's try: BIP_0007.
                    try testing.expectError(error.Raised, got);
                    try testing.expectEqual(errors.bip_0007, t.m.raised);
                } else {
                    try testing.expectError(error.Failed, got);
                }
            }
        }
    }
    // The messages: the write first (SetRawData of a value to a string register), then the
    // length checks of those that do not write.
    var a: best_asm.Asm = .init(arena.allocator());
    const t = try rigOf(a.op("adds", .{ .reg_s = reg.S1 }, .{ .imm8 = 1 })
        .op("comp", .{ .reg_s = reg.S1 }, .{ .imm8 = 1 })
        .op("mult", .{ .reg_s = reg.S1 }, .{ .imm8 = 1 })
        .op("asr", .{ .reg_s = reg.S1 }, .{ .imm8 = 1 })
        .op("not", .{ .reg_s = reg.S1 }, .none));
    defer t.destroy();
    try t.s(reg.S1, "ABC");
    try testing.expectError(error.Failed, step(t, adds));
    try testing.expectEqualStrings("Register.SetRawData: Invalid type", t.m.failure);
    try testing.expectError(error.Failed, step(t, comp));
    try testing.expectEqualStrings("Flags.UpdateFlags: Invalid length", t.m.failure);
    try testing.expectError(error.Failed, step(t, mult));
    try testing.expectEqualStrings("OpMult mult failure", t.m.failure);
    try testing.expectError(error.Failed, step(t, asr));
    try testing.expectEqualStrings("OpAsr: Invalid length", t.m.failure);
    // not reads with GetValueData(): length 0 for bytes.
    try testing.expectError(error.Failed, step(t, not));
    try testing.expectEqualStrings("Operand.GetValueData: Invalid data length", t.m.failure);
}

test "a second operand wider than the first keeps its own width; C is the bit just past the first's" {
    // GetArgsValueLength is the first operand's length (EdiabasNet.cs:7612), but GetValueData
    // masks a register by its own length (:376-384), so an L register's high bits reach the u64
    // sum and SetCarry (EdOperations.cs:160-176) and the logic opcodes. The result is written at
    // the first operand's width.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const Mixed = struct { mnemonic: []const u8, h: run.Handler, v0: u32, v1: u32, r: u32, f: u32 };
    const cases = [_]Mixed{
        // 0 + $180 = $180: B0 $80, S; the signs differ so no V; bit 8 of the sum sets C.
        .{ .mnemonic = "adds", .h = adds, .v0 = 0x00, .v1 = 0x180, .r = 0x80, .f = C | S },
        // $80 + $180 = $200: B0 $00, Z; both signs set and the result's clear: V; bit 8 clear, so
        // no C although the byte sum overflowed.
        .{ .mnemonic = "adds", .h = adds, .v0 = 0x80, .v1 = 0x180, .r = 0x00, .f = Z | V },
        // 0 - $101 wraps to $FFFF...FEFF: B0 $FF, S; bit 8 of the difference is clear, so no C
        // although the byte subtraction borrowed. V: 0 and -$101's low byte $FF differ in sign.
        .{ .mnemonic = "subb", .h = subb, .v0 = 0x00, .v1 = 0x101, .r = 0xFF, .f = S },
        // $FF and $180 = $80: S.
        .{ .mnemonic = "and", .h = @"and", .v0 = 0xFF, .v1 = 0x180, .r = 0x80, .f = S },
        // 0 or $100 = $100: B0 $00 and Z at the byte's width.
        .{ .mnemonic = "or", .h = @"or", .v0 = 0x00, .v1 = 0x100, .r = 0x00, .f = Z },
    };
    for (cases, 0..) |c, i| {
        var a: best_asm.Asm = .init(arena.allocator());
        const t = try rigOf(a.op(c.mnemonic, .{ .reg_ab = reg.B0 }, .{ .reg_l = reg.L1 }));
        defer t.destroy();
        try t.setReg(reg.B0, c.v0);
        try t.setReg(reg.L1, c.v1);
        t.m.flags = .{};
        errdefer std.debug.print("mixed case {d}\n", .{i});
        try step(t, c.h);
        try testing.expectEqual(c.r, try regValue(t, reg.B0));
        try testing.expectEqual(c.v1, try regValue(t, reg.L1));
        try testing.expectEqual(c.f, t.m.flags.toValue());
    }
}

test "mult with a wider register second operand: the high part is the whole shifted product, written at the register's width" {
    // OpMult (EdOperations.cs:1701-1745): len is B0's 1, value2 is L1 at its own width and then
    // cast to SByte, and the high part `(UInt64)result >> 8` goes through Register.SetRawData,
    // which sets the whole L register (EdiabasNet.cs:441-447 and :1783-1787).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const Mul = struct { v0: u32, v1: u32, lo: u32, hi: u32, f: u32 };
    const cases = [_]Mul{
        // -2 * 3 = -6: B0 $FA, S; $FFFFFFFA >> 8 = $00FFFFFF in L1.
        .{ .v0 = 0xFE, .v1 = 0x00000003, .lo = 0xFA, .hi = 0x00FFFFFF, .f = S },
        // (SByte)$183 is -125: -2 * -125 = 250, B0 $FA, S at the byte's width; 250 >> 8 = 0.
        .{ .v0 = 0xFE, .v1 = 0x00000183, .lo = 0xFA, .hi = 0, .f = S },
    };
    for (cases, 0..) |c, i| {
        var a: best_asm.Asm = .init(arena.allocator());
        const t = try rigOf(a.op("mult", .{ .reg_ab = reg.B0 }, .{ .reg_l = reg.L1 }));
        defer t.destroy();
        try t.setReg(reg.B0, c.v0);
        try t.setReg(reg.L1, c.v1);
        t.m.flags = .{ .carry = true, .overflow = true };
        errdefer std.debug.print("mult mixed case {d}\n", .{i});
        try step(t, mult);
        try testing.expectEqual(c.lo, try regValue(t, reg.B0));
        try testing.expectEqual(c.hi, try regValue(t, reg.L1));
        try testing.expectEqual(c.f | C, t.m.flags.toValue());
    }
}

test "an indexed second operand: divs and mult write the remainder and the high part through the index" {
    // An indexed operand's OpData1 is a Register, so divs writes its remainder (EdOperations.cs:518)
    // and mult its high part (:1740-1745) with SetRawData(value, len): len bytes at the index,
    // the string's other bytes kept (EdiabasNet.cs:460-528). Read at len from the index (:243-292).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    const t = try rigOf(a.op("divs", .{ .reg_ab = reg.B0 }, .{ .idx_imm = .{ .r = reg.S1, .idx = 0 } })
        .op("mult", .{ .reg_ab = reg.B0 }, .{ .idx_imm = .{ .r = reg.S1, .idx = 1 } })
        .op("mult", .{ .reg_l = reg.L0 }, .{ .idx_imm = .{ .r = reg.S2, .idx = 0 } }));
    defer t.destroy();
    const m = &t.m;
    // 7 / 3 = 2 remainder 1: B0 2, S1[0] 1; V cleared, Z and S of 2, C left alone.
    try t.setReg(reg.B0, 7);
    try t.s(reg.S1, "\x03\xFDZ");
    m.flags = .{ .carry = true, .zero = true, .sign = true, .overflow = true };
    try step(t, divs);
    try testing.expectEqual(2, try regValue(t, reg.B0));
    try testing.expectEqualSlices(u8, "\x01\xFDZ", t.content(reg.S1));
    try testing.expectEqual(@as(u32, C), m.flags.toValue());
    // 2 * (SByte)$FD = -6: B0 $FA, S; the high part $00FFFFFF at len 1 is the byte $FF at index 1.
    try step(t, mult);
    try testing.expectEqual(0xFA, try regValue(t, reg.B0));
    try testing.expectEqualSlices(u8, "\x01\xFFZ", t.content(reg.S1));
    try testing.expectEqual(@as(u32, C | S), m.flags.toValue());
    // L0 at len 4 reads S2[0..4] little-endian: -2 * 3 = -6; the high part of an L product is
    // always 0, written as four zero bytes at index 0.
    try t.setReg(reg.L0, 0xFFFFFFFE);
    try t.s(reg.S2, "\x03\x00\x00\x00Z");
    try step(t, mult);
    try testing.expectEqual(0xFFFFFFFA, try regValue(t, reg.L0));
    try testing.expectEqualSlices(u8, "\x00\x00\x00\x00Z", t.content(reg.S2));
}
