//! The opcodes that read and write the job's surroundings: the config opcodes (cfgig cfgsg
//! cfgis), the clock (date time ticks), the waits (wait waitex) and the 9 plugin opcodes
//! (plink plinkv ppush ppop ppushflt ppopflt ppushy ppopy pjtsr; upstream's tenth, pcall, has no
//! function and stays unimplemented in run.zig). Each handler is a 1:1 port of its
//! EdOperations.cs function, quirks included, named in its doc comment.
//!
//! The config opcodes read and write props.zig's Props, the engine's, which the JobHost hands in.
//! An opcode only ever runs inside a job, so every set is made with the job running. Time and
//! sleep go through Ctx.clock (clock.zig), never std.Io. The plugin opcodes are what upstream
//! leaves them: they log (this engine has no log) and change nothing, except that the pops store
//! a zero.

const std = @import("std");
const machine = @import("machine.zig");
const operand = @import("operand.zig");
const numbers = @import("numbers.zig");
const ops_core = @import("ops_core.zig");
const props = @import("props.zig");
const clock = @import("clock.zig");
const run = @import("run.zig");
const Machine = machine.Machine;
const OpError = machine.OpError;
const Instruction = operand.Instruction;

/// The engine's parts these opcodes use: the config properties and the clock.
pub const Ctx = struct { props: *props.Props, clock: clock.Clock };

pub const mnemonics = [_][]const u8{ "cfgig", "cfgsg", "cfgis", "date", "time", "ticks", "wait", "waitex", "plink", "plinkv", "ppush", "ppop", "ppushflt", "ppopflt", "ppushy", "ppopy", "pjtsr" };

