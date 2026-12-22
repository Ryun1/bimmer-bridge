//! The text of one step of a level-3 trace: GetOpText (EdiabasNet.cs:6997), GetOpArgText
//! (:7014) and GetStringText (:7126), as ExecuteJobPrivate logs it before (">") and after ("<")
//! each opcode (:5835, :5839).
//!
//! The text reads each operand through the same accessors the opcodes use, so it has their side
//! effects: an indexed operand whose end lies past ArrayMaxSize calls SetError(BIP_0001) while
//! the text is built (Operand.GetRawData, :283 and :349), which logs "SetError: …" and, unless the
//! trap is masked, raises the error before the step is logged at all. Upstream builds the whole
//! line as a string and then logs it, so those SetError lines come before the step's line. Here
//! every operand is read before the first byte is written; logStep is the whole of upstream's
//! `LogString(">" + GetOpText(…))`.
//!
//! That is the `.upstream` way of reading (Reads), which the golden traces hold. A trace written
//! for a person must not change the job it shows, so the installed engine's is `.quiet`: the
//! same text, but reading an operand sets no error, logs none and raises nothing (README D77).

const std = @import("std");
const machine = @import("machine.zig");
const operand = @import("operand.zig");
const numbers = @import("numbers.zig");
const Machine = machine.Machine;
const OpError = machine.OpError;
const Operand = operand.Operand;
const Reg = machine.Reg;

/// How a step's text reads its operands.
pub const Reads = enum {
    /// As upstream: a read that fails sets, logs and raises its error, as the opcode's own does.
    upstream,
    /// Without a trace on the job: an operand past the string's limit is shown with no bytes, one
    /// that cannot be read at all as "?", and the machine is left as it was.
    quiet,
};

/// The text of GetOpText (:6997) without the ">" or "<": `ADDR: mnemonic[ arg0][, arg1]`. Every
/// operand is read (with its SetError calls, logged to m.trace) before anything is written to w.
pub fn writeOp(w: *std.Io.Writer, m: *Machine, addr: u32, mnemonic: []const u8, a0: *const Operand, a1: *const Operand) OpError!void {
    const t0 = try ArgText.read(a0, m);
    const t1 = try ArgText.read(a1, m);
    try emit(w, addr, mnemonic, &t0, &t1);
}

/// One step's line to m.trace: `marker` (">" before the opcode, "<" after), writeOp's text and a
/// newline. With no trace writer it does nothing, and reads nothing: upstream builds the text
/// only when it logs it (log level Info, :5833), so the text's SetError calls happen only then,
/// and only with `.upstream` reads.
pub fn logStep(m: *Machine, reads: Reads, marker: u8, addr: u32, mnemonic: []const u8, a0: *const Operand, a1: *const Operand) OpError!void {
    const w = m.trace orelse return;
    const t0, const t1 = switch (reads) {
        .upstream => .{ try ArgText.read(a0, m), try ArgText.read(a1, m) },
        .quiet => .{ ArgText.readQuiet(a0, m), ArgText.readQuiet(a1, m) },
    };
    try w.writeByte(marker);
    try emit(w, addr, mnemonic, &t0, &t1);
    try w.writeByte('\n');
}

fn emit(w: *std.Io.Writer, addr: u32, mnemonic: []const u8, t0: *const ArgText, t1: *const ArgText) error{WriteFailed}!void {
    try w.print("{X:0>8}: ", .{addr});
    try w.writeAll(mnemonic);
    if (!t0.isEmpty()) {
        try w.writeByte(' ');
        try t0.write(w);
    }
    if (!t1.isEmpty()) {
        try w.writeAll(", ");
        try t1.write(w);
    }
}

