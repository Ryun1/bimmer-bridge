//! An instruction's operands: EdiabasNet's Operand (EdiabasNet.cs:67 to :600), its 16 addressing
//! modes, GetOpArg (:6802) that reads one from the code, and the decode of a whole instruction as
//! ExecuteJobPrivate does it (:5797 to :5822). Ported 1:1, quirks included: an indexed read sees
//! the register's whole buffer, past its length; a write's index and length add as uint and may
//! wrap; a value written through an index is split into bytes with C#'s masked shift.
//!
//! The program counter and every operand stay inside the file: a read past its end is Failed (as
//! upstream's EndOfStreamException is), and the string immediate's length is checked before any
//! byte is read.

const std = @import("std");
const machine = @import("machine.zig");
const errors = @import("errors.zig");
const Machine = machine.Machine;
const OpError = machine.OpError;
const Reg = machine.Reg;
const Raw = machine.Raw;

/// EdiabasNet.OpAddrMode (:1497).
pub const Mode = enum(u4) { none, reg_s, reg_ab, reg_i, reg_l, imm8, imm16, imm32, imm_str, idx_imm, idx_reg, idx_reg_imm, idx_imm_len_imm, idx_imm_len_reg, idx_reg_len_imm, idx_reg_len_reg };

/// One of OpData1..3: nothing, a register, an EdValueType, or (OpData1 of a string immediate)
/// a byte[]. `bytes` points into Machine.imm and is valid until the next decode.
pub const Data = union(enum) { none, reg: Reg, value: u32, bytes: []const u8 };

