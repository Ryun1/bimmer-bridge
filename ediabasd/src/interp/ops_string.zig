//! The string opcodes: scmp, scat, scut, slen, spaste, serase, srevrs, stoken, strcat, strcmp,
//! strlen, setspc and ssize. Each handler is a 1:1 port of its EdOperations.cs function, quirks
//! included, named in its doc comment.
//!
//! Upstream's text functions (GetStringData, SetStringData, String.Split, String.Compare with
//! Ordinal) go through Windows-1252 (EdiabasNet.cs:2433), which maps each byte to one character
//! and back (the five undefined bytes too; see win1252.zig). So a string's characters are its
//! bytes, a length in characters is one in bytes, and two strings are equal exactly when their
//! bytes are: the handlers work on the bytes.
//!
//! Upstream reads both operands and then builds a new byte[]. The reads are kept in its order
//! (an indexed operand's read can SetError, and which error comes first is upstream's), and the
//! new bytes are built in Machine.work, never in a slice an accessor returned.

const std = @import("std");
const machine = @import("machine.zig");
const operand = @import("operand.zig");
const errors = @import("errors.zig");
const ops_core = @import("ops_core.zig");
const Machine = machine.Machine;
const OpError = machine.OpError;
const Instruction = operand.Instruction;
const Operand = operand.Operand;
const Reg = machine.Reg;

const register = ops_core.register;
const updateFlags = ops_core.updateFlags;

/// Machine.work emptied, holding a copy of `bytes`.
fn workCopy(m: *Machine, bytes: []const u8) OpError![]u8 {
    m.work.clearRetainingCapacity();
    try m.work.appendSlice(m.arena, bytes);
    return m.work.items;
}

/// serase's and spaste's start index (EdOperations.cs:2067 and :2197): OpData2 of IdxImm as an
/// EdValueType, of IdxReg as a Register's value; any other mode is upstream's "Invalid mode".
fn startIndex(m: *Machine, a0: *const Operand, comptime message: []const u8) OpError!u32 {
    switch (a0.mode) {
        .idx_imm => return switch (a0.data2) {
            .value => |v| v,
            else => m.fail("Specified cast is not valid."),
        },
        .idx_reg => return switch (a0.data2) {
            .reg => |r| r.value(m),
            else => m.fail("Specified cast is not valid."),
        },
        else => return m.fail(message),
    }
}

/// OpScmp (EdOperations.cs:2051): Z set when the two byte arrays are equal, length included (a
/// terminator counts: "ABC\0" and {ABC} differ); no other flag. Either operand may be anything
/// GetArrayData reads.
pub fn scmp(m: *Machine, ins: *const Instruction) OpError!void {
    const data1 = try workCopy(m, try ins.a0.array(m));
    const data2 = try ins.a1.array(m);
    m.flags.zero = std.mem.eql(u8, data1, data2);
}

/// OpScat (EdOperations.cs:2029): the first operand's bytes, then the second's, written with
/// SetRawData (a string register takes them whole; an indexed target, at its index). Nothing is
/// cut: the first operand's terminator stays in the middle ("ABC\0" + "DE\0" is "ABC\0DE\0", whose
/// GetStringData is "ABC"). Quirk: a result longer than ArrayMaxSize (the buffer size - 1, so
/// 1023 of 1024) is SetError(BIP_0001) and nothing changes, though the buffer would hold one
/// byte more. No flag.
pub fn scat(m: *Machine, ins: *const Instruction) OpError!void {
    _ = try register(m, &ins.a0, "OpScat: Invalid type");
    _ = try workCopy(m, try ins.a0.array(m));
    const data2 = try ins.a1.array(m);
    try m.work.appendSlice(m.arena, data2);
    if (m.work.items.len > m.arrayMaxSize()) return m.setError(errors.bip_0001);
    return ins.a0.setRaw(m, .{ .bytes = m.work.items }, 1);
}

/// OpScut (EdOperations.cs:2318): removes the second operand's value in bytes from the end of the
/// string, its terminator among them ("ABCDEF\0" cut 3 is "ABCD", with no terminator); a count
/// larger than the string empties it, as does one equal to it. Written with SetArrayData (a
/// plain string register only). No flag.
pub fn scut(m: *Machine, ins: *const Instruction) OpError!void {
    _ = try register(m, &ins.a0, "OpScut: Invalid type");
    const data = try workCopy(m, try ins.a0.array(m));
    const len = try ins.a1.value(m);
    // `len > dataArray.Length`: a uint against an int, compared as long.
    const keep: usize = if (len > data.len) 0 else data.len - len;
    return ins.a0.setArray(m, data[0..keep]);
}

/// OpSlen (EdOperations.cs:2178): the second operand's GetDataLen (a string's length, its
/// terminator included; 1, 2 or 4 for a value) written with SetRawData; V cleared, Z and S from
/// the target read back at its length (so a byte target of a 256-byte string is 0 and Z).
pub fn slen(m: *Machine, ins: *const Instruction) OpError!void {
    _ = try register(m, &ins.a0, "OpSlen: Invalid type");
    try ins.a0.setValue(m, try ins.a1.dataLen(m, false));
    m.flags.overflow = false;
    const v = try ins.a0.value(m);
    return updateFlags(m, v, try ins.a0.dataLen(m, false));
}

/// OpSpaste (EdOperations.cs:2190): inserts the second operand's bytes into the string register
/// at the index of the first (S1[#2] or S1[B0]; any other mode fails). Quirks: an index at or
/// past ArrayMaxSize is SetError(BIP_0001); an index at or past the string's length does nothing
/// at all (only `startIdx < dataArrayDest.Length` pastes, so pasting at the end is no append); a
/// result longer than ArrayMaxSize is SetError(BIP_0001) and nothing changes. Written with
/// Register.SetArrayData. No flag.
pub fn spaste(m: *Machine, ins: *const Instruction) OpError!void {
    const a0 = &ins.a0;
    _ = try register(m, a0, "OpSpaste: Invalid type");
    const start = try startIndex(m, a0, "OpSpaste: Invalid mode");
    const r = a0.data1.reg; // register() above
    const dest = try workCopy(m, try r.array(m, false));
    const source = try ins.a1.array(m);
    if (start >= m.arrayMaxSize()) return m.setError(errors.bip_0001);
    if (start < dest.len) {
        try m.work.insertSlice(m.arena, start, source);
        if (m.work.items.len > m.arrayMaxSize()) return m.setError(errors.bip_0001);
        try r.setArray(m, m.work.items, false);
    }
}

/// OpSerase (EdOperations.cs:2060): removes the second operand's value in bytes from the string
/// register, from the index of the first (S1[#2] or S1[B0]; any other mode fails); a count past
/// the end removes to the end. Quirk: the end is `startIdx + len` as uint, which wraps, so a
/// count that reaches 2^32 removes nothing before the wrapped end (keeps byte i when
/// i < start or i >= the wrapped end). Written with Register.SetArrayData. No flag.
pub fn serase(m: *Machine, ins: *const Instruction) OpError!void {
    const a0 = &ins.a0;
    _ = try register(m, a0, "OpSerase: Invalid type");
    const start = try startIndex(m, a0, "OpSerase: Invalid mode");
    const r = a0.data1.reg; // register() above
    const data = try workCopy(m, try r.array(m, false));
    const len = try ins.a1.value(m);
    const end = start +% len;
    var n: usize = 0;
    for (data, 0..) |b, i| {
        if (i < start or i >= end) {
            data[n] = b;
            n += 1;
        }
    }
    return r.setArray(m, data[0..n], false);
}

