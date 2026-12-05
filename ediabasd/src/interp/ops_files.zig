//! The file opcodes (fopen fclose fread freadln fseek fseekln ftell ftellln), each a 1:1 port of
//! its EdOperations.cs function, quirks included, named in its doc comment. They read files.zig's
//! Files, the job's user files, which the JobHost owns and hands in. Under decision C (README
//! D22) fopen opens only a plain file name in the Ecu folder, read-only; every refusal is the
//! BIP-0006 upstream gives for a file it cannot open.
//!
//! A handle is read as upstream reads it: `(int)argN.GetValueData(1)`, the operand's value
//! masked to its own length (GetValueData's `len` is not used for a value) and cast to int, so
//! $FFFFFFFF is -1. Anything outside 0 to 4, or a free handle, is "no such file".

const std = @import("std");
const machine = @import("machine.zig");
const operand = @import("operand.zig");
const errors = @import("errors.zig");
const files = @import("files.zig");
const ops_core = @import("ops_core.zig");
const run = @import("run.zig");
const Machine = machine.Machine;
const OpError = machine.OpError;
const Instruction = operand.Instruction;
const Operand = operand.Operand;

/// The engine's part these opcodes use: the job's user files.
pub const Ctx = struct { files: *files.Files };

pub const mnemonics = [_][]const u8{ "fopen", "fclose", "fread", "freadln", "fseek", "fseekln", "ftell", "ftellln" };

const Fn = *const fn (ctx: Ctx, m: *Machine, ins: *const Instruction) run.HostError!void;
/// The handler of each of `mnemonics`, in its order.
const handlers = [mnemonics.len]Fn{ fopen, fclose, fread, freadln, fseek, fseekln, ftell, ftellln };

/// Runs `op` if it is one of `mnemonics`; any other opcode is NotPorted. Canceled comes only from
/// fopen (a cancel inside the open, handed on: the run loop ends the job as cancelled).
pub fn exec(ctx: Ctx, m: *Machine, op: *const run.Opcode, ins: *const Instruction) run.HostError!void {
    inline for (mnemonics, handlers) |name, h| {
        if (std.mem.eql(u8, op.mnemonic, name)) return h(ctx, m, ins);
    }
    return error.NotPorted;
}

/// `(int)arg.GetValueData(1)`.
fn handle(m: *Machine, a: *const Operand) OpError!i64 {
    const v = try a.valueLen(m, 1);
    return @as(i32, @bitCast(v));
}

/// OpFopen (EdOperations.cs:1016): arg 0 must be a register. Arg 1's string is the path; a file
/// opened gets the first free handle (0 to 4). A path decision C refuses, a missing file, an
/// empty one (upstream's memory map throws on it), a sixth file or one above the size cap is
/// SetError(BIP-0006), which ends the job unless its trap is masked; when it does not, the
/// handle is -1. Then SetRawData(handle) into arg 0 and UpdateFlags(handle, 1): Z and S of its
/// low byte (C and V kept). A cancel delivered inside the open is no failure of it: Canceled is
/// handed on before SetError and before arg 0 is written (ruling R-fopencancel).
pub fn fopen(ctx: Ctx, m: *Machine, ins: *const Instruction) run.HostError!void {
    _ = try ops_core.register(m, &ins.a0, "OpFopen: Invalid type");
    const path = try ins.a1.string(m);
    var h: i32 = -1;
    if (ctx.files.open(path)) |opened| {
        h = opened;
    } else |e| switch (e) {
        error.OutOfMemory => return error.OutOfMemory,
        error.Canceled => return error.Canceled,
        error.NotFound, error.Outside, error.Ambiguous, error.Unreadable, error.Empty, error.NoHandle, error.TooLarge => try m.setError(errors.bip_0006),
    }
    const v: u32 = @bitCast(h);
    try ins.a0.setValue(m, v);
    return ops_core.updateFlags(m, v, 1);
}

/// OpFclose (EdOperations.cs:1006): CloseUserFile of arg 0's handle; a handle outside 0 to 4
/// is BIP-0006. A free handle in that range, one never opened or closed already, is no error.
pub fn fclose(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    if (!ctx.files.close(try handle(m, &ins.a0))) return m.setError(errors.bip_0006);
}

/// OpFread (EdOperations.cs:1051): arg 0 must be a register. ReadByte of arg 1's file: no such
/// file is BIP-0006 (then, its trap masked, as the end of the file). At the end of the file the
/// value is 0 and Carry set, else the byte and Carry cleared; then SetRawData(value) into arg 0.
/// No other flag.
pub fn fread(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    _ = try ops_core.register(m, &ins.a0, "OpFread: Invalid type");
    const h = try handle(m, &ins.a1);
    var value: ?u8 = null;
    if (ctx.files.readByte(h)) |b| value = b else try m.setError(errors.bip_0006);
    m.flags.carry = value == null;
    return ins.a0.setValue(m, value orelse 0);
}