pub const Operand = struct {
    mode: Mode = .none,
    /// What GetOpArg stores (:6802): a register mode's register; an immediate's value (for a
    /// near opcode's imm32, the absolute address decode made of it); a string immediate's
    /// bytes; an indexed mode's string register.
    data1: Data = .none,
    /// An indexed mode's index: a value (idx_imm, idx_imm_len_*) or a register.
    data2: Data = .none,
    /// idx_reg_imm's increment (a value); an idx_*_len_* mode's length (a value or a register).
    data3: Data = .none,

    /// Upstream's `OpData1.GetType() == typeof(Register)`. Upstream's mode None has OpData1
    /// null, and the check is a NullReferenceException there; here it is false, and the handler's
    /// own "Invalid type" failure follows: Failed either way.
    pub fn isRegister(self: *const Operand) bool {
        return self.data1 == .reg;
    }

    /// GetDataType (:121): true for byte[] (reg_s, imm_str and the seven indexed modes), false
    /// for EdValueType.
    pub fn isArrayType(self: *const Operand) bool {
        return switch (self.mode) {
            .reg_s, .imm_str, .idx_imm, .idx_reg, .idx_reg_imm, .idx_imm_len_imm, .idx_imm_len_reg, .idx_reg_len_imm, .idx_reg_len_reg => true,
            else => false,
        };
    }

    /// GetDataLen(write) (:174): 1, 2 or 4 for a register or immediate of that size (without
    /// reading the register); a string's length; an indexed mode without length 1 when written.
    pub fn dataLen(self: *const Operand, m: *Machine, write: bool) OpError!u32 {
        return switch (self.mode) {
            .none => 0,
            .reg_s, .imm_str => len32(try self.array(m)),
            .reg_ab, .imm8 => 1,
            .reg_i, .imm16 => 2,
            .reg_l, .imm32 => 4,
            .idx_imm, .idx_reg, .idx_reg_imm => if (write) 1 else len32(try self.array(m)),
            .idx_imm_len_imm, .idx_imm_len_reg, .idx_reg_len_imm, .idx_reg_len_reg => len32(try self.array(m)),
        };
    }

    /// GetValueMask() (:142): by GetDataLen(); a length other than 1, 2, 4 is upstream's failure.
    pub fn valueMask(self: *const Operand, m: *Machine) OpError!u32 {
        return switch (try self.dataLen(m, false)) {
            1 => 0x000000FF,
            2 => 0x0000FFFF,
            4 => 0xFFFFFFFF,
            else => m.fail("Operand.GetValueMask: Invalid length"),
        };
    }

    /// GetRawData (:218): what the operand holds, read now. An indexed read whose end lies past
    /// ArrayMaxSize is SetError(BIP_0001) and, when masked, no bytes; one past the register's
    /// buffer is no bytes (idx_imm, idx_reg, idx_reg_imm) or the bytes up to the buffer's end
    /// (the length modes). The buffer is the whole of it (GetArrayData(true)), so a read past the
    /// string's length sees the bytes left there, and idx_imm and its two siblings return
    /// everything from the index to the buffer's end.
    pub fn raw(self: *const Operand, m: *Machine) OpError!Raw {
        switch (self.mode) {
            .none => return m.fail("Operand.GetRawData: Invalid address mode"),
            .reg_s, .reg_ab, .reg_i, .reg_l => return (try self.reg1(m, "Operand.GetRawData RegX: Invalid data type")).raw(m),
            .imm8, .imm16, .imm32, .imm_str => return switch (self.data1) {
                .value => |v| .{ .value = v },
                .bytes => |b| .{ .bytes = b },
                .none, .reg => m.fail("Operand.GetRawData: Invalid address mode"),
            },
            .idx_imm, .idx_reg, .idx_reg_imm => {
                const r = try self.reg1(m, "Operand.GetRawData IdxX: Invalid data type");
                const data = try r.array(m, true);
                var index = try self.indexValue(m, "Operand.GetRawData IdxX: Invalid data type2");
                if (self.mode == .idx_reg_imm) {
                    index +%= try self.immediate(self.data3, m, "Operand.GetRawData IdxX: Invalid data type3");
                }
                const required = @as(u64, index) + 1;
                if (required > m.arrayMaxSize()) {
                    try m.setError(errors.bip_0001);
                    return .{ .bytes = &.{} };
                }
                if (data.len < required) return .{ .bytes = &.{} };
                return .{ .bytes = data[index..] };
            },
            .idx_imm_len_imm, .idx_imm_len_reg, .idx_reg_len_imm, .idx_reg_len_reg => {
                const r = try self.reg1(m, "Operand.GetRawData IdxXLenX: Invalid data type");
                const data = try r.array(m, true);
                const index = try self.indexValue(m, "Operand.GetRawData IdxXLenX: Invalid data type");
                // Upstream checks OpData1's type where it means OpData3's (EdiabasNet.cs:340), then
                // casts OpData3: decode always puts a register there, so both checks pass.
                var len: u32 = switch (self.data3) {
                    .value => |v| v,
                    .reg => |l| try l.value(m),
                    .none, .bytes => return m.fail("Operand.GetRawData IdxXLenX: Invalid data type"),
                };
                const required = @as(u64, index) + len;
                if (required > m.arrayMaxSize()) {
                    try m.setError(errors.bip_0001);
                    return .{ .bytes = &.{} };
                }
                if (data.len < required) {
                    if (data.len <= index) return .{ .bytes = &.{} };
                    len = @intCast(data.len - index); // index < data.len, a u32
                }
                return .{ .bytes = data[index..][0..len] };
            },
        }
    }

    /// GetValueData() (:371): GetValueData(0).
    pub fn value(self: *const Operand, m: *Machine) OpError!u32 {
        return self.valueLen(m, 0);
    }

    /// GetValueData(len) (:376): a value is masked to the operand's own length (`len` is not
    /// used); bytes are read little-endian, `len` of them, zero past their end, and len 0 is
    /// upstream's failure. Only the first four bytes reach a uint.
    pub fn valueLen(self: *const Operand, m: *Machine, len: u32) OpError!u32 {
        switch (try self.raw(m)) {
            .value => |v| return v & try self.valueMask(m),
            .float => return m.fail("Operand.GetValueData: Invalid data type"),
            .bytes => |b| {
                if (len == 0) return m.fail("Operand.GetValueData: Invalid data length");
                // Array.Resize(ref arrayData, (int)dataLen) when it is shorter.
                if (b.len < len and len > std.math.maxInt(i32)) return m.fail("Operand.GetValueData: Non-negative number required.");
                var v: u32 = 0;
                var i: u32 = @min(len, 4);
                while (i > 0) {
                    i -= 1;
                    v = (v << 8) | (if (i < b.len) b[i] else 0);
                }
                return v;
            },
        }
    }

    /// GetFloatData (:407): a float register's value.
    pub fn float(self: *const Operand, m: *Machine) OpError!f64 {
        return switch (try self.raw(m)) {
            .float => |f| f,
            else => m.fail("Operand.GetFloatData: Invalid data type"),
        };
    }

    /// GetArrayData (:417). Valid until the machine is next written.
    pub fn array(self: *const Operand, m: *Machine) OpError![]const u8 {
        return switch (try self.raw(m)) {
            .bytes => |b| b,
            else => m.fail("Operand.GetArrayData: Invalid data type"),
        };
    }

    /// GetStringData (:427): up to the first zero byte. Windows-1252, as the file holds it.
    pub fn string(self: *const Operand, m: *Machine) OpError![]const u8 {
        const b = try self.array(m);
        return b[0 .. std.mem.indexOfScalar(u8, b, 0) orelse b.len];
    }

    /// SetRawData(EdValueType) (:441): SetRawData(v, 1).
    pub fn setValue(self: *const Operand, m: *Machine, v: u32) OpError!void {
        return self.setRaw(m, .{ .value = v }, 1);
    }

    /// SetRawData(EdValueType, len) (:446).
    pub fn setValueLen(self: *const Operand, m: *Machine, v: u32, len: u32) OpError!void {
        return self.setRaw(m, .{ .value = v }, len);
    }

    /// SetRawData(EdFloatType): a float register (reg_s or a register mode naming one).
    pub fn setFloat(self: *const Operand, m: *Machine, v: f64) OpError!void {
        return self.setRaw(m, .{ .float = v }, 1);
    }

    /// SetArrayData (:554): only mode reg_s, a string register. For SetRawData(byte[]), which
    /// also writes through an index, use setRaw(m, .{ .bytes = data }, 1).
    pub fn setArray(self: *const Operand, m: *Machine, data: []const u8) OpError!void {
        const r = switch (self.data1) {
            .reg => |r| r,
            .none => return m.fail("Object reference not set to an instance of an object."),
            .value, .bytes => return m.fail("Operand.SetArrayData: Invalid data type"),
        };
        if (self.mode != .reg_s) return m.fail("Operand.SetArrayData: Invalid address mode");
        return r.setRaw(m, .{ .bytes = data });
    }

    /// SetStringData (:568): the bytes with a terminating zero added when they do not end in
    /// one (none added to an empty string), then SetArrayData.
    pub fn setString(self: *const Operand, m: *Machine, s: []const u8) OpError!void {
        const terminate = s.len > 0 and s[s.len - 1] != 0;
        try scratchHolding(m, s);
        if (terminate) try m.scratch.append(m.arena, 0);
        return self.setArray(m, m.scratch.items);
    }

    /// SetRawData(data, len) (:446). A register mode hands the data to the register (a string
    /// register takes bytes, a float register a float, the rest a value). The three indexed
    /// modes without length write into the string's bytes (GetArrayData(false), zero-extended)
    /// at the index: a value as `len` bytes, byte i being v >> ((i * 8) & 31) as C# shifts a
    /// uint, so the fifth byte on repeats the first; bytes as they are. The end (index + len,
    /// as uint: it wraps) past ArrayMaxSize is SetError(BIP_0001); a wrapped end that leaves the
    /// copy outside the array is upstream's Array.Copy exception. The string's length becomes
    /// the larger of its own and that end. Any other mode is upstream's failure.
    pub fn setRaw(self: *const Operand, m: *Machine, data: Raw, len: u32) OpError!void {
        switch (self.mode) {
            .reg_s => return (try self.reg1(m, "Operand.SetRawData RegS: Invalid data type")).setRaw(m, data),
            .reg_ab, .reg_i, .reg_l => return (try self.reg1(m, "Operand.SetRawData RegX: Invalid data type")).setRaw(m, data),
            .idx_imm, .idx_reg, .idx_reg_imm => {
                const source: Source = switch (data) {
                    .float => return m.fail("Operand.SetRawData IdxX: Invalid input data type"),
                    .value => |v| .{ .value = v },
                    .bytes => |b| .{ .bytes = b },
                };
                const r = try self.reg1(m, "Operand.SetRawData IdxX: Invalid data type");
                const current = try r.array(m, false);
                var index = try self.indexValue(m, "Operand.SetRawData IdxX: Invalid data type");
                if (self.mode == .idx_reg_imm) {
                    index +%= try self.immediate(self.data3, m, "Operand.SetRawData IdxX: Invalid data type");
                }
                const source_len: u32 = switch (source) {
                    // new byte[len]: past int.MaxValue .NET cannot allocate it.
                    .value => if (len > std.math.maxInt(i32)) return m.fail("Array dimensions exceeded supported range.") else len,
                    .bytes => |b| len32(b),
                };
                const required = index +% source_len;
                if (required > m.arrayMaxSize()) return m.setError(errors.bip_0001);
                // Array.Copy(source, 0, dataArray, (int)index, (int)len).
                const end = @as(u64, index) + source_len;
                const array_len = @max(current.len, required);
                if (index > std.math.maxInt(i32) or end > array_len) {
                    return m.fail("Destination array was not long enough. Check the destination index, length, and the array's lower bounds.");
                }
                // The new bytes are built apart, in the scratch buffer: the source first, then
                // the register's bytes after it. The source may be this register's own buffer or
                // the scratch buffer itself; it is moved before anything is written over it.
                const staged: usize = switch (source) {
                    .value => 0,
                    .bytes => |b| b.len,
                };
                switch (source) {
                    .value => m.scratch.clearRetainingCapacity(),
                    .bytes => |b| try scratchHolding(m, b),
                }
                try m.scratch.appendSlice(m.arena, current);
                try m.scratch.appendNTimes(m.arena, 0, array_len - current.len);
                const out = m.scratch.items[staged..];
                const dest = out[index..][0..source_len];
                switch (source) {
                    .value => |v| for (dest, 0..) |*d, i| {
                        d.* = @truncate(v >> @intCast((i * 8) & 31));
                    },
                    .bytes => @memcpy(dest, m.scratch.items[0..staged]),
                }
                return r.setRaw(m, .{ .bytes = out });
            },
            else => return m.fail("Operand.SetRawData: Invalid address mode"),
        }
    }

    /// OpData1 as a register: decode always puts one there for a register or indexed mode.
    fn reg1(self: *const Operand, m: *Machine, comptime message: []const u8) OpError!Reg {
        return switch (self.data1) {
            .reg => |r| r,
            else => m.fail(message),
        };
    }

    /// OpData2 as an index: the value of idx_imm and idx_imm_len_*, else its register's value.
    fn indexValue(self: *const Operand, m: *Machine, comptime message: []const u8) OpError!u32 {
        return switch (self.data2) {
            .value => |v| v,
            .reg => |r| r.value(m),
            .none, .bytes => m.fail(message),
        };
    }

    fn immediate(_: *const Operand, d: Data, m: *Machine, comptime message: []const u8) OpError!u32 {
        return switch (d) {
            .value => |v| v,
            else => m.fail(message),
        };
    }
};

