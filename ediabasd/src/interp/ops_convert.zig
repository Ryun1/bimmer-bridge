//! The conversion and float opcodes: a2flt, a2fix, fix2flt, fix2hex, fix2dez, ufix2dez, flt2a,
//! setflt, a2y, hex2y, y2bcd, y2hex, flt2fix, flt2y4, flt2y8, y42flt, y82flt, fadd, fsub, fmul,
//! fdiv and fcomp. Each handler is a 1:1 port of its EdOperations.cs function, quirks included,
//! named in its doc comment.
//!
//! Text goes through Windows-1252 as in ops_string.zig: a character is a byte. Number text is
//! numbers.zig's port of .NET's parsing and formatting; new bytes are built in Machine.work or a
//! buffer on the stack, never in a slice an accessor returned.

const std = @import("std");
const machine = @import("machine.zig");
const operand = @import("operand.zig");
const errors = @import("errors.zig");
const numbers = @import("numbers.zig");
const ops_core = @import("ops_core.zig");
const Machine = machine.Machine;
const OpError = machine.OpError;
const Instruction = operand.Instruction;
const Operand = operand.Operand;

const register = ops_core.register;
const updateFlags = ops_core.updateFlags;

/// .NET's message for Math.Round's digits out of range (ArgumentOutOfRangeException).
const rounding_digits = "Rounding digits must be between 0 and 15, inclusive.";

/// Machine.work emptied.
fn workClear(m: *Machine) void {
    m.work.clearRetainingCapacity();
}

/// OpA2Fix (EdOperations.cs:22): StringToValue of the text; below Int32.MinValue becomes
/// MinValue and above Int32.MaxValue becomes $FFFFFFFF (so 2^31 and 2^32 are both -1 as a long,
/// and "0xFFFFFFFF" too), written as a uint (SetRawData: one byte through an index). Z, S and V
/// cleared, C left alone: the flags say nothing of the value.
pub fn a2fix(m: *Machine, ins: *const Instruction) OpError!void {
    _ = try register(m, &ins.a0, "OpA2fix: Invalid type");
    var value = numbers.stringToValue(try ins.a1.string(m)).value;
    if (value < std.math.minInt(i32)) value = std.math.minInt(i32);
    if (value > std.math.maxInt(i32)) value = 0xFFFFFFFF;
    // (EdValueType)value: the low 32 bits of a value in [Int32.MinValue, UInt32.MaxValue].
    try ins.a0.setValue(m, @truncate(@as(u64, @bitCast(value))));
    m.flags.zero = false;
    m.flags.sign = false;
    m.flags.overflow = false;
}

/// OpA2Flt (EdOperations.cs:45): StringToFloat of the text (0 when it is not a number). On
/// IsMinVersion760 (EdiabasVersion 0x773) a text that is not a number raises BIP_0011 when the
/// CompatMode config property reads as 0; upstream sets it to "1", so the reference stores 0.
pub fn a2flt(m: *Machine, ins: *const Instruction) OpError!void {
    _ = try register(m, &ins.a0, "OpA2flt: Invalid type");
    const parsed = numbers.stringToFloat(try ins.a1.string(m));
    if (!parsed.valid and m.compat_mode == 0) return m.raise(errors.bip_0011);
    try ins.a0.setFloat(m, parsed.value);
}

/// OpA2Y (EdOperations.cs:76): the text is cut at its first character that is not a digit, a
/// to f (either case: ToLower), a space, ',' or ';'; then split at ',' and ';'. A field that is
/// empty once trimmed adds one zero byte per character and one more; any other is split at
/// spaces and each non-empty part is Convert.ToByte(part, 16): a part over $FF (OverflowException)
/// ends the whole parse there, keeping the bytes before it. Quirk: the test for an empty text
/// comes before the cut, so a text cut to nothing ("xyz") is one empty field: one zero byte.
/// Flags untouched. SetArrayData.
pub fn a2y(m: *Machine, ins: *const Instruction) OpError!void {
    _ = try register(m, &ins.a0, "OpA2y: Invalid type");
    const full = try ins.a1.string(m);
    workClear(m);
    // Only an empty text gives no bytes: one cut to nothing is one empty field, a zero byte.
    if (full.len == 0) return ins.a0.setArray(m, m.work.items);
    const end = for (full, 0..) |c, i| {
        const keep = std.ascii.isDigit(c) or switch (c) {
            'a'...'f', 'A'...'F', ' ', ';', ',' => true,
            else => false,
        };
        if (!keep) break i;
    } else full.len;
    const text = full[0..end];
    var fields = std.mem.splitAny(u8, text, ",;");
    fields: while (fields.next()) |field| {
        // String.Trim: only spaces can be here.
        const trimmed = std.mem.trim(u8, field, " ");
        if (trimmed.len == 0) {
            try m.work.appendNTimes(m.arena, 0, field.len + 1);
            continue;
        }
        var parts = std.mem.splitScalar(u8, trimmed, ' ');
        while (parts.next()) |part| {
            if (part.len == 0) continue;
            // Every character is a hex digit here; leading zeros do not count.
            var v: u32 = 0;
            for (part) |c| {
                v = v * 16 + (std.fmt.charToDigit(c, 16) catch 0);
                if (v > 0xFF) break :fields;
            }
            try m.work.append(m.arena, @truncate(v)); // v <= 0xFF here
        }
    }
    try ins.a0.setArray(m, m.work.items);
}

/// Convert.ToByte(pair, 16) (ParseNumbers.StringToInt with IsTight | TreatAsUnsigned) for a
/// two-character text: an optional '+' (a '-' throws in base 16), "0x" skipped when it starts
/// the text (nothing is left, so it throws), then hex digits to the end. Null where .NET throws.
fn hexPair(p: [2]u8) ?u8 {
    var i: usize = 0;
    if (p[0] == '-') return null;
    if (p[0] == '+') i = 1;
    if (i == 0 and p[0] == '0' and (p[1] == 'x' or p[1] == 'X')) return null;
    var v: u8 = 0;
    while (i < 2) : (i += 1) {
        v = v * 16 + (std.fmt.charToDigit(p[i], 16) catch return null);
    }
    return v;
}

/// OpHex2Y (EdOperations.cs:968): HexToByteArray (EdiabasNet.cs:7284) of the text: each pair of
/// characters is Convert.ToByte(pair, 16) and an odd last character is dropped; any pair that
/// throws makes the whole result empty (HexToByteArray catches its own exception). So carry is
/// always cleared: hex2y's own catch, which would set it, is dead code. SetArrayData.
pub fn hex2y(m: *Machine, ins: *const Instruction) OpError!void {
    _ = try register(m, &ins.a0, "OpHex2y: Invalid type");
    const text = try ins.a1.string(m);
    workClear(m);
    var i: usize = 0;
    while (i + 1 < text.len) : (i += 2) {
        const b = hexPair(.{ text[i], text[i + 1] }) orelse {
            workClear(m);
            break;
        };
        try m.work.append(m.arena, b);
    }
    m.flags.carry = false;
    try ins.a0.setArray(m, m.work.items);
}

/// OpY2Bcd (EdOperations.cs:2749): each byte as two characters by ValueToBcd (EdiabasNet.cs:7303):
/// a nibble 0 to 9 as its digit, above 9 as '*'. SetStringData.
pub fn y2bcd(m: *Machine, ins: *const Instruction) OpError!void {
    _ = try register(m, &ins.a0, "OpY2bcd: Invalid type");
    const data = try ins.a1.array(m);
    workClear(m);
    for (data) |b| {
        for ([_]u8{ b >> 4, b & 0x0F }) |nibble| {
            try m.work.append(m.arena, if (nibble > 9) '*' else '0' + nibble);
        }
    }
    try ins.a0.setString(m, m.work.items);
}

/// OpY2Hex (EdOperations.cs:2766): each byte as "{0:X02}", two upper-case hex digits.
/// SetStringData (no NUL is added to an empty text).
pub fn y2hex(m: *Machine, ins: *const Instruction) OpError!void {
    _ = try register(m, &ins.a0, "OpY2hex: Invalid type");
    const data = try ins.a1.array(m);
    workClear(m);
    const hex = "0123456789ABCDEF";
    for (data) |b| try m.work.appendSlice(m.arena, &.{ hex[b >> 4], hex[b & 0x0F] });
    try ins.a0.setString(m, m.work.items);
}

/// The value fix2hex, fix2dez and ufix2dez format: the length is 1 for a string operand (one
/// byte of it), else the operand's own (1, 2 or 4); the value is GetValueData(len).
const Fixed = struct { value: u32, len: u32 };

fn fixedValue(m: *Machine, a1: *const Operand) OpError!Fixed {
    const len: u32 = if (a1.isArrayType()) 1 else try a1.dataLen(m, false);
    return .{ .value = try a1.valueLen(m, len), .len = len };
}