/// OpFreadln (EdOperations.cs:1091): arg 0 must be a register. ReadFileLine of arg 1's file: no
/// such file is BIP-0006 (then, its trap masked, as the end of the file). At the end of the file
/// (a last line without CR or LF included) the line is empty and Carry set, else Carry cleared;
/// then SetArrayData(Encoding.GetBytes(line)) into arg 0 (a string register in mode reg_s only;
/// a line longer than the register is BIP-0001, after the line was read). Quirk: ReadFileLine
/// makes each byte a char of the same value, so the 27 bytes in 0x80 to 0x9F that Windows-1252
/// maps elsewhere come back as `?` (see lineByte).
pub fn freadln(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    _ = try ops_core.register(m, &ins.a0, "OpFreadln: Invalid type");
    const h = try handle(m, &ins.a1);
    var line: ?[]const u8 = null;
    if (ctx.files.readLine(h)) |l| line = l else try m.setError(errors.bip_0006);
    m.flags.carry = line == null;
    const bytes = line orelse "";
    // A line longer than any string register can be fails SetArrayData whatever its bytes are:
    // it is handed on as it is, so a long line is never copied.
    if (bytes.len > Machine.string_size_cap) return ins.a0.setArray(m, bytes);
    m.scratch.clearRetainingCapacity();
    try m.scratch.ensureTotalCapacity(m.arena, bytes.len);
    for (bytes) |b| m.scratch.appendAssumeCapacity(lineByte(b));
    return ins.a0.setArray(m, m.scratch.items);
}

/// Encoding.GetBytes (Windows-1252, .NET's) of the char `(Char)b`: the byte itself, except the
/// 27 bytes in 0x80 to 0x9F whose char Windows-1252 has at another code point (0x80 is €,
/// U+20AC, not U+0080): those have no byte and become `?`. 0x81, 0x8D, 0x8F, 0x90 and 0x9D,
/// which Windows-1252 leaves undefined, map to themselves. Measured on dotnet 10.
pub fn lineByte(b: u8) u8 {
    return switch (b) {
        0x81, 0x8D, 0x8F, 0x90, 0x9D => b,
        0x80, 0x82...0x8C, 0x8E, 0x91...0x9C, 0x9E, 0x9F => '?',
        else => b,
    };
}

/// OpFseek (EdOperations.cs:1131): Position of arg 0's file becomes arg 1's value, past the end
/// too; no such file is BIP-0006. No flag.
pub fn fseek(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    const h = try handle(m, &ins.a0);
    const position = try ins.a1.value(m);
    if (!ctx.files.seek(h, position)) return m.setError(errors.bip_0006);
}

/// OpFseekln (EdOperations.cs:1154): Position 0, then arg 1's value of lines read past (fewer
/// at the end of the file); no such file is BIP-0006. No flag.
pub fn fseekln(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    const h = try handle(m, &ins.a0);
    const line = try ins.a1.value(m);
    if (!ctx.files.seekLine(h, line)) return m.setError(errors.bip_0006);
}

/// OpFtell (EdOperations.cs:1184): arg 0 must be a register. `(Int32)fs.Position` of arg 1's
/// file, 0 when there is no such file (BIP-0006, its trap masked); SetRawData(position) into
/// arg 0 and UpdateFlags(position, 4).
pub fn ftell(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    _ = try ops_core.register(m, &ins.a0, "OpFtell: Invalid type");
    const h = try handle(m, &ins.a1);
    const position = ctx.files.tell(h) orelse p: {
        try m.setError(errors.bip_0006);
        break :p 0;
    };
    try ins.a0.setValue(m, position);
    return ops_core.updateFlags(m, position, 4);
}

/// OpFtellln (EdOperations.cs:1215): arg 0 must be a register. The number of the line Position
/// is at (files.Files.tellLine), 0 when there is no such file (BIP-0006, its trap masked);
/// SetRawData(line) into arg 0 and UpdateFlags(line, 4).
pub fn ftellln(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    _ = try ops_core.register(m, &ins.a0, "OpFtellln: Invalid type");
    const h = try handle(m, &ins.a1);
    const line = ctx.files.tellLine(h) orelse l: {
        try m.setError(errors.bip_0006);
        break :l 0;
    };
    try ins.a0.setValue(m, line);
    return ops_core.updateFlags(m, line, 4);
}

// ---- tests ---------------------------------------------------------------------------------

const testing = std.testing;
const best_asm = @import("../testing/best_asm.zig");
const coverage_model = @import("../testing/coverage_model.zig");
const sgbd = @import("../sgbd.zig");
const reg = best_asm.reg;
const TestRig = operand.TestRig;