const Source = union(enum) { value: u32, bytes: []const u8 };

/// Machine.scratch emptied, then holding a copy of `bytes` and nothing else. The setters above
/// build in the scratch buffer, so they may be handed its own bytes (a slice of what a setter
/// built last): those are moved to its start, which lies at or before them, instead of being
/// copied over themselves; any other bytes are appended.
fn scratchHolding(m: *Machine, bytes: []const u8) error{OutOfMemory}!void {
    const room = m.scratch.allocatedSlice();
    const start = @intFromPtr(bytes.ptr);
    if (bytes.len > 0 and start >= @intFromPtr(room.ptr) and start + bytes.len <= @intFromPtr(room.ptr) + room.len) {
        @memmove(room[0..bytes.len], bytes);
        m.scratch.items.len = bytes.len;
        return;
    }
    m.scratch.clearRetainingCapacity();
    try m.scratch.appendSlice(m.arena, bytes);
}

/// A slice's length as the uint upstream's arrays have: every slice here is a register's buffer,
/// a string immediate (at most 32767 bytes) or a part of one, all below 2^31.
fn len32(b: []const u8) u32 {
    return @intCast(@min(b.len, std.math.maxInt(u32)));
}

pub const Instruction = struct { addr: u32, next: u32, opcode: u8, a0: Operand, a1: Operand };

/// The number of opcodes upstream's table has (OcList, :430): 0x00 to 0xB7.
pub const opcode_count = 0xB8;

/// Reads the instruction at m.pc as ExecuteJobPrivate does (:5797 to :5822), the near-address
/// adjustment for `near` opcodes included (the caller passes whether this opcode's first operand
/// is one: an imm32 there becomes `next + value`, wrapping). Does not move m.pc. An opcode byte
/// outside upstream's table is upstream's failure. String immediates are held in m.imm (arg 0's
/// and arg 1's), valid until the next decode.
pub fn decode(m: *Machine, near: *const fn (opcode: u8) bool) OpError!Instruction {
    var r: Reader = .{ .m = m, .at = m.pc };
    var head: [2]u8 = undefined;
    try r.read(&head);
    const opcode = head[0];
    if (opcode >= opcode_count) return m.fail("executeJob: Opcode out of range");
    var a0 = try r.operand(@enumFromInt(@as(u4, @truncate(head[1] >> 4))), 0);
    const a1 = try r.operand(@enumFromInt(@as(u4, @truncate(head[1]))), 1);
    if (near(opcode) and a0.mode == .imm32) {
        switch (a0.data1) {
            .value => |v| a0.data1 = .{ .value = r.at +% v },
            else => {},
        }
    }
    return .{ .addr = m.pc, .next = r.at, .opcode = opcode, .a0 = a0, .a1 = a1 };
}

/// GetArgsValueLength (:7612): arg 0's GetDataLen(true); arg 1 is not looked at.
pub fn argsValueLength(a0: *const Operand, a1: *const Operand, m: *Machine) OpError!u32 {
    _ = a1;
    return a0.dataLen(m, true);
}

/// The code from m.pc on, as ReadAndDecryptBytes reads it (:7154).
const Reader = struct {
    m: *Machine,
    at: u32,

    /// Fills `buf` or is Failed, as ReadAndDecryptBytes's EndOfStreamException.
    fn read(self: *Reader, buf: []u8) OpError!void {
        for (buf) |*b| {
            b.* = self.m.unit.byte(self.at) orelse return self.m.fail("ReadAndDecryptBytes");
            self.at += 1; // at < data.len, which fits a u32 (container's file size bound)
        }
    }

    fn register(self: *Reader, b: u8) OpError!Reg {
        return Reg.fromOpcode(b) orelse self.m.fail("GetRegister: Opcode out of range");
    }

    /// GetOpArg (:6802) for one operand: as upstream, each form's bytes are read whole before
    /// its registers are looked up.
    fn operand(self: *Reader, mode: Mode, slot: u1) OpError!Operand {
        var buf: [5]u8 = undefined;
        switch (mode) {
            .none => return .{},
            .reg_s, .reg_ab, .reg_i, .reg_l => {
                try self.read(buf[0..1]);
                return .{ .mode = mode, .data1 = .{ .reg = try self.register(buf[0]) } };
            },
            .imm8 => {
                try self.read(buf[0..1]);
                return .{ .mode = mode, .data1 = .{ .value = buf[0] } };
            },
            .imm16 => {
                try self.read(buf[0..2]);
                return .{ .mode = mode, .data1 = .{ .value = std.mem.readInt(u16, buf[0..2], .little) } };
            },
            .imm32 => {
                try self.read(buf[0..4]);
                return .{ .mode = mode, .data1 = .{ .value = std.mem.readInt(u32, buf[0..4], .little) } };
            },
            .imm_str => {
                try self.read(buf[0..2]);
                const slen = std.mem.readInt(i16, buf[0..2], .little);
                // new byte[slen] with a negative length is .NET's OverflowException.
                if (slen < 0) return self.m.fail("Arithmetic operation resulted in an overflow.");
                const n: u16 = @intCast(slen);
                if (@as(u64, self.at) + n > self.m.unit.data.len) return self.m.fail("ReadAndDecryptBytes");
                const store = &self.m.imm[slot];
                store.clearRetainingCapacity();
                try store.resize(self.m.arena, n);
                try self.read(store.items);
                return .{ .mode = mode, .data1 = .{ .bytes = store.items } };
            },
            .idx_imm => {
                try self.read(buf[0..3]);
                return .{ .mode = mode, .data1 = .{ .reg = try self.register(buf[0]) }, .data2 = .{ .value = std.mem.readInt(u16, buf[1..3], .little) } };
            },
            .idx_reg => {
                try self.read(buf[0..2]);
                return .{ .mode = mode, .data1 = .{ .reg = try self.register(buf[0]) }, .data2 = .{ .reg = try self.register(buf[1]) } };
            },
            .idx_reg_imm => {
                try self.read(buf[0..4]);
                return .{
                    .mode = mode,
                    .data1 = .{ .reg = try self.register(buf[0]) },
                    .data2 = .{ .reg = try self.register(buf[1]) },
                    .data3 = .{ .value = std.mem.readInt(u16, buf[2..4], .little) },
                };
            },
            .idx_imm_len_imm => {
                try self.read(buf[0..5]);
                return .{
                    .mode = mode,
                    .data1 = .{ .reg = try self.register(buf[0]) },
                    .data2 = .{ .value = std.mem.readInt(u16, buf[1..3], .little) },
                    .data3 = .{ .value = std.mem.readInt(u16, buf[3..5], .little) },
                };
            },
            .idx_imm_len_reg => {
                try self.read(buf[0..4]);
                return .{
                    .mode = mode,
                    .data1 = .{ .reg = try self.register(buf[0]) },
                    .data2 = .{ .value = std.mem.readInt(u16, buf[1..3], .little) },
                    .data3 = .{ .reg = try self.register(buf[3]) },
                };
            },
            .idx_reg_len_imm => {
                try self.read(buf[0..4]);
                return .{
                    .mode = mode,
                    .data1 = .{ .reg = try self.register(buf[0]) },
                    .data2 = .{ .reg = try self.register(buf[1]) },
                    .data3 = .{ .value = std.mem.readInt(u16, buf[2..4], .little) },
                };
            },
            .idx_reg_len_reg => {
                try self.read(buf[0..3]);
                return .{
                    .mode = mode,
                    .data1 = .{ .reg = try self.register(buf[0]) },
                    .data2 = .{ .reg = try self.register(buf[1]) },
                    .data3 = .{ .reg = try self.register(buf[2]) },
                };
            },
        }
    }
};

