//! The argument and shared-memory opcodes: parb, parw, parl (one function upstream, OpParl),
//! pars, parr, pary, parn, shmset and shmget. Each handler is a 1:1 port of its EdOperations.cs
//! function, quirks included, named in its doc comment.
//!
//! The job's arguments are Machine.args: the bytes GetActiveArgBinary returns (EdiabasNet.cs:2718),
//! ArgBinary for an own job and ArgBinaryStd for an init, exit or ident job; the caller chooses
//! which set when it begins the job. The text opcodes read them as GetActiveArgStrings does
//! (:2727): the bytes as Windows-1252 text (ArgString's Encoding.GetString), split at every ';',
//! no item trimmed; no bytes is no item at all. Windows-1252 maps each byte to one character and
//! back, and ';' is only ever byte 0x3B, so the split is done on the bytes and an item's bytes
//! are its text.

const std = @import("std");
const machine = @import("machine.zig");
const operand = @import("operand.zig");
const numbers = @import("numbers.zig");
const ops_core = @import("ops_core.zig");
const Machine = machine.Machine;
const OpError = machine.OpError;
const Instruction = operand.Instruction;

const register = ops_core.register;

/// GetActiveArgStrings().Count: 0 for no bytes, else one more than the ';' bytes.
fn argCount(args: []const u8) u64 {
    if (args.len == 0) return 0;
    return std.mem.count(u8, args, ";") + 1;
}

/// `if (pos < argStrings.Count) argStrings[(int)pos]`: the uint compares as a long, so any pos
/// past the list (0xFFFFFFFF from an index of 0 included) is no item.
fn argAt(args: []const u8, pos: u32) ?[]const u8 {
    if (pos >= argCount(args)) return null;
    var it = std.mem.splitScalar(u8, args, ';');
    var i: u32 = 0;
    while (it.next()) |item| : (i += 1) {
        if (i == pos) return item;
    }
    return null; // pos < the count: not reached
}

/// The 1-based index operand as upstream's `pos--` leaves it: a uint, 0 wrapping to 0xFFFFFFFF.
fn position(m: *Machine, ins: *const Instruction) OpError!u32 {
    return (try ins.a1.value(m)) -% 1;
}

/// OpParl (EdOperations.cs:1765), which upstream's table also gives parb and parw (EdiabasNet.cs
/// :2036): the argument at the 1-based index as StringToValue reads it, cast to uint (an Int64
/// past 32 bits keeps its low 32), written with SetRawData (a byte or int register keeps its low
/// bytes). Z is set, C, S and V cleared before; a non-empty argument clears Z, whether or not it
/// is a number (text that is not one is 0 with Z clear). A missing or empty argument is 0 with Z
/// set. S is never set from the value.
pub fn parl(m: *Machine, ins: *const Instruction) OpError!void {
    _ = try register(m, &ins.a0, "OpParl Invalid type");
    var result: u32 = 0;
    m.flags = .{ .carry = false, .zero = true, .sign = false, .overflow = false };
    const pos = try position(m, ins);
    if (argAt(m.args, pos)) |arg| {
        if (arg.len > 0) {
            result = @truncate(@as(u64, @bitCast(numbers.stringToValue(arg).value)));
            m.flags.zero = false;
        }
    }
    try ins.a0.setValue(m, result);
}

/// OpParn (EdOperations.cs:1794): the number of arguments (a trailing ';' adds an empty one),
/// written with SetRawData; V cleared, Z and S from the target read back at its length.
pub fn parn(m: *Machine, ins: *const Instruction) OpError!void {
    _ = try register(m, &ins.a0, "OpParn: Invalid type");
    const count: u32 = @truncate(argCount(m.args)); // (EdValueType)argStrings.Count
    try ins.a0.setValue(m, count);
    m.flags.overflow = false;
    const v = try ins.a0.value(m);
    return m.updateFlags(v, try ins.a0.dataLen(m, false));
}

/// OpParr (EdOperations.cs:1808): the argument at the 1-based index as StringToFloat reads it
/// (text that is not a number is 0, with Z clear), written with SetRawData (only a float
/// register takes it). Flags as OpParl.
pub fn parr(m: *Machine, ins: *const Instruction) OpError!void {
    _ = try register(m, &ins.a0, "OpParr: Invalid type");
    var result: f64 = 0;
    m.flags = .{ .carry = false, .zero = true, .sign = false, .overflow = false };
    const pos = try position(m, ins);
    if (argAt(m.args, pos)) |arg| {
        if (arg.len > 0) {
            result = numbers.stringToFloat(arg).value;
            m.flags.zero = false;
        }
    }
    try ins.a0.setFloat(m, result);
}