const Fn = *const fn (ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void;
/// The handler of each of `mnemonics`, in its order.
const handlers = [_]Fn{ cfgig, cfgsg, cfgis, date, time, ticks, wait, waitex, plink, plinkv, ppush, ppop, ppushflt, ppopflt, ppushy, ppopy, pjtsr };

/// Runs `op` if it is one of `mnemonics`; any other opcode is NotPorted.
pub fn exec(ctx: Ctx, m: *Machine, op: *const run.Opcode, ins: *const Instruction) OpError!void {
    inline for (mnemonics, handlers) |name, h| {
        if (std.mem.eql(u8, op.mnemonic, name)) return h(ctx, m, ins);
    }
    return error.NotPorted;
}

/// OpCfgig (EdOperations.cs:370): arg 0 must be a register; arg 1's string names the property,
/// read as an SGBD reads it (Simulation hidden). A name with no value leaves the register as it
/// was; a value is `(EdValueType)StringToValue(value)`, its low 32 bits, 0 when it is not a number
/// ("7.7.3" is 7, a path 0), written with SetRawData(value) (one byte through an index). No flag.
pub fn cfgig(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    _ = try ops_core.register(m, &ins.a0, "OpCfgig: Invalid type");
    const name = try ins.a1.string(m);
    const value = ctx.props.get(name, .operation) orelse return;
    const v: u32 = @truncate(@as(u64, @bitCast(numbers.stringToValue(value).value)));
    return ins.a0.setValue(m, v);
}

/// OpCfgsg (EdOperations.cs:391): as cfgig, but the value's bytes go into arg 0 with
/// SetArrayData (a string register in mode reg_s only; no terminating zero is added). A name
/// with no value leaves the register as it was.
pub fn cfgsg(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    _ = try ops_core.register(m, &ins.a0, "OpCfgsg: Invalid type");
    const name = try ins.a1.string(m);
    const value = ctx.props.get(name, .operation) orelse return;
    return ins.a0.setArray(m, value);
}

/// OpCfgis (EdOperations.cs:384): `string.Format(Culture, "{0}", arg1.GetValueData())`, the
/// value as an unsigned decimal, read before arg 0's string, which names the property;
/// SetConfigProperty with the job running. EcuPath, Simulation and SimulationPath are stored and
/// then refused (props.set's JobRunning), which fails the job. Machine.compat_mode follows the
/// CompatMode property after every set, refused or not, so the instructions after it see the new
/// value as a2flt's GetConfigProperty would.
pub fn cfgis(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    const v = try ins.a1.value(m);
    var buf: [10]u8 = undefined; // a u32 has at most 10 digits
    const text = buf[0..std.fmt.printInt(&buf, v, 10, .lower, .{})];
    const name = try ins.a0.string(m);
    defer m.compat_mode = ctx.props.compatMode();
    ctx.props.set(name, text, true) catch |e| return switch (e) {
        error.OutOfMemory => error.OutOfMemory,
        error.JobRunning => m.fail(props.job_running_message),
        error.TooLarge => m.fail(too_large_message),
        // text is never null.
        error.NullValue => m.fail("Object reference not set to an instance of an object."),
    };
}

/// The failure of the config cap (D19).
pub const too_large_message = std.fmt.comptimePrint("config: more than {d} names or {d} bytes of config properties", .{ props.Props.max_names, props.Props.max_bytes });

/// OpDate (EdOperations.cs:436): arg 0 must be a register; DateTime.Now's day, month, year % 100,
/// week of the year (.NET's FirstFourDayWeek rule, not ISO 8601's) and weekday (Sunday 7), five
/// bytes written with SetArrayData (a string register in mode reg_s only). No flag.
pub fn date(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    _ = try ops_core.register(m, &ins.a0, "OpDate: Invalid type");
    const now = ctx.clock.now();
    const bytes = clock.dateBytes(now.year, now.month, now.day);
    return ins.a0.setArray(m, &bytes);
}

/// OpTime (EdOperations.cs:2667): arg 0 must be a register; DateTime.Now's hour, minute and
/// second, three bytes written with SetArrayData. No flag.
pub fn time(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    _ = try ops_core.register(m, &ins.a0, "OpTime: Invalid type");
    const now = ctx.clock.now();
    return ins.a0.setArray(m, &.{ now.hour, now.minute, now.second });
}

/// OpTicks (EdOperations.cs:2656): arg 0 must be a register; `(EdValueType)(DateTime.Now.Ticks /
/// 10000)`, the local millisecond count's low 32 bits, written with SetRawData(value). No flag.
pub fn ticks(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    _ = try ops_core.register(m, &ins.a0, "OpTicks: Invalid type");
    return ins.a0.setValue(m, @truncate(ctx.clock.now().ticks_ms));
}

/// OpWait (EdOperations.cs:3267): Thread.Sleep((int)(arg0.GetValueData() * 1000)), the product
/// wrapping as a uint and cast to int unchecked (see sleepFor).
pub fn wait(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    const v = try ins.a0.value(m);
    return sleepFor(ctx, m, @bitCast(v *% 1000));
}

/// OpWaitex (EdOperations.cs:3273): Thread.Sleep((int)arg0.GetValueData()).
pub fn waitex(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    return sleepFor(ctx, m, @bitCast(try ins.a0.value(m)));
}

/// Thread.Sleep(ms): below -1 it throws ArgumentOutOfRangeException (its message as dotnet 10
/// gives it, without the "(Parameter …)" and "Actual value" lines). -1 (Timeout.Infinite) and
/// anything above clock.max_wait_ms fail the job and sleep nothing (D21), where upstream sleeps
/// for ever or up to 24.8 days.
fn sleepFor(ctx: Ctx, m: *Machine, ms: i32) OpError!void {
    if (ms < -1) return m.failFmt("millisecondsTimeout ('{d}') must be greater than or equal to '-1'.", .{ms});
    if (ms == -1 or ms > clock.max_wait_ms) return m.fail(wait_too_long_message);
    ctx.clock.sleep(@intCast(ms)); // 0 to max_wait_ms
}

/// The failure of the wait bound (D21).
pub const wait_too_long_message = std.fmt.comptimePrint("wait: more than {d} ms, or without end", .{clock.max_wait_ms});

/// OpPjtsr (EdOperations.cs:1880): logs "Ignoring"; nothing is read or changed.
pub fn pjtsr(_: Ctx, _: *Machine, _: *const Instruction) OpError!void {}

/// OpPlink (EdOperations.cs:1886): logs "Ignoring plugin {0}" with arg 0's GetStringData, which is
/// read whether or not the line is logged, so an operand that cannot be read fails the job.
pub fn plink(_: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    _ = try ins.a0.string(m);
}

/// OpPlinkv (EdOperations.cs:1892): as plink, with arg 1's GetValueData read after arg 0's string
/// for the line's version.
pub fn plinkv(_: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    _ = try ins.a0.string(m);
    _ = try ins.a1.value(m);
}

/// OpPpush (EdOperations.cs:1998): logs "Ignoring"; nothing is read or changed.
pub fn ppush(_: Ctx, _: *Machine, _: *const Instruction) OpError!void {}

/// OpPpop (EdOperations.cs:1969): SetRawData((EdValueType)0) into arg 0 (no register check: the
/// operand's own failure), then Overflow cleared and UpdateFlags(0, arg0.GetDataLen()): Z set,
/// S cleared; C kept.
pub fn ppop(_: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    try ins.a0.setValue(m, 0);
    m.flags.overflow = false;
    return m.updateFlags(0, try ins.a0.dataLen(m, false));
}

/// OpPpushflt (EdOperations.cs:2004): logs "Ignoring"; nothing is read or changed.
pub fn ppushflt(_: Ctx, _: *Machine, _: *const Instruction) OpError!void {}

/// OpPpopflt (EdOperations.cs:1980): SetRawData((EdFloatType)0) into arg 0, then Overflow
/// cleared; the other flags kept.
pub fn ppopflt(_: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    try ins.a0.setFloat(m, 0);
    m.flags.overflow = false;
}

/// OpPpushy (EdOperations.cs:2010): logs "Ignoring"; nothing is read or changed.
pub fn ppushy(_: Ctx, _: *Machine, _: *const Instruction) OpError!void {}

/// OpPpopy (EdOperations.cs:1990): SetArrayData(ByteArray0), an empty array, into arg 0 (a string
/// register in mode reg_s only). No flag.
pub fn ppopy(_: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    return ins.a0.setArray(m, "");
}

const testing = std.testing;
const errors = @import("errors.zig");
const best_asm = @import("../testing/best_asm.zig");
const reg = best_asm.reg;
const TestRig = operand.TestRig;

/// A rig, its config properties and a fixed clock (2021-01-03, a Sunday, 23:59:07), for one test.
const Rig = struct {
    t: *TestRig,
    props: props.Props,
    fixed: clock.Fixed,

    fn create(a: *best_asm.Asm) !*Rig {
        const r = try testing.allocator.create(Rig);
        errdefer testing.allocator.destroy(r);
        const t = try TestRig.create(a.bytes(), 1024);
        errdefer t.destroy();
        r.* = .{ .t = t, .props = try .init(t.arena.allocator(), "/ecu"), .fixed = .{
            .gpa = testing.allocator,
            .local = .{ .year = 2021, .month = 1, .day = 3, .hour = 23, .minute = 59, .second = 7, .ticks_ms = 0 },
        } };
        return r;
    }

    fn destroy(r: *Rig) void {
        r.fixed.deinit();
        r.t.destroy();
        testing.allocator.destroy(r);
    }

    /// Runs the instruction at m.pc as the run loop does, a host opcode through this file's exec.
    fn step(r: *Rig) !void {
        return r.t.stepHost(exec, r.ctx());
    }

    fn ctx(r: *Rig) Ctx {
        return .{ .props = &r.props, .clock = r.fixed.clock() };
    }
};

fn str(comptime s: []const u8) best_asm.Arg {
    return .{ .imm_str = s ++ "\x00" };
}

test "exec: the 17 mnemonics are run.zig's host entries, each one ported" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("pjtsr", .{ .imm32 = 0 }, .none).op("move", .{ .reg_l = reg.L0 }, .{ .imm8 = 1 });
    const r = try Rig.create(&a);
    defer r.destroy();
    try testing.expectEqual(mnemonics.len, handlers.len);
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
    try testing.expectEqual(17, found);
    // Any other opcode is NotPorted here.
    const move = run.opcode(0x00).?;
    try testing.expectEqualStrings("move", move.mnemonic);
    const i: Instruction = .{ .addr = 0, .next = 0, .opcode = 0x00, .a0 = .{}, .a1 = .{} };
    try testing.expectError(error.NotPorted, exec(r.ctx(), &r.t.m, move, &i));
    try r.step();
}