/// BIP-0006's trap bit, for settmr: a mask that keeps fopen's failure from ending the job.
const bip_0006_mask: u32 = @as(u32, 1) << errors.trapBit(errors.bip_0006);

/// A rig on a temp folder: `ecu` (the Ecu folder) inside a temp folder (beside it).
const Rig = struct {
    t: *TestRig,
    tmp: testing.TmpDir,
    ecu: std.Io.Dir,
    ecu_path: [:0]u8,
    files: files.Files,

    fn create(a: *best_asm.Asm, string_size: u32) !*Rig {
        const io = testing.io;
        const r = try testing.allocator.create(Rig);
        errdefer testing.allocator.destroy(r);
        r.t = try TestRig.create(a.bytes(), string_size);
        errdefer r.t.destroy();
        r.tmp = testing.tmpDir(.{ .iterate = true });
        errdefer r.tmp.cleanup();
        try r.tmp.dir.createDir(io, "ecu", .default_dir);
        r.ecu = try r.tmp.dir.openDir(io, "ecu", .{ .iterate = true });
        errdefer r.ecu.close(io);
        r.ecu_path = try r.tmp.dir.realPathFileAlloc(io, "ecu", testing.allocator);
        r.files = .init(testing.allocator, io, r.ecu, r.ecu_path);
        return r;
    }

    fn destroy(r: *Rig) void {
        r.files.deinit();
        testing.allocator.free(r.ecu_path);
        r.ecu.close(testing.io);
        r.tmp.cleanup();
        r.t.destroy();
        testing.allocator.destroy(r);
    }

    fn write(r: *Rig, name: []const u8, data: []const u8) !void {
        try r.ecu.writeFile(testing.io, .{ .sub_path = name, .data = data });
    }

    /// Sets string register `s` to the Ecu path followed by `suffix`, as cfgsg and scat build
    /// it.
    fn path(r: *Rig, s: u8, suffix: []const u8) !void {
        const p = try std.mem.concat(testing.allocator, u8, &.{ r.ecu_path, suffix, "\x00" });
        defer testing.allocator.free(p);
        try r.t.s(s, p);
    }

    /// Runs the instruction at m.pc as the run loop does.
    fn step(r: *Rig) !void {
        const m = &r.t.m;
        const i = try operand.decode(m, run.isNear);
        m.pc = i.next;
        const op = run.opcode(i.opcode).?;
        switch (op.kind) {
            .core => |h| try h(m, &i),
            .host => try exec(.{ .files = &r.files }, m, op, &i),
            .unimplemented => return error.TestUnexpectedResult,
        }
    }

    fn int(r: *Rig, i: usize) u16 {
        return std.mem.readInt(u16, r.t.m.ints[i * 2 ..][0..2], .little);
    }

    fn long(r: *Rig, l: usize) u32 {
        return std.mem.readInt(u32, r.t.m.ints[l * 4 ..][0..4], .little);
    }

    fn openCount(r: *Rig) usize {
        var n: usize = 0;
        for (r.files.slots) |s| n += @intFromBool(s != null);
        return n;
    }
};

fn str(comptime s: []const u8) best_asm.Arg {
    return .{ .imm_str = s ++ "\x00" };
}

test "exec: the 8 mnemonics are run.zig's host entries, each one ported" {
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
    try testing.expectEqual(8, found);
}

test "fopen: a file beside the SGBD opens; the register gets its handle and the flags are updated as for one byte" {
    // Ops:1016: SetRawData(handle) and UpdateFlags(handle, 1). Handle 0: Z set, S clear; C and
    // V as they were.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("fopen", .{ .reg_i = reg.I0 }, .{ .reg_s = reg.S1 }).op("fopen", .{ .reg_l = reg.L1 }, .{ .reg_s = reg.S1 })
        .op("fopen", .{ .imm8 = 0 }, .{ .reg_s = reg.S1 });
    const r = try Rig.create(&a, 1024);
    defer r.destroy();
    try r.write("fixture.txt", "line one\nline two\n");
    try r.path(reg.S1, "/fixture.txt");
    const m = &r.t.m;
    try r.t.setReg(reg.I0, 0x1234);
    m.flags = .{ .carry = true, .overflow = true, .sign = true };
    try r.step();
    try testing.expectEqual(0, r.int(0));
    try testing.expectEqual(machine.Flags{ .carry = true, .overflow = true, .zero = true }, m.flags);
    try r.step();
    try testing.expectEqual(1, r.long(1));
    try testing.expectEqual(machine.Flags{ .carry = true, .overflow = true }, m.flags);
    try testing.expectEqual(2, r.openCount());
    // Arg 0 not a register: upstream's ArgumentOutOfRangeException, nothing opened.
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings("OpFopen: Invalid type", m.failure);
    try testing.expectEqual(2, r.openCount());
}