/// OpPars (EdOperations.cs:1836): the argument at the 1-based index written with SetStringData
/// (a zero added unless it ends in one; a missing or empty argument is the empty string, length
/// 0). Only Z is touched: set, then cleared for a non-empty argument; C, S and V keep their
/// values (unlike OpParl's).
pub fn pars(m: *Machine, ins: *const Instruction) OpError!void {
    _ = try register(m, &ins.a0, "OpPars: Invalid type");
    var result: []const u8 = "";
    m.flags.zero = true;
    const pos = try position(m, ins);
    if (argAt(m.args, pos)) |arg| {
        if (arg.len > 0) {
            result = arg;
            m.flags.zero = false;
        }
    }
    // Machine.args is the caller's; setString copies it (through Machine.scratch) before writing.
    try ins.a0.setString(m, result);
}

/// OpPary (EdOperations.cs:1861): all the argument bytes (GetActiveArgBinary, text arguments
/// included, with no zero added) written with SetArrayData (a plain string register only; more
/// bytes than its buffer is SetError(BIP_0001)). Z set when there are none, else clear; no
/// other flag.
pub fn pary(m: *Machine, ins: *const Instruction) OpError!void {
    _ = try register(m, &ins.a0, "OpPary: Invalid type");
    m.flags.zero = m.args.len == 0;
    try ins.a0.setArray(m, m.args);
}

/// OpShmset (EdOperations.cs:2161): SharedDataDict[key.ToUpper()] = the second operand's bytes
/// (GetArrayData: a value operand fails). The key is the first operand's GetStringData (up to
/// its first zero byte); the empty key is a key like any other. No flag.
pub fn shmset(m: *Machine, ins: *const Instruction) OpError!void {
    const key = try ins.a0.string(m);
    const data = try ins.a1.array(m);
    // SharedMemory.set copies both before anything else is written.
    m.shared.set(key, data) catch |e| switch (e) {
        error.Full => return m.fail(std.fmt.comptimePrint("shared memory: more than {d} keys or {d} bytes", .{ machine.SharedMemory.max_keys, machine.SharedMemory.max_bytes })),
        error.OutOfMemory => return error.OutOfMemory,
    };
}

/// OpShmget (EdOperations.cs:2136): the bytes SharedDataDict holds under the second operand's
/// GetStringData upper-cased, C clear; a key not there is no bytes and C set. Written with
/// SetArrayData (a plain string register only; longer than its buffer is SetError(BIP_0001)).
pub fn shmget(m: *Machine, ins: *const Instruction) OpError!void {
    _ = try register(m, &ins.a0, "OpShmget: Invalid type");
    const key = try ins.a1.string(m);
    var data: []const u8 = "";
    if (m.shared.get(key)) |d| {
        m.flags.carry = false;
        data = d;
    } else {
        m.flags.carry = true;
    }
    try ins.a0.setArray(m, data);
}

const testing = std.testing;
const run = @import("run.zig");
const errors = @import("errors.zig");
const best_asm = @import("../testing/best_asm.zig");
const reg = best_asm.reg;
const TestRig = operand.TestRig;
const Reg = machine.Reg;

test "parl: the argument's value and Zero clear; a missing or empty argument gives 0 and Zero set (EdOperations.cs:1765)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("parl", .{ .reg_l = reg.L0 }, .{ .imm16 = 2 }) // "10"
        .op("parl", .{ .reg_l = reg.L0 }, .{ .imm16 = 3 }) // "3.5": cut at the point
        .op("parl", .{ .reg_l = reg.L0 }, .{ .imm16 = 4 }) // past the end
        .op("parl", .{ .reg_l = reg.L0 }, .{ .imm16 = 0 }) // pos - 1 wraps: no item
        .op("parl", .{ .reg_l = reg.L0 }, .{ .imm32 = 0xFFFFFFFF }) // the largest index
        .op("parl", .{ .reg_l = reg.L0 }, .{ .imm16 = 1 }) // ";;": the first, empty
        .op("parl", .{ .reg_l = reg.L0 }, .{ .imm16 = 3 }) // ";;": the third, empty
        .op("parl", .{ .reg_l = reg.L0 }, .{ .imm16 = 1 }); // no arguments
    const t = try TestRig.of(&a);
    defer t.destroy();
    const m = &t.m;
    m.args = "hallo;10;3.5";
    m.flags = TestRig.flagsOf(true, true, true, true);
    try t.step(parl);
    try testing.expectEqual(10, try t.value(reg.L0));
    try testing.expectEqual(TestRig.flagsOf(false, false, false, false), m.flags);
    try t.step(parl);
    try testing.expectEqual(3, try t.value(reg.L0));
    for (0..3) |_| {
        try t.setReg(reg.L0, 7);
        m.flags = TestRig.flagsOf(true, false, true, true);
        try t.step(parl);
        try testing.expectEqual(0, try t.value(reg.L0));
        try testing.expectEqual(TestRig.flagsOf(false, true, false, false), m.flags);
    }
    m.args = ";;";
    for (0..2) |_| {
        try t.step(parl);
        try testing.expectEqual(0, try t.value(reg.L0));
        try testing.expectEqual(TestRig.flagsOf(false, true, false, false), m.flags);
    }
    m.args = "";
    try t.step(parl);
    try testing.expectEqual(TestRig.flagsOf(false, true, false, false), m.flags);
}