test "cfgsg: a missing name leaves the register as it was" {
    // The trace (corpus a): `cfgsg S4: "-", #"Dummy"` leaves S4 "-". fix_host's HOST_CFG: a value
    // is written without a terminating zero ("7.7.3" is five bytes), a name is found in any case.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("cfgsg", .{ .reg_s = reg.S4 }, str("Dummy"))
        .op("cfgsg", .{ .reg_s = reg.S1 }, str("ediabasversion"))
        .op("cfgsg", .{ .reg_s = reg.S2 }, str("EcuPath"))
        .op("cfgsg", .{ .reg_s = reg.S3 }, .{ .reg_s = reg.S5 }) // the name from a register
        .op("cfgsg", .{ .imm8 = 1 }, str("EcuPath")) // arg 0 not a register
        .op("cfgsg", .{ .reg_l = reg.L0 }, str("EcuPath")) // a register, but not in mode reg_s
        .op("cfgsg", .{ .reg_l = reg.L0 }, str("Dummy")); // nothing to write: no failure
    const r = try Rig.create(&a);
    defer r.destroy();
    const t = r.t;
    const m = &t.m;
    try t.s(reg.S4, "-\x00");
    try t.s(reg.S1, "unset\x00");
    try t.s(reg.S5, "CompatMode\x00junk");
    const flags = m.flags;
    for (0..4) |_| try r.step();
    try testing.expectEqualSlices(u8, "-\x00", t.content(reg.S4));
    try testing.expectEqualSlices(u8, "7.7.3", t.content(reg.S1));
    try testing.expectEqualSlices(u8, "/ecu", t.content(reg.S2));
    try testing.expectEqualSlices(u8, "1", t.content(reg.S3));
    try testing.expectEqual(flags, m.flags);
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings("OpCfgsg: Invalid type", m.failure);
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings("Operand.SetArrayData: Invalid address mode", m.failure);
    try r.step();
}