/// OpSrevrs (EdOperations.cs:2250): the string's bytes reversed, its terminator with them, so
/// "ABC\0" becomes "\0CBA" (whose GetStringData is empty). Written with SetArrayData (a plain
/// string register only). Quirk: its "Invalid type" message is OpSpaste's, copied. No flag.
pub fn srevrs(m: *Machine, ins: *const Instruction) OpError!void {
    _ = try register(m, &ins.a0, "OpSpaste: Invalid type");
    const data = try workCopy(m, try ins.a0.array(m));
    std.mem.reverse(u8, data);
    return ins.a0.setArray(m, data);
}

/// OpSetspc (EdOperations.cs:2112): the token separator (the first operand's GetStringData) and
/// then the 1-based token index (the second's value), for stoken. Both stay with the instance
/// across jobs. No flag.
pub fn setspc(m: *Machine, ins: *const Instruction) OpError!void {
    try m.setTokenSeparator(try ins.a0.string(m));
    m.token_index = try ins.a1.value(m);
}

/// OpStoken (EdOperations.cs:2262): the token setspc's index names, of the second operand's
/// GetStringData split at every character of setspc's separator (String.Split(char[]): each is
/// a separator of its own; two in a row give an empty token), written with SetStringData (a
/// terminator added; the empty token is no bytes at all, no terminator) and Z cleared. An empty
/// separator sets Z without reading the second operand; an index of 0 or past the last token
/// sets Z and leaves the target alone. No other flag.
pub fn stoken(m: *Machine, ins: *const Instruction) OpError!void {
    _ = try register(m, &ins.a0, "OpStoken Invalid type");
    const sep = m.token_separator.items;
    if (sep.len == 0) {
        m.flags.zero = true;
        return;
    }
    const text = try workCopy(m, try ins.a1.string(m));
    // `(_tokenIndex < 1) || (_tokenIndex > words.Length)`: a uint against an int, as long. The
    // words are one more than the separator characters in the text.
    var words: u64 = 1;
    for (text) |c| {
        if (std.mem.indexOfScalar(u8, sep, c) != null) words += 1;
    }
    if (m.token_index < 1 or m.token_index > words) {
        m.flags.zero = true;
        return;
    }
    // words[_tokenIndex - 1].
    var it = std.mem.splitAny(u8, text, sep);
    var word: u64 = 1;
    var token = it.first();
    while (word < m.token_index) : (word += 1) token = it.next() orelse "";
    try ins.a0.setString(m, token);
    m.flags.zero = false;
}

/// OpStrcat (EdOperations.cs:2289): the first operand's GetStringData, then the second's,
/// written with SetStringData (one terminator). Quirk: the room check is on the first operand's
/// GetDataLen, which counts its terminator (and anything after a zero inside it), not on the
/// text: `len1 + string2.Length > ArrayMaxSize` cuts the second to ArrayMaxSize - len1, so 1020
/// bytes ("A" x 1019 and its zero) + "WXYZ" keeps "WXY", 1022 characters and a terminator, one
/// short of the 1023 the buffer allows. A first operand longer than ArrayMaxSize (a register
/// pary or shmget filled to its buffer; an indexed first operand, whose length runs to the
/// buffer's end) makes that a negative length: upstream's Substring exception. No flag.
pub fn strcat(m: *Machine, ins: *const Instruction) OpError!void {
    _ = try register(m, &ins.a0, "OpStrcat: Invalid type");
    const len1 = try ins.a0.dataLen(m, false);
    _ = try workCopy(m, try ins.a0.string(m));
    var string2 = try ins.a1.string(m);
    const max = m.arrayMaxSize();
    if (@as(u64, len1) + string2.len > max) {
        // string2.Substring(0, (int)(ArrayMaxSize - len1)): the uint difference wraps, and its
        // int is negative whenever len1 > ArrayMaxSize. Otherwise it is below string2's length.
        if (len1 > max) return m.fail("Length cannot be less than zero.");
        string2 = string2[0 .. max - len1];
    }
    try m.work.appendSlice(m.arena, string2);
    return ins.a0.setString(m, m.work.items);
}

/// OpStrcmp (EdOperations.cs:2309): compares the two GetStringData (up to their first zero).
/// Quirk: Z is set when the strings DIFFER (`String.Compare(...) != 0`) and cleared when they are
/// equal, the opposite of scmp. No other flag.
pub fn strcmp(m: *Machine, ins: *const Instruction) OpError!void {
    const string1 = try workCopy(m, try ins.a0.string(m));
    const string2 = try ins.a1.string(m);
    m.flags.zero = !std.mem.eql(u8, string1, string2);
}

/// OpStrlen (EdOperations.cs:2351): the length of the second operand's GetStringData (up to its
/// first zero, unlike slen), written with SetRawData; V cleared, Z and S from that length (not
/// the target read back) at the target's length.
pub fn strlen(m: *Machine, ins: *const Instruction) OpError!void {
    _ = try register(m, &ins.a0, "OpStrlen:Invalid type");
    const s = try ins.a1.string(m);
    const result: u32 = @intCast(@min(s.len, std.math.maxInt(u32))); // a register's buffer or an immediate: below 2^31
    try ins.a0.setValue(m, result);
    m.flags.overflow = false;
    return updateFlags(m, result, try ins.a0.dataLen(m, false));
}

/// OpSsize (EdOperations.cs:2340): ArrayMaxBufSize, the running file's string size (1024 by
/// default; one more than any string opcode lets a string hold), written with SetRawData. No
/// flag.
pub fn ssize(m: *Machine, ins: *const Instruction) OpError!void {
    _ = try register(m, &ins.a0, "OpSsize: Invalid type");
    return ins.a0.setValue(m, m.array_max_buf_size);
}

const testing = std.testing;
const run = @import("run.zig");
const trace = @import("trace.zig");
const best_asm = @import("../testing/best_asm.zig");
const reg = best_asm.reg;
const TestRig = operand.TestRig;

/// Runs the instruction at m.pc as the run loop does: decode, pc past it, the handler.
fn step(t: *TestRig, comptime h: anytype) !void {
    const i = try operand.decode(&t.m, run.isNear);
    t.m.pc = i.next;
    try h(&t.m, &i);
}

/// The code of `a`, in a rig with a 1024-byte string size.
fn rigOf(a: *best_asm.Asm) !*TestRig {
    return TestRig.create(a.bytes(), 1024);
}

fn flagsOf(c: bool, z: bool, s: bool, v: bool) machine.Flags {
    return .{ .carry = c, .zero = z, .sign = s, .overflow = v };
}

fn value(t: *TestRig, r: u8) !u32 {
    return Reg.fromOpcode(r).?.value(&t.m);
}