/// OpFix2Hex (EdOperations.cs:750): "0x{0:X02}", "0x{0:X04}" or "0x{0:X08}" by the length (see
/// fixedValue). SetStringData. Flags untouched.
pub fn fix2hex(m: *Machine, ins: *const Instruction) OpError!void {
    _ = try register(m, &ins.a0, "OpFix2hex: Invalid type");
    const f = try fixedValue(m, &ins.a1);
    var buf: [16]u8 = undefined;
    const text = switch (f.len) {
        1 => std.fmt.bufPrint(&buf, "0x{X:0>2}", .{f.value}),
        2 => std.fmt.bufPrint(&buf, "0x{X:0>4}", .{f.value}),
        4 => std.fmt.bufPrint(&buf, "0x{X:0>8}", .{f.value}),
        else => return m.fail("OpFix2hex: Invalid length"),
    } catch return m.fail("OpFix2hex: Invalid length");
    try ins.a0.setString(m, text);
}

/// OpFix2Dez (EdOperations.cs:687): "{0}" of the value as SByte, Int16 or Int32 by the length
/// (see fixedValue). SetStringData. Flags untouched.
pub fn fix2dez(m: *Machine, ins: *const Instruction) OpError!void {
    _ = try register(m, &ins.a0, "OpFix2dez: Invalid type");
    const f = try fixedValue(m, &ins.a1);
    const v: i32 = switch (f.len) {
        1 => @as(i8, @bitCast(@as(u8, @truncate(f.value)))),
        2 => @as(i16, @bitCast(@as(u16, @truncate(f.value)))),
        4 => @bitCast(f.value),
        else => return m.fail("OpFix2dez: Invalid length"),
    };
    var buf: [16]u8 = undefined;
    // At most 11 bytes: the buffer always holds it.
    try ins.a0.setString(m, std.fmt.bufPrint(&buf, "{d}", .{v}) catch return m.fail("OpFix2dez: Invalid length"));
}

/// OpUfix2Dez (EdOperations.cs:2684): "{0}" of the value as Byte, UInt16 or UInt32 by the length
/// (see fixedValue). SetStringData. Flags untouched.
pub fn ufix2dez(m: *Machine, ins: *const Instruction) OpError!void {
    _ = try register(m, &ins.a0, "OpUfix2dez: Invalid type");
    const f = try fixedValue(m, &ins.a1);
    const v: u32 = switch (f.len) {
        1 => f.value & 0xFF,
        2 => f.value & 0xFFFF,
        4 => f.value,
        else => return m.fail("OpUfix2dez: Invalid length"),
    };
    var buf: [16]u8 = undefined;
    // At most 10 bytes: the buffer always holds it.
    try ins.a0.setString(m, std.fmt.bufPrint(&buf, "{d}", .{v}) catch return m.fail("OpUfix2dez: Invalid length"));
}

/// OpFix2Flt (EdOperations.cs:718): GetValueData() (a string is upstream's failure: bytes read
/// with length 0), then by the operand's own length as SByte, Int16 or Int32, as a double.
/// Flags untouched.
pub fn fix2flt(m: *Machine, ins: *const Instruction) OpError!void {
    _ = try register(m, &ins.a0, "OpFix2flt: Invalid type");
    const value = try ins.a1.value(m);
    const len = try ins.a1.dataLen(m, false);
    const result: f64 = switch (len) {
        1 => @floatFromInt(@as(i8, @bitCast(@as(u8, @truncate(value))))),
        2 => @floatFromInt(@as(i16, @bitCast(@as(u16, @truncate(value))))),
        4 => @floatFromInt(@as(i32, @bitCast(value))),
        else => return m.fail("OpFix2flt: Invalid length"),
    };
    try ins.a0.setFloat(m, result);
}

/// OpSetflt (EdOperations.cs:2106): _floatPrecision = the value, unchecked (flt2a checks it).
pub fn setflt(m: *Machine, ins: *const Instruction) OpError!void {
    m.float_precision = try ins.a0.value(m);
}

/// OpFlt2A (EdOperations.cs:781): RoundToSignificantDigits(value, _floatPrecision)
/// (EdiabasNet.cs:7186), "{0}" of it (numbers.doubleToString: shortest round-trip digits,
/// exponent form from 1E+17 and below 1E-04), then the text is cut just after its
/// precision-th digit, counting every digit: a leading 0 ("0.1" at 1 is "0") and the exponent's
/// ("-1.5E+300" at 4 is "-1.5E+30"), and a whole number longer than the precision loses its
/// last digits (1e15 at 15 is "100000000000000"; 1235.6789 at 3 rounds to 1240, "124"). The
/// rounding's own arithmetic can leave the value inexact: 1235.6789 at 15 is
/// 1235.6788999999999, cut to "1235.67889999999" (dotnet 10). Quirks: 0 and -0 are 0 ("0") before
/// anything else; for any other value (NaN and the infinities too) a precision above 15 (or one
/// of 2^31 and up, negative as upstream's (int) cast) is Math.Round's ArgumentOutOfRangeException:
/// the job fails (fix_core's CORE_FLOATS_ERR). Precision 0 keeps the first digit. NaN and the
/// infinities print "NaN" (an infinity rounds to NaN). SetStringData.
pub fn flt2a(m: *Machine, ins: *const Instruction) OpError!void {
    _ = try register(m, &ins.a0, "OpFlt2a: Invalid type");
    const value = try ins.a1.float(m);
    const precision = m.float_precision;
    if (value != 0 and precision > 15) return m.fail(rounding_digits);
    const rounded = numbers.roundToSignificantDigits(value, precision);
    var buf: [32]u8 = undefined;
    const text = numbers.doubleToString(&buf, rounded);
    var digits: u32 = 0;
    const end = for (text, 0..) |c, pos| {
        if (std.ascii.isDigit(c)) {
            digits += 1;
            if (digits >= precision) break pos + 1;
        }
    } else text.len;
    try ins.a0.setString(m, text[0..end]);
}

/// OpFlt2Fix (EdOperations.cs:811): (EdValueType)value, which on .NET 9 and later saturates:
/// toward zero, NaN and anything at or below 0 give 0, 2^32 and up (+infinity too) give
/// $FFFFFFFF (numbers.toUInt32). Written as a uint (one byte through an index), V cleared, Z and
/// S of the 32-bit result whatever the target's width, C left alone.
pub fn flt2fix(m: *Machine, ins: *const Instruction) OpError!void {
    _ = try register(m, &ins.a0, "OpFlt2fix: Invalid type");
    const result = numbers.toUInt32(try ins.a1.float(m));
    try ins.a0.setValue(m, result);
    m.flags.overflow = false;
    try updateFlags(m, result, 4);
}

/// The body of OpFlt2Y4 (EdOperations.cs:827) and OpFlt2Y8 (:870): the target's register's
/// string (Register.GetArrayData: a register that is not a string fails), the index
/// `(EdValueType)arg0.OpData2` (an index-and-length mode's index, its length not looked at; a
/// plain string register has none, a NullReferenceException; a register index is an invalid
/// cast). Index plus size past ArrayMaxSize is SetError(BIP_0001) and nothing is written. Else
/// the string is zero-extended to the end and the value's little-endian IEEE bytes (`(Single)`
/// for flt2y4: rounded, an overflow is an infinity; the catch around it is dead code) are copied
/// at the index; the string's length becomes the larger of its own and the end. Flags untouched.
fn floatToBytes(m: *Machine, ins: *const Instruction, comptime message: []const u8, comptime T: type) OpError!void {
    const r = try register(m, &ins.a0, message);
    const current = try r.array(m, false);
    const start = try ops_core.castValue(m, ins.a0.data2);
    const size = @sizeOf(T);
    // start is a 16-bit immediate from decode, so the uint sum never wraps.
    const end = @as(u64, start) + size;
    if (end > m.arrayMaxSize()) return m.setError(errors.bip_0001);
    workClear(m);
    try m.work.appendSlice(m.arena, current);
    if (m.work.items.len < end) try m.work.appendNTimes(m.arena, 0, @intCast(end - m.work.items.len)); // end <= ArrayMaxSize
    const value = try ins.a1.float(m);
    const Bits = std.meta.Int(.unsigned, @bitSizeOf(T));
    const bits: Bits = @bitCast(@as(T, @floatCast(value)));
    std.mem.writeInt(Bits, m.work.items[start..][0..size], bits, .little);
    try r.setArray(m, m.work.items, false);
}

/// OpFlt2Y4 (EdOperations.cs:827): see floatToBytes; a single: 1e300 is +infinity, $7F800000.
pub fn flt2y4(m: *Machine, ins: *const Instruction) OpError!void {
    return floatToBytes(m, ins, "OpFlt2y4: Invalid type", f32);
}

/// OpFlt2Y8 (EdOperations.cs:870): see floatToBytes; the double's own eight bytes.
pub fn flt2y8(m: *Machine, ins: *const Instruction) OpError!void {
    return floatToBytes(m, ins, "OpFlt2y8: Invalid type", f64);
}

