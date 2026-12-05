//! The hand-assembled test SGBDs, for the ops upstream's own test SGBDs never run. The .NET
//! engine runs them as the reference (dev/coverage/fixture-jobs.json, golden file
//! dev/golden/fixtures-offline.jsonl); the Zig engine is judged against what it gives.
//!
//! `fixtures OUT_DIR` writes `fix_files.prg` and `fixture.txt` into OUT_DIR. `zig build fixtures`
//! runs it into zig-out/fixtures/Ecu. The files are never tracked.
//!
//! Each job is listed with its BEST/2 mnemonics beside it. String immediates carry their
//! terminating zero inside the length, as upstream's compiled SGBDs do; operand order is as
//! each op's handler in EdOperations.cs reads it.

const std = @import("std");
const ediabasd = @import("ediabasd");
const best_asm = ediabasd.testing.best_asm;
const Asm = best_asm.Asm;
const reg = best_asm.reg;
const SgbdBuilder = ediabasd.testing.sgbd_builder.SgbdBuilder;

/// The text file FILE_READ reads, beside the SGBD.
pub const fixture_txt = "line one\nline two\n";

/// BIP-0006 (a file op failed) is trap bit 6 (EdiabasNet's trap bit table).
const bip_0006_bit = 6;

// Registers. I0 is B0-B1 and L1 is B4-B7 (one byte file), so these do not overlap.
const handle = reg.I0; // B0-B1
const flag = reg.B2;
const pos = reg.L1; // B4-B7
const line_pos = reg.L2; // B8-BB
const byte0 = reg.BC;
const path = reg.S1;
const line1 = reg.S2;
const line2 = reg.S3;
const line2_again = reg.S4;

fn str(comptime s: []const u8) best_asm.Arg {
    return .{ .imm_str = s ++ "\x00" };
}

/// The end of a job: two eoj, as upstream's compiled jobs end.
fn end(a: *Asm) []const u8 {
    return a.op("eoj", .none, .none).op("eoj", .none, .none).bytes();
}

fn initialisierung(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("ergi", str("DONE"), .{ .imm16 = 1 }); // ergi "DONE", #1
    return end(&a);
}

fn fileRead(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("cfgsg", .{ .reg_s = path }, str("EcuPath")) // cfgsg   S1, "EcuPath"
        .op("scat", .{ .reg_s = path }, str("/fixture.txt")) // scat    S1, "/fixture.txt"
        .op("fopen", .{ .reg_i = handle }, .{ .reg_s = path }) // fopen   I0, S1
        .op("freadln", .{ .reg_s = line1 }, .{ .reg_i = handle }) // freadln S2, I0
        .op("ergs", str("LINE1"), .{ .reg_s = line1 }) // ergs    "LINE1", S2
        .op("freadln", .{ .reg_s = line2 }, .{ .reg_i = handle }) // freadln S3, I0
        .op("ergs", str("LINE2"), .{ .reg_s = line2 }) // ergs    "LINE2", S3
        .op("ftell", .{ .reg_l = pos }, .{ .reg_i = handle }) // ftell   L1, I0
        .op("ergl", str("POS"), .{ .reg_l = pos }) // ergl    "POS", L1
        .op("ftellln", .{ .reg_l = line_pos }, .{ .reg_i = handle }) // ftellln L2, I0
        .op("ergl", str("LINEPOS"), .{ .reg_l = line_pos }) // ergl    "LINEPOS", L2
        .op("fseek", .{ .reg_i = handle }, .{ .imm32 = 0 }) // fseek   I0, #0
        .op("fread", .{ .reg_ab = byte0 }, .{ .reg_i = handle }) // fread   BC, I0
        .op("ergb", str("BYTE0"), .{ .reg_ab = byte0 }) // ergb    "BYTE0", BC
        .op("fseekln", .{ .reg_i = handle }, .{ .imm32 = 1 }) // fseekln I0, #1
        .op("freadln", .{ .reg_s = line2_again }, .{ .reg_i = handle }) // freadln S4, I0
        .op("ergs", str("LINE2_AGAIN"), .{ .reg_s = line2_again }) // ergs    "LINE2_AGAIN", S4
        .op("ergi", str("HANDLE"), .{ .reg_i = handle }) // ergi    "HANDLE", I0
        .op("fclose", .{ .reg_i = handle }, .none); // fclose  I0
    return end(&a);
}