/// GetOpArgText's pieces for one operand, read before anything is written. `bytes` points into
/// the machine; reading the other operand writes nothing there.
const ArgText = struct {
    op: *const Operand,
    /// A register mode's raw data (reg_s: bytes, a float, or a value that prints nothing),
    /// or a value mode's value.
    raw: machine.Raw = .{ .value = 0 },
    /// The index or increment register's value (OpData2), the length register's (OpData3).
    v2: u32 = 0,
    v3: u32 = 0,
    bytes: []const u8 = "",
    /// A quiet read that failed: shown as "?".
    unread: bool = false,

    /// `read`, with every error masked and nothing logged, and everything an accessor that fails
    /// writes put back: the machine's error state is the job's, not the trace's.
    fn readQuiet(op: *const Operand, m: *Machine) ArgText {
        const saved = .{ m.trace, m.trap_mask, m.trap_bit, m.error_set, m.error_last, m.raised, m.failure };
        defer m.trace, m.trap_mask, m.trap_bit, m.error_set, m.error_last, m.raised, m.failure = saved;
        m.trace = null;
        m.trap_mask = 0xFFFFFFFF;
        return read(op, m) catch .{ .op = op, .unread = true };
    }

    /// GetOpArgText (:7014), its reads in upstream's order.
    fn read(op: *const Operand, m: *Machine) OpError!ArgText {
        var t: ArgText = .{ .op = op };
        switch (op.mode) {
            .none => {},
            .reg_s => {
                t.raw = try op.raw(m);
                if (t.raw == .bytes) t.bytes = try op.array(m);
            },
            .reg_ab, .reg_i, .reg_l, .imm8, .imm16, .imm32 => t.raw = .{ .value = try op.value(m) },
            .imm_str, .idx_imm, .idx_imm_len_imm => t.bytes = try op.array(m),
            .idx_reg, .idx_reg_imm, .idx_reg_len_imm => {
                t.v2 = try regValue(op.data2, m);
                t.bytes = try op.array(m);
            },
            .idx_imm_len_reg => {
                t.v3 = try regValue(op.data3, m);
                t.bytes = try op.array(m);
            },
            .idx_reg_len_reg => {
                t.v2 = try regValue(op.data2, m);
                t.v3 = try regValue(op.data3, m);
                t.bytes = try op.array(m);
            },
        }
        return t;
    }

    /// `((Register)arg.OpDataN).GetValueData()`: the cast fails on anything but a register.
    fn regValue(d: operand.Data, m: *Machine) OpError!u32 {
        return switch (d) {
            .reg => |r| r.value(m),
            else => m.fail("Specified cast is not valid."),
        };
    }

    fn isEmpty(t: *const ArgText) bool {
        if (t.unread) return false;
        return switch (t.op.mode) {
            .none => true,
            .reg_s => t.raw == .value, // neither byte[] nor a float: string.Empty
            else => false,
        };
    }

    fn write(t: *const ArgText, w: *std.Io.Writer) error{WriteFailed}!void {
        if (t.unread) return w.writeByte('?');
        const op = t.op;
        var n1: [2]u8 = undefined;
        var n2: [2]u8 = undefined;
        var n3: [2]u8 = undefined;
        const name1 = regName(op.data1, &n1);
        const name2 = regName(op.data2, &n2);
        const name3 = regName(op.data3, &n3);
        const d2 = immValue(op.data2);
        const d3 = immValue(op.data3);
        switch (op.mode) {
            .none => {},
            .reg_s => switch (t.raw) {
                .bytes => {
                    try w.print("{s}: ", .{name1});
                    try writeString(w, t.bytes);
                },
                .float => |f| {
                    var buf: [32]u8 = undefined;
                    try w.print("{s}: {s}", .{ name1, numbers.doubleToString(&buf, f) });
                },
                .value => {},
            },
            .reg_ab, .reg_i, .reg_l => try w.print("{s}: ${X}", .{ name1, rawValue(t.raw) }),
            .imm8 => try w.print("#${X}.B", .{rawValue(t.raw)}),
            .imm16 => try w.print("#${X}.I", .{rawValue(t.raw)}),
            .imm32 => try w.print("#${X}.L", .{rawValue(t.raw)}),
            .imm_str => {
                try w.writeByte('#');
                try writeString(w, t.bytes);
            },
            .idx_imm => {
                try w.print("{s}[#${X}]: ", .{ name1, d2 });
                try writeString(w, t.bytes);
            },
            .idx_reg => {
                try w.print("{s}[{s}: ${X}]: ", .{ name1, name2, t.v2 });
                try writeString(w, t.bytes);
            },
            .idx_reg_imm => {
                try w.print("{s}[{s}: ${X},#${X}]: ", .{ name1, name2, t.v2, d3 });
                try writeString(w, t.bytes);
            },
            // Upstream's format has no "$" before this index (:7092).
            .idx_imm_len_imm => {
                try w.print("{s}[#{X}],#${X}: ", .{ name1, d2, d3 });
                try writeString(w, t.bytes);
            },
            .idx_imm_len_reg => {
                try w.print("{s}[#{X}],{s}: #${X}: ", .{ name1, d2, name3, t.v3 });
                try writeString(w, t.bytes);
            },
            .idx_reg_len_imm => {
                try w.print("{s}[{s}: ${X}],#${X}: ", .{ name1, name2, t.v2, d3 });
                try writeString(w, t.bytes);
            },
            .idx_reg_len_reg => {
                try w.print("{s}[{s}: ${X}],{s}: #${X}: ", .{ name1, name2, t.v2, name3, t.v3 });
                try writeString(w, t.bytes);
            },
        }
    }

    fn regName(d: operand.Data, buf: *[2]u8) []const u8 {
        return switch (d) {
            .reg => |r| r.name(buf),
            else => "",
        };
    }

    fn immValue(d: operand.Data) u32 {
        return switch (d) {
            .value => |v| v,
            else => 0,
        };
    }

    fn rawValue(raw: machine.Raw) u32 {
        return switch (raw) {
            .value => |v| v,
            else => 0,
        };
    }
};