test "parl of text that is not a number: 0 with Zero clear; a value past 32 bits keeps its low 32; parb and parw keep the low bytes, and S is never set (EdOperations.cs:1765)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("parl", .{ .reg_l = reg.L0 }, .{ .imm8 = 1 }) // "hallo"
        .op("parl", .{ .reg_l = reg.L0 }, .{ .imm8 = 2 }) // "12abc"
        .op("parl", .{ .reg_l = reg.L0 }, .{ .imm8 = 3 }) // "99999999999"
        .op("parl", .{ .reg_l = reg.L0 }, .{ .imm8 = 4 }) // "-15"
        .op("parb", .{ .reg_ab = reg.B4 }, .{ .imm8 = 4 }) // "-15"
        .op("parw", .{ .reg_i = reg.I4 }, .{ .imm8 = 5 }) // "0x12345"
        .op("parl", .{ .reg_l = reg.L0 }, .{ .imm8 = 6 }) // " 7 "
        .op("parl", .{ .imm8 = 1 }, .{ .imm8 = 1 }) // not a register
        .op("parl", .{ .reg_s = reg.S0 }, .{ .imm8 = 2 }) // a string register: SetRawData's type check
        .op("parl", .{ .reg_l = reg.L0 }, .{ .reg_s = reg.S1 }); // GetValueData() of bytes: length 0
    const t = try TestRig.of(&a);
    defer t.destroy();
    const m = &t.m;
    m.args = "hallo;12abc;99999999999;-15;0x12345; 7 ";
    try t.setReg(reg.L0, 5);
    try t.step(parl);
    try testing.expectEqual(0, try t.value(reg.L0));
    try testing.expectEqual(TestRig.flagsOf(false, false, false, false), m.flags);
    try t.step(parl);
    try testing.expectEqual(0, try t.value(reg.L0));
    try testing.expect(!m.flags.zero);
    try t.step(parl);
    try testing.expectEqual(0x4876E7FF, try t.value(reg.L0)); // 0x17_4876E7FF
    try t.step(parl);
    try testing.expectEqual(0xFFFFFFF1, try t.value(reg.L0));
    try testing.expectEqual(TestRig.flagsOf(false, false, false, false), m.flags);
    try t.step(parl);
    try testing.expectEqual(0xF1, try t.value(reg.B4));
    try testing.expectEqual(TestRig.flagsOf(false, false, false, false), m.flags);
    try t.step(parl);
    try testing.expectEqual(0x2345, try t.value(reg.I4));
    try t.step(parl);
    try testing.expectEqual(7, try t.value(reg.L0));
    try testing.expectError(error.Failed, t.step(parl));
    try testing.expectEqualStrings("OpParl Invalid type", m.failure);
    try testing.expectError(error.Failed, t.step(parl));
    try testing.expectEqualStrings("Register.SetRawData: Invalid type", m.failure);
    try testing.expectError(error.Failed, t.step(parl));
    try testing.expectEqualStrings("Operand.GetValueData: Invalid data length", m.failure);
}