test "cfgig: a missing name leaves the register; a value is read with StringToValue" {
    // The trace (corpus a): I8 $AAAA stays for "Dummy" and is 0 for BipDebugLevel. fix_host's
    // HOST_CFG: EdiabasVersion "7.7.3" is 7 (cut at the '.'), a path is 0 (not a number), and a
    // value is cut to 32 bits ("-1" is $FFFFFFFF). SetRawData(value) on an I register keeps 16.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("cfgig", .{ .reg_i = reg.I8 }, str("Dummy"))
        .op("cfgig", .{ .reg_i = reg.I8 }, str("BipDebugLevel"))
        .op("cfgig", .{ .reg_l = reg.L0 }, str("EdiabasVersion"))
        .op("cfgig", .{ .reg_l = reg.L1 }, str("EcuPath"))
        .op("cfgig", .{ .reg_l = reg.L2 }, str("FixNeg"))
        .op("cfgig", .{ .reg_l = reg.L3 }, str("FixWide"))
        .op("cfgig", .{ .reg_i = reg.I0 }, str("FixWide"))
        .op("cfgig", .{ .imm32 = 1 }, str("Dummy")); // arg 0 not a register
    const r = try Rig.create(&a);
    defer r.destroy();
    const t = r.t;
    const m = &t.m;
    try r.props.set("FixNeg", "-1", false);
    try r.props.set("FixWide", "0x123456789", false);
    try t.setReg(reg.I8, 0xAAAA);
    for ([_]u8{ reg.L1, reg.L2, reg.L3 }) |l| try t.setReg(l, 0x7FFFFFFF);
    try r.step();
    try testing.expectEqual(0xAAAA, m.ints[16] | @as(u32, m.ints[17]) << 8);
    try r.step();
    try testing.expectEqual(0, m.ints[16] | @as(u32, m.ints[17]) << 8);
    const L = struct {
        fn of(mm: *Machine, i: usize) u32 {
            return std.mem.readInt(u32, mm.ints[i * 4 ..][0..4], .little);
        }
    };
    try t.setReg(reg.L0, 0xFFFFFFFF);
    try r.step();
    try testing.expectEqual(7, L.of(m, 0));
    for (0..3) |_| try r.step();
    try testing.expectEqual(0, L.of(m, 1));
    try testing.expectEqual(0xFFFFFFFF, L.of(m, 2));
    try testing.expectEqual(0x23456789, L.of(m, 3));
    try r.step(); // I0, the low half of L0: 16 bits of the value
    try testing.expectEqual(0x6789, L.of(m, 0));
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings("OpCfgig: Invalid type", m.failure);
}