/// The body of OpY42Flt (EdOperations.cs:2715) and OpY82Flt (:2732): the operand's bytes
/// (an index reads from there to the buffer's end) as a little-endian single or double,
/// BitConverter.ToSingle or ToDouble at 0: fewer bytes than that is its exception. A single
/// widens exactly. Flags untouched.
fn bytesToFloat(m: *Machine, ins: *const Instruction, comptime message: []const u8, comptime T: type) OpError!void {
    _ = try register(m, &ins.a0, message);
    const data = try ins.a1.array(m);
    const size = @sizeOf(T);
    if (data.len == 0) return m.fail("Index was out of range. Must be non-negative and less than the size of the collection.");
    if (data.len < size) return m.fail("The array starting from the specified index is not long enough to read a value of the specified type.");
    const Bits = std.meta.Int(.unsigned, @bitSizeOf(T));
    const value: T = @bitCast(std.mem.readInt(Bits, data[0..size], .little));
    try ins.a0.setFloat(m, value);
}

/// OpY42Flt (EdOperations.cs:2715): see bytesToFloat. Upstream's message is "Opy42flt".
pub fn y42flt(m: *Machine, ins: *const Instruction) OpError!void {
    return bytesToFloat(m, ins, "Opy42flt: Invalid type", f32);
}

/// OpY82Flt (EdOperations.cs:2732): see bytesToFloat.
pub fn y82flt(m: *Machine, ins: *const Instruction) OpError!void {
    return bytesToFloat(m, ins, "OpY82flt: Invalid type", f64);
}

const FloatOp = enum { add, sub, mul, div };

/// The body of OpFadd (EdOperations.cs:615), OpFsub (:931), OpFmul (:903) and OpFdiv (:659):
/// both registers' doubles, the IEEE result (x/0 is an infinity, 0/0 NaN: no exception); a
/// result that is an infinity or NaN is SetError(BIP_0011), and when trap bit 8 is masked the
/// result is stored. Quirk: unmasked, SetError is called twice (its exception is caught by the
/// opcode's own catch, which calls it again): two "SetError" trace lines, then the job ends
/// (corpus a's results11, TEST_FSUB_FLAGS and its three siblings). Flags untouched.
fn floatOp(m: *Machine, ins: *const Instruction, comptime message: []const u8, comptime op: FloatOp) OpError!void {
    _ = try register(m, &ins.a0, message);
    const val0 = try ins.a0.float(m);
    const val1 = try ins.a1.float(m);
    const result = switch (op) {
        .add => val0 + val1,
        .sub => val0 - val1,
        .mul => val0 * val1,
        .div => val0 / val1,
    };
    if (!std.math.isFinite(result)) {
        // Upstream calls SetError inside its try: unmasked, the EdiabasNetException it throws is
        // caught by the catch (Exception) below it, which calls SetError again, and that one
        // ends the job. So the trace shows two SetError lines.
        m.setError(errors.bip_0011) catch |e| switch (e) {
            error.Raised => try m.setError(errors.bip_0011),
            else => return e,
        };
    }
    try ins.a0.setFloat(m, result);
}

/// OpFadd (EdOperations.cs:615): see floatOp. Upstream's message has no colon.
pub fn fadd(m: *Machine, ins: *const Instruction) OpError!void {
    return floatOp(m, ins, "OpFadd Invalid type", .add);
}

/// OpFsub (EdOperations.cs:931): see floatOp.
pub fn fsub(m: *Machine, ins: *const Instruction) OpError!void {
    return floatOp(m, ins, "OpFsub: Invalid type", .sub);
}

/// OpFmul (EdOperations.cs:903): see floatOp.
pub fn fmul(m: *Machine, ins: *const Instruction) OpError!void {
    return floatOp(m, ins, "OpFmul: Invalid type", .mul);
}

/// OpFdiv (EdOperations.cs:659): see floatOp.
pub fn fdiv(m: *Machine, ins: *const Instruction) OpError!void {
    return floatOp(m, ins, "OpFdiv: Invalid type", .div);
}

/// OpFcomp (EdOperations.cs:642): no register check. C set when val0 - val1 is an infinity or
/// NaN, else left alone; Z = (val0 == val1), S = (val0 < val1) (both false for a NaN), V cleared.
pub fn fcomp(m: *Machine, ins: *const Instruction) OpError!void {
    const val0 = try ins.a0.float(m);
    const val1 = try ins.a1.float(m);
    if (!std.math.isFinite(val0 - val1)) m.flags.carry = true;
    m.flags.zero = val0 == val1;
    m.flags.sign = val0 < val1;
    m.flags.overflow = false;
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

/// The text a string register holds, NUL included.
fn textOf(t: *TestRig, r: u8) []const u8 {
    return t.content(r);
}

test "a2fix clamps to 32 bits as OpA2Fix does" {
    // OpA2Fix (EdOperations.cs:22): StringToValue, then below Int32.MinValue is MinValue and
    // above Int32.MaxValue is $FFFFFFFF. fix_core's CORE_A2FIX (fixtures-offline.jsonl, as
    // ergl): 2147483647, -1, -1, -2147483648, 2147483647, -1, 5, 12, 0, 0; and corpus a's
    // results16 (trace-offline: "123456789123456789" is $FFFFFFFF, "-123456789123456789"
    // $80000000, "0xFFFFFFFFF" $FFFFFFFF, "12.78" $C, "1234,567" $4D2, "invalid" 0).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const Case = struct { text: []const u8, want: u32 };
    for ([_]Case{
        .{ .text = "2147483647", .want = 0x7FFFFFFF },
        .{ .text = "2147483648", .want = 0xFFFFFFFF },
        .{ .text = "4294967296", .want = 0xFFFFFFFF },
        .{ .text = "-2147483649", .want = 0x80000000 },
        .{ .text = "0x7FFFFFFF", .want = 0x7FFFFFFF },
        .{ .text = "0xFFFFFFFF", .want = 0xFFFFFFFF },
        .{ .text = "0y101", .want = 5 },
        .{ .text = " 12 ", .want = 12 },
        .{ .text = "12abc", .want = 0 },
        .{ .text = "", .want = 0 },
        .{ .text = "123456789123456789", .want = 0xFFFFFFFF },
        .{ .text = "-123456789123456789", .want = 0x80000000 },
        .{ .text = "0xFFFFFFFFF", .want = 0xFFFFFFFF },
        .{ .text = "-5", .want = 0xFFFFFFFB },
        .{ .text = "12.78", .want = 12 },
        .{ .text = "1234,567", .want = 0x4D2 },
        .{ .text = "0xabcd", .want = 0xABCD },
        .{ .text = "invalid", .want = 0 },
    }) |c| {
        var a: best_asm.Asm = .init(arena.allocator());
        const t = try rigOf(a.op("a2fix", .{ .reg_l = reg.L1 }, .{ .reg_s = reg.S0 }));
        defer t.destroy();
        try t.s(reg.S0, try std.fmt.allocPrint(arena.allocator(), "{s}\x00", .{c.text}));
        // Z, S and V cleared; C left alone.
        t.m.flags = .{ .carry = true, .zero = true, .sign = true, .overflow = true };
        errdefer std.debug.print("a2fix \"{s}\"\n", .{c.text});
        try step(t, a2fix);
        try testing.expectEqual(c.want, try regValue(t, reg.L1));
        try testing.expectEqual(@as(u32, C), t.m.flags.toValue());
    }
    // A byte register takes the low byte; an immediate target is upstream's Invalid type.
    var a: best_asm.Asm = .init(arena.allocator());
    const t = try rigOf(a.op("a2fix", .{ .reg_ab = reg.B0 }, .{ .imm_str = "0x1234\x00" })
        .op("a2fix", .{ .imm8 = 1 }, .{ .imm_str = "1\x00" }));
    defer t.destroy();
    try step(t, a2fix);
    try testing.expectEqual(0x34, try regValue(t, reg.B0));
    try testing.expectError(error.Failed, step(t, a2fix));
    try testing.expectEqualStrings("OpA2fix: Invalid type", t.m.failure);
}

test "a2flt: double.Parse's value; text that is not a number is 0, and raises BIP_0011 only when CompatMode is 0" {
    // OpA2Flt (EdOperations.cs:45): StringToFloat; on IsMinVersion760 an invalid text raises
    // BIP_0011 unless the CompatMode config property is not 0, and upstream sets it to "1"
    // (EdiabasNet.cs:3245), so the reference stores 0. Values: corpus a and fix_core's a2flt lines.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const Case = struct { text: []const u8, want: f64 };
    for ([_]Case{
        .{ .text = " 1235.6789", .want = 1235.6789 },
        .{ .text = "-1.5e300", .want = -1.5e300 },
        .{ .text = "1e-5", .want = 1e-5 },
        .{ .text = "4294967296.0", .want = 4294967296.0 },
        .{ .text = "0,5", .want = 0.5 }, // ',' read as '.'
        .{ .text = "abc", .want = 0 },
    }) |c| {
        var a: best_asm.Asm = .init(arena.allocator());
        const t = try rigOf(a.op("a2flt", .{ .reg_s = reg.F2 }, .{ .reg_s = reg.S0 }));
        defer t.destroy();
        try t.s(reg.S0, try std.fmt.allocPrint(arena.allocator(), "{s}\x00", .{c.text}));
        t.m.floats[2] = 99;
        try step(t, a2flt);
        try testing.expectEqual(c.want, t.m.floats[2]);
    }
    var a: best_asm.Asm = .init(arena.allocator());
    const t = try rigOf(a.op("a2flt", .{ .reg_s = reg.F2 }, .{ .imm_str = "x1\x00" }));
    defer t.destroy();
    t.m.compat_mode = 0;
    t.m.floats[2] = 99;
    t.m.trap_mask = 0xFFFFFFFF; // RaiseError: the mask does not stop it
    try testing.expectError(error.Raised, step(t, a2flt));
    try testing.expectEqual(errors.bip_0011, t.m.raised);
    try testing.expectEqual(99, t.m.floats[2]);
}

test "fix2flt: the operand's own width, signed (EdOperations.cs:718)" {
    // fix_core's FIX2FLT_*: #$FF.B -1, #$8000.I -32768, #$80000000.L -2147483648, B0 $80 -128,
    // L4 $7FFFFFFF 2147483647.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    const t = try rigOf(a.op("fix2flt", .{ .reg_s = reg.F0 }, .{ .imm8 = 0xFF })
        .op("fix2flt", .{ .reg_s = reg.F0 }, .{ .imm16 = 0x8000 })
        .op("fix2flt", .{ .reg_s = reg.F0 }, .{ .imm32 = 0x80000000 })
        .op("fix2flt", .{ .reg_s = reg.F0 }, .{ .reg_ab = reg.B0 })
        .op("fix2flt", .{ .reg_s = reg.F0 }, .{ .reg_l = reg.L1 })
        .op("fix2flt", .{ .reg_s = reg.F0 }, .{ .reg_s = reg.S1 }));
    defer t.destroy();
    try t.setReg(reg.B0, 0x80);
    try t.setReg(reg.L1, 0x7FFFFFFF);
    t.m.flags = .{ .carry = true, .zero = true };
    for ([_]f64{ -1, -32768, -2147483648, -128, 2147483647 }) |want| {
        try step(t, fix2flt);
        try testing.expectEqual(want, t.m.floats[0]);
    }
    try testing.expectEqual(machine.Flags{ .carry = true, .zero = true }, t.m.flags);
    // A string: GetValueData() reads bytes with length 0, upstream's failure.
    try t.s(reg.S1, "AB");
    try testing.expectError(error.Failed, step(t, fix2flt));
    try testing.expectEqualStrings("Operand.GetValueData: Invalid data length", t.m.failure);
}

