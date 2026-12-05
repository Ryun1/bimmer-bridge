//! A BEST/2 instruction encoder, for writing test SGBD files by hand: each instruction as
//! EdiabasNet.GetOpArg reads it (EdiabasNet.cs:6802; mac-mcp/src/sgbdCode.ts reads the same).
//! An instruction is the opcode byte, a mode byte (arg 0's mode in the high nibble, arg 1's in
//! the low), then arg 0's operand bytes, then arg 1's. Opcode numbers come from upstream's own
//! table, dev/golden/opcodes.json, built in. The bytes are plain: SgbdBuilder applies the XOR.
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

/// Register numbers (EdiabasNet.RegisterList, EdiabasNet.cs:1865), the first of each run:
/// B0-BF, I0-I7, L0-L3, S0-S7, F0-F7, S8-SF, then B10-B1F, I8-IF, L4-L7. The byte, int and long
/// registers share one 32-byte file: I0 is B0-B1, L0 is B0-B3, and B10 follows BF.
pub const reg = struct {
    pub const B0: u8 = 0x00;
    pub const I0: u8 = 0x10;
    pub const L0: u8 = 0x18;
    pub const S0: u8 = 0x1C;
    pub const F0: u8 = 0x24;
    pub const S8: u8 = 0x2C;
    pub const B10: u8 = 0x80;
    pub const I8: u8 = 0x90;
    pub const L4: u8 = 0x98;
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
        std.debug.panic("best_asm: dev/golden/opcodes.json does not read: {s}", .{@errorName(e)});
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
    try testing.expectEqualSlices(u8, &.{ 0x00, 0x18, 0x1D, 0x02, 0x00, 'A', 'B' }, a.op("move", .{ .reg_s = reg.S0 + 1 }, .{ .imm_str = "AB" }).bytes());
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