const testing = std.testing;
const container = @import("container.zig");
const best_asm = @import("../testing/best_asm.zig");
const run = @import("run.zig");
const reg = best_asm.reg;

/// For tests (here, in trace.zig, the interfaces' and every ops_*.zig file's): a machine running
/// a job whose code is `code` (plain bytes, XORed here as a file holds them), from offset 0, and
/// the helpers those tests share. Public because those files are other files of interp/, and
/// `testing/fixtures.zig` decodes the fixture SGBDs' jobs with it. It never reaches the installed
/// binary: `create` takes `std.testing.allocator`, which compiles only in a test build.
pub const TestRig = struct {
    arena: std.heap.ArenaAllocator,
    shared: machine.SharedMemory,
    m: Machine,
    unit: container.Unit,
    job: container.Job,

    pub fn create(code: []const u8, string_size: u32) !*TestRig {
        const t = try testing.allocator.create(TestRig);
        errdefer testing.allocator.destroy(t);
        t.arena = .init(testing.allocator);
        errdefer t.arena.deinit();
        t.shared = .init(testing.allocator);
        const a = t.arena.allocator();
        const data = try a.alloc(u8, code.len);
        for (code, data) |c, *d| d.* = c ^ 0xF7;
        t.unit = .{ .name = "t.prg", .data = data, .file_type = 1, .string_size = string_size, .bip_version = 0, .uses = &.{} };
        t.job = .{ .name = "T", .unit = 0, .offset = 0 };
        t.m = try .init(a, &t.shared);
        try t.m.beginJob(&t.unit, &t.job, .own, "");
        return t;
    }

    pub fn destroy(t: *TestRig) void {
        t.shared.deinit();
        t.arena.deinit();
        testing.allocator.destroy(t);
    }

    /// Decodes the instruction at m.pc and moves m.pc past it.
    pub fn next(t: *TestRig) !Instruction {
        const i = try decode(&t.m, isJump);
        t.m.pc = i.next;
        return i;
    }

    pub fn s(t: *TestRig, r: u8, bytes: []const u8) !void {
        try Reg.fromOpcode(r).?.setArray(&t.m, bytes, false);
    }

    pub fn setReg(t: *TestRig, r: u8, v: u32) !void {
        try Reg.fromOpcode(r).?.setValue(&t.m, v);
    }

    pub fn content(t: *TestRig, r: u8) []const u8 {
        return t.m.strings[Reg.fromOpcode(r).?.index].content();
    }

    /// The code of `a`, in a rig with a 1024-byte string size.
    pub fn of(a: *best_asm.Asm) !*TestRig {
        return create(a.bytes(), 1024);
    }

    /// Runs the instruction at m.pc as the run loop does: decode, pc past it, the handler `h`
    /// (a core opcode's: `fn (*Machine, *const Instruction) OpError!void`).
    pub fn step(t: *TestRig, h: anytype) !void {
        const i = try decode(&t.m, run.isNear);
        t.m.pc = i.next;
        try h(&t.m, &i);
    }

    /// Runs the instruction at m.pc as the run loop does: a core opcode's handler or, for one of
    /// the ops file `group`, its handler with that file's `ctx`. Any other opcode fails the test.
    pub fn stepHost(t: *TestRig, comptime group: std.meta.Tag(run.Kind), ctx: anytype) !void {
        const m = &t.m;
        const i = try decode(m, run.isNear);
        m.pc = i.next;
        const op = run.opcode(i.opcode) orelse return error.TestUnexpectedResult;
        switch (op.kind) {
            .core => |h| try h(m, &i),
            .unimplemented => return error.TestUnexpectedResult,
            inline else => |h, tag| if (comptime tag == group) try h(ctx, m, &i) else return error.TestUnexpectedResult,
        }
    }

    /// Flags with carry, zero, sign and overflow as given.
    pub fn flagsOf(carry: bool, zero: bool, sign: bool, overflow: bool) machine.Flags {
        return .{ .carry = carry, .zero = zero, .sign = sign, .overflow = overflow };
    }

    /// The value of the byte, int or long register numbered `r` (an opcode, as reg.L0).
    pub fn value(t: *TestRig, r: u8) !u32 {
        return Reg.fromOpcode(r).?.value(&t.m);
    }

    /// I register `i`'s value (I0 to IF), read from the byte file.
    pub fn int(t: *TestRig, i: usize) u16 {
        return std.mem.readInt(u16, t.m.ints[i * 2 ..][0..2], .little);
    }

    /// L register `l`'s value (L0 to L7), read from the byte file.
    pub fn long(t: *TestRig, l: usize) u32 {
        return std.mem.readInt(u32, t.m.ints[l * 4 ..][0..4], .little);
    }
};

/// The near opcodes of upstream's table the tests use (jump 0x0B, jt 0x47).
fn isJump(op: u8) bool {
    return op == 0x0B or op == 0x47;
}

fn assemble(a: std.mem.Allocator) best_asm.Asm {
    return .init(a);
}

test "mode reg_ab, reg_i, reg_l: value, mask, length; a write keeps the register's other bytes" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a = assemble(arena.allocator());
    _ = a.op("move", .{ .reg_ab = reg.B1 }, .{ .reg_i = reg.I1 }).op("move", .{ .reg_l = reg.L0 }, .none);
    const t = try TestRig.create(a.bytes(), 1024);
    defer t.destroy();
    const m = &t.m;
    try t.setReg(reg.L0, 0x44332211);
    try t.setReg(reg.L1, 0x88776655);
    const ins1 = try t.next();
    try testing.expectEqual(Mode.reg_ab, ins1.a0.mode);
    try testing.expectEqual(0x22, try ins1.a0.value(m));
    try testing.expectEqual(0xFF, try ins1.a0.valueMask(m));
    try testing.expectEqual(1, try ins1.a0.dataLen(m, false));
    try testing.expect(ins1.a0.isRegister() and !ins1.a0.isArrayType());
    try testing.expectEqual(0x4433, try ins1.a1.value(m)); // I1 is bytes 2-3
    try testing.expectEqual(0xFFFF, try ins1.a1.valueMask(m));
    try testing.expectEqual(2, try ins1.a1.dataLen(m, true));
    // A value's GetValueData(len) ignores len: the register's own mask.
    try testing.expectEqual(0x22, try ins1.a0.valueLen(m, 4));
    try ins1.a0.setValue(m, 0x1AB); // B1 takes the low byte
    try ins1.a1.setValue(m, 0xFFFF_0000); // I1 takes the low two
    try testing.expectEqualSlices(u8, &.{ 0x11, 0xAB, 0x00, 0x00, 0x55 }, m.ints[0..5]);
    const ins2 = try t.next();
    try testing.expectEqual(0x0000AB11, try ins2.a0.value(m));
    try testing.expectEqual(0xFFFFFFFF, try ins2.a0.valueMask(m));
    try testing.expectEqual(4, try ins2.a0.dataLen(m, false));
    try ins2.a0.setValueLen(m, 0xCAFEBABE, 1); // a register ignores the length
    try testing.expectEqual(0xCAFEBABE, try ins2.a0.value(m));
    // A register mode's operand reads as GetValueData, not as an array or float.
    try testing.expectError(error.Failed, ins2.a0.array(m));
    try testing.expectEqualStrings("Operand.GetArrayData: Invalid data type", m.failure);
    try testing.expectError(error.Failed, ins2.a0.float(m));
    try testing.expectError(error.Failed, ins2.a0.setArray(m, "x"));
    try testing.expectEqualStrings("Operand.SetArrayData: Invalid address mode", m.failure);
    try testing.expectError(error.Failed, ins2.a0.setFloat(m, 1));
    try testing.expectEqualStrings("Register.SetRawData: Invalid type", m.failure);
    // The none operand: length 0, and every read is upstream's failure.
    try testing.expectEqual(0, try ins2.a1.dataLen(m, false));
    try testing.expect(!ins2.a1.isRegister());
    try testing.expectError(error.Failed, ins2.a1.value(m));
    try testing.expectEqualStrings("Operand.GetRawData: Invalid address mode", m.failure);
    try testing.expectError(error.Failed, ins2.a1.valueMask(m)); // length 0
    try testing.expectEqualStrings("Operand.GetValueMask: Invalid length", m.failure);
}

