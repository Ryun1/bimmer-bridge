//! A BEST/2 instruction encoder, for writing test SGBD files by hand: each instruction as
//! EdiabasNet.GetOpArg reads it (EdiabasNet.cs:6802; mac-mcp/src/sgbdCode.ts reads the same).
//! An instruction is the opcode byte, a mode byte (arg 0's mode in the high nibble, arg 1's in
//! the low), then arg 0's operand bytes, then arg 1's. Opcode numbers come from upstream's own
//! table, policy/cases/golden/opcodes.json, built in. The bytes are plain: SgbdBuilder applies the XOR.
//! For tests only: give it an arena; running out of memory panics, so calls chain.

const std = @import("std");
const Allocator = std.mem.Allocator;

/// An operand. The field order is the mode number (EdiabasNet.OpAddrMode, 0 to 15).
pub const Arg = union(enum) {
    none,
    reg_s: u8,
    reg_ab: u8,
    reg_i: u8,
    reg_l: u8,
    imm8: u8,
    imm16: u16,
    imm32: u32,
    /// The bytes as given; the caller adds a terminator where the op wants one (upstream's
    /// string immediates carry their terminating zero inside the length).
    imm_str: []const u8,
    idx_imm: struct { r: u8, idx: u16 },
    idx_reg: struct { r: u8, ri: u8 },
    idx_reg_imm: struct { r: u8, ri: u8, inc: u16 },
    idx_imm_len_imm: struct { r: u8, idx: u16, len: u16 },
    idx_imm_len_reg: struct { r: u8, idx: u16, rl: u8 },
    idx_reg_len_imm: struct { r: u8, ri: u8, len: u16 },
    idx_reg_len_reg: struct { r: u8, ri: u8, rl: u8 },
};

/// Every register, under upstream's name (Register.GetName) and number (EdiabasNet.RegisterList,
/// EdiabasNet.cs:1865): B0-BF, I0-IF, L0-L7, S0-SF, F0-F7, A0-AF. The numbers do not run on
/// across a group (S7 is 0x23 but S8 is 0x2C; BF is 0x0F but A0 is 0x80): name a register, do
/// not add to one. The byte, int and long registers share one 32-byte file: I0 is B0-B1, L0 is
/// B0-B3, I8 is A0-A1, L4 is A0-A3, and A0-AF are bytes 16-31.
pub const reg = struct {
    pub const B0: u8 = 0x00;
    pub const B1: u8 = 0x01;
    pub const B2: u8 = 0x02;
    pub const B3: u8 = 0x03;
    pub const B4: u8 = 0x04;
    pub const B5: u8 = 0x05;
    pub const B6: u8 = 0x06;
    pub const B7: u8 = 0x07;
    pub const B8: u8 = 0x08;
    pub const B9: u8 = 0x09;
    pub const BA: u8 = 0x0A;
    pub const BB: u8 = 0x0B;
    pub const BC: u8 = 0x0C;
    pub const BD: u8 = 0x0D;
    pub const BE: u8 = 0x0E;
    pub const BF: u8 = 0x0F;
    pub const I0: u8 = 0x10;
    pub const I1: u8 = 0x11;
    pub const I2: u8 = 0x12;
    pub const I3: u8 = 0x13;
    pub const I4: u8 = 0x14;
    pub const I5: u8 = 0x15;
    pub const I6: u8 = 0x16;
    pub const I7: u8 = 0x17;
    pub const L0: u8 = 0x18;
    pub const L1: u8 = 0x19;
    pub const L2: u8 = 0x1A;
    pub const L3: u8 = 0x1B;
    pub const S0: u8 = 0x1C;
    pub const S1: u8 = 0x1D;
    pub const S2: u8 = 0x1E;
    pub const S3: u8 = 0x1F;
    pub const S4: u8 = 0x20;
    pub const S5: u8 = 0x21;
    pub const S6: u8 = 0x22;
    pub const S7: u8 = 0x23;
    pub const F0: u8 = 0x24;
    pub const F1: u8 = 0x25;
    pub const F2: u8 = 0x26;
    pub const F3: u8 = 0x27;
    pub const F4: u8 = 0x28;
    pub const F5: u8 = 0x29;
    pub const F6: u8 = 0x2A;
    pub const F7: u8 = 0x2B;
    pub const S8: u8 = 0x2C;
    pub const S9: u8 = 0x2D;
    pub const SA: u8 = 0x2E;
    pub const SB: u8 = 0x2F;
    pub const SC: u8 = 0x30;
    pub const SD: u8 = 0x31;
    pub const SE: u8 = 0x32;
    pub const SF: u8 = 0x33;
    pub const A0: u8 = 0x80;
    pub const A1: u8 = 0x81;
    pub const A2: u8 = 0x82;
    pub const A3: u8 = 0x83;
    pub const A4: u8 = 0x84;
    pub const A5: u8 = 0x85;
    pub const A6: u8 = 0x86;
    pub const A7: u8 = 0x87;
    pub const A8: u8 = 0x88;
    pub const A9: u8 = 0x89;
    pub const AA: u8 = 0x8A;
    pub const AB: u8 = 0x8B;
    pub const AC: u8 = 0x8C;
    pub const AD: u8 = 0x8D;
    pub const AE: u8 = 0x8E;
    pub const AF: u8 = 0x8F;
    pub const I8: u8 = 0x90;
    pub const I9: u8 = 0x91;
    pub const IA: u8 = 0x92;
    pub const IB: u8 = 0x93;
    pub const IC: u8 = 0x94;
    pub const ID: u8 = 0x95;
    pub const IE: u8 = 0x96;
    pub const IF: u8 = 0x97;
    pub const L4: u8 = 0x98;
    pub const L5: u8 = 0x99;
    pub const L6: u8 = 0x9A;
    pub const L7: u8 = 0x9B;
    /// mac-mcp/src/sgbdCode.ts's name for A0.
    pub const B10: u8 = A0;
};