fn fileMissing(arena: std.mem.Allocator) []const u8 {
    // The instruction jt skips when the trap bit is set; a jump's imm32 is relative to the
    // next instruction.
    var skipped: Asm = .init(arena);
    const not_trapped = skipped.op("move", .{ .reg_ab = flag }, .{ .imm8 = 0 }).bytes(); // move B2, #0

    var a: Asm = .init(arena);
    _ = a.op("settmr", .{ .imm32 = 1 << bip_0006_bit }, .none) // settmr  #$40      ; BIP-0006 does not end the job
        .op("cfgsg", .{ .reg_s = path }, str("EcuPath")) // cfgsg   S1, "EcuPath"
        .op("scat", .{ .reg_s = path }, str("/no-such-file.txt")) // scat    S1, "/no-such-file.txt"
        .op("fopen", .{ .reg_i = handle }, .{ .reg_s = path }) // fopen   I0, S1
        .op("ergi", str("HANDLE"), .{ .reg_i = handle }) // ergi    "HANDLE", I0
        .op("move", .{ .reg_ab = flag }, .{ .imm8 = 1 }) // move    B2, #1
        .op("jt", .{ .imm32 = @intCast(not_trapped.len) }, .{ .imm8 = bip_0006_bit }) // jt      trapped, #6
        .op("move", .{ .reg_ab = flag }, .{ .imm8 = 0 }) // move    B2, #0
        .op("ergb", str("TRAPPED"), .{ .reg_ab = flag }); // trapped: ergb "TRAPPED", B2
    return end(&a);
}

/// The golden answer (`HANDLE` 0, ok, in dev/golden/fixtures-offline.jsonl) assumes
/// /etc/hosts exists on the machine that runs it, as it does on macOS and Linux.
fn fileOutside(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("fopen", .{ .reg_i = handle }, str("/etc/hosts")) // fopen   I0, "/etc/hosts"
        .op("ergi", str("HANDLE"), .{ .reg_i = handle }) // ergi    "HANDLE", I0
        .op("fclose", .{ .reg_i = handle }, .none); // fclose  I0
    return end(&a);
}

/// fix_files.prg: the file ops.
pub fn fixFiles(arena: std.mem.Allocator) []u8 {
    var b: SgbdBuilder = .init(arena);
    return b.info("ECU:FIX_FILES\nORIGIN:bimmer-bridge ediabasd/src/testing/fixtures.zig\n")
        .job("INITIALISIERUNG", "JOBCOMMENT:Sets DONE\n", initialisierung(arena))
        .job("FILE_READ", "JOBCOMMENT:Reads fixture.txt beside the SGBD with fopen, freadln, ftell, ftellln, fseek, fread, fseekln, fclose\n", fileRead(arena))
        .job("FILE_MISSING", "JOBCOMMENT:fopen of a missing file, its error masked; TRAPPED is the trap bit\n", fileMissing(arena))
        .job("FILE_OUTSIDE", "JOBCOMMENT:fopen of a path outside the Ecu folder\n", fileOutside(arena))
        .build();
}

pub fn main(init: std.process.Init) !u8 {
    const io = init.io;
    const arena = init.arena.allocator();
    const argv = try init.minimal.args.toSlice(arena);
    if (argv.len != 2) {
        var buf: [256]u8 = undefined;
        var stderr = std.Io.File.stderr().writerStreaming(io, &buf);
        try stderr.interface.writeAll("usage: fixtures OUT_DIR\n");
        try stderr.interface.flush();
        return 2;
    }
    const cwd = std.Io.Dir.cwd();
    try cwd.createDirPath(io, argv[1]);
    var dir = try cwd.openDir(io, argv[1], .{});
    defer dir.close(io);
    try dir.writeFile(io, .{ .sub_path = "fix_files.prg", .data = fixFiles(arena) });
    try dir.writeFile(io, .{ .sub_path = "fixture.txt", .data = fixture_txt });
    return 0;
}

const testing = std.testing;
const sgbd = ediabasd.sgbd;

test "fix_files.prg reads back: its four jobs, each ending in eoj" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var diag: sgbd.Diagnostic = .{};
    const f = try sgbd.parse(a, fixFiles(a), &diag);
    try testing.expectEqual(4, f.jobs.len);
    for ([_][]const u8{ "INITIALISIERUNG", "FILE_READ", "FILE_MISSING", "FILE_OUTSIDE" }, f.jobs) |e, j| {
        try testing.expectEqualStrings(e, j.name);
        try testing.expect(std.mem.endsWith(u8, try f.jobCode(a, e), &.{ 0x1D, 0x00, 0x1D, 0x00 }));
    }
    try testing.expectEqual(18, fixture_txt.len);
}