test "a register mode naming a register of another kind: the length is the mode's, the read the register's" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a = assemble(arena.allocator());
    _ = a.op("move", .{ .reg_ab = reg.F0 }, .{ .reg_l = reg.S0 });
    const t = try TestRig.create(a.bytes(), 1024);
    defer t.destroy();
    const m = &t.m;
    const i = try t.next();
    try testing.expectEqual(1, try i.a0.dataLen(m, false));
    try testing.expectEqual(4, try i.a1.dataLen(m, false));
    try i.a0.setFloat(m, 2.5); // Register.SetRawData takes a float for a float register
    try testing.expectEqual(2.5, try i.a0.float(m));
    try testing.expectError(error.Failed, i.a0.value(m));
    try testing.expectEqualStrings("Operand.GetValueData: Invalid data type", m.failure);
    try testing.expectError(error.Failed, i.a1.value(m)); // bytes and length 0
    try testing.expectEqualStrings("Operand.GetValueData: Invalid data length", m.failure);
}

test "mode reg_s: array, string (to the first zero), setArray, setString" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a = assemble(arena.allocator());
    _ = a.op("move", .{ .reg_s = reg.S1 }, .{ .reg_s = reg.F3 });
    const t = try TestRig.create(a.bytes(), 1024);
    defer t.destroy();
    const m = &t.m;
    const i = try t.next();
    const s1 = &i.a0;
    try testing.expect(s1.isArrayType());
    try s1.setArray(m, "AB\x00CD");
    try testing.expectEqualStrings("AB\x00CD", try s1.array(m));
    try testing.expectEqualStrings("AB", try s1.string(m));
    try testing.expectEqual(5, try s1.dataLen(m, false));
    try testing.expectError(error.Failed, s1.valueMask(m)); // length 5
    try testing.expectEqualStrings("Operand.GetValueMask: Invalid length", m.failure);
    // GetValueData(len) of bytes: little-endian, zero past the end, only four reach a uint.
    try testing.expectEqual(0x00004241, try s1.valueLen(m, 2));
    try testing.expectEqual(0x43004241, try s1.valueLen(m, 8));
    // Array.Resize to a length past int.MaxValue: .NET's ArgumentOutOfRangeException.
    try testing.expectError(error.Failed, s1.valueLen(m, 0x80000000));
    try testing.expectEqualStrings("Operand.GetValueData: Non-negative number required.", m.failure);
    try testing.expectError(error.Failed, s1.value(m)); // GetValueData(0) of bytes
    // SetStringData adds the terminating zero; an empty string stays empty.
    try s1.setString(m, "xyz");
    try testing.expectEqualStrings("xyz\x00", t.content(reg.S1));
    try s1.setString(m, "q\x00");
    try testing.expectEqualStrings("q\x00", t.content(reg.S1));
    try s1.setString(m, "");
    try testing.expectEqualStrings("", t.content(reg.S1));
    // setRaw with bytes: the same as SetArrayData for reg_s; a value is the register's failure.
    try s1.setRaw(m, .{ .bytes = "hi" }, 1);
    try testing.expectEqualStrings("hi", t.content(reg.S1));
    try testing.expectError(error.Failed, s1.setValue(m, 1));
    try testing.expectEqualStrings("Register.SetRawData: Invalid type", m.failure);
    // reg_s naming a float register: GetRawData is the float.
    const f3 = &i.a1;
    try f3.setFloat(m, -0.5);
    try testing.expectEqual(-0.5, try f3.float(m));
    try testing.expectError(error.Failed, f3.array(m));
    try testing.expectError(error.Failed, f3.dataLen(m, false));
    try testing.expectError(error.Failed, f3.setArray(m, "x"));
    try testing.expectEqualStrings("Register.SetRawData: Invalid type", m.failure);
}

test "mode imm8, imm16, imm32, imm_str: values; a write is upstream's failure" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a = assemble(arena.allocator());
    _ = a.op("move", .{ .imm8 = 0xFE }, .{ .imm16 = 0xBEEF })
        .op("move", .{ .imm32 = 0xDEADBEEF }, .{ .imm_str = "AB\x00" });
    const t = try TestRig.create(a.bytes(), 1024);
    defer t.destroy();
    const m = &t.m;
    const ins1 = try t.next();
    try testing.expectEqual(0xFE, try ins1.a0.value(m));
    try testing.expectEqual(1, try ins1.a0.dataLen(m, false));
    try testing.expectEqual(0xBEEF, try ins1.a1.value(m));
    try testing.expectEqual(0xFFFF, try ins1.a1.valueMask(m));
    try testing.expect(!ins1.a0.isRegister());
    try testing.expectError(error.Failed, ins1.a0.setValue(m, 1));
    try testing.expectEqualStrings("Operand.SetRawData: Invalid address mode", m.failure);
    try testing.expectError(error.Failed, ins1.a0.setArray(m, "x"));
    try testing.expectEqualStrings("Operand.SetArrayData: Invalid data type", m.failure);
    const ins2 = try t.next();
    try testing.expectEqual(0xDEADBEEF, try ins2.a0.value(m));
    try testing.expectEqual(4, try ins2.a0.dataLen(m, true));
    try testing.expect(ins2.a1.isArrayType());
    try testing.expectEqualStrings("AB\x00", try ins2.a1.array(m));
    try testing.expectEqualStrings("AB", try ins2.a1.string(m));
    try testing.expectEqual(3, try ins2.a1.dataLen(m, false));
    try testing.expectEqual(0x4241, try ins2.a1.valueLen(m, 2));
    try testing.expectError(error.Failed, ins2.a1.setValue(m, 1));
    try testing.expectError(error.Failed, ins2.a1.setString(m, "x"));
}

test "mode idx_imm: from the index to the buffer's end, and a write through it" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a = assemble(arena.allocator());
    _ = a.op("move", .{ .idx_imm = .{ .r = reg.S1, .idx = 2 } }, .{ .idx_imm = .{ .r = reg.S1, .idx = 4 } });
    const t = try TestRig.create(a.bytes(), 1024);
    defer t.destroy();
    const m = &t.m;
    try t.s(reg.S1, "ABCDEFGH");
    const i = try t.next();
    const read = try i.a0.array(m);
    try testing.expectEqual(1022, read.len); // the whole buffer from index 2
    try testing.expectEqualStrings("CDEFGH\x00\x00", read[0..8]);
    try testing.expectEqual(1022, try i.a0.dataLen(m, false));
    try testing.expectEqual(1, try i.a0.dataLen(m, true));
    try testing.expectEqual(0x4443, try i.a0.valueLen(m, 2));
    try testing.expectEqualStrings("CDEFGH", try i.a0.string(m));
    // A write of one byte: SetRawData(v) is SetRawData(v, 1).
    try i.a0.setValue(m, 0x17A);
    try testing.expectEqualStrings("ABzDEFGH", t.content(reg.S1));
    // A value written as more than int.MaxValue bytes: new byte[len] cannot be made, and
    // nothing is written.
    try testing.expectError(error.Failed, i.a0.setRaw(m, .{ .value = 1 }, 0x80000000));
    try testing.expectEqualStrings("Array dimensions exceeded supported range.", m.failure);
    try testing.expectEqualStrings("ABzDEFGH", t.content(reg.S1));
    // Bytes, and the source the register itself: S1[#2] = S1[#4], len 1020; the end is
    // 1022 <= 1023, so it fits and the length becomes 1022.
    try i.a0.setRaw(m, .{ .bytes = try i.a1.array(m) }, 1);
    try testing.expectEqual(1022, t.content(reg.S1).len);
    try testing.expectEqualStrings("ABEFGH\x00\x00", t.content(reg.S1)[0..8]);
}