test "pars: the argument's text; missing is the empty string and Zero set, the other flags kept (EdOperations.cs:1836)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("pars", .{ .reg_s = reg.S0 }, .{ .imm16 = 1 }) // "hallo"
        .op("pars", .{ .reg_s = reg.S0 }, .{ .imm16 = 2 }) // ""
        .op("pars", .{ .reg_s = reg.S0 }, .{ .imm16 = 3 }) // " x "
        .op("pars", .{ .reg_s = reg.S0 }, .{ .imm16 = 4 }) // past the end
        .op("pars", .{ .reg_l = reg.L0 }, .{ .imm16 = 1 }) // SetArrayData: reg_s only
        .op("pars", .{ .imm_str = "A\x00" }, .{ .imm16 = 1 });
    const t = try TestRig.of(&a);
    defer t.destroy();
    const m = &t.m;
    m.args = "hallo;; x ";
    m.flags = TestRig.flagsOf(true, true, true, true);
    try t.step(pars);
    try testing.expectEqualSlices(u8, "hallo\x00", t.content(reg.S0));
    try testing.expectEqual(TestRig.flagsOf(true, false, true, true), m.flags);
    try t.step(pars);
    try testing.expectEqualSlices(u8, "", t.content(reg.S0));
    try testing.expectEqual(TestRig.flagsOf(true, true, true, true), m.flags);
    m.flags = TestRig.flagsOf(false, false, false, false);
    try t.step(pars);
    try testing.expectEqualSlices(u8, " x \x00", t.content(reg.S0)); // not trimmed
    try testing.expectEqual(TestRig.flagsOf(false, false, false, false), m.flags);
    try t.step(pars);
    try testing.expectEqualSlices(u8, "", t.content(reg.S0));
    try testing.expectEqual(TestRig.flagsOf(false, true, false, false), m.flags);
    try testing.expectError(error.Failed, t.step(pars));
    try testing.expectEqualStrings("Operand.SetArrayData: Invalid address mode", m.failure);
    try testing.expectError(error.Failed, t.step(pars));
    try testing.expectEqualStrings("OpPars: Invalid type", m.failure);
}

test "parr: the argument as a float; text that is not a number is 0 with Zero clear (EdOperations.cs:1808)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("parr", .{ .reg_ab = reg.F0 }, .{ .imm16 = 1 }) // "123.45"
        .op("parr", .{ .reg_ab = reg.F0 }, .{ .imm16 = 2 }) // "1,5"
        .op("parr", .{ .reg_ab = reg.F0 }, .{ .imm16 = 3 }) // "-1e3"
        .op("parr", .{ .reg_ab = reg.F0 }, .{ .imm16 = 4 }) // "abc"
        .op("parr", .{ .reg_ab = reg.F0 }, .{ .imm16 = 5 }) // past the end
        .op("parr", .{ .reg_l = reg.L0 }, .{ .imm16 = 1 }); // only a float register
    const t = try TestRig.of(&a);
    defer t.destroy();
    const m = &t.m;
    m.args = "123.45;1,5;-1e3;abc";
    m.flags = TestRig.flagsOf(true, true, true, true);
    try t.step(parr);
    try testing.expectEqual(123.45, m.floats[0]);
    try testing.expectEqual(TestRig.flagsOf(false, false, false, false), m.flags);
    try t.step(parr);
    try testing.expectEqual(1.5, m.floats[0]);
    try t.step(parr);
    try testing.expectEqual(-1000.0, m.floats[0]);
    try testing.expectEqual(TestRig.flagsOf(false, false, false, false), m.flags); // S never set
    try t.step(parr);
    try testing.expectEqual(0.0, m.floats[0]);
    try testing.expect(!m.flags.zero);
    m.floats[0] = 9;
    try t.step(parr);
    try testing.expectEqual(0.0, m.floats[0]);
    try testing.expectEqual(TestRig.flagsOf(false, true, false, false), m.flags);
    try testing.expectError(error.Failed, t.step(parr));
    try testing.expectEqualStrings("Register.SetRawData: Invalid type", m.failure);
}