test "cfgig into a string register fails as Register.SetRawData: Invalid type" {
    // Ops:370: a string register passes OpCfgig's register check; SetRawData(value) then refuses
    // a number for a string register (Net:441). With no value there is nothing to write.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("cfgig", .{ .reg_s = reg.S1 }, str("Dummy"))
        .op("cfgig", .{ .reg_s = reg.S1 }, str("EdiabasVersion"));
    const r = try Rig.create(&a);
    defer r.destroy();
    const t = r.t;
    const m = &t.m;
    try t.s(reg.S1, "-\x00");
    try r.step();
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings("Register.SetRawData: Invalid type", m.failure);
    try testing.expectEqualSlices(u8, "-\x00", t.content(reg.S1));
}

test "cfgis writes the value as {0} of the number" {
    // Ops:384: the operand's value (masked to its own width) as an unsigned decimal. fix_host's
    // HOST_CFG: cfgis "FixHostNew", $2A.I reads back "42" and 42. A string's GetValueData() has
    // length 0, upstream's failure. EcuPath during the job: stored, then refused.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("cfgis", str("FixHostNew"), .{ .imm16 = 0x2A })
        .op("cfgis", .{ .reg_s = reg.S0 }, .{ .reg_l = reg.L0 })
        .op("cfgis", str("FixByte"), .{ .reg_ab = reg.B4 })
        .op("cfgis", str("FixText"), str("12"))
        .op("cfgis", str("EcuPath"), .{ .imm8 = 1 });
    const r = try Rig.create(&a);
    defer r.destroy();
    const t = r.t;
    const m = &t.m;
    try t.s(reg.S0, "fixLong\x00");
    try t.setReg(reg.L0, 0xFFFFFFFF);
    try t.setReg(reg.L1, 0x1FF); // B4 is 0xFF
    for (0..3) |_| try r.step();
    try testing.expectEqualStrings("42", r.props.get("FixHostNew", .operation).?);
    try testing.expectEqualStrings("4294967295", r.props.get("FIXLONG", .operation).?);
    try testing.expectEqualStrings("255", r.props.get("FixByte", .operation).?);
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings("Operand.GetValueData: Invalid data length", m.failure);
    try testing.expectEqual(null, r.props.get("FixText", .api));
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings("SetConfigProperty: Job is running", m.failure);
    try testing.expectEqualStrings("1", r.props.get("EcuPath", .api).?);
    try testing.expectEqualStrings("/ecu", r.props.ecu_path);
}

test "cfgis past the config cap fails the job with the cap's message (D19), and adds nothing" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("cfgis", str("OneMore"), .{ .imm8 = 1 });
    const r = try Rig.create(&a);
    defer r.destroy();
    var name: [8]u8 = undefined;
    var i: usize = r.props.entries.items.len;
    while (i < props.Props.max_names) : (i += 1) try r.props.set(try std.fmt.bufPrint(&name, "N{d}", .{i}), "1", true);
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings(too_large_message, r.t.m.failure);
    try testing.expectEqual(null, r.props.get("OneMore", .api));
}

test "cfgis CompatMode changes Machine.compat_mode for the instructions that follow" {
    // fix_host's HOST_CFG sets CompatMode 0 and reads it back. a2flt (EdOperations.cs:59) reads
    // the property at each call: with 0, text that is not a number raises BIP-0011; with 1 it
    // does not.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("a2flt", .{ .reg_s = reg.F0 }, str("x1"))
        .op("cfgis", str("compatmode"), .{ .imm8 = 0 })
        .op("a2flt", .{ .reg_s = reg.F0 }, str("x1"))
        .op("cfgis", str("CompatMode"), .{ .imm8 = 1 })
        .op("a2flt", .{ .reg_s = reg.F0 }, str("x1"));
    const r = try Rig.create(&a);
    defer r.destroy();
    const m = &r.t.m;
    try testing.expectEqual(1, m.compat_mode);
    try r.step();
    try r.step();
    try testing.expectEqual(0, m.compat_mode);
    try testing.expectEqualStrings("0", r.props.get("CompatMode", .api).?);
    try testing.expectError(error.Raised, r.step());
    try testing.expectEqual(errors.bip_0011, m.raised);
    m.pc = try nextOf(m, 0, 3);
    try r.step();
    try testing.expectEqual(1, m.compat_mode);
    try r.step();
}