test "fix2hex, fix2dez and ufix2dez: the width of a value, one byte of a string (EdOperations.cs:750, :687, :2684)" {
    // Corpus a's results10 (trace-offline): #$12345678.L "0x12345678", #$1234.I "0x1234",
    // #$12.B "0x12", S2[#$1] "0x34"; #$F8A432EB.L "-123456789" and "4171510507", #$CFC7.I
    // "-12345" and "53191", #$F4.B "-12" and "244", S2[#$1] ($82) "-126" and "130".
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const Case = struct { arg: best_asm.Arg, hex: []const u8, dez: []const u8, udez: []const u8 };
    for ([_]Case{
        .{ .arg = .{ .imm32 = 0xF8A432EB }, .hex = "0xF8A432EB", .dez = "-123456789", .udez = "4171510507" },
        .{ .arg = .{ .imm16 = 0xCFC7 }, .hex = "0xCFC7", .dez = "-12345", .udez = "53191" },
        .{ .arg = .{ .imm8 = 0xF4 }, .hex = "0xF4", .dez = "-12", .udez = "244" },
        .{ .arg = .{ .imm8 = 0x05 }, .hex = "0x05", .dez = "5", .udez = "5" },
        .{ .arg = .{ .imm32 = 0 }, .hex = "0x00000000", .dez = "0", .udez = "0" },
        .{ .arg = .{ .idx_imm = .{ .r = reg.S2, .idx = 1 } }, .hex = "0x82", .dez = "-126", .udez = "130" },
        .{ .arg = .{ .reg_s = reg.S2 }, .hex = "0x12", .dez = "18", .udez = "18" },
        .{ .arg = .{ .reg_i = reg.I3 }, .hex = "0x8000", .dez = "-32768", .udez = "32768" },
    }) |c| {
        var a: best_asm.Asm = .init(arena.allocator());
        const t = try rigOf(a.op("fix2hex", .{ .reg_s = reg.S0 }, c.arg)
            .op("fix2dez", .{ .reg_s = reg.S0 }, c.arg)
            .op("ufix2dez", .{ .reg_s = reg.S0 }, c.arg));
        defer t.destroy();
        try t.s(reg.S2, "\x12\x82\x83\x84");
        try t.setReg(reg.I3, 0x8000);
        t.m.flags = .{ .carry = true, .sign = true };
        try step(t, fix2hex);
        try testing.expectEqualStrings(try std.fmt.allocPrint(arena.allocator(), "{s}\x00", .{c.hex}), textOf(t, reg.S0));
        try step(t, fix2dez);
        try testing.expectEqualStrings(try std.fmt.allocPrint(arena.allocator(), "{s}\x00", .{c.dez}), textOf(t, reg.S0));
        try step(t, ufix2dez);
        try testing.expectEqualStrings(try std.fmt.allocPrint(arena.allocator(), "{s}\x00", .{c.udez}), textOf(t, reg.S0));
        try testing.expectEqual(machine.Flags{ .carry = true, .sign = true }, t.m.flags);
    }
    // An empty string's byte reads as 0 (GetValueData(1) zero-extends).
    var a: best_asm.Asm = .init(arena.allocator());
    const t = try rigOf(a.op("fix2dez", .{ .reg_s = reg.S0 }, .{ .reg_s = reg.S2 })
        .op("fix2hex", .{ .reg_l = reg.L0 }, .{ .imm8 = 1 }));
    defer t.destroy();
    try step(t, fix2dez);
    try testing.expectEqualStrings("0\x00", textOf(t, reg.S0));
    // A value register as the target: SetStringData's address-mode failure.
    try testing.expectError(error.Failed, step(t, fix2hex));
    try testing.expectEqualStrings("Operand.SetArrayData: Invalid address mode", t.m.failure);
}

test "flt2a: precision set by setflt, the digit cut upstream makes" {
    // OpFlt2A (EdOperations.cs:781): RoundToSignificantDigits(value, precision), "{0}" of it,
    // then the text cut after its precision-th digit, counting every digit (a leading 0 and the
    // exponent's too). fix_core's CORE_FLOATS (fixtures-offline.jsonl) and corpus a's results11
    // (1235.6789 at 5, 3 and 6: "1235.7", "124", "-1235.68"). OpSetflt (EdOperations.cs:2106)
    // stores the value unchecked.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const Case = struct { v: f64, p: u8, want: []const u8 };
    const cases = [_]Case{
        .{ .v = 0, .p = 1, .want = "0" },                         .{ .v = 0, .p = 17, .want = "0" },
        .{ .v = -0.0, .p = 4, .want = "0" },                      .{ .v = -0.0, .p = 17, .want = "0" },
        .{ .v = 0.1, .p = 1, .want = "0" },                       .{ .v = 0.1, .p = 4, .want = "0.1" },
        .{ .v = 0.1, .p = 15, .want = "0.1" },                    .{ .v = 1.0 / 3.0, .p = 1, .want = "0" },
        .{ .v = 1.0 / 3.0, .p = 4, .want = "0.333" },             .{ .v = 1.0 / 3.0, .p = 8, .want = "0.3333333" },
        .{ .v = 1.0 / 3.0, .p = 15, .want = "0.33333333333333" }, .{ .v = 123456.789, .p = 1, .want = "1" },
        .{ .v = 123456.789, .p = 4, .want = "1235" },             .{ .v = 123456.789, .p = 8, .want = "123456.79" },
        .{ .v = 123456.789, .p = 15, .want = "123456.789" },      .{ .v = 1e15, .p = 4, .want = "1000" },
        .{ .v = 1e15, .p = 15, .want = "100000000000000" },       .{ .v = 1e16, .p = 8, .want = "10000000" },
        .{ .v = 1e16, .p = 15, .want = "100000000000000" },       .{ .v = 1e-5, .p = 1, .want = "1" },
        .{ .v = 1e-5, .p = 4, .want = "1E-05" },                  .{ .v = 1e-7, .p = 15, .want = "1E-07" },
        .{ .v = 1e20, .p = 1, .want = "1" },                      .{ .v = 1e20, .p = 4, .want = "1E+20" },
        .{ .v = -1.5e300, .p = 1, .want = "-2" },                 .{ .v = -1.5e300, .p = 4, .want = "-1.5E+30" },
        .{ .v = -1.5e300, .p = 8, .want = "-1.5E+300" },          .{ .v = 1235.6789, .p = 5, .want = "1235.7" },
        .{ .v = 1235.6789, .p = 3, .want = "124" },               .{ .v = -1235.6789, .p = 6, .want = "-1235.68" },
        // Precision 0: rounded to no significant digit (0) and the first digit ends the text.
        // NaN and infinity have no digit to count (RoundToSignificantDigits of an infinity is NaN).
        .{ .v = 1235.6789, .p = 0, .want = "0" },
        // The rounding's arithmetic leaves 1235.6788999999999 (measured on dotnet 10), then cut.
                        .{ .v = 1235.6789, .p = 15, .want = "1235.67889999999" },
        .{ .v = std.math.nan(f64), .p = 4, .want = "NaN" },       .{ .v = std.math.inf(f64), .p = 4, .want = "NaN" },
    };
    for (cases) |c| {
        var a: best_asm.Asm = .init(arena.allocator());
        const t = try rigOf(a.op("setflt", .{ .imm8 = c.p }, .none).op("flt2a", .{ .reg_s = reg.S1 }, .{ .reg_s = reg.F0 }));
        defer t.destroy();
        t.m.floats[0] = c.v;
        errdefer std.debug.print("flt2a {d} at {d}\n", .{ c.v, c.p });
        try step(t, setflt);
        try testing.expectEqual(c.p, t.m.float_precision);
        try step(t, flt2a);
        try testing.expectEqualStrings(try std.fmt.allocPrint(arena.allocator(), "{s}\x00", .{c.want}), textOf(t, reg.S1));
    }
}