test "pary: the binary arguments; text arguments read as their bytes, no zero added; Zero only (EdOperations.cs:1861)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("pary", .{ .reg_s = reg.S0 }, .none)
        .op("pary", .{ .reg_s = reg.S0 }, .none)
        .op("pary", .{ .reg_s = reg.S0 }, .none)
        .op("pary", .{ .reg_s = reg.S0 }, .none) // longer than the buffer
        .op("pary", .{ .reg_s = reg.S0 }, .none) // the same, masked
        .op("pary", .{ .reg_ab = reg.B0 }, .none);
    const t = try TestRig.of(&a);
    defer t.destroy();
    const m = &t.m;
    // corpus a's results17_1 pary: {$12.B,$13.B,$14.B,$15.B,$A1.B,$A2.B,$A3.B,$A4.B,$A5.B}
    m.args = "\x12\x13\x14\x15\xA1\xA2\xA3\xA4\xA5";
    m.flags = TestRig.flagsOf(true, true, true, true);
    try t.step(pary);
    try testing.expectEqualSlices(u8, m.args, t.content(reg.S0));
    try testing.expectEqual(TestRig.flagsOf(true, false, true, true), m.flags);
    m.args = "a;b";
    try t.step(pary);
    try testing.expectEqualSlices(u8, "a;b", t.content(reg.S0));
    m.args = "";
    try t.step(pary);
    try testing.expectEqualSlices(u8, "", t.content(reg.S0));
    try testing.expectEqual(TestRig.flagsOf(true, true, true, true), m.flags);
    const long = try arena.allocator().alloc(u8, 1025);
    @memset(long, 'x');
    m.args = long;
    try testing.expectError(error.Raised, t.step(pary));
    try testing.expectEqual(errors.bip_0001, m.raised);
    m.trap_mask = 0xFFFFFFFF; // every trap bit masked
    m.flags.zero = true;
    try t.step(pary);
    try testing.expectEqualSlices(u8, "", t.content(reg.S0)); // unchanged
    try testing.expect(!m.flags.zero); // set before the write failed
    try testing.expectError(error.Failed, t.step(pary));
    try testing.expectEqualStrings("Operand.SetArrayData: Invalid address mode", m.failure);
}

test "parn: the number of arguments, for none, one, and a trailing empty item (EdOperations.cs:1794)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    for (0..5) |_| _ = a.op("parn", .{ .reg_l = reg.L4 }, .none);
    _ = a.op("parn", .{ .reg_ab = reg.B0 }, .none)
        .op("parn", .{ .reg_s = reg.S0 }, .none)
        .op("parn", .{ .imm8 = 0 }, .none);
    const t = try TestRig.of(&a);
    defer t.destroy();
    const m = &t.m;
    const cases = [_]struct { []const u8, u32 }{ .{ "", 0 }, .{ "a", 1 }, .{ "a;", 2 }, .{ ";", 2 }, .{ "a;b;c", 3 } };
    for (cases) |c| {
        m.args = c[0];
        m.flags = TestRig.flagsOf(true, false, true, true);
        try t.step(parn);
        try testing.expectEqual(c[1], try t.value(reg.L4));
        try testing.expectEqual(TestRig.flagsOf(true, c[1] == 0, false, false), m.flags); // C kept
    }
    // 256 arguments: a byte target keeps 0, and Z is by that byte.
    const many = try arena.allocator().alloc(u8, 255);
    @memset(many, ';');
    m.args = many;
    try t.step(parn);
    try testing.expectEqual(0, try t.value(reg.B0));
    try testing.expect(m.flags.zero);
    try testing.expectError(error.Failed, t.step(parn));
    try testing.expectEqualStrings("Register.SetRawData: Invalid type", m.failure);
    try testing.expectError(error.Failed, t.step(parn));
    try testing.expectEqualStrings("OpParn: Invalid type", m.failure);
}

test "a text opcode on binary arguments reads them as Windows-1252 text: split at 0x3B, every other byte kept" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("parn", .{ .reg_l = reg.L0 }, .none)
        .op("pars", .{ .reg_s = reg.S0 }, .{ .imm8 = 1 })
        .op("pars", .{ .reg_s = reg.S1 }, .{ .imm8 = 2 })
        .op("parl", .{ .reg_l = reg.L1 }, .{ .imm8 = 2 })
        .op("parl", .{ .reg_l = reg.L1 }, .{ .imm8 = 3 })
        .op("parr", .{ .reg_ab = reg.F0 }, .{ .imm8 = 3 });
    const t = try TestRig.of(&a);
    defer t.destroy();
    const m = &t.m;
    m.args = "\x31\x00;\x80\x81\x9D\xFF;\xA02";
    try t.step(parn);
    try testing.expectEqual(3, try t.value(reg.L0));
    // "1\0" already ends in a zero: none is added.
    try t.step(pars);
    try testing.expectEqualSlices(u8, "\x31\x00", t.content(reg.S0));
    // The five bytes Windows-1252 leaves undefined (0x81, 0x8D, 0x8F, 0x90, 0x9D) are .NET's
    // U+0081 and so on, and come back as themselves.
    try t.step(pars);
    try testing.expectEqualSlices(u8, "\x80\x81\x9D\xFF\x00", t.content(reg.S1));
    // Not a number: 0, Z clear.
    try t.setReg(reg.L1, 9);
    try t.step(parl);
    try testing.expectEqual(0, try t.value(reg.L1));
    try testing.expect(!m.flags.zero);
    // A no-break space (0xA0) is white space to StringToValue, which skips it before the digits.
    try t.step(parl);
    try testing.expectEqual(2, try t.value(reg.L1));
    // StringToFloat refuses any byte outside ASCII: 0, Z clear.
    m.floats[0] = 1;
    try t.step(parr);
    try testing.expectEqual(0.0, m.floats[0]);
    try testing.expect(!m.flags.zero);
}