/// The address after the first `n` instructions from `start`.
fn nextOf(m: *Machine, start: u32, n: usize) !u32 {
    var pc = start;
    for (0..n) |_| pc = (try operand.decode(withPc(m, pc), run.isNear)).next;
    return pc;
}

fn withPc(m: *Machine, pc: u32) *Machine {
    m.pc = pc;
    return m;
}

test "date stores day, month, year mod 100, week, weekday (Sunday 7) as five bytes" {
    // Ops:436 on the Rig's 2021-01-03, a Sunday in .NET's week 53 (numeric-cases.json's
    // 0301153507). arg 0 must be a register; SetArrayData takes only a string register.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("date", .{ .reg_s = reg.S1 }, .none)
        .op("date", str("x"), .none)
        .op("date", .{ .reg_l = reg.L0 }, .none);
    const r = try Rig.create(&a);
    defer r.destroy();
    const m = &r.t.m;
    try r.t.s(reg.S1, "old text\x00");
    const flags = m.flags;
    try r.step();
    try testing.expectEqualSlices(u8, "\x03\x01\x15\x35\x07", r.t.content(reg.S1));
    try testing.expectEqual(flags, m.flags);
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings("OpDate: Invalid type", m.failure);
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings("Operand.SetArrayData: Invalid address mode", m.failure);
}

test "time stores hour, minute, second as three bytes" {
    // Ops:2667: 23:59:07.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("time", .{ .reg_s = reg.S1 }, .none).op("time", .{ .imm8 = 1 }, .none);
    const r = try Rig.create(&a);
    defer r.destroy();
    const m = &r.t.m;
    try r.step();
    try testing.expectEqualSlices(u8, "\x17\x3B\x07", r.t.content(reg.S1));
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings("OpTime: Invalid type", m.failure);
}

test "ticks is the local millisecond count truncated to 32 bits" {
    // Ops:2656: (EdValueType)(DateTime.Now.Ticks / 10000), the low 32 bits of a long, written
    // with SetRawData(value): an I register keeps 16 of them. No flag changes.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("ticks", .{ .reg_l = reg.L0 }, .none)
        .op("ticks", .{ .reg_i = reg.I2 }, .none)
        .op("ticks", .{ .imm32 = 1 }, .none);
    const r = try Rig.create(&a);
    defer r.destroy();
    const m = &r.t.m;
    r.fixed.local.ticks_ms = 0x0000_3946_89AB_CDEF;
    try r.t.setReg(reg.L1, 0xFFFFFFFF);
    const flags = m.flags;
    try r.step();
    try testing.expectEqual(0x89ABCDEF, r.t.long(0));
    try r.step();
    try testing.expectEqual(0xFFFFCDEF, r.t.long(1));
    try testing.expectEqual(flags, m.flags);
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings("OpTicks: Invalid type", m.failure);
}

test "wait sleeps its seconds as milliseconds; waitex its milliseconds" {
    // Ops:3267, :3273: Thread.Sleep through the clock, nothing waited here. Any operand's
    // GetValueData: a register too; a string has no value.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("wait", .{ .imm8 = 2 }, .none)
        .op("waitex", .{ .imm32 = 100 }, .none)
        .op("waitex", .{ .reg_l = reg.L0 }, .none)
        .op("wait", .{ .imm8 = 0 }, .none)
        .op("waitex", str("1"), .none);
    const r = try Rig.create(&a);
    defer r.destroy();
    const m = &r.t.m;
    try r.t.setReg(reg.L0, 7);
    const flags = m.flags;
    for (0..2) |_| try r.step();
    try testing.expectEqualSlices(u64, &.{ 2000, 100 }, r.fixed.slept.items);
    for (0..2) |_| try r.step();
    try testing.expectEqualSlices(u64, &.{ 2000, 100, 7, 0 }, r.fixed.slept.items);
    try testing.expectEqual(2107, r.fixed.mono_ms);
    try testing.expectEqual(flags, m.flags);
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings("Operand.GetValueData: Invalid data length", m.failure);
    try testing.expectEqual(4, r.fixed.slept.items.len);
}