test "quirk: flt2a above precision 15 fails for any value but zero, as Math.Round throws (EdiabasNet.cs:7186)" {
    // RoundToSignificantDigits returns 0 for 0 (and -0) before Math.Round, which takes at most
    // 15 digits and throws ArgumentOutOfRangeException otherwise: fix_core's CORE_FLOATS_ERR
    // ends "failed" (SYS-0000) at its flt2a of 0.1 at precision 17. A precision of 2^31 or more
    // is negative as upstream's (int) cast, and fails too.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    for ([_]u32{ 16, 17, 0x80000000, 0xFFFFFFFF }) |p| {
        for ([_]f64{ 0.1, -2, std.math.nan(f64), std.math.inf(f64) }) |v| {
            var a: best_asm.Asm = .init(arena.allocator());
            const t = try rigOf(a.op("flt2a", .{ .reg_s = reg.S1 }, .{ .reg_s = reg.F0 }));
            defer t.destroy();
            try t.s(reg.S1, "old\x00");
            t.m.float_precision = p;
            t.m.floats[0] = v;
            try testing.expectError(error.Failed, step(t, flt2a));
            try testing.expectEqualStrings("Rounding digits must be between 0 and 15, inclusive.", t.m.failure);
            try testing.expectEqualStrings("old\x00", textOf(t, reg.S1));
        }
    }
}

test "flt2fix of NaN, infinity and a value beyond 32 bits saturates as .NET 10's (uint) cast" {
    // OpFlt2Fix (EdOperations.cs:811): (EdValueType)value, V cleared, Z and S of the 32-bit
    // result, C left alone. fix_core's CORE_FLOATS: 2.5 2 (flags 0), -2.5 0 (Z), 2^32
    // 4294967295 (S), -1 0 (Z), NaN 0, +inf 4294967295, -inf 0.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const Case = struct { v: f64, want: u32, f: u32 };
    for ([_]Case{
        .{ .v = 2.5, .want = 2, .f = 0 },
        .{ .v = -2.5, .want = 0, .f = Z },
        .{ .v = 4294967296.0, .want = 0xFFFFFFFF, .f = S },
        .{ .v = 4294967295.9, .want = 0xFFFFFFFF, .f = S },
        .{ .v = -1.0, .want = 0, .f = Z },
        .{ .v = -0.9, .want = 0, .f = Z },
        .{ .v = std.math.nan(f64), .want = 0, .f = Z },
        .{ .v = std.math.inf(f64), .want = 0xFFFFFFFF, .f = S },
        .{ .v = -std.math.inf(f64), .want = 0, .f = Z },
        .{ .v = 1e300, .want = 0xFFFFFFFF, .f = S },
    }) |c| {
        var a: best_asm.Asm = .init(arena.allocator());
        const t = try rigOf(a.op("flt2fix", .{ .reg_l = reg.L1 }, .{ .reg_s = reg.F0 }));
        defer t.destroy();
        t.m.floats[0] = c.v;
        t.m.flags = .{ .carry = true, .zero = true, .sign = true, .overflow = true };
        errdefer std.debug.print("flt2fix {d}\n", .{c.v});
        try step(t, flt2fix);
        try testing.expectEqual(c.want, try regValue(t, reg.L1));
        try testing.expectEqual(c.f | C, t.m.flags.toValue());
    }
    // A byte target takes the low byte, but the flags are the 32-bit result's.
    var a: best_asm.Asm = .init(arena.allocator());
    const t = try rigOf(a.op("flt2fix", .{ .reg_ab = reg.B0 }, .{ .reg_s = reg.F0 }));
    defer t.destroy();
    t.m.floats[0] = 256;
    try step(t, flt2fix);
    try testing.expectEqual(0, try regValue(t, reg.B0));
    try testing.expectEqual(@as(u32, 0), t.m.flags.toValue());
}

test "fadd, fsub, fmul and fdiv: the IEEE result; one not finite is SetError BIP_0011, stored when masked" {
    // EdOperations.cs:615, :931, :903, :659. Corpus a's results11 and fix_core's FADD
    // 0.43333333333333335, FMUL 0.03333333333333333, FMUL_INF and FADD_INF Infinity (trap bit 8).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const Case = struct { mn: []const u8, h: run.Handler, v0: f64, v1: f64, want: f64 };
    for ([_]Case{
        .{ .mn = "fadd", .h = fadd, .v0 = 0.1, .v1 = 1.0 / 3.0, .want = 0.43333333333333335 },
        .{ .mn = "fmul", .h = fmul, .v0 = 0.1, .v1 = 1.0 / 3.0, .want = 0.03333333333333333 },
        .{ .mn = "fsub", .h = fsub, .v0 = 2.4, .v1 = 4.5, .want = 2.4 - 4.5 },
        .{ .mn = "fdiv", .h = fdiv, .v0 = 1, .v1 = 3, .want = 1.0 / 3.0 },
        .{ .mn = "fadd", .h = fadd, .v0 = 1e308, .v1 = 1e308, .want = std.math.inf(f64) },
        .{ .mn = "fmul", .h = fmul, .v0 = 1e200, .v1 = 1e200, .want = std.math.inf(f64) },
        .{ .mn = "fsub", .h = fsub, .v0 = -1.2e308, .v1 = 1.3e308, .want = -std.math.inf(f64) },
    }) |c| {
        var a: best_asm.Asm = .init(arena.allocator());
        const t = try rigOf(a.op(c.mn, .{ .reg_s = reg.F2 }, .{ .reg_s = reg.F3 }));
        defer t.destroy();
        t.m.floats[2] = c.v0;
        t.m.floats[3] = c.v1;
        t.m.trap_mask = 1 << 8;
        t.m.flags = .{ .carry = true, .sign = true };
        errdefer std.debug.print("{s} {d} {d}\n", .{ c.mn, c.v0, c.v1 });
        try step(t, c.h);
        try testing.expectEqual(c.want, t.m.floats[2]);
        try testing.expectEqual(c.v1, t.m.floats[3]);
        try testing.expectEqual(@as(i32, if (std.math.isFinite(c.want)) -1 else 8), t.m.trap_bit);
        try testing.expectEqual(machine.Flags{ .carry = true, .sign = true }, t.m.flags);
    }
    // Unmasked, the SetError raises, its exception is caught by the opcode's own catch, which
    // calls SetError again: two lines, as corpus a's results11 (TEST_FSUB_FLAGS: fsub of 1.2e308
    // and -1.3e308) shows; nothing is stored.
    var a: best_asm.Asm = .init(arena.allocator());
    const t = try rigOf(a.op("fmul", .{ .reg_s = reg.F2 }, .{ .reg_s = reg.F2 })
        .op("fadd", .{ .imm8 = 1 }, .{ .reg_s = reg.F2 })
        .op("fadd", .{ .reg_l = reg.L0 }, .{ .reg_s = reg.F2 }));
    defer t.destroy();
    var out: std.Io.Writer.Allocating = .init(arena.allocator());
    t.m.trace = &out.writer;
    t.m.floats[2] = 1e200;
    try testing.expectError(error.Raised, step(t, fmul));
    try testing.expectEqual(errors.bip_0011, t.m.raised);
    try testing.expectEqual(1e200, t.m.floats[2]);
    try testing.expectEqualStrings("SetError: EDIABAS_BIP_0011\nSetError: EDIABAS_BIP_0011\n", out.written());
    t.m.trace = null;
    try testing.expectError(error.Failed, step(t, fadd));
    try testing.expectEqualStrings("OpFadd Invalid type", t.m.failure);
    try testing.expectError(error.Failed, step(t, fadd));
    try testing.expectEqualStrings("Operand.GetFloatData: Invalid data type", t.m.failure);
}

