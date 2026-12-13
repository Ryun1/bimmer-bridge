//! The result opcodes (ergb ergw ergd ergi ergr ergs ergy ergc ergl enewset ergsysi etag) and
//! the progress opcodes (iupdate irange iincpos), each a 1:1 port of its EdOperations.cs function,
//! quirks included, named in its doc comment. They write results.zig's Store and Progress and the
//! engine's _requestInit; the JobHost owns all three and hands them in as a Ctx, with the arena
//! the progress text grows in (the JobHost's own, never the machine's: ruling R-hostarena).
//!
//! Every erg* opcode is `SetResultData(new ResultData(type, arg0.GetStringData(), value))`: the
//! name is read first, then the value, so a failure of the name's operand comes first. No flag is
//! touched. A store past one of results.zig's caps (D17, D18) fails the job.
//!
//! The progress opcodes end in JobProgressInform (:2876), which calls ProgressJobFunc when one
//! is set; this engine has none.

const std = @import("std");
const machine = @import("machine.zig");
const operand = @import("operand.zig");
const numbers = @import("numbers.zig");
const results = @import("results.zig");
const run = @import("run.zig");
const Machine = machine.Machine;
const OpError = machine.OpError;
const Instruction = operand.Instruction;

/// The JobHost's parts these opcodes write.
pub const Ctx = struct {
    store: *results.Store,
    progress: *results.Progress,
    request_init: *bool,
    /// Where the progress text grows: as long-lived as `progress` (the JobHost's arena).
    arena: std.mem.Allocator,
};

pub const mnemonics = [_][]const u8{ "ergb", "ergw", "ergd", "ergi", "ergr", "ergs", "ergy", "ergc", "ergl", "enewset", "ergsysi", "etag", "iupdate", "irange", "iincpos" };