test "quirk: wait's seconds times 1000 wrap as a uint and are cast to int; a negative sleep is Thread.Sleep's exception" {
    // Ops:3270: (int)(GetValueData() * 1000) in C#'s unchecked uint arithmetic. 4294968 s is
    // 704 ms (4294968000 mod 2^32); 2147484 s is -2147483296 ms. waitex: (int) of the value, so
    // $80000000 is int.MinValue. Thread.Sleep refuses anything below -1 with
    // ArgumentOutOfRangeException (measured on dotnet 10; its "(Parameter …)" and "Actual value"
    // lines left out, as for every .NET message here). Nothing is slept.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("wait", .{ .reg_l = reg.L0 }, .none)
        .op("wait", .{ .reg_l = reg.L1 }, .none)
        .op("waitex", .{ .imm32 = 0x80000000 }, .none)
        .op("waitex", .{ .imm32 = 0xFFFFFFFE }, .none);
    const r = try Rig.create(&a);
    defer r.destroy();
    const m = &r.t.m;
    try r.t.setReg(reg.L0, 4294968);
    try r.t.setReg(reg.L1, 2147484);
    try r.step();
    try testing.expectEqualSlices(u64, &.{704}, r.fixed.slept.items);
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings("millisecondsTimeout ('-2147483296') must be greater than or equal to '-1'.", m.failure);
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings("millisecondsTimeout ('-2147483648') must be greater than or equal to '-1'.", m.failure);
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings("millisecondsTimeout ('-2') must be greater than or equal to '-1'.", m.failure);
    try testing.expectEqualSlices(u64, &.{704}, r.fixed.slept.items);
}

test "D21: a wait above 60 s, or waitex $FFFFFFFF (Thread.Sleep's Infinite), fails the job and sleeps nothing" {
    // Upstream sleeps up to int.MaxValue ms (24.8 days) and, for -1, for ever; a job is never
    // given more than 60 s here (config.zig's maxJobTimeoutSeconds limit).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("wait", .{ .imm8 = 60 }, .none)
        .op("waitex", .{ .imm32 = 60000 }, .none)
        .op("wait", .{ .imm8 = 61 }, .none)
        .op("waitex", .{ .imm32 = 60001 }, .none)
        .op("waitex", .{ .imm32 = 0x7FFFFFFF }, .none)
        .op("waitex", .{ .imm32 = 0xFFFFFFFF }, .none)
        .op("waitex", .{ .imm16 = 0xFFFF }, .none);
    const r = try Rig.create(&a);
    defer r.destroy();
    const m = &r.t.m;
    try testing.expectEqual(60_000, clock.max_wait_ms);
    for (0..2) |_| try r.step();
    for (0..4) |_| {
        try testing.expectError(error.Failed, r.step());
        try testing.expectEqualStrings(wait_too_long_message, m.failure);
    }
    try testing.expectError(error.Failed, r.step()); // 65535 ms
    try testing.expectEqualSlices(u64, &.{ 60000, 60000 }, r.fixed.slept.items);
}

/// What a step can change: the registers, the flags, the stack, the shared memory's size.
const Snapshot = struct {
    ints: [32]u8,
    floats: [8]f64,
    strings: [16][]const u8,
    flags: machine.Flags,
    stack: usize,
    trap_bit: i32,
    error_last: errors.Code,

    fn of(a: std.mem.Allocator, m: *Machine) !Snapshot {
        var s: Snapshot = .{ .ints = m.ints, .floats = m.floats, .strings = undefined, .flags = m.flags, .stack = m.stack.items.len, .trap_bit = m.trap_bit, .error_last = m.error_last };
        for (&s.strings, &m.strings) |*d, *reg_s| d.* = try a.dupe(u8, reg_s.content());
        return s;
    }

    fn expectEqual(want: Snapshot, got: Snapshot) !void {
        try testing.expectEqual(want.ints, got.ints);
        try testing.expectEqual(want.floats, got.floats);
        for (want.strings, got.strings) |w, g| try testing.expectEqualSlices(u8, w, g);
        try testing.expectEqual(want.flags, got.flags);
        try testing.expectEqual(want.stack, got.stack);
        try testing.expectEqual(want.trap_bit, got.trap_bit);
        try testing.expectEqual(want.error_last, got.error_last);
    }
};