test "fdiv by zero; fcomp's flags for less, equal, greater and NaN" {
    // OpFdiv (EdOperations.cs:659): 1/0 +inf, -1/0 -inf, 0/0 NaN, each SetError BIP_0011.
    // OpFcomp (EdOperations.cs:642): Z = equal, S = less, V cleared, C set when the difference is
    // not finite and otherwise left alone. fix_core: FCOMP_LESS_FLAGS 5 (after setc),
    // FCOMP_GREATER_FLAGS 0, FCOMP_EQUAL_FLAGS 2, FCOMP_NAN_FLAGS 1 (after clrc).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const Div = struct { v0: f64, want: f64 };
    for ([_]Div{
        .{ .v0 = 1, .want = std.math.inf(f64) },
        .{ .v0 = -1, .want = -std.math.inf(f64) },
        .{ .v0 = 0, .want = std.math.nan(f64) },
    }) |c| {
        var a: best_asm.Asm = .init(arena.allocator());
        const t = try rigOf(a.op("fdiv", .{ .reg_s = reg.F2 }, .{ .reg_s = reg.F3 }));
        defer t.destroy();
        t.m.floats[2] = c.v0;
        t.m.floats[3] = 0;
        t.m.trap_mask = 1 << 8;
        try step(t, fdiv);
        if (std.math.isNan(c.want)) try testing.expect(std.math.isNan(t.m.floats[2])) else try testing.expectEqual(c.want, t.m.floats[2]);
        try testing.expectEqual(8, t.m.trap_bit);
    }
    const Cmp = struct { v0: f64, v1: f64, c: bool, f: u32 };
    const nan = std.math.nan(f64);
    const inf = std.math.inf(f64);
    for ([_]Cmp{
        .{ .v0 = 0.1, .v1 = 1.0 / 3.0, .c = true, .f = C | S },
        .{ .v0 = 1.0 / 3.0, .v1 = 0.1, .c = false, .f = 0 },
        .{ .v0 = 1.0 / 3.0, .v1 = 1.0 / 3.0, .c = false, .f = Z },
        .{ .v0 = nan, .v1 = nan, .c = false, .f = C },
        .{ .v0 = 1, .v1 = nan, .c = false, .f = C },
        .{ .v0 = inf, .v1 = inf, .c = false, .f = C | Z }, // inf - inf is NaN
        .{ .v0 = -1.2e308, .v1 = 1.3e308, .c = false, .f = C | S }, // the difference overflows
        .{ .v0 = 0.0, .v1 = -0.0, .c = false, .f = Z },
    }) |c| {
        var a: best_asm.Asm = .init(arena.allocator());
        const t = try rigOf(a.op("fcomp", .{ .reg_s = reg.F2 }, .{ .reg_s = reg.F3 }));
        defer t.destroy();
        t.m.floats[2] = c.v0;
        t.m.floats[3] = c.v1;
        t.m.flags = .{ .carry = c.c, .overflow = true };
        errdefer std.debug.print("fcomp {d} {d}\n", .{ c.v0, c.v1 });
        try step(t, fcomp);
        try testing.expectEqual(c.f, t.m.flags.toValue());
        try testing.expectEqual(-1, t.m.trap_bit);
    }
}

test "flt2y4 and flt2y8 are little-endian IEEE bytes; y42flt and y82flt read them back" {
    // EdOperations.cs:827, :870, :2715, :2732. fix_core: FLT2Y4 of 1/3 and 1e300 (a single
    // holds +inf) is AB AA AA 3E 00 00 80 7F; Y42FLT 0.3333333432674408, Y42FLT_INF Infinity,
    // {00 00 C0 7F} NaN; FLT2Y8 55 55 55 55 55 55 D5 3F 9C 75 00 88 3C E4 37 7E, read back 1/3 and
    // 1e300. Corpus a's results11: flt2y4 S0[#$2] keeps the string's other bytes and grows it.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    const t = try rigOf(a.op("flt2y4", .{ .idx_imm = .{ .r = reg.S2, .idx = 0 } }, .{ .reg_s = reg.F1 })
        .op("flt2y4", .{ .idx_imm = .{ .r = reg.S2, .idx = 4 } }, .{ .reg_s = reg.F3 })
        .op("y42flt", .{ .reg_s = reg.F0 }, .{ .reg_s = reg.S2 })
        .op("y42flt", .{ .reg_s = reg.F4 }, .{ .idx_imm = .{ .r = reg.S2, .idx = 4 } })
        .op("y42flt", .{ .reg_s = reg.F5 }, .{ .imm_str = "\x00\x00\xC0\x7F" })
        .op("flt2y8", .{ .idx_imm = .{ .r = reg.S3, .idx = 0 } }, .{ .reg_s = reg.F1 })
        .op("flt2y8", .{ .idx_imm = .{ .r = reg.S3, .idx = 8 } }, .{ .reg_s = reg.F3 })
        .op("y82flt", .{ .reg_s = reg.F0 }, .{ .reg_s = reg.S3 })
        .op("y82flt", .{ .reg_s = reg.F4 }, .{ .idx_imm = .{ .r = reg.S3, .idx = 8 } }));
    defer t.destroy();
    t.m.floats[1] = 1.0 / 3.0;
    t.m.floats[3] = 1e300;
    try step(t, flt2y4);
    try step(t, flt2y4);
    try testing.expectEqualSlices(u8, &.{ 0xAB, 0xAA, 0xAA, 0x3E, 0x00, 0x00, 0x80, 0x7F }, textOf(t, reg.S2));
    try step(t, y42flt);
    try testing.expectEqual(0.3333333432674408, t.m.floats[0]);
    try step(t, y42flt);
    try testing.expectEqual(std.math.inf(f64), t.m.floats[4]);
    try step(t, y42flt);
    try testing.expect(std.math.isNan(t.m.floats[5]));
    try step(t, flt2y8);
    try step(t, flt2y8);
    try testing.expectEqualSlices(u8, &.{ 0x55, 0x55, 0x55, 0x55, 0x55, 0x55, 0xD5, 0x3F, 0x9C, 0x75, 0x00, 0x88, 0x3C, 0xE4, 0x37, 0x7E }, textOf(t, reg.S3));
    try step(t, y82flt);
    try testing.expectEqual(1.0 / 3.0, t.m.floats[0]);
    try step(t, y82flt);
    try testing.expectEqual(1e300, t.m.floats[4]);
    try testing.expectEqual(-1, t.m.trap_bit);
}

test "flt2y4 and flt2y8 write into the string at the index, zero-filling a gap; past ArrayMaxSize is BIP_0001" {
    // results11: "\xBA\x75\x9A\xC4" then 12 $FF, flt2y4 of 1235.6789 at #$2 keeps the rest.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    const t = try rigOf(a.op("flt2y4", .{ .idx_imm = .{ .r = reg.S0, .idx = 2 } }, .{ .reg_s = reg.F1 })
        .op("flt2y8", .{ .idx_imm = .{ .r = reg.S1, .idx = 3 } }, .{ .reg_s = reg.F1 })
        .op("flt2y4", .{ .idx_imm = .{ .r = reg.S0, .idx = 1020 } }, .{ .reg_s = reg.F1 })
        .op("flt2y4", .{ .idx_imm = .{ .r = reg.S0, .idx = 1019 } }, .{ .reg_s = reg.F1 })
        .op("flt2y8", .{ .idx_imm = .{ .r = reg.S0, .idx = 1016 } }, .{ .reg_s = reg.F1 })
        .op("flt2y4", .{ .idx_imm_len_imm = .{ .r = reg.S4, .idx = 1, .len = 9 } }, .{ .reg_s = reg.F1 })
        .op("flt2y4", .{ .reg_s = reg.S4 }, .{ .reg_s = reg.F1 })
        .op("flt2y4", .{ .idx_reg = .{ .r = reg.S4, .ri = reg.B0 } }, .{ .reg_s = reg.F1 })
        .op("flt2y4", .{ .idx_imm = .{ .r = reg.L0, .idx = 0 } }, .{ .reg_s = reg.F1 })
        .op("flt2y4", .{ .imm8 = 0 }, .{ .reg_s = reg.F1 }));
    defer t.destroy();
    const m = &t.m;
    m.floats[1] = 1235.6789;
    try t.s(reg.S0, "\xBA\x75\x9A\xC4\xFF\xFF\xFF\xFF\xFF\xFF");
    try step(t, flt2y4);
    try testing.expectEqualSlices(u8, "\xBA\x75\xBA\x75\x9A\x44\xFF\xFF\xFF\xFF", textOf(t, reg.S0));
    try t.s(reg.S1, "A");
    try step(t, flt2y8);
    try testing.expectEqualSlices(u8, "A\x00\x00\x05\xC5\x8F\x31\xB7\x4E\x93\x40", textOf(t, reg.S1));
    // 1020 + 4 is past ArrayMaxSize (1023): SetError, masked: nothing written.
    m.trap_mask = 1;
    try step(t, flt2y4);
    try testing.expectEqual(0, m.trap_bit);
    try testing.expectEqual(10, textOf(t, reg.S0).len);
    m.trap_bit = -1;
    // 1019 + 4 = 1023 fits: the string grows to it.
    try step(t, flt2y4);
    try testing.expectEqual(1023, textOf(t, reg.S0).len);
    try testing.expectEqualSlices(u8, "\xBA\x75\x9A\x44", textOf(t, reg.S0)[1019..]);
    try testing.expectEqual(-1, m.trap_bit);
    // Unmasked, the SetError raises.
    m.trap_mask = 0;
    try testing.expectError(error.Raised, step(t, flt2y8));
    try testing.expectEqual(errors.bip_0001, m.raised);
    // An index-and-length mode: OpData2 is the index, the length is not looked at.
    try step(t, flt2y4);
    try testing.expectEqualSlices(u8, "\x00\xBA\x75\x9A\x44", textOf(t, reg.S4));
    // reg_s: OpData2 is null, so (EdValueType)OpData2 is a NullReferenceException; idx_reg: a
    // register there is an invalid cast; a register not a string: Register.GetArrayData's
    // failure; an immediate: the Invalid type check.
    try testing.expectError(error.Failed, step(t, flt2y4));
    try testing.expectEqualStrings("Object reference not set to an instance of an object.", m.failure);
    try testing.expectError(error.Failed, step(t, flt2y4));
    try testing.expectEqualStrings("Specified cast is not valid.", m.failure);
    try testing.expectError(error.Failed, step(t, flt2y4));
    try testing.expectEqualStrings("Register.GetArrayData: Invalid data type", m.failure);
    try testing.expectError(error.Failed, step(t, flt2y4));
    try testing.expectEqualStrings("OpFlt2y4: Invalid type", m.failure);
}