/// GetStringText (:7126): "{ }" when empty; the text in quotes when every byte but the last is
/// printable (tab, newline, carriage return, 32 to 126) and the last is zero; else each byte as
/// "$XX.B" in braces.
pub fn writeString(w: *std.Io.Writer, data: []const u8) error{WriteFailed}!void {
    if (data.len < 1) return w.writeAll("{ }");
    const printable = for (data[0 .. data.len - 1]) |b| {
        if (!isPrintable(b)) break false;
    } else true;
    if (printable and data[data.len - 1] == 0) {
        // Only ASCII is printable, so Windows-1252 and UTF-8 agree on these bytes.
        try w.writeByte('"');
        try w.writeAll(data[0 .. data.len - 1]);
        return w.writeByte('"');
    }
    try w.writeByte('{');
    for (data, 0..) |b, i| {
        if (i > 0) try w.writeByte(',');
        try w.print("${X}.B", .{b});
    }
    try w.writeByte('}');
}

/// IsPrintable (:7149).
fn isPrintable(b: u8) bool {
    return b == 9 or b == 10 or b == 13 or (b >= 32 and b < 127);
}

const testing = std.testing;
const errors = @import("errors.zig");
const container = @import("container.zig");
const best_asm = @import("../testing/best_asm.zig");
const reg = best_asm.reg;
const TestRig = operand.TestRig;

/// A rig whose one instruction sits at `addr`, as in the reference trace, with m.pc there.
fn rigAt(addr: u32, build: *const fn (*best_asm.Asm) void, string_size: u32) !*TestRig {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    a.out.appendNTimes(arena.allocator(), 0, addr) catch @panic("out of memory");
    build(&a);
    const t = try TestRig.create(a.bytes(), string_size);
    t.m.pc = addr;
    return t;
}

/// writeOp's text of the instruction at m.pc, at `addr` (the ">" line's own, or the "<" line's
/// next address).
fn textOf(t: *TestRig, addr: u32, mnemonic: []const u8) ![]const u8 {
    const i = try operand.decode(&t.m, isNear);
    var out: std.Io.Writer.Allocating = .init(t.arena.allocator());
    try writeOp(&out.writer, &t.m, addr, mnemonic, &i.a0, &i.a1);
    return out.written();
}

fn isNear(op: u8) bool {
    return op == 0x0B or op == 0x47; // jump, jt
}