test "fopen: a missing file is BIP-0006 and the handle register is left as upstream leaves it" {
    // Ops:1027: SetError raises before arg 0 is written, so the register keeps its value. With
    // the trap masked the job goes on: the handle is -1 ($FFFF in I0), Z clear and S set for
    // its low byte, and the trap bit says BIP-0006, as FILE_MISSING's golden record has it
    // (HANDLE -1, TRAPPED 1).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("fopen", .{ .reg_i = reg.I0 }, .{ .reg_s = reg.S1 }).op("settmr", .{ .imm32 = bip_0006_mask }, .none)
        .op("fopen", .{ .reg_i = reg.I0 }, .{ .reg_s = reg.S1 });
    const r = try Rig.create(&a, 1024);
    defer r.destroy();
    try r.path(reg.S1, "/no-such-file.txt");
    const m = &r.t.m;
    try r.t.setReg(reg.I0, 0x1234);
    try testing.expectError(error.Raised, r.step());
    try testing.expectEqual(errors.bip_0006, m.raised);
    try testing.expectEqual(0x1234, r.int(0));
    m.raised = errors.err_none;
    try r.step();
    try r.step();
    try testing.expectEqual(errors.err_none, m.raised);
    try testing.expectEqual(0xFFFF, r.int(0));
    try testing.expect(!m.flags.zero and m.flags.sign);
    try testing.expectEqual(errors.trapBit(errors.bip_0006), m.trap_bit);
    try testing.expectEqual(0, r.openCount());
}

test "fopen: a cancel inside the open is handed on as Canceled: no SetError, the register untouched, trapped or not" {
    // Ruling R-fopencancel: a cancel is never an EDIABAS error. The open's error.Canceled leaves
    // fopen as it is, before SetError and before arg 0 is written, so the run loop ends the job
    // as cancelled; BIP-0006 masked would have let the job go on with the cancel lost.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("fopen", .{ .reg_i = reg.I0 }, .{ .reg_s = reg.S1 });
    const r = try Rig.create(&a, 1024);
    defer r.destroy();
    try r.write("fixture.txt", "line one\n");
    try r.path(reg.S1, "/fixture.txt");
    const m = &r.t.m;
    try r.t.setReg(reg.I0, 0x1234);
    m.trap_mask = bip_0006_mask;
    var vtable: std.Io.VTable = undefined;
    r.files.io = @import("../testing/ecu.zig").cancelingIo(&vtable, .dir_open_file);
    try testing.expectError(error.Canceled, r.step());
    try testing.expectEqual(0x1234, r.int(0));
    try testing.expectEqual(-1, m.trap_bit);
    try testing.expectEqual(errors.err_none, m.error_last);
    try testing.expectEqual(0, r.openCount());
}

test "fopen: every path that resolves outside the Ecu folder is BIP-0006, and nothing is opened" {
    // Decision C (README D22), where EdiabasLib opens any path that exists (FILE_OUTSIDE's
    // golden record: /etc/hosts opened, HANDLE 0). Each refusal named: `..` with either
    // separator, a backslash where the trace of corpus a's TEST_FILES has one
    // (`<ECU>\test_file1.txt`; the file exists, and upstream on the Mac fails it too), a
    // subfolder, absolute paths, a path beside the folder that starts like it, the folder
    // itself with and without a slash, `.` and `..`, a drive letter, a link inside the folder to
    // the file beside it (absolute and relative), and a link to the folder above.
    const io = testing.io;
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    const refused = [_][]const u8{ "/../out.txt", "/..\\out.txt", "\\test_file1.txt", "/sub/in.txt", "2/in.txt", "", "/", "/.", "/..", "/C:in.txt", "/abs.txt", "/rel.txt", "/up.txt", "/up.txt/out.txt" };
    for (0..refused.len + 3) |_| _ = a.op("fopen", .{ .reg_i = reg.I0 }, .{ .reg_s = reg.S1 });
    const r = try Rig.create(&a, 1024);
    defer r.destroy();
    try r.write("in.txt", "in\n");
    try r.write("test_file1.txt", "t\n");
    try r.ecu.createDir(io, "sub", .default_dir);
    try r.ecu.writeFile(io, .{ .sub_path = "sub/in.txt", .data = "sub\n" });
    try r.tmp.dir.writeFile(io, .{ .sub_path = "out.txt", .data = "out\n" });
    try r.tmp.dir.createDir(io, "ecu2", .default_dir);
    try r.tmp.dir.writeFile(io, .{ .sub_path = "ecu2/in.txt", .data = "in2\n" });
    const outside = try r.tmp.dir.realPathFileAlloc(io, "out.txt", arena.allocator());
    try r.ecu.symLink(io, outside, "abs.txt", .{});
    try r.ecu.symLink(io, "../out.txt", "rel.txt", .{});
    try r.ecu.symLink(io, "..", "up.txt", .{});
    const m = &r.t.m;
    for (refused) |suffix| {
        errdefer std.debug.print("fopen \"<ECU>{s}\" was not refused\n", .{suffix});
        try r.path(reg.S1, suffix);
        try r.t.setReg(reg.I0, 0x1234);
        try testing.expectError(error.Raised, r.step());
        try testing.expectEqual(errors.bip_0006, m.raised);
        try testing.expectEqual(0x1234, r.int(0));
        m.raised = errors.err_none;
    }
    for ([_][]const u8{ outside, "/etc/hosts", "in.txt" }) |p| {
        errdefer std.debug.print("fopen \"{s}\" was not refused\n", .{p});
        try r.t.s(reg.S1, try std.mem.concat(arena.allocator(), u8, &.{ p, "\x00" }));
        try testing.expectError(error.Raised, r.step());
        try testing.expectEqual(errors.bip_0006, m.raised);
        m.raised = errors.err_none;
    }
    try testing.expectEqual(0, r.openCount());
}