test "a NaN's payload crosses the single conversions as .NET's does: quieted, the top bits kept" {
    // Measured on dotnet 10 (arm64): BitConverter.ToSingle of {01 00 80 7F} (a signalling NaN)
    // widens to $7FF8000020000000; (float) of the double $7FF0000000000001 is $7FC00000, and of
    // .NET's double.NaN ($FFF8000000000000) $FFC00000.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    const t = try rigOf(a.op("y42flt", .{ .reg_s = reg.F0 }, .{ .imm_str = "\x01\x00\x80\x7F" })
        .op("flt2y4", .{ .idx_imm = .{ .r = reg.S1, .idx = 0 } }, .{ .reg_s = reg.F1 })
        .op("flt2y4", .{ .idx_imm = .{ .r = reg.S1, .idx = 4 } }, .{ .reg_s = reg.F2 }));
    defer t.destroy();
    t.m.floats[1] = @bitCast(@as(u64, 0x7FF0000000000001));
    t.m.floats[2] = @bitCast(@as(u64, 0xFFF8000000000000));
    try step(t, y42flt);
    try testing.expectEqual(0x7FF8000020000000, @as(u64, @bitCast(t.m.floats[0])));
    try step(t, flt2y4);
    try step(t, flt2y4);
    try testing.expectEqualSlices(u8, &.{ 0x00, 0x00, 0xC0, 0x7F, 0x00, 0x00, 0xC0, 0xFF }, textOf(t, reg.S1));
}

test "y42flt and y82flt of fewer bytes than a float are BitConverter's failure" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    const t = try rigOf(a.op("y42flt", .{ .reg_s = reg.F0 }, .{ .imm_str = "\x00\x00\x80" })
        .op("y82flt", .{ .reg_s = reg.F0 }, .{ .imm_str = "\x00\x00\x00\x00\x00\x00\xF0" })
        .op("y42flt", .{ .reg_s = reg.F0 }, .{ .imm_str = "" })
        .op("y82flt", .{ .reg_s = reg.F0 }, .{ .imm8 = 1 }));
    defer t.destroy();
    t.m.floats[0] = 7;
    // BitConverter.ToSingle and ToDouble at 0 (EdOperations.cs:2725 and :2742), measured on
    // dotnet 10: too few bytes is ArgumentException, no bytes at all ArgumentOutOfRangeException
    // (their "(Parameter …)" suffixes left out, as for every .NET message here).
    try testing.expectError(error.Failed, step(t, y42flt));
    try testing.expectEqualStrings("The array starting from the specified index is not long enough to read a value of the specified type.", t.m.failure);
    try testing.expectError(error.Failed, step(t, y82flt));
    try testing.expectEqualStrings("The array starting from the specified index is not long enough to read a value of the specified type.", t.m.failure);
    try testing.expectError(error.Failed, step(t, y42flt));
    try testing.expectEqualStrings("Index was out of range. Must be non-negative and less than the size of the collection.", t.m.failure);
    try testing.expectError(error.Failed, step(t, y82flt));
    try testing.expectEqualStrings("Operand.GetArrayData: Invalid data type", t.m.failure);
    try testing.expectEqual(7, t.m.floats[0]);
}

test "hex2y: pairs of hex digits, the odd one dropped; anything else is no bytes, and carry is always cleared" {
    // OpHex2Y (EdOperations.cs:968) over HexToByteArray (EdiabasNet.cs:7284), which catches its
    // own exception and returns no bytes, so hex2y's catch (Carry = true) is dead code. fix_core's
    // CORE_BYTES: "1A2B3" 1A 2B, "12ZZ" nothing, "abcd" AB CD, "" nothing, each with C cleared
    // after a setc. Each pair is Convert.ToByte(pair, 16): "+F" is 15, "0x" and "-1" fail.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const Case = struct { text: []const u8, want: []const u8 };
    for ([_]Case{
        .{ .text = "1A2B3", .want = "\x1A\x2B" },
        .{ .text = "12ZZ", .want = "" },
        .{ .text = "abcd", .want = "\xAB\xCD" },
        .{ .text = "", .want = "" },
        .{ .text = "1234", .want = "\x12\x34" },
        .{ .text = "+F0a", .want = "\x0F\x0A" },
        .{ .text = "0x12", .want = "" },
        .{ .text = "-112", .want = "" },
        .{ .text = "12 3", .want = "" },
        .{ .text = "+ 12", .want = "" },
    }) |c| {
        var a: best_asm.Asm = .init(arena.allocator());
        const t = try rigOf(a.op("hex2y", .{ .reg_s = reg.S1 }, .{ .reg_s = reg.S0 }));
        defer t.destroy();
        try t.s(reg.S0, try std.fmt.allocPrint(arena.allocator(), "{s}\x00", .{c.text}));
        try t.s(reg.S1, "old");
        t.m.flags = .{ .carry = true, .zero = true };
        errdefer std.debug.print("hex2y \"{s}\"\n", .{c.text});
        try step(t, hex2y);
        try testing.expectEqualSlices(u8, c.want, textOf(t, reg.S1));
        try testing.expectEqual(machine.Flags{ .zero = true }, t.m.flags);
    }
}

test "a2y: hex bytes split by space, ',' and ';'; an empty field is zeros; the text is cut, a field over a byte stops it" {
    // OpA2Y (EdOperations.cs:76). fix_core's CORE_BYTES: "12 34,56;78" 12 34 56 78, "12,,34"
    // 12 00 34, "1,  ,2" 01 00 00 00 02, "12 xyz" 12, "1 123 4" 01, "" nothing; corpus a's
    // results10: " 12,   , 34  45,ab, CD; EF, E4 ,  " and the same with "EFX" (cut at X).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const Case = struct { text: []const u8, want: []const u8 };
    for ([_]Case{
        .{ .text = "12 34,56;78", .want = "\x12\x34\x56\x78" },
        .{ .text = "12,,34", .want = "\x12\x00\x34" },
        .{ .text = "1,  ,2", .want = "\x01\x00\x00\x00\x02" },
        .{ .text = "12 xyz", .want = "\x12" },
        .{ .text = "1 123 4", .want = "\x01" },
        .{ .text = "", .want = "" },
        .{ .text = " 12,   , 34  45,ab, CD; EF, E4 ,  ", .want = "\x12\x00\x00\x00\x00\x34\x45\xAB\xCD\xEF\xE4\x00\x00\x00" },
        .{ .text = " 12,   , 34  45,ab, CD; EFX, E4 ,  ", .want = "\x12\x00\x00\x00\x00\x34\x45\xAB\xCD\xEF" },
        .{ .text = "0000000000FF,1,", .want = "\xFF\x01\x00" },
        .{ .text = "FF 100,1", .want = "\xFF" },
        .{ .text = "AB\xC4", .want = "\xAB" }, // a Windows-1252 letter outside a-f cuts too
        // Quirk: the empty test comes before the cut, so text cut to nothing is one empty field.
        .{ .text = "xyz", .want = "\x00" },
    }) |c| {
        var a: best_asm.Asm = .init(arena.allocator());
        const t = try rigOf(a.op("a2y", .{ .reg_s = reg.S1 }, .{ .reg_s = reg.S0 }));
        defer t.destroy();
        try t.s(reg.S0, try std.fmt.allocPrint(arena.allocator(), "{s}\x00", .{c.text}));
        try t.s(reg.S1, "old");
        t.m.flags = .{ .carry = true };
        errdefer std.debug.print("a2y \"{s}\"\n", .{c.text});
        try step(t, a2y);
        try testing.expectEqualSlices(u8, c.want, textOf(t, reg.S1));
        try testing.expectEqual(machine.Flags{ .carry = true }, t.m.flags);
    }
}