const Fn = *const fn (ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void;
const handlers = [mnemonics.len]Fn{ ergb, ergw, ergd, ergi, ergr, ergs, ergy, ergc, ergl, enewset, ergsysi, etag, iupdate, irange, iincpos };

/// Runs `op` if it is one of `mnemonics`; any other opcode is NotPorted.
pub fn exec(ctx: Ctx, m: *Machine, op: *const run.Opcode, ins: *const Instruction) OpError!void {
    inline for (mnemonics, handlers) |name, h| {
        if (std.mem.eql(u8, op.mnemonic, name)) return h(ctx, m, ins);
    }
    return error.NotPorted;
}

/// The failures of the two caps (D17, D18), for the end of a job's own newSet too.
pub const sets_cap_message = std.fmt.comptimePrint("results: more than {d} result sets in one job", .{results.max_sets});
pub const bytes_cap_message = std.fmt.comptimePrint("results: more than {d} bytes of results in one job", .{results.max_bytes});

fn capped(m: *Machine, e: error{ OutOfMemory, TooLarge }) OpError {
    return switch (e) {
        error.TooLarge => m.fail(bytes_cap_message),
        error.OutOfMemory => error.OutOfMemory,
    };
}

/// SetResultData with the name from arg 0 and `value`.
fn store(ctx: Ctx, m: *Machine, name: []const u8, t: numbers.ResultType, value: numbers.Result) OpError!void {
    ctx.store.put(.{ .name = name, .type = t, .value = value }) catch |e| return capped(m, e);
}

/// OpErgb (EdOperations.cs:551): `(Int64)(Byte)arg1.GetValueData(1)`, type B.
pub fn ergb(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    const name = try ins.a0.string(m);
    const v: u8 = @truncate(try ins.a1.valueLen(m, 1));
    return store(ctx, m, name, .B, .{ .integer = v });
}

/// OpErgw (EdOperations.cs:556): `(Int64)(UInt16)arg1.GetValueData(2)`, type W.
pub fn ergw(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    const name = try ins.a0.string(m);
    const v: u16 = @truncate(try ins.a1.valueLen(m, 2));
    return store(ctx, m, name, .W, .{ .integer = v });
}

/// OpErgd (EdOperations.cs:561): `(Int64)(UInt32)arg1.GetValueData(4)`, type D.
pub fn ergd(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    const name = try ins.a0.string(m);
    const v: u32 = try ins.a1.valueLen(m, 4);
    return store(ctx, m, name, .D, .{ .integer = v });
}

/// OpErgi (EdOperations.cs:566): `(Int64)(Int16)arg1.GetValueData(2)`, type I: the low 16 bits,
/// signed.
pub fn ergi(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    const name = try ins.a0.string(m);
    const v: i16 = @bitCast(@as(u16, @truncate(try ins.a1.valueLen(m, 2))));
    return store(ctx, m, name, .I, .{ .integer = v });
}

/// OpErgr (EdOperations.cs:571): arg1.GetFloatData(), type R (a float register only).
pub fn ergr(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    const name = try ins.a0.string(m);
    const v = try ins.a1.float(m);
    return store(ctx, m, name, .R, .{ .real = v });
}

/// OpErgs (EdOperations.cs:576): arg1.GetStringData() (up to its first zero byte), type S.
pub fn ergs(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    const name = try ins.a0.string(m);
    const v = try ins.a1.string(m);
    return store(ctx, m, name, .S, .{ .text = v });
}

/// OpErgy (EdOperations.cs:581): arg1.GetArrayData(), all its bytes, type Y.
pub fn ergy(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    const name = try ins.a0.string(m);
    const v = try ins.a1.array(m);
    return store(ctx, m, name, .Y, .{ .binary = v });
}

/// OpErgc (EdOperations.cs:586): `(Int64)(SByte)arg1.GetValueData(1)`, type C: the low byte,
/// signed.
pub fn ergc(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    const name = try ins.a0.string(m);
    const v: i8 = @bitCast(@as(u8, @truncate(try ins.a1.valueLen(m, 1))));
    return store(ctx, m, name, .C, .{ .integer = v });
}

/// OpErgl (EdOperations.cs:591): `(Int64)(Int32)arg1.GetValueData(4)`, type L: signed.
pub fn ergl(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    const name = try ins.a0.string(m);
    const v: i32 = @bitCast(try ins.a1.valueLen(m, 4));
    return store(ctx, m, name, .L, .{ .integer = v });
}

/// OpEnewset (EdOperations.cs:542): the open set, when not empty, becomes a closed set. Neither
/// operand is read.
pub fn enewset(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    _ = ins;
    ctx.store.newSet() catch |e| return switch (e) {
        error.TooManySets => m.fail(sets_cap_message),
        error.TooLarge => m.fail(bytes_cap_message),
        error.OutOfMemory => error.OutOfMemory,
    };
}

/// OpErgsysi (EdOperations.cs:597): the name `!INITIALISIERUNG` (exactly, case and all) with a
/// value that is not 0 asks for a new init (_requestInit); 0 does nothing. Any other name is a
/// system result of type I whose value is `(Int64)dataValue`, the uint GetValueData(2) gives:
/// not cast through Int16 as ergi's is, so a value above $7FFF stays positive, and a long
/// operand's whole 32 bits reach it (GetValueData masks a value to the operand's own length).
pub fn ergsysi(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    const name = try ins.a0.string(m);
    const v = try ins.a1.valueLen(m, 2);
    if (std.mem.eql(u8, name, "!INITIALISIERUNG")) {
        if (v != 0) ctx.request_init.* = true;
        return;
    }
    ctx.store.putSystem(.{ .name = name, .type = .I, .value = .{ .integer = v } }) catch |e| return capped(m, e);
}

/// OpEtag (EdOperations.cs:990): with a results request that lacks arg 1's string upper-cased,
/// jumps to arg 0 (a near address). With no request, neither operand is read and nothing
/// happens; with one that has the name, arg 0 is not read.
pub fn etag(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    if (ctx.store.requests.items.len == 0) return;
    const name = try ins.a1.string(m);
    if (!ctx.store.requested(name)) m.pc = try ins.a0.value(m);
}

/// OpIincpos (EdOperations.cs:1352): from a position below 0 the new position is the increment,
/// else the position plus it (a long: the position is at most a uint and so is the increment,
/// so the sum cannot wrap); above the range it is the range. Before any irange the range is -1,
/// so the position stays -1.
pub fn iincpos(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    const inc: i64 = try ins.a0.value(m);
    const p = ctx.progress;
    var v: i64 = if (p.pos < 0) inc else p.pos + inc;
    if (v > p.range) v = p.range;
    p.pos = v;
}

/// OpIrange (EdOperations.cs:1377): the range is arg 0's value (a uint), the position -1.
pub fn irange(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    const r = try ins.a0.value(m);
    ctx.progress.pos = -1;
    ctx.progress.range = r;
}

/// OpIupdate (EdOperations.cs:1389): the progress text is arg 0's string; the position and
/// range stay.
pub fn iupdate(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    const text = try ins.a0.string(m);
    try ctx.progress.setText(ctx.arena, text);
}

const testing = std.testing;
const errors = @import("errors.zig");
const best_asm = @import("../testing/best_asm.zig");
const reg = best_asm.reg;
const TestRig = operand.TestRig;

/// A rig, its store, progress and init request, for one test.
const Rig = struct {
    t: *TestRig,
    store: results.Store,
    progress: results.Progress = .{},
    request_init: bool = false,

    fn create(a: *best_asm.Asm, string_size: u32) !*Rig {
        const r = try testing.allocator.create(Rig);
        errdefer testing.allocator.destroy(r);
        const t = try TestRig.create(a.bytes(), string_size);
        r.* = .{ .t = t, .store = .init(t.arena.allocator()) };
        r.store.beginJob();
        return r;
    }

    fn destroy(r: *Rig) void {
        r.t.destroy();
        testing.allocator.destroy(r);
    }

    fn ctx(r: *Rig) Ctx {
        return .{ .store = &r.store, .progress = &r.progress, .request_init = &r.request_init, .arena = r.t.arena.allocator() };
    }

    /// Runs the instruction at m.pc as the run loop does: decode, pc past it, exec. Not
    /// TestRig.stepHost, which runs a core opcode's handler: this file's exec is given every
    /// opcode, so a core one is NotPorted (the exec test).
    fn step(r: *Rig) !void {
        const m = &r.t.m;
        const i = try operand.decode(m, run.isNear);
        m.pc = i.next;
        try exec(r.ctx(), m, run.opcode(i.opcode).?, &i);
    }

    /// The open set as it would close.
    fn open(r: *Rig) results.Set {
        return .{ .entries = r.store.open.values() };
    }
};

fn str(comptime s: []const u8) best_asm.Arg {
    return .{ .imm_str = s ++ "\x00" };
}

test "exec: every mnemonic of the list is this file's, every other is NotPorted, and the list is run.zig's host entries for it" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("move", .{ .reg_l = reg.L0 }, .{ .imm8 = 1 });
    const r = try Rig.create(&a, 1024);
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
    try testing.expectEqual(15, found);
    try testing.expectError(error.NotPorted, r.step()); // move is not this file's
}