test "fopen: a NUL ends the path, as GetStringData reads it" {
    // "<ECU>/in.txt\0/../out.txt" is "<ECU>/in.txt": the NUL cannot carry a path past the check.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("fopen", .{ .reg_i = reg.I0 }, .{ .reg_s = reg.S1 });
    const r = try Rig.create(&a, 1024);
    defer r.destroy();
    try r.write("in.txt", "in\n");
    try r.path(reg.S1, "/in.txt\x00/../out.txt");
    try r.step();
    try testing.expectEqual(0, r.int(0));
    try testing.expectEqualStrings("in", r.files.readLine(0).?.?);
}

test "fopen: the name is found without case" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("fopen", .{ .reg_i = reg.I0 }, .{ .reg_s = reg.S1 });
    const r = try Rig.create(&a, 1024);
    defer r.destroy();
    try r.write("Fixture.Txt", "x\n");
    try r.path(reg.S1, "/FIXTURE.TXT");
    try r.step();
    try testing.expectEqual(0, r.int(0));
    try testing.expectEqual(1, r.openCount());
}

test "fopen: two names that differ only by case are BIP-0006 (D16)" {
    // The SGBD loader's rule (ecu_folder.findFile), through the same lookup. A Mac's default
    // volume cannot hold both names: this skips there; Linux runs it (dev/linux-suite.sh fails
    // on a skip).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("fopen", .{ .reg_i = reg.I0 }, .{ .reg_s = reg.S1 });
    const r = try Rig.create(&a, 1024);
    defer r.destroy();
    if (!try @import("../testing/ecu.zig").caseSensitive(testing.io, r.ecu)) return error.SkipZigTest;
    try r.write("twin.txt", "a\n");
    try r.write("TWIN.TXT", "b\n");
    try r.path(reg.S1, "/twin.txt");
    try testing.expectError(error.Raised, r.step());
    try testing.expectEqual(errors.bip_0006, r.t.m.raised);
    try testing.expectEqual(0, r.openCount());
}

test "fopen: an empty file is BIP-0006, as upstream's memory map refuses it" {
    // Quirk: MemoryStreamReader maps the file, and MemoryMappedFile.CreateFromFile throws
    // ArgumentException on a file of no bytes ("A positive capacity must be specified for a
    // Memory Mapped File backed by an empty file.", dotnet 10); OpFopen catches it as BIP-0006.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("fopen", .{ .reg_i = reg.I0 }, .{ .reg_s = reg.S1 });
    const r = try Rig.create(&a, 1024);
    defer r.destroy();
    try r.write("empty.txt", "");
    try r.path(reg.S1, "/empty.txt");
    try testing.expectError(error.Raised, r.step());
    try testing.expectEqual(errors.bip_0006, r.t.m.raised);
    try testing.expectEqual(0, r.openCount());
}

test "fopen: the sixth open file fails as upstream's full handle table does" {
    // Net:4027: StoreUserFile's -1, then BIP-0006. Masked, the handle is -1; a closed handle is
    // the next one given.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("settmr", .{ .imm32 = bip_0006_mask }, .none);
    for (0..files.max_files + 1) |_| _ = a.op("fopen", .{ .reg_l = reg.L1 }, .{ .reg_s = reg.S1 });
    _ = a.op("fclose", .{ .imm8 = 3 }, .none).op("fopen", .{ .reg_l = reg.L1 }, .{ .reg_s = reg.S1 });
    const r = try Rig.create(&a, 1024);
    defer r.destroy();
    try r.write("a.txt", "a\n");
    try r.path(reg.S1, "/a.txt");
    const m = &r.t.m;
    try r.step();
    for (0..files.max_files) |i| {
        try r.step();
        try testing.expectEqual(i, r.long(1));
    }
    try testing.expectEqual(-1, m.trap_bit);
    try r.step();
    try testing.expectEqual(0xFFFF_FFFF, r.long(1));
    try testing.expectEqual(errors.trapBit(errors.bip_0006), m.trap_bit);
    try r.step();
    try r.step();
    try testing.expectEqual(3, r.long(1));
}