/// Steps the instruction at m.pc as the run loop does, its ">" and "<" lines written, and holds
/// them to a pair of lines of the .NET reference trace (dev/golden/trace-fixtures.txt.gz), each
/// after its address: the code's addresses here are the rig's.
fn expectTraced(t: *TestRig, comptime h: anytype, mnemonic: []const u8, before: []const u8, after: []const u8) !void {
    var out: std.Io.Writer.Allocating = .init(testing.allocator);
    defer out.deinit();
    t.m.trace = &out.writer;
    defer t.m.trace = null;
    const i = try operand.decode(&t.m, run.isNear);
    t.m.pc = i.next;
    try trace.logStep(&t.m, '>', i.addr, mnemonic, &i.a0, &i.a1);
    try h(&t.m, &i);
    try trace.logStep(&t.m, '<', t.m.pc, mnemonic, &i.a0, &i.a1);
    const prefix = ">00000000: ".len;
    var lines = std.mem.splitScalar(u8, out.written(), '\n');
    const got_before = lines.next().?;
    const got_after = lines.next() orelse "";
    try testing.expectEqualStrings(before[prefix..], got_before[prefix..]);
    try testing.expectEqualStrings(after[prefix..], got_after[@min(prefix, got_after.len)..]);
    try testing.expectEqualStrings("", lines.rest());
}

test "scmp: Zero set when the byte arrays are equal, length and terminator included; no other flag (EdOperations.cs:2051)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("scmp", .{ .reg_s = reg.S1 }, .{ .reg_s = reg.S2 }) // "ABC", "ABD"
        .op("scmp", .{ .reg_s = reg.S1 }, .{ .imm_str = "ABC\x00" })
        .op("scmp", .{ .reg_s = reg.S1 }, .{ .imm_str = "ABC" }) // no terminator: lengths differ
        .op("scmp", .{ .imm_str = "" }, .{ .reg_s = reg.S3 }) // two empty arrays
        .op("scmp", .{ .reg_s = reg.S1 }, .{ .imm8 = 1 }); // a value: GetArrayData fails
    const t = try rigOf(&a);
    defer t.destroy();
    const m = &t.m;
    try t.s(reg.S1, "ABC\x00");
    try t.s(reg.S2, "ABD\x00");
    m.flags = flagsOf(true, true, true, true);
    try expectTraced(t, scmp, "scmp", ">00000394: scmp S1: \"ABC\", S2: \"ABD\"", "<00000398: scmp S1: \"ABC\", S2: \"ABD\"");
    try testing.expectEqual(flagsOf(true, false, true, true), m.flags);
    try step(t, scmp);
    try testing.expectEqual(flagsOf(true, true, true, true), m.flags);
    try step(t, scmp);
    try testing.expect(!m.flags.zero);
    try step(t, scmp);
    try testing.expect(m.flags.zero);
    try testing.expectError(error.Failed, step(t, scmp));
    try testing.expectEqualStrings("Operand.GetArrayData: Invalid data type", m.failure);
}

test "strcmp sets Zero when the strings differ (quirk)" {
    // OpStrcmp, EdOperations.cs:2309: `Zero = String.Compare(...) != 0`.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("strcmp", .{ .reg_s = reg.S1 }, .{ .reg_s = reg.S2 }) // "ABC", "ABD": differ
        .op("strcmp", .{ .reg_s = reg.S1 }, .{ .imm_str = "ABC" }) // the same text, no terminator
        .op("strcmp", .{ .reg_s = reg.S1 }, .{ .imm_str = "ABC\x00XYZ" }) // up to the first zero
        .op("strcmp", .{ .reg_s = reg.S3 }, .{ .imm_str = "" }) // two empty strings
        .op("strcmp", .{ .imm8 = 1 }, .{ .reg_s = reg.S1 }); // a value: GetArrayData fails
    const t = try rigOf(&a);
    defer t.destroy();
    const m = &t.m;
    try t.s(reg.S1, "ABC\x00");
    try t.s(reg.S2, "ABD\x00");
    m.flags = flagsOf(true, false, true, true);
    try expectTraced(t, strcmp, "strcmp", ">000003F9: strcmp S1: \"ABC\", S2: \"ABD\"", "<000003FD: strcmp S1: \"ABC\", S2: \"ABD\"");
    try testing.expectEqual(flagsOf(true, true, true, true), m.flags); // differ: Z set
    try step(t, strcmp);
    try testing.expectEqual(flagsOf(true, false, true, true), m.flags); // equal: Z clear
    try step(t, strcmp);
    try testing.expect(!m.flags.zero);
    try step(t, strcmp);
    try testing.expect(!m.flags.zero);
    try testing.expectError(error.Failed, step(t, strcmp));
    try testing.expectEqualStrings("Operand.GetArrayData: Invalid data type", m.failure);
}

test "scat: the second operand's bytes after the first's, the first's terminator kept in the middle; no flag (EdOperations.cs:2029)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("scat", .{ .reg_s = reg.S1 }, .{ .imm_str = "DE\x00" })
        .op("scat", .{ .reg_s = reg.S2 }, .{ .imm_str = "" }) // two empty arrays
        .op("scat", .{ .idx_imm = .{ .r = reg.S3, .idx = 1 } }, .{ .imm_str = "Z" }) // SetRawData at the index
        .op("scat", .{ .imm_str = "A" }, .{ .imm_str = "B" })
        .op("scat", .{ .reg_l = reg.L0 }, .{ .imm_str = "B" });
    const t = try rigOf(&a);
    defer t.destroy();
    const m = &t.m;
    try t.s(reg.S1, "ABC\x00");
    m.flags = flagsOf(true, true, true, true);
    try expectTraced(t, scat, "scat", ">000004A5: scat S1: \"ABC\", #\"DE\"", "<000004AD: scat S1: {$41.B,$42.B,$43.B,$0.B,$44.B,$45.B,$0.B}, #\"DE\"");
    try testing.expectEqualSlices(u8, "ABC\x00DE\x00", t.content(reg.S1));
    try testing.expectEqual(flagsOf(true, true, true, true), m.flags);
    try step(t, scat);
    try testing.expectEqualSlices(u8, "", t.content(reg.S2));
    // S3[#1] reads the buffer from index 1 to its end (1023 bytes); with "Z" that is 1024, past
    // ArrayMaxSize: BIP_0001 before anything is written.
    try t.s(reg.S3, "xy");
    try testing.expectError(error.Raised, step(t, scat));
    try testing.expectEqual(errors.bip_0001, m.raised);
    try testing.expectEqualSlices(u8, "xy", t.content(reg.S3));
    try testing.expectError(error.Failed, step(t, scat));
    try testing.expectEqualStrings("OpScat: Invalid type", m.failure);
    try testing.expectError(error.Failed, step(t, scat));
    try testing.expectEqualStrings("Operand.GetArrayData: Invalid data type", m.failure);
}