/// `prefix` and GetStringText's braces for `head` then `zeros` zero bytes, to spell out the
/// reference trace's long lines (checked against the golden file's text when written).
fn line(a: std.mem.Allocator, prefix: []const u8, head: []const u8, zeros: usize) ![]const u8 {
    var out: std.Io.Writer.Allocating = .init(a);
    try out.writer.writeAll(prefix);
    try out.writer.writeByte('{');
    for (head, 0..) |b, i| try out.writer.print("{s}${X}.B", .{ if (i > 0) "," else "", b });
    for (0..zeros) |_| try out.writer.writeAll(",$0.B");
    try out.writer.writeByte('}');
    return out.written();
}

test "writeOp: immediates with their suffix, a string immediate as text, as bytes, and empty" {
    // Lines of policy/cases/golden/trace-offline.txt.gz.
    {
        const t = try rigAt(0xA0, struct {
            fn f(a: *best_asm.Asm) void {
                _ = a.op("ergi", .{ .imm_str = "DONE\x00" }, .{ .imm16 = 1 });
            }
        }.f, 1024);
        defer t.destroy();
        try testing.expectEqualStrings("000000A0: ergi #\"DONE\", #$1.I", try textOf(t, 0xA0, "ergi"));
    }
    {
        const t = try rigAt(0x2BF, struct {
            fn f(a: *best_asm.Asm) void {
                _ = a.op("move", .{ .reg_s = reg.S2 }, .{ .imm_str = "\x12\x34\x56\x78" });
            }
        }.f, 1024);
        defer t.destroy();
        try testing.expectEqualStrings("000002BF: move S2: { }, #{$12.B,$34.B,$56.B,$78.B}", try textOf(t, 0x2BF, "move"));
    }
    {
        const t = try rigAt(0x45B, struct {
            fn f(a: *best_asm.Asm) void {
                _ = a.op("slen", .{ .reg_l = reg.L4 }, .{ .imm_str = "" });
            }
        }.f, 1024);
        defer t.destroy();
        try t.setReg(reg.L4, 3);
        try testing.expectEqualStrings("0000045B: slen L4: $3, #{ }", try textOf(t, 0x45B, "slen"));
    }
    {
        // A string of its terminating zero alone is printable: two quotes.
        const t = try rigAt(0x831, struct {
            fn f(a: *best_asm.Asm) void {
                _ = a.op("shmset", .{ .imm_str = "\x00" }, .{ .imm_str = "TEST\x00" });
            }
        }.f, 1024);
        defer t.destroy();
        try testing.expectEqualStrings("00000831: shmset #\"\", #\"TEST\"", try textOf(t, 0x831, "shmset"));
    }
    {
        // A near opcode's imm32 is printed as the absolute address decode made of it.
        const t = try rigAt(0xD0C, struct {
            fn f(a: *best_asm.Asm) void {
                _ = a.op("jt", .{ .imm32 = 0xD17 - 0xD13 }, .{ .imm8 = 0x20 });
            }
        }.f, 1024);
        defer t.destroy();
        try testing.expectEqualStrings("00000D0C: jt #$D17.L, #$20.B", try textOf(t, 0xD0C, "jt"));
    }
    {
        const t = try rigAt(0x340, struct {
            fn f(a: *best_asm.Asm) void {
                _ = a.op("pushf", .none, .none);
            }
        }.f, 1024);
        defer t.destroy();
        try testing.expectEqualStrings("00000340: pushf", try textOf(t, 0x340, "pushf"));
    }
}