test "y2bcd and y2hex: two characters a byte, a nibble above 9 is '*' in BCD (EdOperations.cs:2749, :2766)" {
    // fix_core's CORE_BYTES: y2bcd {12 3A F9 A0} "123**9*0", y2hex {00 AB FF} "00ABFF", y2hex {}
    // nothing (SetStringData adds no NUL to ""); corpus a's results10: {12 34 56 A1 1B}
    // "123456*11*" and "123456A11B".
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    const t = try rigOf(a.op("y2bcd", .{ .reg_s = reg.S3 }, .{ .imm_str = "\x12\x3A\xF9\xA0" })
        .op("y2hex", .{ .reg_s = reg.S4 }, .{ .imm_str = "\x00\xAB\xFF" })
        .op("y2hex", .{ .reg_s = reg.S4 }, .{ .imm_str = "" })
        .op("y2bcd", .{ .reg_s = reg.S3 }, .{ .reg_s = reg.S3 })
        .op("y2hex", .{ .reg_s = reg.S4 }, .{ .imm8 = 1 }));
    defer t.destroy();
    try step(t, y2bcd);
    try testing.expectEqualStrings("123**9*0\x00", textOf(t, reg.S3));
    try step(t, y2hex);
    try testing.expectEqualStrings("00ABFF\x00", textOf(t, reg.S4));
    try step(t, y2hex);
    try testing.expectEqualStrings("", textOf(t, reg.S4));
    // Its own text as the source: "123**9*0\0" as bytes.
    try step(t, y2bcd);
    try testing.expectEqualStrings("3132332*2*392*3000\x00", textOf(t, reg.S3));
    try testing.expectError(error.Failed, step(t, y2hex));
    try testing.expectEqualStrings("Operand.GetArrayData: Invalid data type", t.m.failure);
}

test "every handler's first operand must be a register, as upstream checks; fcomp has no check" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const Named = struct { []const u8, run.Handler, []const u8 };
    for ([_]Named{
        .{ "a2flt", a2flt, "OpA2flt: Invalid type" },       .{ "a2fix", a2fix, "OpA2fix: Invalid type" },
        .{ "fix2flt", fix2flt, "OpFix2flt: Invalid type" }, .{ "fix2hex", fix2hex, "OpFix2hex: Invalid type" },
        .{ "fix2dez", fix2dez, "OpFix2dez: Invalid type" }, .{ "ufix2dez", ufix2dez, "OpUfix2dez: Invalid type" },
        .{ "flt2a", flt2a, "OpFlt2a: Invalid type" },       .{ "a2y", a2y, "OpA2y: Invalid type" },
        .{ "hex2y", hex2y, "OpHex2y: Invalid type" },       .{ "y2bcd", y2bcd, "OpY2bcd: Invalid type" },
        .{ "y2hex", y2hex, "OpY2hex: Invalid type" },       .{ "flt2fix", flt2fix, "OpFlt2fix: Invalid type" },
        .{ "flt2y4", flt2y4, "OpFlt2y4: Invalid type" },    .{ "flt2y8", flt2y8, "OpFlt2y8: Invalid type" },
        .{ "y42flt", y42flt, "Opy42flt: Invalid type" },    .{ "y82flt", y82flt, "OpY82flt: Invalid type" },
        .{ "fadd", fadd, "OpFadd Invalid type" },           .{ "fsub", fsub, "OpFsub: Invalid type" },
        .{ "fmul", fmul, "OpFmul: Invalid type" },          .{ "fdiv", fdiv, "OpFdiv: Invalid type" },
    }) |n| {
        var a: best_asm.Asm = .init(arena.allocator());
        const t = try rigOf(a.op(n[0], .{ .imm8 = 1 }, .{ .imm8 = 2 }).op(n[0], .none, .{ .imm8 = 2 }));
        defer t.destroy();
        try testing.expectError(error.Failed, step(t, n[1]));
        try testing.expectEqualStrings(n[2], t.m.failure);
        try testing.expectError(error.Failed, step(t, n[1]));
        try testing.expectEqualStrings("Object reference not set to an instance of an object.", t.m.failure);
    }
    // fcomp reads both as floats: an immediate is GetFloatData's failure, not a type check.
    var a: best_asm.Asm = .init(arena.allocator());
    const t = try rigOf(a.op("fcomp", .{ .imm8 = 1 }, .{ .reg_s = reg.F0 }));
    defer t.destroy();
    try testing.expectError(error.Failed, step(t, fcomp));
    try testing.expectEqualStrings("Operand.GetFloatData: Invalid data type", t.m.failure);
}

test "a2flt, setflt, y2bcd, y2hex, flt2y4, flt2y8, y42flt and y82flt leave every flag as it was" {
    // None of OpA2Flt (EdOperations.cs:45), OpSetflt (:2106), OpY2Bcd (:2749), OpY2Hex (:2766),
    // OpFlt2Y4 (:827), OpFlt2Y8 (:870), OpY42Flt (:2715) or OpY82Flt (:2732) touches _flags.
    // Two flag sets, so that neither setting nor clearing a flag would pass.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    for ([_]machine.Flags{ .{ .carry = true, .sign = true }, .{ .zero = true, .overflow = true } }) |flags| {
        var a: best_asm.Asm = .init(arena.allocator());
        const t = try rigOf(a.op("a2flt", .{ .reg_s = reg.F0 }, .{ .imm_str = "0\x00" })
            .op("setflt", .{ .imm8 = 4 }, .none)
            .op("y2bcd", .{ .reg_s = reg.S1 }, .{ .imm_str = "\x00\x80" })
            .op("y2hex", .{ .reg_s = reg.S1 }, .{ .imm_str = "\x00\x80" })
            .op("flt2y4", .{ .idx_imm = .{ .r = reg.S2, .idx = 0 } }, .{ .reg_s = reg.F0 })
            .op("flt2y8", .{ .idx_imm = .{ .r = reg.S3, .idx = 0 } }, .{ .reg_s = reg.F0 })
            .op("y42flt", .{ .reg_s = reg.F1 }, .{ .imm_str = "\x00\x00\x80\xBF" })
            .op("y82flt", .{ .reg_s = reg.F2 }, .{ .imm_str = "\x00\x00\x00\x00\x00\x00\x00\x00" }));
        defer t.destroy();
        t.m.flags = flags;
        inline for (.{ a2flt, setflt, y2bcd, y2hex, flt2y4, flt2y8, y42flt, y82flt }, 0..) |h, i| {
            errdefer std.debug.print("handler {d}\n", .{i});
            try step(t, h);
            try testing.expectEqual(flags, t.m.flags);
        }
        // Each did its work: -1 from y42flt, 0 from y82flt.
        try testing.expectEqual(-1, t.m.floats[1]);
        try testing.expectEqual(0, t.m.floats[2]);
    }
}

test "a2fix and flt2fix through an index write one byte there, the others kept; past ArrayMaxSize is BIP_0001" {
    // SetRawData(uint) with dataLen 1 (EdiabasNet.cs:441): an indexed target takes the value's
    // low byte at the index (:500-528), the string grown to it when shorter; index + 1 past
    // ArrayMaxSize is SetError(BIP_0001) and nothing is written. The flags come after the write:
    // a2fix clears Z, S and V (EdOperations.cs:38-41); flt2fix clears V and sets Z and S from the
    // 32-bit result, not the byte (:817-819).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    const t = try rigOf(a.op("a2fix", .{ .idx_imm = .{ .r = reg.S1, .idx = 2 } }, .{ .imm_str = "0x1234\x00" })
        .op("flt2fix", .{ .idx_imm = .{ .r = reg.S1, .idx = 1 } }, .{ .reg_s = reg.F0 })
        .op("a2fix", .{ .idx_imm = .{ .r = reg.S1, .idx = 5 } }, .{ .imm_str = "-1\x00" })
        .op("a2fix", .{ .idx_imm = .{ .r = reg.S1, .idx = 1023 } }, .{ .imm_str = "7\x00" }));
    defer t.destroy();
    const m = &t.m;
    try t.s(reg.S1, "ABCD");
    m.flags = .{ .carry = true, .zero = true, .sign = true, .overflow = true };
    try step(t, a2fix);
    try testing.expectEqualSlices(u8, "AB\x34D", t.content(reg.S1));
    try testing.expectEqual(@as(u32, C), m.flags.toValue());
    // 256: the byte $00 at index 1, but Z is clear: the flags are the 32-bit result's.
    m.floats[0] = 256;
    m.flags = .{ .carry = true, .zero = true, .sign = true, .overflow = true };
    try step(t, flt2fix);
    try testing.expectEqualSlices(u8, "A\x00\x34D", t.content(reg.S1));
    try testing.expectEqual(@as(u32, C), m.flags.toValue());
    // Index 5 of a 4-byte string: grown with a zero at 4, $FF at 5.
    try step(t, a2fix);
    try testing.expectEqualSlices(u8, "A\x00\x34D\x00\xFF", t.content(reg.S1));
    // 1023 + 1 is past ArrayMaxSize: masked, nothing written; a2fix's flags are still cleared.
    m.trap_mask = 1;
    m.flags = .{ .carry = true, .zero = true, .sign = true, .overflow = true };
    try step(t, a2fix);
    try testing.expectEqual(0, m.trap_bit);
    try testing.expectEqualSlices(u8, "A\x00\x34D\x00\xFF", t.content(reg.S1));
    try testing.expectEqual(@as(u32, C), m.flags.toValue());
}