test "plink, plinkv, ppush, ppushflt, ppushy and pjtsr change nothing" {
    // Ops:1880 to :1892, :1998 to :2010: each only logs. fix_host's HOST_PLUGIN runs them all.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("plink", str("FIXPLUGIN"), .none)
        .op("plinkv", str("FIXPLUGIN"), .{ .imm16 = 0x102 })
        .op("ppush", .{ .reg_l = reg.L4 }, .none)
        .op("ppushflt", .{ .reg_s = reg.F0 }, .none)
        .op("ppushy", .{ .reg_s = reg.S1 }, .none)
        .op("pjtsr", .{ .imm32 = 0 }, .none)
        .op("ppush", str("x"), .none) // nothing is read: no failure
        .op("pjtsr", .none, .none);
    const r = try Rig.create(&a);
    defer r.destroy();
    const m = &r.t.m;
    try r.t.setReg(reg.L4, 0x12345678);
    m.floats[0] = 1.5;
    try r.t.s(reg.S1, "ABC\x00");
    m.flags = .{ .carry = true, .sign = true };
    const before: Snapshot = try .of(arena.allocator(), m);
    for (0..8) |_| try r.step();
    try before.expectEqual(try .of(arena.allocator(), m));
    try testing.expect(m.job_end == false);
    try testing.expectEqual(0, r.fixed.slept.items.len);
}

test "quirk: plink and plinkv read their operands for the log line, so a bad operand fails the job" {
    // Ops:1888, :1894: LogFormat's arguments are evaluated whether the line is logged or not:
    // arg 0's GetStringData, and plinkv's arg 1 GetValueData.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("plink", .{ .reg_l = reg.L0 }, .none)
        .op("plinkv", .{ .reg_l = reg.L0 }, .{ .imm8 = 1 })
        .op("plinkv", str("P"), str("1"));
    const r = try Rig.create(&a);
    defer r.destroy();
    const m = &r.t.m;
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings("Operand.GetArrayData: Invalid data type", m.failure);
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings("Operand.GetArrayData: Invalid data type", m.failure);
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings("Operand.GetValueData: Invalid data length", m.failure);
}

test "ppop stores 0, clears overflow and updates the flags; ppopflt stores 0.0 and clears overflow; ppopy stores an empty array" {
    // Ops:1969, :1980, :1990, as fix_host's HOST_PLUGIN: after `adds B0 $7F, 1` (sign and
    // overflow set) ppop leaves the flags $2 (zero) and ppopflt $4 (sign kept). ppop's flags are
    // by its operand's length; a carry is kept. None checks that arg 0 is a register: the
    // operand's own SetRawData and SetArrayData fail.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("ppop", .{ .reg_l = reg.L4 }, .none)
        .op("ppopflt", .{ .reg_s = reg.F1 }, .none)
        .op("ppopy", .{ .reg_s = reg.S1 }, .none)
        .op("ppop", .{ .reg_ab = reg.B0 }, .none)
        .op("ppop", .{ .imm8 = 1 }, .none)
        .op("ppopflt", .{ .reg_l = reg.L0 }, .none)
        .op("ppopy", .{ .reg_l = reg.L0 }, .none);
    const r = try Rig.create(&a);
    defer r.destroy();
    const m = &r.t.m;
    try r.t.setReg(reg.L4, 0x12345678);
    m.floats[1] = 1.5;
    try r.t.s(reg.S1, "ABC\x00");
    m.flags.fromValue(0xC);
    try r.step();
    try testing.expectEqual(0, r.t.long(4));
    try testing.expectEqual(0x2, m.flags.toValue());
    m.flags.fromValue(0xC);
    try r.step();
    try testing.expectEqual(0, m.floats[1]);
    try testing.expectEqual(0x4, m.flags.toValue());
    m.flags.fromValue(0xF);
    try r.step();
    try testing.expectEqualSlices(u8, "", r.t.content(reg.S1));
    try testing.expectEqual(0xF, m.flags.toValue());
    try r.t.setReg(reg.L0, 0x1FF);
    m.flags.fromValue(0xD);
    try r.step(); // B0: one byte written, the flags by one byte
    try testing.expectEqual(0x100, r.t.long(0));
    try testing.expectEqual(0x3, m.flags.toValue());
    m.flags.fromValue(0xC);
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings("Operand.SetRawData: Invalid address mode", m.failure);
    try testing.expectEqual(0xC, m.flags.toValue());
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings("Register.SetRawData: Invalid type", m.failure);
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings("Operand.SetArrayData: Invalid address mode", m.failure);
}