test "fopen: a file larger than 32 MiB is refused" {
    // A bound upstream lacks (README D22): a file is read whole into memory, so at most
    // sgbd.max_file_bytes. The file here is sparse; nothing of it is read.
    const io = testing.io;
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("fopen", .{ .reg_i = reg.I0 }, .{ .reg_s = reg.S1 }).op("fopen", .{ .reg_i = reg.I0 }, .{ .reg_s = reg.S1 });
    const r = try Rig.create(&a, 1024);
    defer r.destroy();
    var big = try r.ecu.createFile(io, "big.txt", .{});
    try big.setLength(io, sgbd.max_file_bytes + 1);
    big.close(io);
    try r.path(reg.S1, "/big.txt");
    try testing.expectError(error.Raised, r.step());
    try testing.expectEqual(errors.bip_0006, r.t.m.raised);
    try testing.expectEqual(0, r.openCount());
    // At the cap itself, it opens.
    var cap = try r.ecu.openFile(io, "big.txt", .{ .mode = .read_write });
    try cap.setLength(io, sgbd.max_file_bytes);
    cap.close(io);
    try r.step();
    try testing.expectEqual(0, r.int(0));
}

test "fclose: an unknown handle, and a handle closed twice, answer as upstream" {
    // Ops:1006 and CloseUserFile (Net:4113): outside 0 to 4 is BIP-0006 (FILE_MISSING's $FFFF,
    // and $FFFFFFFF, which (int) makes -1); a handle in range that is free, never opened or
    // closed already, closes without an error. fclose sets no flag.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("fopen", .{ .reg_i = reg.I0 }, .{ .reg_s = reg.S1 }).op("fclose", .{ .reg_i = reg.I0 }, .none)
        .op("fclose", .{ .reg_i = reg.I0 }, .none).op("fclose", .{ .imm8 = 4 }, .none)
        .op("fclose", .{ .reg_i = reg.I1 }, .none).op("fclose", .{ .reg_l = reg.L2 }, .none).op("fclose", .{ .imm8 = 5 }, .none);
    const r = try Rig.create(&a, 1024);
    defer r.destroy();
    try r.write("a.txt", "a\n");
    try r.path(reg.S1, "/a.txt");
    const m = &r.t.m;
    try r.step();
    try testing.expectEqual(1, r.openCount());
    m.flags = .{ .carry = true, .sign = true };
    try r.step();
    try testing.expectEqual(0, r.openCount());
    try r.step(); // closed twice
    try r.step(); // never opened
    try testing.expectEqual(machine.Flags{ .carry = true, .sign = true }, m.flags);
    try r.t.setReg(reg.I1, 0xFFFF);
    try r.t.setReg(reg.L2, 0xFFFF_FFFF);
    for (0..3) |_| {
        try testing.expectError(error.Raised, r.step());
        try testing.expectEqual(errors.bip_0006, m.raised);
        m.raised = errors.err_none;
    }
}