test "scut: a count from the end, the terminator among the bytes it removes; a count of the length or more empties it (EdOperations.cs:2318)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("scut", .{ .reg_s = reg.S3 }, .{ .imm8 = 3 }) // "ABCDEF\0": "ABCD"
        .op("scut", .{ .reg_s = reg.S3 }, .{ .imm8 = 4 }) // the length: empty
        .op("scut", .{ .reg_s = reg.S4 }, .{ .imm8 = 9 }) // more than it holds: empty
        .op("scut", .{ .reg_s = reg.S4 }, .{ .imm32 = 0xFFFFFFFF }) // the largest count
        .op("scut", .{ .reg_s = reg.S5 }, .{ .imm8 = 0 }) // zero: unchanged
        .op("scut", .{ .reg_s = reg.S5 }, .{ .imm_str = "A" }) // GetValueData() of bytes
        .op("scut", .{ .idx_imm = .{ .r = reg.S5, .idx = 0 } }, .{ .imm8 = 1 }) // SetArrayData: reg_s only
        .op("scut", .{ .imm_str = "AB" }, .{ .imm8 = 1 });
    const t = try rigOf(&a);
    defer t.destroy();
    const m = &t.m;
    try t.s(reg.S3, "ABCDEF\x00");
    try t.s(reg.S4, "AB\x00");
    try t.s(reg.S5, "XY\x00");
    m.flags = flagsOf(true, true, true, true);
    try expectTraced(t, scut, "scut", ">000004E4: scut S3: \"ABCDEF\", #$3.B", "<000004E8: scut S3: {$41.B,$42.B,$43.B,$44.B}, #$3.B");
    try testing.expectEqualSlices(u8, "ABCD", t.content(reg.S3));
    try testing.expectEqual(flagsOf(true, true, true, true), m.flags);
    try step(t, scut);
    try testing.expectEqualSlices(u8, "", t.content(reg.S3));
    try step(t, scut);
    try testing.expectEqualSlices(u8, "", t.content(reg.S4));
    try t.s(reg.S4, "AB\x00");
    try step(t, scut);
    try testing.expectEqualSlices(u8, "", t.content(reg.S4));
    try step(t, scut);
    try testing.expectEqualSlices(u8, "XY\x00", t.content(reg.S5));
    try testing.expectError(error.Failed, step(t, scut));
    try testing.expectEqualStrings("Operand.GetValueData: Invalid data length", m.failure);
    try testing.expectError(error.Failed, step(t, scut));
    try testing.expectEqualStrings("Operand.SetArrayData: Invalid address mode", m.failure);
    try testing.expectError(error.Failed, step(t, scut));
    try testing.expectEqualStrings("OpScut: Invalid type", m.failure);
}

test "slen: the operand's length, terminator included; V cleared, Z and S by the target read back (EdOperations.cs:2178)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("slen", .{ .reg_l = reg.L4 }, .{ .reg_s = reg.S1 })
        .op("slen", .{ .reg_l = reg.L4 }, .{ .imm_str = "" }) // empty: 0, Z set
        .op("slen", .{ .reg_ab = reg.B0 }, .{ .reg_s = reg.S2 }) // 256 bytes into a byte: 0, Z set
        .op("slen", .{ .reg_ab = reg.B0 }, .{ .reg_s = reg.S3 }) // 128 bytes into a byte: S set
        .op("slen", .{ .reg_l = reg.L4 }, .{ .imm16 = 7 }) // a value's length: 2
        .op("slen", .{ .reg_s = reg.S0 }, .{ .reg_s = reg.S1 }) // SetRawData's type check
        .op("slen", .{ .imm8 = 0 }, .{ .reg_s = reg.S1 });
    const t = try rigOf(&a);
    defer t.destroy();
    const m = &t.m;
    try t.s(reg.S1, "ABC\x00");
    try t.s(reg.S2, &(@as([256]u8, @splat('x'))));
    try t.s(reg.S3, &(@as([128]u8, @splat('x'))));
    try t.setReg(reg.L4, 1);
    m.flags = flagsOf(true, true, true, true);
    try expectTraced(t, slen, "slen", ">0000043D: slen L4: $1, S1: \"ABC\"", "<00000441: slen L4: $4, S1: \"ABC\"");
    try testing.expectEqual(4, try value(t, reg.L4));
    try testing.expectEqual(flagsOf(true, false, false, false), m.flags); // C kept
    try step(t, slen);
    try testing.expectEqual(0, try value(t, reg.L4));
    try testing.expectEqual(flagsOf(true, true, false, false), m.flags);
    try step(t, slen);
    try testing.expectEqual(0, try value(t, reg.B0));
    try testing.expect(m.flags.zero);
    try step(t, slen);
    try testing.expectEqual(0x80, try value(t, reg.B0));
    try testing.expectEqual(flagsOf(true, false, true, false), m.flags);
    try step(t, slen);
    try testing.expectEqual(2, try value(t, reg.L4));
    try testing.expectError(error.Failed, step(t, slen));
    try testing.expectEqualStrings("Register.SetRawData: Invalid type", m.failure);
    try testing.expectError(error.Failed, step(t, slen));
    try testing.expectEqualStrings("OpSlen: Invalid type", m.failure);
}

test "strlen: up to the first zero; V cleared, Z and S by that length at the target's (EdOperations.cs:2351)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("strlen", .{ .reg_l = reg.L4 }, .{ .reg_s = reg.S1 })
        .op("strlen", .{ .reg_l = reg.L4 }, .{ .imm_str = "AB" }) // no terminator: 2
        .op("strlen", .{ .reg_l = reg.L4 }, .{ .imm_str = "\x00AB" }) // a zero first: 0
        .op("strlen", .{ .reg_ab = reg.B0 }, .{ .reg_s = reg.S2 }) // 256: 0 in a byte, Z set
        .op("strlen", .{ .reg_l = reg.L4 }, .{ .imm8 = 1 }) // a value: GetArrayData fails
        .op("strlen", .{ .imm_str = "A" }, .{ .reg_s = reg.S1 });
    const t = try rigOf(&a);
    defer t.destroy();
    const m = &t.m;
    try t.s(reg.S1, "ABC\x00");
    try t.s(reg.S2, &(@as([256]u8, @splat('x'))));
    try t.setReg(reg.L4, 4);
    m.flags = flagsOf(true, true, true, true);
    try expectTraced(t, strlen, "strlen", ">0000044B: strlen L4: $4, S1: \"ABC\"", "<0000044F: strlen L4: $3, S1: \"ABC\"");
    try testing.expectEqual(flagsOf(true, false, false, false), m.flags);
    try step(t, strlen);
    try testing.expectEqual(2, try value(t, reg.L4));
    try step(t, strlen);
    try testing.expectEqual(0, try value(t, reg.L4));
    try testing.expectEqual(flagsOf(true, true, false, false), m.flags);
    try step(t, strlen);
    try testing.expectEqual(0, try value(t, reg.B0));
    try testing.expect(m.flags.zero);
    try testing.expectError(error.Failed, step(t, strlen));
    try testing.expectEqualStrings("Operand.GetArrayData: Invalid data type", m.failure);
    try testing.expectError(error.Failed, step(t, strlen));
    try testing.expectEqualStrings("OpStrlen:Invalid type", m.failure);
}