test "shmset past the shared memory's cap fails the job with the cap's message, and stores nothing" {
    // A job that sets new keys in a loop reaches max_keys (README D14).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("shmset", .{ .imm_str = "NEW\x00" }, .{ .imm_str = "X" });
    const t = try TestRig.of(&a);
    defer t.destroy();
    const m = &t.m;
    var key: [8]u8 = undefined;
    for (0..machine.SharedMemory.max_keys) |i| try m.shared.set(try std.fmt.bufPrint(&key, "K{d}", .{i}), "");
    try testing.expectError(error.Failed, t.step(shmset));
    try testing.expectEqualStrings("shared memory: more than 1024 keys or 16777216 bytes", m.failure);
    try testing.expectEqual(null, m.shared.get("NEW"));
}

test "shmset then shmget in a later job of the same run: the bytes, Carry clear; a missing key: empty, Carry set (EdOperations.cs:2161, :2136)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("shmset", .{ .imm_str = "id\xE4\x00" }, .{ .reg_s = reg.S1 }) // 0: key "IDÄ" (0xE4 upper-cased is 0xC4)
        .op("shmset", .{ .imm_str = "\x00" }, .{ .imm_str = "TEST" }) // the empty key, as corpus a's TEST_SREG
        .op("shmset", .{ .reg_s = reg.S2 }, .{ .imm8 = 1 }); // a value: GetArrayData fails
    const second = a.bytes().len;
    _ = a.op("shmget", .{ .reg_s = reg.S0 }, .{ .imm_str = "ID\xC4\x00" })
        .op("shmget", .{ .reg_s = reg.S0 }, .{ .imm_str = "\x00" })
        .op("shmget", .{ .reg_s = reg.S0 }, .{ .imm_str = "NONE\x00" })
        .op("shmget", .{ .reg_l = reg.L0 }, .{ .imm_str = "ID\x00" })
        .op("shmget", .{ .imm8 = 0 }, .{ .imm_str = "ID\x00" });
    const t = try TestRig.of(&a);
    defer t.destroy();
    const m = &t.m;
    try t.s(reg.S1, "\x01\x00\x02");
    m.flags = TestRig.flagsOf(true, true, true, true);
    try t.step(shmset);
    try testing.expectEqual(TestRig.flagsOf(true, true, true, true), m.flags); // no flag
    try t.step(shmset);
    try t.s(reg.S2, "K");
    try testing.expectError(error.Failed, t.step(shmset));
    try testing.expectEqualStrings("Operand.GetArrayData: Invalid data type", m.failure);
    // The store is a copy: changing S1 later changes nothing in it.
    try t.s(reg.S1, "\xFF\xFF\xFF");

    // A later job of the same run: the registers and flags are reset, the store is not.
    try m.beginJob(&t.unit, &t.job, .own, "");
    m.pc = @intCast(second);
    try t.s(reg.S0, "old contents");
    m.flags = TestRig.flagsOf(true, false, false, false);
    try t.step(shmget);
    try testing.expectEqualSlices(u8, "\x01\x00\x02", t.content(reg.S0));
    try testing.expectEqual(TestRig.flagsOf(false, false, false, false), m.flags);
    try t.step(shmget);
    try testing.expectEqualSlices(u8, "TEST", t.content(reg.S0));
    try t.step(shmget);
    try testing.expectEqualSlices(u8, "", t.content(reg.S0));
    try testing.expectEqual(TestRig.flagsOf(true, false, false, false), m.flags);
    try testing.expectError(error.Failed, t.step(shmget));
    try testing.expectEqualStrings("Operand.SetArrayData: Invalid address mode", m.failure);
    try testing.expectError(error.Failed, t.step(shmget));
    try testing.expectEqualStrings("OpShmget: Invalid type", m.failure);
}