test "mode idx_reg: the index from a register, and a write through it" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a = assemble(arena.allocator());
    _ = a.op("move", .{ .idx_reg = .{ .r = reg.S1, .ri = reg.B0 } }, .{ .idx_reg = .{ .r = reg.S1, .ri = reg.S2 } });
    const t = try TestRig.create(a.bytes(), 1024);
    defer t.destroy();
    const m = &t.m;
    try t.s(reg.S1, "ABCDEFGH");
    try t.setReg(reg.B0, 5);
    const i = try t.next();
    try testing.expectEqualStrings("FGH", try i.a0.string(m));
    try testing.expectEqual(1019, (try i.a0.array(m)).len);
    try i.a0.setValueLen(m, 0x5958, 2);
    try testing.expectEqualStrings("ABCDEXYH", t.content(reg.S1));
    // A string register as the index: Register.GetValueData's failure.
    try testing.expectError(error.Failed, i.a1.array(m));
    try testing.expectEqualStrings("Register.GetValueData: Invalid data type", m.failure);
}

test "mode idx_reg_imm: the register plus the increment, as a uint that wraps, and a write through it" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a = assemble(arena.allocator());
    _ = a.op("move", .{ .idx_reg_imm = .{ .r = reg.S1, .ri = reg.B0, .inc = 2 } }, .{ .idx_reg_imm = .{ .r = reg.S1, .ri = reg.L1, .inc = 2 } });
    const t = try TestRig.create(a.bytes(), 1024);
    defer t.destroy();
    const m = &t.m;
    try t.s(reg.S1, "ABCDEFGH");
    try t.setReg(reg.B0, 3);
    try t.setReg(reg.L1, 0xFFFFFFFF);
    const i = try t.next();
    try testing.expectEqualStrings("FGH", try i.a0.string(m));
    try i.a0.setValue(m, 'z');
    try testing.expectEqualStrings("ABCDEzGH", t.content(reg.S1));
    // 0xFFFFFFFF + 2 is index 1.
    try testing.expectEqualStrings("BCDEzGH", try i.a1.string(m));
    try i.a1.setValue(m, 'y');
    try testing.expectEqualStrings("AyCDEzGH", t.content(reg.S1));
}

test "mode idx_imm_len_imm: the bytes at the index, as many as the length; a write is upstream's failure" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a = assemble(arena.allocator());
    _ = a.op("move", .{ .idx_imm_len_imm = .{ .r = reg.S1, .idx = 2, .len = 3 } }, .{ .idx_imm_len_imm = .{ .r = reg.S1, .idx = 1020, .len = 3 } });
    const t = try TestRig.create(a.bytes(), 1024);
    defer t.destroy();
    const m = &t.m;
    try t.s(reg.S1, "ABCDEFGH");
    const i = try t.next();
    try testing.expectEqualStrings("CDE", try i.a0.array(m));
    try testing.expectEqual(3, try i.a0.dataLen(m, true)); // no write length for these modes
    try testing.expectEqual(0x454443, try i.a0.valueLen(m, 3));
    // 1020 + 3 = 1023, not past ArrayMaxSize: the buffer's last three bytes.
    try testing.expectEqualSlices(u8, &.{ 0, 0, 0 }, try i.a1.array(m));
    try testing.expectError(error.Failed, i.a0.setValue(m, 1));
    try testing.expectEqualStrings("Operand.SetRawData: Invalid address mode", m.failure);
}

test "mode idx_imm_len_reg: the length from a register, and a write is upstream's failure" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a = assemble(arena.allocator());
    _ = a.op("move", .{ .idx_imm_len_reg = .{ .r = reg.S1, .idx = 1, .rl = reg.BE } }, .none);
    const t = try TestRig.create(a.bytes(), 1024);
    defer t.destroy();
    const m = &t.m;
    try t.s(reg.S1, "ABCDEFGH");
    try t.setReg(reg.BE, 3);
    const i = try t.next();
    try testing.expectEqualStrings("BCD", try i.a0.array(m));
    try testing.expectError(error.Failed, i.a0.setRaw(m, .{ .bytes = "x" }, 1));
}

test "mode idx_reg_len_imm: the index from a register, the length immediate; a write is upstream's failure" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a = assemble(arena.allocator());
    _ = a.op("move", .{ .idx_reg_len_imm = .{ .r = reg.S1, .ri = reg.B1, .len = 3 } }, .none);
    const t = try TestRig.create(a.bytes(), 1024);
    defer t.destroy();
    const m = &t.m;
    try t.s(reg.S1, "ABCDEFGH");
    try t.setReg(reg.B1, 5);
    const i = try t.next();
    try testing.expectEqualStrings("FGH", try i.a0.array(m));
    try testing.expectError(error.Failed, i.a0.setValue(m, 1));
}

test "mode idx_reg_len_reg: index and length from registers; a write is upstream's failure" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a = assemble(arena.allocator());
    _ = a.op("move", .{ .idx_reg_len_reg = .{ .r = reg.S1, .ri = reg.B1, .rl = reg.BE } }, .none);
    const t = try TestRig.create(a.bytes(), 1024);
    defer t.destroy();
    const m = &t.m;
    try t.s(reg.S1, "ABCDEFGH");
    try t.setReg(reg.B1, 5);
    try t.setReg(reg.BE, 3);
    const i = try t.next();
    try testing.expectEqualStrings("FGH", try i.a0.array(m));
    // A length past the buffer's end is cut to it (index < buffer length).
    try t.setReg(reg.B1, 0x3FE);
    try t.setReg(reg.BE, 1);
    try testing.expectEqualSlices(u8, &.{0}, try i.a0.array(m));
    try testing.expectError(error.Failed, i.a0.setValue(m, 1));
}

test "the operand check that tests the wrong field (EdiabasNet.cs:340) is copied" {
    // GetRawData's IdxXLenReg branch checks OpData1's type before it casts OpData3: decode puts
    // a register in both, so the length register is read as any other. A length register of
    // the wrong kind fails at its own read, as upstream's cast then GetValueData does.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a = assemble(arena.allocator());
    _ = a.op("move", .{ .idx_imm_len_reg = .{ .r = reg.S1, .idx = 0, .rl = reg.I2 } }, .{ .idx_imm_len_reg = .{ .r = reg.S1, .idx = 0, .rl = reg.S2 } });
    const t = try TestRig.create(a.bytes(), 1024);
    defer t.destroy();
    const m = &t.m;
    try t.s(reg.S1, "ABCDEFGH");
    try t.setReg(reg.I2, 2);
    const i = try t.next();
    try testing.expectEqualStrings("AB", try i.a0.array(m));
    try testing.expectError(error.Failed, i.a1.array(m));
    try testing.expectEqualStrings("Register.GetValueData: Invalid data type", m.failure);
}