test "spaste: inserts at the index; at or past the length nothing; S1[#i] or S1[Bx] only (EdOperations.cs:2190)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("spaste", .{ .idx_imm = .{ .r = reg.S5, .idx = 2 } }, .{ .imm_str = "CD" }) // "ABEF\0": "ABCDEF\0"
        .op("spaste", .{ .idx_imm = .{ .r = reg.S5, .idx = 7 } }, .{ .imm_str = "X" }) // at the length: nothing
        .op("spaste", .{ .idx_imm = .{ .r = reg.S5, .idx = 100 } }, .{ .imm_str = "X" }) // past it: nothing
        .op("spaste", .{ .idx_reg = .{ .r = reg.S5, .ri = reg.B1 } }, .{ .imm_str = "Z" }) // B1 = 0: the front
        .op("spaste", .{ .idx_imm = .{ .r = reg.S5, .idx = 1 } }, .{ .imm_str = "" }) // nothing to paste
        .op("spaste", .{ .idx_imm = .{ .r = reg.S6, .idx = 0 } }, .{ .imm_str = "Q" }) // an empty string: nothing
        .op("spaste", .{ .reg_s = reg.S5 }, .{ .imm_str = "X" }) // mode RegS
        .op("spaste", .{ .idx_reg_imm = .{ .r = reg.S5, .ri = reg.B1, .inc = 1 } }, .{ .imm_str = "X" })
        .op("spaste", .{ .idx_imm = .{ .r = reg.S5, .idx = 0 } }, .{ .imm8 = 1 }) // a value source
        .op("spaste", .{ .imm_str = "A" }, .{ .imm_str = "X" });
    const t = try rigOf(&a);
    defer t.destroy();
    const m = &t.m;
    try t.s(reg.S5, "ABEF\x00");
    m.flags = flagsOf(true, true, true, true);
    try step(t, spaste);
    try testing.expectEqualSlices(u8, "ABCDEF\x00", t.content(reg.S5));
    try testing.expectEqual(flagsOf(true, true, true, true), m.flags);
    try step(t, spaste);
    try step(t, spaste);
    try testing.expectEqualSlices(u8, "ABCDEF\x00", t.content(reg.S5));
    try step(t, spaste);
    try testing.expectEqualSlices(u8, "ZABCDEF\x00", t.content(reg.S5));
    try step(t, spaste);
    try testing.expectEqualSlices(u8, "ZABCDEF\x00", t.content(reg.S5));
    try step(t, spaste);
    try testing.expectEqualSlices(u8, "", t.content(reg.S6));
    try testing.expectError(error.Failed, step(t, spaste));
    try testing.expectEqualStrings("OpSpaste: Invalid mode", m.failure);
    try testing.expectError(error.Failed, step(t, spaste));
    try testing.expectEqualStrings("OpSpaste: Invalid mode", m.failure);
    try testing.expectError(error.Failed, step(t, spaste));
    try testing.expectEqualStrings("Operand.GetArrayData: Invalid data type", m.failure);
    try testing.expectError(error.Failed, step(t, spaste));
    try testing.expectEqualStrings("OpSpaste: Invalid type", m.failure);
}

test "serase: removes a count from the index, a count past the end to the end; S1[#i] or S1[Bx] only (EdOperations.cs:2060)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("serase", .{ .idx_imm = .{ .r = reg.S4, .idx = 1 } }, .{ .imm8 = 2 }) // "ABCDEF\0": "ADEF\0"
        .op("serase", .{ .idx_reg = .{ .r = reg.S4, .ri = reg.B1 } }, .{ .imm8 = 9 }) // B1 = 3: to the end
        .op("serase", .{ .idx_imm = .{ .r = reg.S4, .idx = 50 } }, .{ .imm8 = 1 }) // past the end: nothing
        .op("serase", .{ .idx_imm = .{ .r = reg.S4, .idx = 0 } }, .{ .imm8 = 0 }) // a count of 0: nothing
        .op("serase", .{ .idx_imm = .{ .r = reg.S5, .idx = 0 } }, .{ .imm8 = 3 }) // an empty string
        .op("serase", .{ .reg_s = reg.S4 }, .{ .imm8 = 1 }) // mode RegS
        .op("serase", .{ .idx_reg = .{ .r = reg.S4, .ri = reg.S1 } }, .{ .imm8 = 1 }) // a string index register
        .op("serase", .{ .idx_imm = .{ .r = reg.S4, .idx = 0 } }, .{ .imm_str = "A" }) // a count of bytes
        .op("serase", .{ .imm8 = 1 }, .{ .imm8 = 1 });
    const t = try rigOf(&a);
    defer t.destroy();
    const m = &t.m;
    try t.s(reg.S4, "ABCDEF\x00");
    try t.setReg(reg.B1, 3);
    m.flags = flagsOf(true, true, true, true);
    try step(t, serase);
    try testing.expectEqualSlices(u8, "ADEF\x00", t.content(reg.S4));
    try testing.expectEqual(flagsOf(true, true, true, true), m.flags);
    try step(t, serase);
    try testing.expectEqualSlices(u8, "ADE", t.content(reg.S4));
    try step(t, serase);
    try step(t, serase);
    try testing.expectEqualSlices(u8, "ADE", t.content(reg.S4));
    try step(t, serase);
    try testing.expectEqualSlices(u8, "", t.content(reg.S5));
    try testing.expectError(error.Failed, step(t, serase));
    try testing.expectEqualStrings("OpSerase: Invalid mode", m.failure);
    try testing.expectError(error.Failed, step(t, serase));
    try testing.expectEqualStrings("Register.GetValueData: Invalid data type", m.failure);
    try testing.expectError(error.Failed, step(t, serase));
    try testing.expectEqualStrings("Operand.GetValueData: Invalid data length", m.failure);
    try testing.expectError(error.Failed, step(t, serase));
    try testing.expectEqualStrings("OpSerase: Invalid type", m.failure);
}

test "serase's end is start + count as uint: a count that wraps past 2^32 removes nothing (quirk)" {
    // OpSerase, EdOperations.cs:2091: `(i < startIdx) || (i >= startIdx + len)`, the sum a uint.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("serase", .{ .idx_imm = .{ .r = reg.S4, .idx = 2 } }, .{ .imm32 = 0xFFFFFFFF }) // end 1: nothing
        .op("serase", .{ .idx_imm = .{ .r = reg.S4, .idx = 2 } }, .{ .imm32 = 0xFFFFFFFE }) // end 0: nothing
        .op("serase", .{ .idx_imm = .{ .r = reg.S4, .idx = 2 } }, .{ .imm32 = 0x7FFFFFFF }); // no wrap: to the end
    const t = try rigOf(&a);
    defer t.destroy();
    try t.s(reg.S4, "ABCDEF\x00");
    try step(t, serase);
    try testing.expectEqualSlices(u8, "ABCDEF\x00", t.content(reg.S4));
    try step(t, serase);
    try testing.expectEqualSlices(u8, "ABCDEF\x00", t.content(reg.S4));
    try step(t, serase);
    try testing.expectEqualSlices(u8, "AB", t.content(reg.S4));
}

test "srevrs: the bytes reversed, the terminator moved to the front; its type message is OpSpaste's (quirk)" {
    // OpSrevrs, EdOperations.cs:2250 (Array.Reverse of GetArrayData), and :2254's message.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("srevrs", .{ .reg_s = reg.S6 }, .none)
        .op("srevrs", .{ .reg_s = reg.S7 }, .none) // empty
        .op("srevrs", .{ .idx_imm = .{ .r = reg.S6, .idx = 0 } }, .none) // SetArrayData: reg_s only
        .op("srevrs", .{ .imm_str = "AB" }, .none);
    const t = try rigOf(&a);
    defer t.destroy();
    const m = &t.m;
    try t.s(reg.S6, "ABC\x00");
    m.flags = flagsOf(true, true, true, true);
    try expectTraced(t, srevrs, "srevrs", ">000005B9: srevrs S6: \"ABC\"", "<000005BC: srevrs S6: {$0.B,$43.B,$42.B,$41.B}");
    try testing.expectEqualSlices(u8, "\x00CBA", t.content(reg.S6));
    try testing.expectEqual(flagsOf(true, true, true, true), m.flags);
    try step(t, srevrs);
    try testing.expectEqualSlices(u8, "", t.content(reg.S7));
    try testing.expectError(error.Failed, step(t, srevrs));
    try testing.expectEqualStrings("Operand.SetArrayData: Invalid address mode", m.failure);
    try testing.expectError(error.Failed, step(t, srevrs));
    try testing.expectEqualStrings("OpSpaste: Invalid type", m.failure);
}