test "erg*: each type stores the cast upstream makes" {
    // Ops:551 to :591: B, W and D unsigned; C, I and L signed; R a double; S up to the first
    // zero; Y every byte. The B, W, C, I and L values are ones the cast changes; D and R are
    // stored as read.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("ergb", str("B"), .{ .reg_l = reg.L0 }) // 0x89ABCDEF: the low byte
        .op("ergw", str("W"), .{ .reg_l = reg.L0 }) // the low 16 bits, unsigned
        .op("ergd", str("D"), .{ .reg_l = reg.L0 }) // all 32, unsigned
        .op("ergc", str("C"), .{ .reg_l = reg.L0 }) // the low byte, signed: 0xEF is -17
        .op("ergi", str("I"), .{ .reg_l = reg.L0 }) // the low 16 bits, signed: 0xCDEF
        .op("ergl", str("L"), .{ .reg_l = reg.L0 }) // all 32, signed
        .op("ergr", str("R"), .{ .reg_s = reg.F0 })
        .op("ergs", str("S"), .{ .reg_s = reg.S0 }) // "ab\0cd": "ab"
        .op("ergy", str("Y"), .{ .reg_s = reg.S0 }) // all five bytes
        .op("ergb", str("FROM_BYTES"), .{ .reg_s = reg.S1 }) // bytes read little-endian, len 1
        .op("ergl", str("FROM_BYTES_L"), .{ .reg_s = reg.S1 }) // len 4
        .op("ergw", .{ .reg_s = reg.S2 }, .{ .imm8 = 0xFF }) // a name from a register
        .op("ergr", str("NOT_FLOAT"), .{ .reg_l = reg.L0 })
        .op("ergs", str("NOT_TEXT"), .{ .reg_l = reg.L0 })
        .op("ergl", .{ .reg_l = reg.L0 }, .{ .imm8 = 1 }) // a name that is not a string
        .op("ergl", str("EMPTY"), .{ .reg_s = reg.S3 }); // no bytes: GetValueData(4) is 0
    const r = try Rig.create(&a, 1024);
    defer r.destroy();
    const t = r.t;
    const m = &t.m;
    try t.setReg(reg.L0, 0x89ABCDEF);
    m.floats[0] = -2.5;
    try t.s(reg.S0, "ab\x00cd");
    try t.s(reg.S1, "\x80\x01\x02\xFF\x05");
    try t.s(reg.S2, "Wn\x00ignored");
    const flags = m.flags;
    for (0..12) |_| try r.step();
    try testing.expectEqual(flags, m.flags); // no flag
    const set = r.open();
    const want = [_]struct { []const u8, numbers.ResultType, numbers.Result }{
        .{ "B", .B, .{ .integer = 0xEF } },
        .{ "W", .W, .{ .integer = 0xCDEF } },
        .{ "D", .D, .{ .integer = 0x89ABCDEF } },
        .{ "C", .C, .{ .integer = -17 } },
        .{ "I", .I, .{ .integer = -12817 } },
        .{ "L", .L, .{ .integer = -1985229329 } },
        .{ "R", .R, .{ .real = -2.5 } },
        .{ "S", .S, .{ .text = "ab" } },
        .{ "Y", .Y, .{ .binary = "ab\x00cd" } },
        .{ "FROM_BYTES", .B, .{ .integer = 0x80 } },
        .{ "FROM_BYTES_L", .L, .{ .integer = -16645760 } }, // 0xFF020180
        .{ "Wn", .W, .{ .integer = 0xFF } },
    };
    try testing.expectEqual(want.len, set.entries.len);
    for (want, set.entries) |w, e| {
        try testing.expectEqualStrings(w[0], e.name);
        try testing.expectEqual(w[1], e.type);
        switch (w[2]) {
            .integer => |v| try testing.expectEqual(v, e.value.integer),
            .real => |v| try testing.expectEqual(v, e.value.real),
            .text => |v| try testing.expectEqualStrings(v, e.value.text),
            .binary => |v| try testing.expectEqualSlices(u8, v, e.value.binary),
        }
    }
    // The store holds copies: a register written later changes nothing.
    try t.s(reg.S0, "zz");
    try testing.expectEqualStrings("ab", r.open().get("S").?.value.text);
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings("Operand.GetFloatData: Invalid data type", m.failure);
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings("Operand.GetArrayData: Invalid data type", m.failure);
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings("Operand.GetArrayData: Invalid data type", m.failure);
    try r.step();
    try testing.expectEqual(0, r.open().get("EMPTY").?.value.integer);
    try testing.expectEqual(12 + 1, r.open().entries.len); // the failures stored nothing
}