const Opcode = struct { code: u8, mnemonic: []const u8 };

pub const Asm = struct {
    arena: Allocator,
    opcodes: []const Opcode,
    out: std.ArrayList(u8) = .empty,

    pub fn init(arena: Allocator) Asm {
        return .{ .arena = arena, .opcodes = opcodeTable(arena) };
    }

    /// Appends one instruction. Panics on a mnemonic the table does not have.
    pub fn op(self: *Asm, mnemonic: []const u8, a0: Arg, a1: Arg) *Asm {
        const code = for (self.opcodes) |o| {
            if (std.mem.eql(u8, o.mnemonic, mnemonic)) break o.code;
        } else std.debug.panic("best_asm: no opcode {s}", .{mnemonic});
        self.put(&.{ code, @as(u8, mode(a0)) << 4 | mode(a1) });
        self.operand(a0);
        self.operand(a1);
        return self;
    }

    /// The code so far, plain.
    pub fn bytes(self: *const Asm) []const u8 {
        return self.out.items;
    }

    fn put(self: *Asm, b: []const u8) void {
        self.out.appendSlice(self.arena, b) catch oom();
    }

    fn put16(self: *Asm, v: u16) void {
        var buf: [2]u8 = undefined;
        std.mem.writeInt(u16, &buf, v, .little);
        self.put(&buf);
    }

    fn operand(self: *Asm, a: Arg) void {
        switch (a) {
            .none => {},
            .reg_s, .reg_ab, .reg_i, .reg_l, .imm8 => |r| self.put(&.{r}),
            .imm16 => |v| self.put16(v),
            .imm32 => |v| {
                var buf: [4]u8 = undefined;
                std.mem.writeInt(u32, &buf, v, .little);
                self.put(&buf);
            },
            .imm_str => |s| {
                // The decoder reads the length as an i16.
                if (s.len > std.math.maxInt(i16)) @panic("best_asm: string immediate longer than 32767 bytes");
                self.put16(@intCast(s.len));
                self.put(s);
            },
            .idx_imm => |x| {
                self.put(&.{x.r});
                self.put16(x.idx);
            },
            .idx_reg => |x| self.put(&.{ x.r, x.ri }),
            .idx_reg_imm => |x| {
                self.put(&.{ x.r, x.ri });
                self.put16(x.inc);
            },
            .idx_imm_len_imm => |x| {
                self.put(&.{x.r});
                self.put16(x.idx);
                self.put16(x.len);
            },
            .idx_imm_len_reg => |x| {
                self.put(&.{x.r});
                self.put16(x.idx);
                self.put(&.{x.rl});
            },
            .idx_reg_len_imm => |x| {
                self.put(&.{ x.r, x.ri });
                self.put16(x.len);
            },
            .idx_reg_len_reg => |x| self.put(&.{ x.r, x.ri, x.rl }),
        }
    }
};

fn mode(a: Arg) u4 {
    return @intFromEnum(std.meta.activeTag(a));
}

/// A JSON string, strictly (std.json would also fill a []const u8 from an array of integers).
const Text = struct {
    text: []const u8,

    pub fn jsonParse(arena: Allocator, source: anytype, options: std.json.ParseOptions) !Text {
        if (try source.peekNextTokenType() != .string) return error.UnexpectedToken;
        return .{ .text = try std.json.innerParse([]const u8, arena, source, options) };
    }
};