test "stoken: each token, the separator setspc set, a token past the end" {
    // OpSetspc (EdOperations.cs:2112), OpStoken (:2262).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("setspc", .{ .imm_str = ",;\x00" }, .{ .imm8 = 2 })
        .op("stoken", .{ .reg_s = reg.S7 }, .{ .imm_str = "a,b;c\x00" }) // "b"
        .op("setspc", .{ .imm_str = ",;\x00" }, .{ .imm8 = 1 })
        .op("stoken", .{ .reg_s = reg.S7 }, .{ .imm_str = "a,b;c\x00" }) // "a"
        .op("setspc", .{ .imm_str = ",;\x00" }, .{ .imm8 = 3 })
        .op("stoken", .{ .reg_s = reg.S7 }, .{ .imm_str = "a,b;c\x00" }) // "c"
        .op("setspc", .{ .imm_str = ",\x00" }, .{ .imm8 = 4 })
        .op("stoken", .{ .reg_s = reg.S7 }, .{ .imm_str = "a,b;c\x00" }) // past the end: Z, unchanged
        .op("setspc", .{ .imm_str = ",\x00" }, .{ .imm8 = 0 })
        .op("stoken", .{ .reg_s = reg.S7 }, .{ .imm_str = "a,b;c\x00" }) // index 0: Z, unchanged
        .op("setspc", .{ .imm_str = "\x00" }, .{ .imm8 = 1 })
        .op("stoken", .{ .reg_s = reg.S7 }, .{ .imm8 = 1 }) // no separator: Z, the source not read
        .op("setspc", .{ .imm_str = ",\x00" }, .{ .imm8 = 2 })
        .op("stoken", .{ .reg_s = reg.S7 }, .{ .imm_str = "a,,b\x00" }) // the empty token: no bytes
        .op("setspc", .{ .imm_str = ",\x00" }, .{ .imm32 = 0xFFFFFFFF })
        .op("stoken", .{ .reg_s = reg.S7 }, .{ .imm_str = "a,b\x00" }) // the largest index
        .op("setspc", .{ .imm_str = ",\x00" }, .{ .imm8 = 1 })
        .op("stoken", .{ .reg_s = reg.S7 }, .{ .imm_str = "" }) // an empty text is one empty token
        .op("setspc", .{ .imm_str = ",\x00" }, .{ .imm8 = 2 })
        .op("stoken", .{ .reg_s = reg.S7 }, .{ .imm_str = "a,b\x00,c" }) // up to the first zero
        .op("stoken", .{ .reg_s = reg.S7 }, .{ .imm8 = 1 }) // a value
        .op("stoken", .{ .imm_str = "A" }, .{ .imm_str = "a,b" })
        .op("setspc", .{ .imm8 = 1 }, .{ .imm8 = 1 }); // a value separator
    const t = try rigOf(&a);
    defer t.destroy();
    const m = &t.m;
    try t.s(reg.S7, "none\x00");
    m.flags = flagsOf(true, true, true, true);
    try expectTraced(t, setspc, "setspc", ">000005E2: setspc #\",;\", #$2.B", "<000005EA: setspc #\",;\", #$2.B");
    try testing.expectEqualSlices(u8, ",;", m.token_separator.items);
    try testing.expectEqual(2, m.token_index);
    try expectTraced(t, stoken, "stoken", ">000005EA: stoken S7: \"none\", #\"a,b;c\"", "<000005F5: stoken S7: \"b\", #\"a,b;c\"");
    try testing.expectEqualSlices(u8, "b\x00", t.content(reg.S7));
    try testing.expectEqual(flagsOf(true, false, true, true), m.flags);
    try step(t, setspc);
    try step(t, stoken);
    try testing.expectEqualSlices(u8, "a\x00", t.content(reg.S7));
    try step(t, setspc);
    try step(t, stoken);
    try testing.expectEqualSlices(u8, "c\x00", t.content(reg.S7));
    for (0..2) |_| {
        m.flags.zero = false;
        try step(t, setspc);
        try step(t, stoken);
        try testing.expectEqualSlices(u8, "c\x00", t.content(reg.S7));
        try testing.expect(m.flags.zero);
    }
    m.flags.zero = false;
    try step(t, setspc);
    try step(t, stoken);
    try testing.expect(m.flags.zero);
    try step(t, setspc);
    try expectTraced(t, stoken, "stoken", ">000006DD: stoken S7: \"c\", #\"a,,b\"", "<000006E7: stoken S7: { }, #\"a,,b\"");
    try testing.expectEqualSlices(u8, "", t.content(reg.S7));
    try testing.expect(!m.flags.zero);
    try t.s(reg.S7, "keep\x00");
    try step(t, setspc);
    try step(t, stoken);
    try testing.expect(m.flags.zero);
    try testing.expectEqualSlices(u8, "keep\x00", t.content(reg.S7));
    try step(t, setspc);
    try step(t, stoken);
    try testing.expectEqualSlices(u8, "", t.content(reg.S7));
    try testing.expect(!m.flags.zero);
    try step(t, setspc);
    try step(t, stoken);
    try testing.expectEqualSlices(u8, "b\x00", t.content(reg.S7));
    try testing.expectError(error.Failed, step(t, stoken));
    try testing.expectEqualStrings("Operand.GetArrayData: Invalid data type", m.failure);
    try testing.expectError(error.Failed, step(t, stoken));
    try testing.expectEqualStrings("OpStoken Invalid type", m.failure);
    try testing.expectError(error.Failed, step(t, setspc));
    try testing.expectEqualStrings("Operand.GetArrayData: Invalid data type", m.failure);
}

test "setspc and stoken in a later job: the separator and index stay with the instance" {
    // _tokenSeparator and _tokenIndex (EdiabasNet.cs:2526, :2527) are not reset per job (:5750).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("setspc", .{ .imm_str = " \x00" }, .{ .imm8 = 2 });
    const second = a.bytes().len;
    _ = a.op("stoken", .{ .reg_s = reg.S0 }, .{ .imm_str = "x y z\x00" });
    const t = try rigOf(&a);
    defer t.destroy();
    const m = &t.m;
    try step(t, setspc);
    try m.beginJob(&t.unit, &t.job, .own, "");
    m.pc = @intCast(second);
    try step(t, stoken);
    try testing.expectEqualSlices(u8, "y\x00", t.content(reg.S0));
}