test "ergsysi: !INITIALISIERUNG with a value that is not 0 asks for a new init; any other name is a system result of type I" {
    // Ops:597. The value is the uint GetValueData(2) gives, cast to Int64: not through Int16
    // (ergi's cast), so $FFFF is 65535, and a long register's 32 bits all reach it.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("ergsysi", str("!INITIALISIERUNG"), .{ .imm16 = 0 })
        .op("ergsysi", str("!initialisierung"), .{ .imm16 = 1 }) // not the name: case counts
        .op("ergsysi", str("!INITIALISIERUNG"), .{ .imm16 = 2 })
        .op("ergsysi", str("FIX_SYSRES"), .{ .imm16 = 0xFFFF })
        .op("ergsysi", str("LONG"), .{ .reg_l = reg.L0 })
        .op("ergsysi", str("FROM_BYTES"), .{ .reg_s = reg.S0 }) // two bytes, little-endian
        .op("ergsysi", str("X"), .{ .reg_ab = reg.F0 });
    const r = try Rig.create(&a, 1024);
    defer r.destroy();
    const t = r.t;
    try t.setReg(reg.L0, 0xFFFFFFFF);
    try t.s(reg.S0, "\x01\x02\x03");
    try r.step();
    try testing.expect(!r.request_init);
    try r.step();
    try testing.expect(!r.request_init);
    try testing.expectEqual(1, r.store.system.count());
    try r.step();
    try testing.expect(r.request_init);
    for (0..3) |_| try r.step();
    try testing.expectEqual(0, r.store.open.count()); // never the open set
    const sys: results.Set = .{ .entries = r.store.system.values() };
    try testing.expectEqual(4, sys.entries.len);
    try testing.expectEqual(1, sys.get("!INITIALISIERUNG").?.value.integer);
    try testing.expectEqual(numbers.ResultType.I, sys.get("FIX_SYSRES").?.type);
    try testing.expectEqual(65535, sys.get("FIX_SYSRES").?.value.integer);
    try testing.expectEqual(4294967295, sys.get("LONG").?.value.integer);
    try testing.expectEqual(0x0201, sys.get("FROM_BYTES").?.value.integer);
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings("Operand.GetValueData: Invalid data type", r.t.m.failure);
}