test "an indexed read past the string's length sees the bytes left there" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a = assemble(arena.allocator());
    _ = a.op("move", .{ .idx_imm = .{ .r = reg.S1, .idx = 6 } }, .{ .idx_imm_len_imm = .{ .r = reg.S1, .idx = 6, .len = 5 } });
    const t = try TestRig.create(a.bytes(), 1024);
    defer t.destroy();
    const m = &t.m;
    // fix_core's CORE_INDEXED: "ABCDEFGH" cut to "ABCD"; S1[#6] still reads G (0x47).
    try t.s(reg.S1, "ABCDEFGH");
    try t.s(reg.S1, "ABCD");
    const i = try t.next();
    try testing.expectEqual(0x47, try i.a0.valueLen(m, 1));
    try testing.expectEqualSlices(u8, "GH\x00\x00\x00", try i.a1.array(m));
}

test "an indexed write zero-fills from the string's length, over the bytes left there" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a = assemble(arena.allocator());
    _ = a.op("move", .{ .idx_imm = .{ .r = reg.S1, .idx = 4 } }, .none);
    const t = try TestRig.create(a.bytes(), 1024);
    defer t.destroy();
    const m = &t.m;
    try t.s(reg.S1, "ABCDEFGHIJ");
    try t.s(reg.S1, "AB");
    const i = try t.next();
    try i.a0.setValue(m, 'Z');
    // GetArrayData(false) is "AB", resized with zeros: C and D are gone, I and J stay past it.
    try testing.expectEqualStrings("AB\x00\x00Z", t.content(reg.S1));
    try testing.expectEqualStrings("AB\x00\x00ZFGHIJ", m.strings[1].data[0..10]);
}

test "quirk: a value written through an index with more than four bytes repeats them (C#'s masked shift)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a = assemble(arena.allocator());
    _ = a.op("move", .{ .idx_imm = .{ .r = reg.S1, .idx = 0 } }, .none);
    const t = try TestRig.create(a.bytes(), 1024);
    defer t.destroy();
    const m = &t.m;
    const i = try t.next();
    try i.a0.setValueLen(m, 0x44332211, 6);
    try testing.expectEqualSlices(u8, &.{ 0x11, 0x22, 0x33, 0x44, 0x11, 0x22 }, t.content(reg.S1));
}

test "a setter given the scratch buffer's own bytes copies before it writes" {
    // Machine.scratch is operand.zig's room (Zig cannot hide the field): a setter handed a slice
    // of it must move those bytes before it builds over them.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a = assemble(arena.allocator());
    _ = a.op("move", .{ .reg_s = reg.S0 }, .{ .idx_imm = .{ .r = reg.S1, .idx = 8 } });
    const t = try TestRig.create(a.bytes(), 1024);
    defer t.destroy();
    const m = &t.m;
    const i = try t.next();
    try t.s(reg.S1, "abcdefghijkl");
    // setString builds "WXYZ0123" plus its zero in the scratch buffer.
    try i.a0.setString(m, "WXYZ0123");
    try testing.expectEqualStrings("WXYZ0123\x00", t.content(reg.S0));
    // An indexed write of the scratch's "0123" into S1 at 8: S1's bytes, built in the scratch
    // first, would overwrite them before they are copied ("abcdefghefgh"), were they not moved.
    try i.a1.setRaw(m, .{ .bytes = m.scratch.items[4..8] }, 1);
    try testing.expectEqualStrings("abcdefgh0123", t.content(reg.S1));
    // setString of a slice of the scratch that starts at its first byte, and of one inside it
    // (without the move, @memcpy over itself).
    try i.a0.setString(m, "PQRSTUVW");
    try i.a0.setString(m, m.scratch.items[0..3]);
    try testing.expectEqualStrings("PQR\x00", t.content(reg.S0));
    try i.a0.setString(m, "klmnop");
    try i.a0.setString(m, m.scratch.items[2..5]);
    try testing.expectEqualStrings("mno\x00", t.content(reg.S0));
    // A longer slice from further in: the ranges overlap by more than a copy's step.
    const long = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
    try i.a0.setString(m, long);
    try i.a0.setString(m, m.scratch.items[5..55]);
    try testing.expectEqualStrings(long[5..55] ++ "\x00", t.content(reg.S0));
}

test "a float written through an index is SetRawData IdxX's failure, and nothing is written" {
    // Reachable from an SGBD's bytes: parr, fix2flt, a2flt or ppopflt with an indexed first
    // operand (register() takes it: its OpData1 is a register).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a = assemble(arena.allocator());
    _ = a.op("move", .{ .idx_imm = .{ .r = reg.S1, .idx = 1 } }, .none);
    const t = try TestRig.create(a.bytes(), 1024);
    defer t.destroy();
    const m = &t.m;
    const i = try t.next();
    try t.s(reg.S1, "abc");
    try testing.expectError(error.Failed, i.a0.setFloat(m, 1.5));
    try testing.expectEqualStrings("Operand.SetRawData IdxX: Invalid input data type", m.failure);
    try testing.expectEqualStrings("abc", t.content(reg.S1));
}

test "an indexed write past ArrayMaxSize is BIP_0001; a wrapped end is upstream's Array.Copy failure" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a = assemble(arena.allocator());
    _ = a.op("move", .{ .idx_imm = .{ .r = reg.S9, .idx = 0x3FE } }, .{ .idx_imm = .{ .r = reg.S9, .idx = 0x3FF } })
        .op("move", .{ .idx_reg = .{ .r = reg.S9, .ri = reg.L4 } }, .none);
    const t = try TestRig.create(a.bytes(), 1024);
    defer t.destroy();
    const m = &t.m;
    m.trap_mask = 1;
    const i = try t.next();
    // fix_core's WRITE_1022: index 0x3FE + 1 = 0x3FF, ArrayMaxSize: it fits.
    try i.a0.setValue(m, 'Z');
    try testing.expectEqual(0x3FF, t.content(reg.S9).len);
    try testing.expectEqual(-1, m.trap_bit);
    // WRITE_1023: 0x400 is past it: SetError(BIP_0001), nothing written.
    try i.a1.setValue(m, '[');
    try testing.expectEqual(0, m.trap_bit);
    try testing.expectEqual(0x3FF, t.content(reg.S9).len);
    // Index 0xFFFFFFFF + 1 wraps to 0: no BIP_0001, but the copy is outside the array.
    const j = try t.next();
    try t.setReg(reg.L4, 0xFFFFFFFF);
    m.trap_bit = -1;
    try testing.expectError(error.Failed, j.a0.setValue(m, 1));
    try testing.expectEqualStrings("Destination array was not long enough. Check the destination index, length, and the array's lower bounds.", m.failure);
    try testing.expectEqual(-1, m.trap_bit);
    // Unmasked, the read past ArrayMaxSize raises.
    m.trap_mask = 0;
    try testing.expectError(error.Raised, i.a1.array(m));
    try testing.expectEqual(errors.bip_0001, m.raised);
}