test "writeOp: registers with their values, byte, int and long, A and B" {
    {
        const t = try rigAt(0x33C, struct {
            fn f(a: *best_asm.Asm) void {
                _ = a.op("subb", .{ .reg_l = reg.L4 }, .{ .reg_l = reg.L5 });
            }
        }.f, 1024);
        defer t.destroy();
        try t.setReg(reg.L4, 2);
        try t.setReg(reg.L5, 4);
        try testing.expectEqualStrings("0000033C: subb L4: $2, L5: $4", try textOf(t, 0x33C, "subb"));
    }
    {
        const t = try rigAt(0x7DE, struct {
            fn f(a: *best_asm.Asm) void {
                _ = a.op("clear", .{ .reg_i = reg.I0 }, .none);
            }
        }.f, 1024);
        defer t.destroy();
        try t.setReg(reg.I0, 0x7FC);
        try testing.expectEqualStrings("000007DE: clear I0: $7FC", try textOf(t, 0x7DE, "clear"));
    }
    {
        const t = try rigAt(0xE7F, struct {
            fn f(a: *best_asm.Asm) void {
                _ = a.op("ergb", .{ .imm_str = "ADDS1\x00" }, .{ .reg_ab = reg.B0 });
            }
        }.f, 1024);
        defer t.destroy();
        try t.setReg(reg.B0, 0x57);
        try testing.expectEqualStrings("00000E7F: ergb #\"ADDS1\", B0: $57", try textOf(t, 0xE7F, "ergb"));
    }
    {
        // An A register is named A, not B10 (Register.GetName: index > 15).
        const t = try rigAt(0, struct {
            fn f(a: *best_asm.Asm) void {
                _ = a.op("move", .{ .reg_ab = reg.AF }, .{ .reg_i = reg.IF });
            }
        }.f, 1024);
        defer t.destroy();
        try t.setReg(reg.IF, 0xABCD);
        try testing.expectEqualStrings("00000000: move AF: $AB, IF: $ABCD", try textOf(t, 0, "move"));
    }
}

test "writeOp: a string register as text, as bytes, or empty; a float register as .NET prints a double" {
    {
        const t = try rigAt(0x1BB, struct {
            fn f(a: *best_asm.Asm) void {
                _ = a.op("clear", .{ .reg_s = reg.S1 }, .none);
            }
        }.f, 1024);
        defer t.destroy();
        try testing.expectEqualStrings("000001BB: clear S1: { }", try textOf(t, 0x1BB, "clear"));
    }
    {
        const t = try rigAt(0x1DB, struct {
            fn f(a: *best_asm.Asm) void {
                _ = a.op("clear", .{ .reg_s = reg.S0 }, .none);
            }
        }.f, 1024);
        defer t.destroy();
        try t.s(reg.S0, &([_]u8{0xFF} ** 16));
        try testing.expectEqualStrings(try line(t.arena.allocator(), "000001DB: clear S0: ", &([_]u8{0xFF} ** 16), 0), try textOf(t, 0x1DB, "clear"));
    }
    {
        const t = try rigAt(0xA38, struct {
            fn f(a: *best_asm.Asm) void {
                _ = a.op("flt2a", .{ .reg_s = reg.S0 }, .{ .reg_s = reg.F0 });
            }
        }.f, 1024);
        defer t.destroy();
        try t.s(reg.S0, "1235.7\x00");
        t.m.floats[0] = 1235.6789;
        try testing.expectEqualStrings("00000A38: flt2a S0: \"1235.7\", F0: 1235.6789", try textOf(t, 0xA38, "flt2a"));
    }
    {
        const t = try rigAt(0x479, struct {
            fn f(a: *best_asm.Asm) void {
                _ = a.op("fix2flt", .{ .reg_s = reg.F0 }, .{ .imm32 = 0xFF439EB2 });
            }
        }.f, 1024);
        defer t.destroy();
        t.m.floats[0] = -12345678;
        try testing.expectEqualStrings("00000479: fix2flt F0: -12345678, #$FF439EB2.L", try textOf(t, 0x479, "fix2flt"));
    }
    {
        // reg_s naming an integer register: GetRawData is neither byte[] nor a float, and
        // GetOpArgText gives string.Empty; the comma goes with it.
        const t = try rigAt(0, struct {
            fn f(a: *best_asm.Asm) void {
                _ = a.op("move", .{ .reg_s = reg.L0 }, .{ .reg_s = reg.B0 });
            }
        }.f, 1024);
        defer t.destroy();
        try testing.expectEqualStrings("00000000: move", try textOf(t, 0, "move"));
    }
    {
        // A register mode naming a float register: GetValueData's failure.
        const t = try rigAt(0, struct {
            fn f(a: *best_asm.Asm) void {
                _ = a.op("move", .{ .reg_ab = reg.F0 }, .none);
            }
        }.f, 1024);
        defer t.destroy();
        try testing.expectError(error.Failed, textOf(t, 0, "move"));
    }
}