test "etag: with a results request that lacks the name, jumps; with none, or with the name, does not" {
    // Ops:990, and fix_host's HOST_ETAG: the name is upper-cased before the lookup. With no
    // request neither operand is read: a bad one is no failure.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("etag", .{ .imm32 = 0x40 }, str("wanted"))
        .op("etag", .{ .imm32 = 0x40 }, str("UNWANTED"))
        .op("etag", .{ .imm32 = 0x40 }, .{ .reg_l = reg.L0 }) // GetStringData of a long
        .op("etag", .{ .reg_s = reg.S0 }, str("Other")); // arg 0 not a value: never read
    const code = a.bytes();
    const r = try Rig.create(&a, 1024);
    defer r.destroy();
    const m = &r.t.m;
    // No request: nothing, even for the bad operands.
    for (0..4) |_| try r.step();
    try testing.expectEqual(@as(u32, @intCast(code.len)), m.pc);
    // A request with the name: no jump; without it: a jump to the near address.
    try r.store.setRequests("WANTED;OTHER");
    m.pc = 0;
    try r.step();
    try r.step();
    try testing.expectEqual(try nextOf(m, 0, 2) + 0x40, m.pc);
    m.pc = try nextOf(m, 0, 2);
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings("Operand.GetArrayData: Invalid data type", m.failure);
    // The name in the request: arg 0, which GetValueData would fail on, is not read.
    m.pc = try nextOf(m, 0, 3);
    try r.step();
    try testing.expectEqual(@as(u32, @intCast(code.len)), m.pc);
}

test "etag: a target outside the file ends the job as failed, with no read outside it" {
    // OpEtag sets the program counter from arg 0 unchecked (Ops:997); the next instruction's
    // read past the file's end is the run loop's failure (D10), as for jump. A near imm32 far
    // forward, then a register's value.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    for ([_]best_asm.Arg{ .{ .imm32 = 0x7FFF_0000 }, .{ .reg_l = reg.L0 } }) |target| {
        var a: best_asm.Asm = .init(arena.allocator());
        _ = a.op("etag", target, str("UNWANTED")).op("eoj", .none, .none);
        const r = try Rig.create(&a, 1024);
        defer r.destroy();
        try r.t.setReg(reg.L0, 0xFFFF_FFF0);
        try r.store.setRequests("WANTED");
        const out = try runAll(r);
        try testing.expectEqualStrings("ReadAndDecryptBytes", out.failed);
        try testing.expect(r.t.m.pc > r.t.unit.data.len);
    }
}