test "an indexed read past ArrayMaxSize is BIP_0001 and no bytes" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a = assemble(arena.allocator());
    _ = a.op("move", .{ .idx_imm = .{ .r = reg.S9, .idx = 0x3FE } }, .{ .idx_imm = .{ .r = reg.S9, .idx = 0x3FF } })
        .op("move", .{ .idx_imm_len_imm = .{ .r = reg.S9, .idx = 0x3FE, .len = 2 } }, .{ .idx_imm_len_imm = .{ .r = reg.S9, .idx = 0x3FE, .len = 1 } });
    // A larger string size from an earlier job: the buffer is 2048, ArrayMaxSize this job's 1023.
    const t = try TestRig.create(a.bytes(), 2048);
    defer t.destroy();
    const m = &t.m;
    const small = t.unit;
    var u = small;
    u.string_size = 1024;
    try m.beginJob(&u, &t.job, .own, "");
    m.trap_mask = 1;
    const i = try t.next();
    try testing.expectEqual(0x402, (try i.a0.array(m)).len); // 2048 - 0x3FE: the buffer, not ArrayMaxSize
    try testing.expectEqual(-1, m.trap_bit);
    try testing.expectEqual(0, (try i.a1.array(m)).len);
    try testing.expectEqual(0, m.trap_bit);
    const j = try t.next();
    m.trap_bit = -1;
    try testing.expectEqual(0, (try j.a0.array(m)).len);
    try testing.expectEqual(0, m.trap_bit);
    m.trap_bit = -1;
    try testing.expectEqual(1, (try j.a1.array(m)).len);
    try testing.expectEqual(-1, m.trap_bit);
}

test "decode: an instruction's addr and next; a near opcode's imm32 becomes an absolute address" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a = assemble(arena.allocator());
    _ = a.op("eoj", .none, .none) // 2 bytes
        .op("jump", .{ .imm32 = 0x10 }, .none) // at 2, 6 bytes
        .op("jt", .{ .imm32 = 0xFFFFFFF0 }, .{ .imm8 = 0x20 }) // at 8, 7 bytes: back 16
        .op("move", .{ .imm32 = 0x10 }, .{ .imm_str = "hi" }) // at 15, not near
        .op("jump", .{ .reg_l = reg.L0 }, .none); // near, but not imm32
    const t = try TestRig.create(a.bytes(), 1024);
    defer t.destroy();
    const m = &t.m;
    const e = try t.next();
    try testing.expectEqual(0, e.addr);
    try testing.expectEqual(2, e.next);
    try testing.expectEqual(0x1D, e.opcode);
    try testing.expectEqual(Mode.none, e.a0.mode);
    const j = try t.next();
    try testing.expectEqual(2, j.addr);
    try testing.expectEqual(8, j.next);
    try testing.expectEqual(8 + 0x10, try j.a0.value(m));
    const jt = try t.next();
    try testing.expectEqual(15, jt.next);
    try testing.expectEqual(@as(u32, 15) -% 16, try jt.a0.value(m)); // wraps as a uint
    try testing.expectEqual(0x20, try jt.a1.value(m));
    const mv = try t.next();
    try testing.expectEqual(15, mv.addr);
    try testing.expectEqual(15 + 2 + 4 + 2 + 2, mv.next);
    try testing.expectEqual(0x10, try mv.a0.value(m));
    try testing.expectEqualStrings("hi", try mv.a1.array(m));
    const jl = try t.next();
    try testing.expectEqual(Mode.reg_l, jl.a0.mode);
    // decode does not move the pc.
    m.pc = 2;
    _ = try decode(m, isJump);
    try testing.expectEqual(2, m.pc);
}

test "decode: an opcode outside upstream's table, or a register number that is none, is Failed" {
    const t = try TestRig.create(&.{ 0xB8, 0x00 }, 1024);
    defer t.destroy();
    try testing.expectError(error.Failed, decode(&t.m, isJump));
    try testing.expectEqualStrings("executeJob: Opcode out of range", t.m.failure);
    const u = try TestRig.create(&.{ 0x00, 0x20, 0x34 }, 1024); // move with a reg_ab of 0x34
    defer u.destroy();
    try testing.expectError(error.Failed, decode(&u.m, isJump));
    try testing.expectEqualStrings("GetRegister: Opcode out of range", u.m.failure);
    const v = try TestRig.create(&.{ 0xB7, 0x00 }, 1024); // tabrows: the table's last
    defer v.destroy();
    _ = try decode(&v.m, isJump);
}

test "decode past the end of the file is Failed, for the opcode byte, the mode byte and each operand form" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const forms = [_]best_asm.Arg{
        .{ .reg_s = reg.S0 },
        .{ .reg_ab = reg.B0 },
        .{ .reg_i = reg.I0 },
        .{ .reg_l = reg.L0 },
        .{ .imm8 = 1 },
        .{ .imm16 = 1 },
        .{ .imm32 = 1 },
        .{ .imm_str = "abc" },
        .{ .idx_imm = .{ .r = reg.S0, .idx = 1 } },
        .{ .idx_reg = .{ .r = reg.S0, .ri = reg.B0 } },
        .{ .idx_reg_imm = .{ .r = reg.S0, .ri = reg.B0, .inc = 1 } },
        .{ .idx_imm_len_imm = .{ .r = reg.S0, .idx = 1, .len = 2 } },
        .{ .idx_imm_len_reg = .{ .r = reg.S0, .idx = 1, .rl = reg.B0 } },
        .{ .idx_reg_len_imm = .{ .r = reg.S0, .ri = reg.B0, .len = 2 } },
        .{ .idx_reg_len_reg = .{ .r = reg.S0, .ri = reg.B0, .rl = reg.B1 } },
    };
    for (forms) |f| {
        for ([_]bool{ false, true }) |second| {
            var a = assemble(arena.allocator());
            const code = (if (second) a.op("move", .{ .reg_ab = reg.B0 }, f) else a.op("move", f, .none)).bytes();
            // Every cut short of the whole instruction, from no byte at all.
            for (0..code.len) |cut| {
                const t = try TestRig.create(code[0..cut], 1024);
                defer t.destroy();
                try testing.expectError(error.Failed, decode(&t.m, isJump));
            }
            const t = try TestRig.create(code, 1024);
            defer t.destroy();
            try testing.expectEqual(code.len, (try decode(&t.m, isJump)).next);
        }
    }
    // A pc beyond the file.
    const t = try TestRig.create(&.{ 0x1D, 0x00 }, 1024);
    defer t.destroy();
    t.m.pc = 0xFFFFFFFF;
    try testing.expectError(error.Failed, decode(&t.m, isJump));
}

test "a string immediate with a negative length, or longer than the file, is Failed" {
    // move S0, imm_str of length 0x8000 (-32768 as an int16).
    const neg = try TestRig.create(&.{ 0x00, 0x18, 0x1C, 0x00, 0x80 }, 1024);
    defer neg.destroy();
    try testing.expectError(error.Failed, decode(&neg.m, isJump));
    try testing.expectEqualStrings("Arithmetic operation resulted in an overflow.", neg.m.failure);
    // Length 0x7FFF with three bytes after it.
    const long = try TestRig.create(&.{ 0x00, 0x18, 0x1C, 0xFF, 0x7F, 'a', 'b', 'c' }, 1024);
    defer long.destroy();
    try testing.expectError(error.Failed, decode(&long.m, isJump));
    try testing.expectEqualStrings("ReadAndDecryptBytes", long.m.failure);
    // Length 0: an empty array.
    const empty = try TestRig.create(&.{ 0x00, 0x18, 0x1C, 0x00, 0x00 }, 1024);
    defer empty.destroy();
    const i = try decode(&empty.m, isJump);
    try testing.expectEqual(0, (try i.a1.array(&empty.m)).len);
}

test "argsValueLength is arg 0's write length" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a = assemble(arena.allocator());
    _ = a.op("move", .{ .idx_imm = .{ .r = reg.S1, .idx = 0 } }, .{ .reg_l = reg.L0 })
        .op("move", .{ .reg_i = reg.I0 }, .{ .reg_l = reg.L0 });
    const t = try TestRig.create(a.bytes(), 1024);
    defer t.destroy();
    const i = try t.next();
    try testing.expectEqual(1, try argsValueLength(&i.a0, &i.a1, &t.m));
    const j = try t.next();
    try testing.expectEqual(2, try argsValueLength(&j.a0, &j.a1, &t.m));
}