/// The built-in table, read once per Asm. It is this repo's own file, checked by the C# test
/// that writes it, so a table that does not read is a broken build: it panics.
fn opcodeTable(arena: Allocator) []const Opcode {
    const Entry = struct { code: Text, mnemonic: Text, implemented: bool };
    const entries = std.json.parseFromSliceLeaky([]const Entry, arena, @embedFile("opcodes_json"), .{}) catch |e|
        std.debug.panic("best_asm: policy/cases/golden/opcodes.json does not read: {s}", .{@errorName(e)});
    const out = arena.alloc(Opcode, entries.len) catch oom();
    for (entries, out) |e, *o| {
        o.* = .{
            .code = std.fmt.parseInt(u8, e.code.text, 16) catch
                std.debug.panic("best_asm: opcode {s} has code {s}", .{ e.mnemonic.text, e.code.text }),
            .mnemonic = e.mnemonic.text,
        };
    }
    return out;
}

fn oom() noreturn {
    @panic("out of memory");
}

const testing = std.testing;

test "move S1, \"AB\" encodes as opcode, mode byte, register, length, bytes" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: Asm = .init(arena.allocator());
    try testing.expectEqualSlices(u8, &.{ 0x00, 0x18, 0x1D, 0x02, 0x00, 'A', 'B' }, a.op("move", .{ .reg_s = reg.S1 }, .{ .imm_str = "AB" }).bytes());
}

test "each operand form has the length the decoder expects" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const cases = [_]struct { arg: Arg, len: usize }{
        .{ .arg = .none, .len = 0 },
        .{ .arg = .{ .reg_s = reg.S0 }, .len = 1 },
        .{ .arg = .{ .reg_ab = reg.B0 }, .len = 1 },
        .{ .arg = .{ .reg_i = reg.I0 }, .len = 1 },
        .{ .arg = .{ .reg_l = reg.L0 }, .len = 1 },
        .{ .arg = .{ .imm8 = 0x12 }, .len = 1 },
        .{ .arg = .{ .imm16 = 0x1234 }, .len = 2 },
        .{ .arg = .{ .imm32 = 0x12345678 }, .len = 4 },
        .{ .arg = .{ .imm_str = "abc" }, .len = 2 + 3 },
        .{ .arg = .{ .idx_imm = .{ .r = reg.S0, .idx = 1 } }, .len = 3 },
        .{ .arg = .{ .idx_reg = .{ .r = reg.S0, .ri = reg.B0 } }, .len = 2 },
        .{ .arg = .{ .idx_reg_imm = .{ .r = reg.S0, .ri = reg.B0, .inc = 1 } }, .len = 4 },
        .{ .arg = .{ .idx_imm_len_imm = .{ .r = reg.S0, .idx = 1, .len = 2 } }, .len = 5 },
        .{ .arg = .{ .idx_imm_len_reg = .{ .r = reg.S0, .idx = 1, .rl = reg.B0 } }, .len = 4 },
        .{ .arg = .{ .idx_reg_len_imm = .{ .r = reg.S0, .ri = reg.B0, .len = 2 } }, .len = 4 },
        .{ .arg = .{ .idx_reg_len_reg = .{ .r = reg.S0, .ri = reg.B0, .rl = reg.B10 } }, .len = 3 },
    };
    for (cases, 0..) |c, m| {
        // As arg 0 and as arg 1: the mode lands in its nibble, the operand after the mode byte.
        var a: Asm = .init(arena.allocator());
        const first = a.op("move", c.arg, .none).bytes();
        try testing.expectEqual(2 + c.len, first.len);
        try testing.expectEqual(@as(u8, @intCast(m)) << 4, first[1]);
        var b: Asm = .init(arena.allocator());
        const second = b.op("move", .none, c.arg).bytes();
        try testing.expectEqual(2 + c.len, second.len);
        try testing.expectEqual(@as(u8, @intCast(m)), second[1]);
        try testing.expectEqualSlices(u8, first[2..], second[2..]);
    }
}

test "operand bytes are little-endian in the decoder's field order" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: Asm = .init(arena.allocator());
    _ = a.op("move", .{ .imm32 = 0x12345678 }, .{ .imm16 = 0xABCD })
        .op("move", .{ .idx_reg_imm = .{ .r = 0x1C, .ri = 0x10, .inc = 0x0102 } }, .{ .idx_imm_len_reg = .{ .r = 0x2C, .idx = 0x0304, .rl = 0x80 } })
        .op("move", .{ .idx_imm_len_imm = .{ .r = 0x1D, .idx = 0x0506, .len = 0x0708 } }, .{ .idx_reg_len_imm = .{ .r = 0x1E, .ri = 0x11, .len = 0x090A } });
    try testing.expectEqualSlices(u8, &.{
        0x00, 0x76, 0x78, 0x56, 0x34, 0x12, 0xCD, 0xAB,
        0x00, 0xBD, 0x1C, 0x10, 0x02, 0x01, 0x2C, 0x04,
        0x03, 0x80, 0x00, 0xCE, 0x1D, 0x06, 0x05, 0x08,
        0x07, 0x1E, 0x11, 0x0A, 0x09,
    }, a.bytes());
}