test "writeOp: the seven indexed forms, each from a line of fix_core's CORE_INDEXED" {
    // policy/cases/golden/trace-fixtures.txt.gz, job CORE_INDEXED: S1 was "ABCDEFGH" then scut to "ABCD";
    // the buffer (1024) still holds EFGH after it.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const al = arena.allocator();
    const Case = struct { addr: u32, mnemonic: []const u8, build: *const fn (*best_asm.Asm) void, want: []const u8, b0: u8 = 0x78 };
    const cases = [_]Case{
        .{ .addr = 0xB87, .mnemonic = "move", .build = struct {
            fn f(a: *best_asm.Asm) void {
                _ = a.op("move", .{ .reg_ab = reg.B0 }, .{ .idx_imm = .{ .r = reg.S1, .idx = 6 } });
            }
        }.f, .want = try line(al, "00000B87: move B0: $78, S1[#$6]: ", &.{ 0x47, 0x48 }, 1016) },
        .{ .addr = 0xBA7, .mnemonic = "move", .build = struct {
            fn f(a: *best_asm.Asm) void {
                _ = a.op("move", .{ .reg_ab = reg.B0 }, .{ .idx_reg = .{ .r = reg.S1, .ri = reg.B1 } });
            }
        }.f, .want = try line(al, "00000BA7: move B0: $47, S1[B1: $5]: ", &.{ 0x46, 0x47, 0x48 }, 1016), .b0 = 0x47 },
        .{ .addr = 0xBC2, .mnemonic = "move", .build = struct {
            fn f(a: *best_asm.Asm) void {
                _ = a.op("move", .{ .reg_ab = reg.B0 }, .{ .idx_reg_imm = .{ .r = reg.S1, .ri = reg.B1, .inc = 2 } });
            }
        }.f, .want = try line(al, "00000BC2: move B0: $46, S1[B1: $5,#$2]: ", &.{0x48}, 1016), .b0 = 0x46 },
        .{ .addr = 0xBFB, .mnemonic = "move", .build = struct {
            fn f(a: *best_asm.Asm) void {
                _ = a.op("move", .{ .reg_s = reg.S2 }, .{ .idx_imm_len_imm = .{ .r = reg.S1, .idx = 2, .len = 4 } });
            }
        }.f, .want = "00000BFB: move S2: { }, S1[#2],#$4: {$43.B,$44.B,$45.B,$46.B}" },
        .{ .addr = 0xC1C, .mnemonic = "move", .build = struct {
            fn f(a: *best_asm.Asm) void {
                _ = a.op("move", .{ .reg_s = reg.S3 }, .{ .idx_imm_len_reg = .{ .r = reg.S1, .idx = 1, .rl = reg.BE } });
            }
        }.f, .want = "00000C1C: move S3: { }, S1[#1],BE: #$3: {$42.B,$43.B,$44.B}" },
        .{ .addr = 0xC38, .mnemonic = "move", .build = struct {
            fn f(a: *best_asm.Asm) void {
                _ = a.op("move", .{ .reg_s = reg.S4 }, .{ .idx_reg_len_imm = .{ .r = reg.S1, .ri = reg.B1, .len = 3 } });
            }
        }.f, .want = "00000C38: move S4: { }, S1[B1: $5],#$3: {$46.B,$47.B,$48.B}" },
        .{ .addr = 0xC54, .mnemonic = "move", .build = struct {
            fn f(a: *best_asm.Asm) void {
                _ = a.op("move", .{ .reg_s = reg.S5 }, .{ .idx_reg_len_reg = .{ .r = reg.S1, .ri = reg.B1, .rl = reg.BE } });
            }
        }.f, .want = "00000C54: move S5: { }, S1[B1: $5],BE: #$3: {$46.B,$47.B,$48.B}" },
    };
    for (cases) |c| {
        const t = try rigAt(c.addr, c.build, 1024);
        defer t.destroy();
        try t.s(reg.S1, "ABCDEFGH");
        try t.s(reg.S1, "ABCD");
        try t.setReg(reg.B0, c.b0);
        try t.setReg(reg.B1, 5);
        try t.setReg(reg.BE, 3);
        try testing.expectEqualStrings(c.want, try textOf(t, c.addr, c.mnemonic));
    }
}