test "freadln, fread: the end of the file; a line longer than the string register" {
    // Ops:1051 and :1091: at the end, fread gives 0 and freadln an empty line, each with Carry
    // set; a read gives Carry clear. A last line without CR or LF is the end (ReadFileLine,
    // Net:4066). A line longer than the register is read (Position past it) and then
    // SetArrayData's BIP-0001, the register unchanged. An unknown handle is BIP-0006; masked,
    // it reads as the end.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("fopen", .{ .reg_i = reg.I0 }, .{ .reg_s = reg.S1 }) // 1
        .op("freadln", .{ .reg_s = reg.S2 }, .{ .reg_i = reg.I0 }) // 2: 1,025 bytes, too long
        .op("freadln", .{ .reg_s = reg.S2 }, .{ .reg_i = reg.I0 }) // 3: "ab"
        .op("fread", .{ .reg_ab = reg.B4 }, .{ .reg_i = reg.I0 }) // 4: 'x'
        .op("freadln", .{ .reg_s = reg.S2 }, .{ .reg_i = reg.I0 }) // 5: "yz", no line end
        .op("fread", .{ .reg_ab = reg.B4 }, .{ .reg_i = reg.I0 }) // 6: the end
        .op("fread", .{ .reg_ab = reg.B4 }, .{ .imm8 = 7 }) // 7: no such file
        .op("settmr", .{ .imm32 = bip_0006_mask }, .none) // 8
        .op("fread", .{ .reg_ab = reg.B4 }, .{ .imm8 = 7 }) // 9
        .op("freadln", .{ .reg_s = reg.S2 }, .{ .imm8 = 7 }); // 10
    const r = try Rig.create(&a, 1024);
    defer r.destroy();
    const long_line: [1025]u8 = @splat('1');
    try r.write("l.txt", &long_line ++ "\nab\nxyz");
    try r.path(reg.S1, "/l.txt");
    const m = &r.t.m;
    try r.step();
    try r.t.s(reg.S2, "old");
    try testing.expectError(error.Raised, r.step());
    try testing.expectEqual(errors.bip_0001, m.raised);
    try testing.expectEqualStrings("old", r.t.content(reg.S2));
    try testing.expectEqual(1026, r.files.tell(0).?);
    m.raised = errors.err_none;
    m.flags.carry = true;
    try r.step();
    try testing.expectEqualStrings("ab", r.t.content(reg.S2));
    try testing.expect(!m.flags.carry);
    try r.step();
    try testing.expectEqual('x', m.ints[4]);
    try testing.expect(!m.flags.carry);
    try r.step();
    try testing.expectEqualStrings("", r.t.content(reg.S2));
    try testing.expect(m.flags.carry);
    try testing.expectEqual(1032, r.files.tell(0).?);
    m.flags.carry = false;
    try r.step();
    try testing.expectEqual(0, m.ints[4]);
    try testing.expect(m.flags.carry);
    try testing.expectError(error.Raised, r.step());
    try testing.expectEqual(errors.bip_0006, m.raised);
    m.raised = errors.err_none;
    try r.step();
    m.ints[4] = 9;
    m.flags.carry = false;
    try r.step();
    try testing.expectEqual(0, m.ints[4]);
    try testing.expect(m.flags.carry);
    try r.t.s(reg.S2, "old");
    m.flags.carry = false;
    try r.step();
    try testing.expectEqualStrings("", r.t.content(reg.S2));
    try testing.expect(m.flags.carry);
}

test "freadln: bytes 0x80 to 0x9F that Windows-1252 has elsewhere come back as '?'; fread gives them as they are" {
    // Quirk: ReadFileLine appends (Char)byte, and Encoding.GetBytes (Windows-1252) has no byte
    // for U+0080 to U+009F but the five 1252 leaves undefined. Measured on dotnet 10: 27 bytes
    // become 0x3F.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("fopen", .{ .reg_i = reg.I0 }, .{ .reg_s = reg.S1 }).op("freadln", .{ .reg_s = reg.S2 }, .{ .reg_i = reg.I0 })
        .op("fseek", .{ .reg_i = reg.I0 }, .{ .imm32 = 0 }).op("fread", .{ .reg_ab = reg.B4 }, .{ .reg_i = reg.I0 });
    const r = try Rig.create(&a, 1024);
    defer r.destroy();
    var line: [256 - 14]u8 = undefined; // every byte but CR and LF and 0x00 to 0x0B
    var n: usize = 0;
    for (0..256) |b| {
        if (b < 0x0E) continue;
        line[n] = @intCast(b);
        n += 1;
    }
    try r.write("w.txt", try std.mem.concat(arena.allocator(), u8, &.{ "\x80", line[0..n], "\n" }));
    try r.path(reg.S1, "/w.txt");
    try r.step();
    try r.step();
    const got = r.t.content(reg.S2);
    try testing.expectEqual(n + 1, got.len);
    var changed: usize = 0;
    for (got[1..], line[0..n]) |g, b| {
        if (g != b) {
            try testing.expectEqual('?', g);
            changed += 1;
        }
    }
    try testing.expectEqual(27, changed);
    try testing.expectEqual('?', got[0]);
    try testing.expectEqual(0x81, lineByte(0x81));
    try testing.expectEqual(0xA0, lineByte(0xA0));
    try r.step();
    try r.step();
    try testing.expectEqual(0x80, r.t.m.ints[4]);
}