test "reg names every register upstream has, under its name and number" {
    // EdiabasNet.RegisterList (EdiabasNet.cs:1865) in order, named as Register.GetName names them.
    const upstream = [_]struct { []const u8, u8 }{
        .{ "B0", 0x00 },
        .{ "B1", 0x01 },
        .{ "B2", 0x02 },
        .{ "B3", 0x03 },
        .{ "B4", 0x04 },
        .{ "B5", 0x05 },
        .{ "B6", 0x06 },
        .{ "B7", 0x07 },
        .{ "B8", 0x08 },
        .{ "B9", 0x09 },
        .{ "BA", 0x0A },
        .{ "BB", 0x0B },
        .{ "BC", 0x0C },
        .{ "BD", 0x0D },
        .{ "BE", 0x0E },
        .{ "BF", 0x0F },
        .{ "I0", 0x10 },
        .{ "I1", 0x11 },
        .{ "I2", 0x12 },
        .{ "I3", 0x13 },
        .{ "I4", 0x14 },
        .{ "I5", 0x15 },
        .{ "I6", 0x16 },
        .{ "I7", 0x17 },
        .{ "L0", 0x18 },
        .{ "L1", 0x19 },
        .{ "L2", 0x1A },
        .{ "L3", 0x1B },
        .{ "S0", 0x1C },
        .{ "S1", 0x1D },
        .{ "S2", 0x1E },
        .{ "S3", 0x1F },
        .{ "S4", 0x20 },
        .{ "S5", 0x21 },
        .{ "S6", 0x22 },
        .{ "S7", 0x23 },
        .{ "F0", 0x24 },
        .{ "F1", 0x25 },
        .{ "F2", 0x26 },
        .{ "F3", 0x27 },
        .{ "F4", 0x28 },
        .{ "F5", 0x29 },
        .{ "F6", 0x2A },
        .{ "F7", 0x2B },
        .{ "S8", 0x2C },
        .{ "S9", 0x2D },
        .{ "SA", 0x2E },
        .{ "SB", 0x2F },
        .{ "SC", 0x30 },
        .{ "SD", 0x31 },
        .{ "SE", 0x32 },
        .{ "SF", 0x33 },
        .{ "A0", 0x80 },
        .{ "A1", 0x81 },
        .{ "A2", 0x82 },
        .{ "A3", 0x83 },
        .{ "A4", 0x84 },
        .{ "A5", 0x85 },
        .{ "A6", 0x86 },
        .{ "A7", 0x87 },
        .{ "A8", 0x88 },
        .{ "A9", 0x89 },
        .{ "AA", 0x8A },
        .{ "AB", 0x8B },
        .{ "AC", 0x8C },
        .{ "AD", 0x8D },
        .{ "AE", 0x8E },
        .{ "AF", 0x8F },
        .{ "I8", 0x90 },
        .{ "I9", 0x91 },
        .{ "IA", 0x92 },
        .{ "IB", 0x93 },
        .{ "IC", 0x94 },
        .{ "ID", 0x95 },
        .{ "IE", 0x96 },
        .{ "IF", 0x97 },
        .{ "L4", 0x98 },
        .{ "L5", 0x99 },
        .{ "L6", 0x9A },
        .{ "L7", 0x9B },
    };
    inline for (upstream) |r| try testing.expectEqual(r[1], @field(reg, r[0]));
    // Where arithmetic on a run's first register would go wrong.
    try testing.expectEqual(0x2C, reg.S8);
    try testing.expectEqual(0x24, reg.F0);
    try testing.expectEqual(0x80, reg.A0);
    try testing.expectEqual(0x90, reg.I8);
    try testing.expectEqual(0x98, reg.L4);
    // sgbdCode.ts's name for A0, kept.
    try testing.expectEqual(reg.A0, reg.B10);
}

test "every mnemonic in the golden opcode table assembles to its code" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const Entry = struct { code: Text, mnemonic: Text, implemented: bool };
    const entries = try std.json.parseFromSliceLeaky([]const Entry, arena.allocator(), @embedFile("opcodes_json"), .{});
    try testing.expectEqual(184, entries.len);
    for (entries) |e| {
        var a: Asm = .init(arena.allocator());
        const code = try std.fmt.parseInt(u8, e.code.text, 16);
        try testing.expectEqualSlices(u8, &.{ code, 0x00 }, a.op(e.mnemonic.text, .none, .none).bytes());
    }
}