test "writeOp: an indexed target with bytes left from a larger job's buffer, and printable text" {
    {
        // trace-offline: S0's buffer is 2048 (the job's string size), four bytes from 0x7FC.
        const t = try rigAt(0x733, struct {
            fn f(a: *best_asm.Asm) void {
                _ = a.op("move", .{ .idx_imm = .{ .r = reg.S0, .idx = 0x7FC } }, .{ .imm8 = 0x41 });
            }
        }.f, 2048);
        defer t.destroy();
        try testing.expectEqualStrings("00000733: move S0[#$7FC]: {$0.B,$0.B,$0.B,$0.B}, #$41.B", try textOf(t, 0x733, "move"));
    }
    {
        // CORE_INDEXED's "<" line after writing Z at 0x3FE: 5A 00, printable with its zero.
        const t = try rigAt(0xCE9, struct {
            fn f(a: *best_asm.Asm) void {
                _ = a.op("move", .{ .idx_imm = .{ .r = reg.S9, .idx = 0x3FE } }, .{ .imm8 = 0x5A });
            }
        }.f, 1024);
        defer t.destroy();
        const i = try operand.decode(&t.m, isNear);
        try i.a0.setValue(&t.m, try i.a1.valueLen(&t.m, try operand.argsValueLength(&i.a0, &i.a1, &t.m)));
        var out: std.Io.Writer.Allocating = .init(testing.allocator);
        defer out.deinit();
        try writeOp(&out.writer, &t.m, i.next, "move", &i.a0, &i.a1);
        try testing.expectEqualStrings("00000CEF: move S9[#$3FE]: \"Z\", #$5A.B", out.written());
    }
}