test "strcat counts the terminator (quirk)" {
    // OpStrcat, EdOperations.cs:2289: the room check is on GetDataLen (the terminator and anything
    // after a zero counted), the text cut at the first zero.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("strcat", .{ .reg_s = reg.S8 }, .{ .imm_str = "CD\x00" }) // "AB\0": "ABCD\0"
        .op("strcat", .{ .reg_s = reg.S9 }, .{ .imm_str = "WXYZ\x00" }) // 1020 bytes: "WXY" kept
        .op("strcat", .{ .reg_s = reg.SA }, .{ .imm_str = "Z" }) // 1023 bytes: nothing kept
        .op("strcat", .{ .reg_s = reg.SB }, .{ .imm_str = "CD" }) // "AB\0XY": "ABCD\0"
        .op("strcat", .{ .reg_s = reg.SC }, .{ .reg_s = reg.SC }) // "" + "": no bytes
        .op("strcat", .{ .reg_s = reg.SD }, .{ .imm_str = "" }) // 1024 bytes: a negative length
        .op("strcat", .{ .idx_imm = .{ .r = reg.S8, .idx = 0 } }, .{ .imm_str = "" }) // to the buffer's end: 1024
        .op("strcat", .{ .idx_imm = .{ .r = reg.S8, .idx = 1000 } }, .{ .imm_str = "A" }) // 24: SetArrayData's mode
        .op("strcat", .{ .imm_str = "A" }, .{ .imm_str = "B" });
    const t = try rigOf(&a);
    defer t.destroy();
    const m = &t.m;
    try t.s(reg.S8, "AB\x00");
    try t.s(reg.S9, &(@as([1019]u8, @splat('A')) ++ .{0}));
    try t.s(reg.SA, &(@as([1022]u8, @splat('A')) ++ .{0}));
    try t.s(reg.SB, "AB\x00XY");
    try t.s(reg.SD, &(@as([1024]u8, @splat('A'))));
    m.flags = flagsOf(true, true, true, true);
    try expectTraced(t, strcat, "strcat", ">00000701: strcat S8: \"AB\", #\"CD\"", "<00000709: strcat S8: \"ABCD\", #\"CD\"");
    try testing.expectEqualSlices(u8, "ABCD\x00", t.content(reg.S8));
    try testing.expectEqual(flagsOf(true, true, true, true), m.flags);
    try step(t, strcat);
    try testing.expectEqual(1023, t.content(reg.S9).len);
    try testing.expectEqualSlices(u8, "AAAWXY\x00", t.content(reg.S9)[1016..]);
    try step(t, strcat);
    try testing.expectEqual(1023, t.content(reg.SA).len);
    try testing.expectEqualSlices(u8, "AA\x00", t.content(reg.SA)[1020..]);
    try step(t, strcat);
    try testing.expectEqualSlices(u8, "ABCD\x00", t.content(reg.SB));
    try step(t, strcat);
    try testing.expectEqualSlices(u8, "", t.content(reg.SC));
    try testing.expectError(error.Failed, step(t, strcat));
    try testing.expectEqualStrings("Length cannot be less than zero.", m.failure);
    try testing.expectError(error.Failed, step(t, strcat));
    try testing.expectEqualStrings("Length cannot be less than zero.", m.failure);
    try testing.expectError(error.Failed, step(t, strcat));
    try testing.expectEqualStrings("Operand.SetArrayData: Invalid address mode", m.failure);
    try testing.expectError(error.Failed, step(t, strcat));
    try testing.expectEqualStrings("OpStrcat: Invalid type", m.failure);
}

test "ssize: the file's string size, ArrayMaxBufSize; no flag (EdOperations.cs:2340)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("ssize", .{ .reg_l = reg.L4 }, .none)
        .op("ssize", .{ .reg_ab = reg.B0 }, .none) // its low byte
        .op("ssize", .{ .reg_s = reg.S0 }, .none)
        .op("ssize", .{ .imm8 = 0 }, .none);
    const t = try rigOf(&a);
    defer t.destroy();
    const m = &t.m;
    try t.setReg(reg.L4, 0x3FE);
    m.flags = flagsOf(true, true, true, true);
    try expectTraced(t, ssize, "ssize", ">00000B5E: ssize L4: $3FE", "<00000B61: ssize L4: $400");
    try testing.expectEqual(flagsOf(true, true, true, true), m.flags);
    try step(t, ssize);
    try testing.expectEqual(0, try value(t, reg.B0));
    try testing.expectError(error.Failed, step(t, ssize));
    try testing.expectEqualStrings("Register.SetRawData: Invalid type", m.failure);
    try testing.expectError(error.Failed, step(t, ssize));
    try testing.expectEqualStrings("OpSsize: Invalid type", m.failure);

    // A file whose string size is 2048: the registers grow to it, and ssize says so.
    var b: best_asm.Asm = .init(arena.allocator());
    _ = b.op("ssize", .{ .reg_l = reg.L4 }, .none);
    const big = try TestRig.create(b.bytes(), 2048);
    defer big.destroy();
    try step(big, ssize);
    try testing.expectEqual(2048, try value(big, reg.L4));
}

test "a result longer than the register is BIP_0001; the register's capacity edge is upstream's (quirk)" {
    // ArrayMaxSize is the buffer size - 1 (EdiabasNet.cs:2935): scat (EdOperations.cs:2042) and
    // spaste (:2219, :2239) refuse a result of 1024 bytes that the 1024-byte buffer would hold, and
    // spaste any index from 1023 on. Masked, the string stays as it was; unmasked, the job ends.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("scat", .{ .reg_s = reg.S1 }, .{ .imm_str = "B" }) // 1022 + 1: 1023, fits
        .op("scat", .{ .reg_s = reg.S1 }, .{ .imm_str = "C" }) // 1024: BIP_0001
        .op("spaste", .{ .idx_imm = .{ .r = reg.S1, .idx = 0 } }, .{ .imm_str = "D" }) // 1024: BIP_0001
        .op("spaste", .{ .idx_imm = .{ .r = reg.S2, .idx = 0 } }, .{ .imm_str = "D" }) // 1022 + 1: fits
        .op("spaste", .{ .idx_imm = .{ .r = reg.S1, .idx = 1023 } }, .{ .imm_str = "" }) // the index: BIP_0001
        .op("spaste", .{ .idx_imm = .{ .r = reg.S1, .idx = 1022 } }, .{ .imm_str = "" }) // 1022 < 1023: pastes nothing
        .op("scat", .{ .reg_s = reg.S3 }, .{ .reg_s = reg.S3 }); // unmasked: the job ends
    const t = try rigOf(&a);
    defer t.destroy();
    const m = &t.m;
    const full = @as([1022]u8, @splat('A'));
    try t.s(reg.S1, &full);
    try t.s(reg.S2, &full);
    try t.s(reg.S3, &(@as([600]u8, @splat('x'))));
    m.trap_mask = 0xFFFFFFFF;
    try step(t, scat);
    try testing.expectEqual(1023, t.content(reg.S1).len);
    try testing.expectEqual(-1, m.trap_bit);
    try step(t, scat);
    try testing.expectEqual(1023, t.content(reg.S1).len);
    try testing.expectEqual(0, m.trap_bit);
    m.trap_bit = -1;
    try step(t, spaste);
    try testing.expectEqual(1023, t.content(reg.S1).len);
    try testing.expectEqual(0, m.trap_bit);
    m.trap_bit = -1;
    try step(t, spaste);
    try testing.expectEqual(1023, t.content(reg.S2).len);
    try testing.expectEqual('D', t.content(reg.S2)[0]);
    try testing.expectEqual(-1, m.trap_bit);
    try step(t, spaste);
    try testing.expectEqual(0, m.trap_bit);
    m.trap_bit = -1;
    try step(t, spaste);
    try testing.expectEqual(-1, m.trap_bit);
    try testing.expectEqual(1023, t.content(reg.S1).len);
    m.trap_mask = 0;
    try testing.expectError(error.Raised, step(t, scat));
    try testing.expectEqual(errors.bip_0001, m.raised);
    try testing.expectEqual(600, t.content(reg.S3).len);
}