/// The address after the `n`th instruction from `pc`.
fn nextOf(m: *Machine, pc: u32, n: usize) !u32 {
    const saved = m.pc;
    defer m.pc = saved;
    m.pc = pc;
    for (0..n) |_| m.pc = (try operand.decode(m, run.isNear)).next;
    return m.pc;
}

test "iincpos: from -1 the position is the increment; it stops at the range" {
    // Ops:1352. Before any irange the range is -1, and the position stays -1.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("iincpos", .{ .imm8 = 5 }, .none)
        .op("irange", .{ .imm8 = 10 }, .none)
        .op("iincpos", .{ .imm8 = 4 }, .none)
        .op("iincpos", .{ .imm8 = 4 }, .none)
        .op("iincpos", .{ .imm8 = 4 }, .none)
        .op("irange", .{ .reg_l = reg.L0 }, .none)
        .op("iincpos", .{ .reg_l = reg.L0 }, .none)
        .op("iincpos", .{ .reg_l = reg.L0 }, .none)
        .op("iincpos", .{ .reg_s = reg.S0 }, .none);
    const r = try Rig.create(&a, 1024);
    defer r.destroy();
    const p = &r.progress;
    try r.step();
    try testing.expectEqual(-1, p.pos);
    try r.step();
    try r.step();
    try testing.expectEqual(4, p.pos);
    try r.step();
    try testing.expectEqual(8, p.pos);
    try r.step();
    try testing.expectEqual(10, p.pos);
    // The largest uint: range and increments as longs, no wrap.
    try r.t.setReg(reg.L0, 0xFFFFFFFF);
    try r.step();
    try testing.expectEqual(0xFFFFFFFF, p.range);
    try r.step();
    try testing.expectEqual(0xFFFFFFFF, p.pos);
    try r.step();
    try testing.expectEqual(0xFFFFFFFF, p.pos);
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings("Operand.GetValueData: Invalid data length", r.t.m.failure);
}

test "irange resets the position to -1; iupdate keeps the text" {
    // Ops:1377, :1389.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("iupdate", str("Reading"), .none)
        .op("irange", .{ .imm8 = 100 }, .none)
        .op("iincpos", .{ .imm8 = 30 }, .none)
        .op("irange", .{ .imm8 = 50 }, .none)
        .op("iupdate", .{ .reg_s = reg.S0 }, .none)
        .op("iupdate", .{ .reg_l = reg.L0 }, .none);
    const r = try Rig.create(&a, 1024);
    defer r.destroy();
    const p = &r.progress;
    try r.step();
    try testing.expectEqualStrings("Reading", p.text);
    try testing.expectEqual(-1, p.pos);
    try testing.expectEqual(-1, p.range);
    try r.step();
    try r.step();
    try testing.expectEqual(30, p.pos);
    try r.step();
    try testing.expectEqual(-1, p.pos);
    try testing.expectEqual(50, p.range);
    try testing.expectEqualStrings("Reading", p.text);
    try r.t.s(reg.S0, "Next\x00tail");
    try r.step();
    try testing.expectEqualStrings("Next", p.text);
    try testing.expectEqual(50, p.range);
    try r.t.s(reg.S0, "changed");
    try testing.expectEqualStrings("Next", p.text); // a copy
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings("Operand.GetArrayData: Invalid data type", r.t.m.failure);
    try testing.expectEqualStrings("Next", p.text);
}