test "logStep: the SetError lines an indexed operand's text causes come before its step, three for a write past ArrayMaxSize" {
    // policy/cases/golden/trace-fixtures.txt.gz, fix_core's CORE_INDEXED with the trap masked (settmr
    // #$1.L): the ">" text reads S9[#$3FF] (SetError), move writes it (SetError), the "<" text
    // reads it again (SetError).
    const t = try rigAt(0xD2C, struct {
        fn f(a: *best_asm.Asm) void {
            _ = a.op("move", .{ .idx_imm = .{ .r = reg.S9, .idx = 0x3FF } }, .{ .imm8 = 0x5B });
        }
    }.f, 1024);
    defer t.destroy();
    const m = &t.m;
    var out: std.Io.Writer.Allocating = .init(testing.allocator);
    defer out.deinit();
    m.trace = &out.writer;
    m.trap_mask = 1;
    const i = try operand.decode(m, isNear);
    try logStep(m, .upstream, '>', i.addr, "move", &i.a0, &i.a1);
    // OpMove's value path (EdOperations.cs:1297): GetArgsValueLength, GetValueData, SetRawData.
    try i.a0.setValue(m, try i.a1.valueLen(m, try operand.argsValueLength(&i.a0, &i.a1, m)));
    try logStep(m, .upstream, '<', i.next, "move", &i.a0, &i.a1);
    try testing.expectEqualStrings(
        \\SetError: EDIABAS_BIP_0001
        \\>00000D2C: move S9[#$3FF]: { }, #$5B.B
        \\SetError: EDIABAS_BIP_0001
        \\SetError: EDIABAS_BIP_0001
        \\<00000D32: move S9[#$3FF]: { }, #$5B.B
        \\
    , out.written());
}

test "logStep: an unmasked error raised while the step's text is built ends the job before the step is logged" {
    // policy/cases/golden/trace-offline.txt.gz, run results31, cmd_test1.prg's TEST_RAISE_BIP1: after
    // `settmr L4: $0` and `clear S0: { }`, the trace holds "SetError: EDIABAS_BIP_0001" and the
    // job's end, with no ">" line for the instruction at 0x1C33.
    const io = testing.io;
    var dir = try @import("../testing/ecu.zig").openTestEcu(io);
    defer dir.close(io);
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var d: container.DirLoader = .{ .io = io, .dir = dir };
    var diag: container.Diagnostic = .{};
    const program = try container.open(a, .dir(&d), "cmd_test1", &diag);
    const job = program.job("TEST_RAISE_BIP1").?;
    var shared: machine.SharedMemory = .init(testing.allocator);
    defer shared.deinit();
    var m: Machine = try .init(a, &shared);
    try m.beginJob(&program.units[job.unit], job, .own, "");
    var out: std.Io.Writer.Allocating = .init(testing.allocator);
    defer out.deinit();
    m.trace = &out.writer;
    m.pc = 0x1C33;
    const i = try operand.decode(&m, isNear);
    // move S0[#$FFFF], #$0.B: 0xFFFF + 1 is past ArrayMaxSize (1023).
    try testing.expectEqual(0x00, i.opcode);
    try testing.expectEqual(operand.Mode.idx_imm, i.a0.mode);
    try testing.expectEqual(operand.Data{ .value = 0xFFFF }, i.a0.data2);
    try testing.expectError(error.Raised, logStep(&m, .upstream, '>', i.addr, "move", &i.a0, &i.a1));
    try testing.expectEqual(errors.bip_0001, m.raised);
    try testing.expectEqualStrings("SetError: EDIABAS_BIP_0001\n", out.written());
}

test "logStep with no trace writer reads nothing: no SetError, no raise" {
    const t = try rigAt(0, struct {
        fn f(a: *best_asm.Asm) void {
            _ = a.op("move", .{ .idx_imm = .{ .r = reg.S9, .idx = 0x3FF } }, .none);
        }
    }.f, 1024);
    defer t.destroy();
    const i = try operand.decode(&t.m, isNear);
    try logStep(&t.m, .upstream, '>', i.addr, "move", &i.a0, &i.a1);
    try testing.expectEqual(-1, t.m.trap_bit);
}

test "logStep, quiet: a read past ArrayMaxSize or one that fails is shown and leaves the machine's error state alone" {
    const t = try rigAt(0, struct {
        fn f(a: *best_asm.Asm) void {
            _ = a.op("move", .{ .idx_imm = .{ .r = reg.S9, .idx = 0x3FF } }, .{ .reg_ab = reg.F0 });
        }
    }.f, 1024);
    defer t.destroy();
    const m = &t.m;
    var out: std.Io.Writer.Allocating = .init(testing.allocator);
    defer out.deinit();
    m.trace = &out.writer;
    // What an earlier error left, which jt and eerr read, and the last failure's message.
    m.trap_mask = 2;
    m.trap_bit = 5;
    m.error_last = errors.sys_0008;
    m.failure = "before";
    const i = try operand.decode(m, isNear);
    try logStep(m, .quiet, '>', i.addr, "move", &i.a0, &i.a1);
    try testing.expectEqualStrings(">00000000: move S9[#$3FF]: { }, ?\n", out.written());
    try testing.expectEqual(2, m.trap_mask);
    try testing.expectEqual(5, m.trap_bit);
    try testing.expect(!m.error_set);
    try testing.expectEqual(errors.sys_0008, m.error_last);
    try testing.expectEqual(errors.err_none, m.raised);
    try testing.expectEqualStrings("before", m.failure);
    try testing.expect(m.trace == &out.writer);
}

test "GetStringText: empty, printable with its zero, and bytes otherwise" {
    var out: std.Io.Writer.Allocating = .init(testing.allocator);
    defer out.deinit();
    const w = &out.writer;
    try writeString(w, "");
    try w.writeByte('|');
    try writeString(w, "a\tb\r\n\x00");
    try w.writeByte('|');
    try writeString(w, "ab"); // no zero at the end
    try w.writeByte('|');
    try writeString(w, "a\x00b\x00"); // a zero inside is not printable
    try w.writeByte('|');
    try writeString(w, "\x7F\x00"); // DEL is not printable
    try w.writeByte('|');
    try writeString(w, "\x00");
    try testing.expectEqualStrings("{ }|\"a\tb\r\n\"|{$61.B,$62.B}|{$61.B,$0.B,$62.B,$0.B}|{$7F.B,$0.B}|\"\"", out.written());
}