test "fseek, fseekln, ftell, ftellln on fixture.txt give FILE_READ's golden results" {
    // fix_files' FILE_READ (src/testing/fixtures.zig), its ergs read from registers here; the
    // values are the ones fixtures-offline.jsonl's FILE_READ record holds.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const al = arena.allocator();
    var a: best_asm.Asm = .init(al);
    _ = a.op("fopen", .{ .reg_i = reg.I0 }, .{ .reg_s = reg.S1 })
        .op("freadln", .{ .reg_s = reg.S2 }, .{ .reg_i = reg.I0 })
        .op("freadln", .{ .reg_s = reg.S3 }, .{ .reg_i = reg.I0 })
        .op("ftell", .{ .reg_l = reg.L1 }, .{ .reg_i = reg.I0 })
        .op("ftellln", .{ .reg_l = reg.L2 }, .{ .reg_i = reg.I0 })
        .op("fseek", .{ .reg_i = reg.I0 }, .{ .imm32 = 0 })
        .op("fread", .{ .reg_ab = reg.BC }, .{ .reg_i = reg.I0 })
        .op("fseekln", .{ .reg_i = reg.I0 }, .{ .imm32 = 1 })
        .op("freadln", .{ .reg_s = reg.S4 }, .{ .reg_i = reg.I0 })
        .op("fclose", .{ .reg_i = reg.I0 }, .none);
    const r = try Rig.create(&a, 1024);
    defer r.destroy();
    try r.write("fixture.txt", "line one\nline two\n"); // fixtures.zig's fixture_txt
    try r.path(reg.S1, "/fixture.txt");
    for (0..10) |_| try r.step();

    var record: ?coverage_model.JobRecord = null;
    var lines = std.mem.splitScalar(u8, @embedFile("fixtures_offline"), '\n');
    while (lines.next()) |l| {
        if (l.len == 0) continue;
        const rec = try coverage_model.readRecord(al, l);
        if (std.mem.eql(u8, rec.job, "FILE_READ")) record = rec;
    }
    const set = record.?.sets[1];
    const Want = union(enum) { text: []const u8, int: i64 };
    const got = [_]struct { []const u8, Want }{
        .{ "LINE1", .{ .text = r.t.content(reg.S2) } },
        .{ "LINE2", .{ .text = r.t.content(reg.S3) } },
        .{ "POS", .{ .int = r.long(1) } },
        .{ "LINEPOS", .{ .int = r.long(2) } },
        .{ "BYTE0", .{ .int = r.t.m.ints[0xC] } },
        .{ "LINE2_AGAIN", .{ .text = r.t.content(reg.S4) } },
        .{ "HANDLE", .{ .int = r.int(0) } },
    };
    try testing.expectEqual(got.len, set.len);
    for (got, set) |g, s| {
        try testing.expectEqualStrings(g[0], s.name);
        switch (g[1]) {
            .text => |t| try testing.expectEqualStrings(s.value.text, t),
            .int => |i| try testing.expectEqual(s.value.integer, i),
        }
    }
    try testing.expectEqual(0, r.openCount());
}

test "ftell, ftellln: the flags by four bytes; an unknown handle is BIP-0006, then 0" {
    // Ops:1184 and :1215: UpdateFlags(value, 4). Past the end, ftell is the position as given
    // ((Int32)$FFFFFFFF, as a uint again).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a: best_asm.Asm = .init(arena.allocator());
    _ = a.op("fopen", .{ .reg_i = reg.I0 }, .{ .reg_s = reg.S1 })
        .op("fseek", .{ .reg_i = reg.I0 }, .{ .imm32 = 0xFFFF_FFFF })
        .op("ftell", .{ .reg_l = reg.L1 }, .{ .reg_i = reg.I0 })
        .op("ftellln", .{ .reg_l = reg.L2 }, .{ .reg_i = reg.I0 })
        .op("fseek", .{ .imm8 = 1 }, .{ .imm32 = 0 })
        .op("fseekln", .{ .imm8 = 1 }, .{ .imm32 = 0 })
        .op("settmr", .{ .imm32 = bip_0006_mask }, .none)
        .op("ftell", .{ .reg_l = reg.L1 }, .{ .imm8 = 1 })
        .op("ftellln", .{ .reg_l = reg.L2 }, .{ .imm8 = 1 });
    const r = try Rig.create(&a, 1024);
    defer r.destroy();
    try r.write("t.txt", "a\nb\n");
    try r.path(reg.S1, "/t.txt");
    const m = &r.t.m;
    try r.step();
    try r.step();
    try r.step();
    try testing.expectEqual(0xFFFF_FFFF, r.long(1));
    try testing.expect(m.flags.sign and !m.flags.zero);
    try r.step();
    try testing.expectEqual(2, r.long(2));
    try testing.expect(!m.flags.sign and !m.flags.zero);
    for (0..2) |_| {
        try testing.expectError(error.Raised, r.step());
        try testing.expectEqual(errors.bip_0006, m.raised);
        m.raised = errors.err_none;
    }
    try r.step();
    try r.step();
    try testing.expectEqual(0, r.long(1));
    try testing.expect(m.flags.zero);
    try r.step();
    try testing.expectEqual(0, r.long(2));
    try testing.expect(m.flags.zero);
}