test "a string size of 0: ArrayMaxSize wraps and the register's buffer is the bound; nothing crashes" {
    // ArrayMaxSize = _arrayMaxBufSize - 1 as uint (EdiabasNet.cs:2935): 0xFFFFFFFF. The registers
    // keep their 1024 bytes (NewArrayLength never shrinks, :1536), and StringData.SetData refuses
    // more (:1561, BIP_0001).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("ssize", .{ .reg_l = reg.L4 }, .none)
        .op("scat", .{ .reg_s = reg.S1 }, .{ .reg_s = reg.S1 }) // 1400 bytes: past the buffer
        .op("strcat", .{ .reg_s = reg.S1 }, .{ .reg_s = reg.S1 }) // 1398 + terminator: past it
        .op("spaste", .{ .idx_imm = .{ .r = reg.S1, .idx = 3 } }, .{ .reg_s = reg.S1 })
        .op("serase", .{ .idx_imm = .{ .r = reg.S1, .idx = 3 } }, .{ .imm8 = 1 });
    const t = try TestRig.create(a.bytes(), 0);
    defer t.destroy();
    const m = &t.m;
    try testing.expectEqual(0xFFFFFFFF, m.arrayMaxSize());
    try t.s(reg.S1, &(@as([699]u8, @splat('x')) ++ .{0}));
    m.trap_mask = 0xFFFFFFFF;
    try step(t, ssize);
    try testing.expectEqual(0, try value(t, reg.L4));
    inline for (.{ scat, strcat, spaste }) |h| {
        m.trap_bit = -1;
        try step(t, h);
        try testing.expectEqual(0, m.trap_bit);
        try testing.expectEqual(700, t.content(reg.S1).len);
    }
    try step(t, serase);
    try testing.expectEqual(699, t.content(reg.S1).len);
}

test "bytes above 0x7F and an embedded zero pass through scat, scut, spaste and srevrs unchanged" {
    // Windows-1252 (EdiabasNet.cs:2433) is never involved: these four work on byte[].
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("scat", .{ .reg_s = reg.S1 }, .{ .imm_str = "\x81\x00\xFF" })
        .op("spaste", .{ .idx_imm = .{ .r = reg.S1, .idx = 1 } }, .{ .imm_str = "\x00\x9D" })
        .op("scut", .{ .reg_s = reg.S1 }, .{ .imm8 = 1 })
        .op("srevrs", .{ .reg_s = reg.S1 }, .none);
    const t = try rigOf(&a);
    defer t.destroy();
    try t.s(reg.S1, "\x80\x00\xE4");
    try step(t, scat);
    try testing.expectEqualSlices(u8, "\x80\x00\xE4\x81\x00\xFF", t.content(reg.S1));
    try step(t, spaste);
    try testing.expectEqualSlices(u8, "\x80\x00\x9D\x00\xE4\x81\x00\xFF", t.content(reg.S1));
    try step(t, scut);
    try testing.expectEqualSlices(u8, "\x80\x00\x9D\x00\xE4\x81\x00", t.content(reg.S1));
    try step(t, srevrs);
    try testing.expectEqualSlices(u8, "\x00\x81\xE4\x00\x9D\x00\x80", t.content(reg.S1));
}

test "stoken and strcat on bytes above 0x7F: each byte is one Windows-1252 character, kept as it is" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("setspc", .{ .imm_str = "\xA7\x00" }, .{ .imm8 = 2 }) // '§'
        .op("stoken", .{ .reg_s = reg.S0 }, .{ .imm_str = "\x80\xA7\xE4\x81\xA7x\x00" })
        .op("strcat", .{ .reg_s = reg.S0 }, .{ .imm_str = "\x9D\xFF\x00" })
        .op("strcmp", .{ .reg_s = reg.S0 }, .{ .imm_str = "\xE4\x81\x9D\xFF" });
    const t = try rigOf(&a);
    defer t.destroy();
    try step(t, setspc);
    try step(t, stoken);
    try testing.expectEqualSlices(u8, "\xE4\x81\x00", t.content(reg.S0));
    try step(t, strcat);
    try testing.expectEqualSlices(u8, "\xE4\x81\x9D\xFF\x00", t.content(reg.S0));
    try step(t, strcmp);
    try testing.expect(!t.m.flags.zero); // equal
}

test "a register as both operands: scat, strcat and spaste build from copies" {
    // Upstream reads both operands into new arrays before it builds the result: OpScat
    // (EdOperations.cs:2037-2041), OpStrcat (:2298-2305), OpSpaste (:2220-2236). So the second
    // operand is the register as it was before the write. A 1024-byte string size: no result
    // here comes near ArrayMaxSize (1023).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("scat", .{ .reg_s = reg.S1 }, .{ .reg_s = reg.S1 })
        .op("strcat", .{ .reg_s = reg.S1 }, .{ .reg_s = reg.S1 })
        .op("spaste", .{ .idx_imm = .{ .r = reg.S1, .idx = 1 } }, .{ .reg_s = reg.S1 })
        .op("spaste", .{ .idx_imm = .{ .r = reg.S1, .idx = 1 } }, .{ .reg_s = reg.S1 })
        .op("scat", .{ .idx_imm = .{ .r = reg.S1, .idx = 1 } }, .{ .reg_s = reg.S1 });
    const t = try rigOf(&a);
    defer t.destroy();
    const m = &t.m;
    m.trap_mask = 0xFFFFFFFF;
    // data1 "AB\0", data2 "AB\0": both terminators kept.
    try t.s(reg.S1, "AB\x00");
    try step(t, scat);
    try testing.expectEqualSlices(u8, "AB\x00AB\x00", t.content(reg.S1));
    // string1 "AB" + string2 "AB", SetStringData's one terminator.
    try t.s(reg.S1, "AB\x00");
    try step(t, strcat);
    try testing.expectEqualSlices(u8, "ABAB\x00", t.content(reg.S1));
    // dest "AB", source "AB": dest[0..1], the source, dest[1..].
    try t.s(reg.S1, "AB");
    try step(t, spaste);
    try testing.expectEqualSlices(u8, "AABB", t.content(reg.S1));
    // With a terminator: "A", "AB\0", "B\0".
    try t.s(reg.S1, "AB\x00");
    try step(t, spaste);
    try testing.expectEqualSlices(u8, "AAB\x00B\x00", t.content(reg.S1));
    try testing.expectEqual(-1, m.trap_bit);
    // An indexed target inside its own source: S1[#1] reads the whole buffer from index 1
    // (GetArrayData(true), EdiabasNet.cs:1754 and :292), 1023 bytes, so with "AB\0" after it the
    // result is 1026 bytes, past ArrayMaxSize at any string size: BIP_0001 and S1 unchanged
    // (EdOperations.cs:2042).
    try t.s(reg.S1, "AB\x00");
    try step(t, scat);
    try testing.expectEqual(0, m.trap_bit);
    try testing.expectEqualSlices(u8, "AB\x00", t.content(reg.S1));
}