/// Runs the rig's job to its end through run.runJob, the result opcodes through exec.
fn runAll(r: *Rig) !run.Outcome {
    const H = struct {
        fn execFn(c: *anyopaque, m: *Machine, op: *const run.Opcode, ins: *const Instruction) run.HostError!void {
            const rig: *Rig = @ptrCast(@alignCast(c));
            return exec(rig.ctx(), m, op, ins);
        }
    };
    return run.runJob(&r.t.m, .{ .host = .{ .ctx = r, .execFn = H.execFn } });
}

test "results: the set cap and the byte cap end the job as failed" {
    // Review Focus 3: a job that stores results without end (D17, D18). Upstream's lists grow
    // until the process runs out of memory; here the job fails and the store stays under the cap.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    {
        // enewset in a loop: max_sets sets close, the next fails.
        var a: best_asm.Asm = .init(arena.allocator());
        _ = a.op("ergb", str("N"), .{ .imm8 = 1 }).op("enewset", .none, .none);
        _ = a.op("jump", .{ .imm32 = back(a.bytes().len) }, .none);
        const r = try Rig.create(&a, 1024);
        defer r.destroy();
        const out = try runAll(r);
        try testing.expectEqualStrings("results: more than 65536 result sets in one job", out.failed);
        try testing.expectEqual(results.max_sets, r.store.sets.items.len);
        try testing.expectEqual(1, r.store.open.count()); // the last ergb, not closed
        // The end of a job's own close of that set (R-endcap) is the same cap; set 0 is still
        // built.
        try testing.expectError(error.TooManySets, r.store.newSet());
        const sets = try r.store.finish(info_test);
        try testing.expectEqual(results.max_sets, sets[0].get("SAETZE").?.value.integer);
    }
    {
        // ergy of a 65,535-byte string in a loop, the same name each time: replacing a value still
        // counts, as the arena keeps the old one.
        var a: best_asm.Asm = .init(arena.allocator());
        _ = a.op("ergy", str("BIG"), .{ .reg_s = reg.S0 });
        _ = a.op("jump", .{ .imm32 = back(a.bytes().len) }, .none);
        const r = try Rig.create(&a, 65536);
        defer r.destroy();
        const big = try arena.allocator().alloc(u8, 65535);
        @memset(big, 'x');
        try r.t.s(reg.S0, big);
        const out = try runAll(r);
        try testing.expectEqualStrings("results: more than 67108864 bytes of results in one job", out.failed);
        try testing.expect(r.store.bytes <= results.max_bytes);
        try testing.expect(r.store.bytes > results.max_bytes - 65535 - 64);
        try testing.expectEqual(1, r.store.open.count());
    }
    {
        // ergsysi in a loop of new names counts against the same bytes.
        var s: results.Store = .init(arena.allocator());
        s.beginJob();
        s.bytes = results.max_bytes - 10;
        try testing.expectError(error.TooLarge, s.putSystem(.{ .name = "NAME", .type = .I, .value = .{ .integer = 1 } }));
        try testing.expectError(error.TooLarge, s.put(.{ .name = "N", .type = .B, .value = .{ .integer = 1 } }));
        try testing.expectEqual(0, s.system.count());
        try testing.expectEqual(0, s.open.count());
    }
}

test "enewset past the byte cap fails the job with the cap's message, and closes no set" {
    // newSet's own TooLarge (D18): the set's entries are counted when it closes.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("ergb", str("N"), .{ .imm8 = 1 }).op("enewset", .none, .none);
    const r = try Rig.create(&a, 1024);
    defer r.destroy();
    try r.step();
    r.store.bytes = results.max_bytes - 1;
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings(bytes_cap_message, r.t.m.failure);
    try testing.expectEqual(0, r.store.sets.items.len);
    try testing.expectEqual(1, r.store.open.count());
}

/// A near jump's operand from the end of `len` bytes of code back to offset 0: relative to the
/// next instruction, past the jump's own 6 bytes (opcode, modes, imm32).
fn back(len: usize) u32 {
    return @bitCast(-@as(i32, @intCast(len + 6)));
}

const info_test: results.SystemInfo = .{ .variant = "t", .group = "", .family = "", .object = "t", .job = "T", .system_results = false };
