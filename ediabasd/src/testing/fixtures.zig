//! The hand-assembled test SGBDs, for the ops upstream's own test SGBDs never run. The .NET
//! engine runs them as the reference (reference/harness/coverage/fixture-jobs.json; golden files
//! policy/cases/golden/fixtures-offline.jsonl and trace-fixtures.txt.gz on the offline interface,
//! fixtures-capture.jsonl, fixtures-capture-calls.jsonl and trace-fixtures-capture.txt.gz on the
//! capture interface); the Zig engine is judged against what it gives.
//!
//! `fixtures OUT_DIR` writes `fix_core.prg`, `fix_files.prg`, `fix_host.prg`, `fix_iface.prg`,
//! `fix_clock.prg`, `fix_gate.prg`, `fix_gate_dcan.prg`, `fix_gate_sends.prg`, `fix_gate_trap.prg`,
//! `fix_gate_grp.grp`, `fix_gate_grp_dcan.grp`, `fix_ds2.prg`, `fix_ds2i.prg`, `fix_ds2x.prg`,
//! `fix_ds2w.prg`, `fixture.txt` and the job service's fixtures (`fix_job.prg`, `fix_job2.prg`,
//! `fix_ende.prg`, `fix_group.grp`, `fix_job_uses.prg`, `fix_shapes.prg`; `writeJobFixtures`) into
//! OUT_DIR, in that order.
//! `zig build fixtures` runs it into zig-out/fixtures/Ecu. The files are never tracked.
//!
//! fix_core.prg is for the Zig interpreter core (plan 2): its jobs run the ported opcodes upstream's
//! own test jobs never reach, and the quirks named in the plan, so the .NET engine's trace of them
//! (policy/cases/golden/trace-fixtures.txt.gz) is what the Zig follower is held to. Each CORE_* job keeps to
//! the Core group, the result-storing opcodes and the group it is about, in that order, and sets
//! every register (and the float precision and token separator, which also survive from job to
//! job) before it reads it.
//!
//! fix_ds2.prg, fix_ds2i.prg, fix_ds2x.prg and fix_ds2w.prg are the DS2 plan's (task 1): what the DS2 census
//! (reference/harness/census/Ds2Census.cs) is tested on, and the first two what the DS2 tasks after it run.
//!
//! fix_host.prg, fix_iface.prg and fix_clock.prg are for plan 3: the host opcodes corpus a's trace
//! never runs (etag, ergsysi, the plugin, wait and config opcodes; the 23 interface opcodes,
//! on the offline and on the capture interface; date, time and ticks), each job storing what
//! it read as results. fix_clock's run is recorded with its clock values volatile and is not
//! traced (`"trace": false` in fixture-jobs.json).
//!
//! Each job is listed with its BEST/2 mnemonics beside it. String immediates carry their
//! terminating zero inside the length, as upstream's compiled SGBDs do; operand order is as
//! each op's handler in EdOperations.cs reads it.
//!
//! The job service's fixtures (plan 5: fix_job.prg, fix_job2.prg, fix_ende.prg, fix_group.grp,
//! fix_job_uses.prg and fix_shapes.prg) are in their own block at the end of this file.

const std = @import("std");
const ediabasd = @import("ediabasd");
const api = ediabasd.api;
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

/// The golden answer (`HANDLE` 0, ok, in policy/cases/golden/fixtures-offline.jsonl) assumes
/// /etc/hosts exists on the machine that runs it, as it does on macOS and Linux.
fn fileOutside(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("fopen", .{ .reg_i = handle }, str("/etc/hosts")) // fopen   I0, "/etc/hosts"
        .op("ergi", str("HANDLE"), .{ .reg_i = handle }) // ergi    "HANDLE", I0
        .op("fclose", .{ .reg_i = handle }, .none); // fclose  I0
    return end(&a);
}

/// FILE_MISSING's trap test after an fopen that succeeds: the trap bit stays clear.
fn filePresent(arena: std.mem.Allocator) []const u8 {
    var skipped: Asm = .init(arena);
    const not_trapped = skipped.op("move", .{ .reg_ab = flag }, .{ .imm8 = 0 }).bytes(); // move B2, #0

    var a: Asm = .init(arena);
    _ = a.op("settmr", .{ .imm32 = 1 << bip_0006_bit }, .none) // settmr  #$40
        .op("cfgsg", .{ .reg_s = path }, str("EcuPath")) // cfgsg   S1, "EcuPath"
        .op("scat", .{ .reg_s = path }, str("/fixture.txt")) // scat    S1, "/fixture.txt"
        .op("fopen", .{ .reg_i = handle }, .{ .reg_s = path }) // fopen   I0, S1
        .op("ergi", str("HANDLE"), .{ .reg_i = handle }) // ergi    "HANDLE", I0
        .op("move", .{ .reg_ab = flag }, .{ .imm8 = 1 }) // move    B2, #1
        .op("jt", .{ .imm32 = @intCast(not_trapped.len) }, .{ .imm8 = bip_0006_bit }) // jt      trapped, #6
        .op("move", .{ .reg_ab = flag }, .{ .imm8 = 0 }) // move    B2, #0
        .op("ergb", str("TRAPPED"), .{ .reg_ab = flag }) // trapped: ergb "TRAPPED", B2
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
        .job("FILE_PRESENT", "JOBCOMMENT:FILE_MISSING's trap test after an fopen that succeeds; TRAPPED is 0\n", filePresent(arena))
        .build();
}

// fix_core.prg. Registers, chosen so none overlaps another in the shared byte file: B0 a byte
// value, B1 an index, BE a length, BF the probe flag; I4 (B8-B9) and I5 (BA-BB) words; L4 (A0-A3)
// and L5 (A4-A7) longs; L7 (AC-AF) the flags as pushf leaves them (C 1, Z 2, S 4, V 8).
const c_b0 = reg.B0;
const c_idx = reg.B1;
const c_b2 = reg.B2;
const c_len = reg.BE;
const c_probe = reg.BF;
const c_i4 = reg.I4;
const c_i5 = reg.I5;
const c_l4 = reg.L4;
const c_l5 = reg.L5;
const c_flags = reg.L7;

/// BIP-0001 (a string index or length out of range) and BIP-0008 (break) are in no trap-bit table
/// entry: SetError gives them bit 0, which jt reads back as #32 (EdOperations.cs:1555).
const trap_bit0_mask = 1;
/// BIP-0011 (a float result that is not finite) is trap bit 8 (EdiabasNet.cs:3204).
const bip_0011_bit = 8;

/// A string immediate without a terminator: data, not text.
fn bytesArg(comptime s: []const u8) best_asm.Arg {
    return .{ .imm_str = s };
}

/// A result name built at run time, with its terminator.
fn name(arena: std.mem.Allocator, comptime fmt: []const u8, args: anytype) best_asm.Arg {
    return .{ .imm_str = std.fmt.allocPrint(arena, fmt ++ "\x00", args) catch @panic("out of memory") };
}

/// The flags as a result: pushf, pop L7, ergd.
fn flagsResult(a: *Asm, result: best_asm.Arg) void {
    _ = a.op("pushf", .none, .none) // pushf
        .op("pop", .{ .reg_l = c_flags }, .none) // pop     L7
        .op("ergd", result, .{ .reg_l = c_flags }); // ergd    result, L7
}

/// Whether a trap jump is taken, as a result: 1 taken, 0 not.
///   move BF, #1 ; jt|jnt over, bit ; move BF, #0 ; over: ergb result, BF
fn probe(a: *Asm, result: best_asm.Arg, jump: []const u8, bit: best_asm.Arg) void {
    var skipped: Asm = .init(a.arena);
    const not_taken = skipped.op("move", .{ .reg_ab = c_probe }, .{ .imm8 = 0 }).bytes();
    _ = a.op("move", .{ .reg_ab = c_probe }, .{ .imm8 = 1 }) // move    BF, #1
        .op(jump, .{ .imm32 = @intCast(not_taken.len) }, bit) // jt|jnt  over, bit
        .op("move", .{ .reg_ab = c_probe }, .{ .imm8 = 0 }) // move    BF, #0
        .op("ergb", result, .{ .reg_ab = c_probe }); // over: ergb result, BF
}

/// Core only. The trap state: a masked error leaves its bit for jt to read (bit 0 as #32), sett
/// sets any bit number (0 as 0x40000000), jt and jnt with no bit, clrt; swap; gettmr after settmr.
fn coreMisc(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("nop", .none, .none) // nop
        .op("settmr", .{ .imm32 = trap_bit0_mask }, .none) // settmr  #$1           ; BIP-0001 and BIP-0008 do not end the job
        .op("gettmr", .{ .reg_l = c_l4 }, .none) // gettmr  L4
        .op("ergd", str("TRAP_MASK"), .{ .reg_l = c_l4 }) // ergd    "TRAP_MASK", L4  ; 1
        .op("move", .{ .reg_s = reg.S1 }, str("ABCDEF")) // move    S1, "ABCDEF"
        .op("swap", .{ .idx_imm_len_imm = .{ .r = reg.S1, .idx = 1, .len = 4 } }, .none) // swap    S1[#1]#4
        .op("ergs", str("SWAPPED"), .{ .reg_s = reg.S1 }) // ergs    "SWAPPED", S1    ; "AEDCBF"
        .op("swap", .{ .idx_imm_len_imm = .{ .r = reg.S1, .idx = 1020, .len = 4 } }, .none) // swap S1[#1020]#4 ; 1024 > 1023: BIP-0001, masked
        .op("ergs", str("SWAP_PAST"), .{ .reg_s = reg.S1 }); // ergs    "SWAP_PAST", S1  ; unchanged
    probe(&a, str("SWAP_PAST_JT_32"), "jt", .{ .imm8 = 32 }); // 1: bit 0 is read as #32
    probe(&a, str("SWAP_PAST_JT"), "jt", .none); // 1: any bit
    probe(&a, str("SWAP_PAST_JNT"), "jnt", .none); // 1: jnt with no bit tests for 0x40000000 only
    probe(&a, str("SWAP_PAST_JT_0"), "jt", .{ .imm8 = 0 }); // 0: #0 is sett #0's 0x40000000
    _ = a.op("clrt", .none, .none); // clrt
    probe(&a, str("CLRT_JT"), "jt", .none); // 0
    probe(&a, str("CLRT_JT_32"), "jt", .{ .imm8 = 32 }); // 0
    _ = a.op("sett", .{ .imm8 = 5 }, .none); // sett    #5
    probe(&a, str("SETT5_JT_5"), "jt", .{ .imm8 = 5 }); // 1
    probe(&a, str("SETT5_JNT_5"), "jnt", .{ .imm8 = 5 }); // 0
    probe(&a, str("SETT5_JT_6"), "jt", .{ .imm8 = 6 }); // 0
    probe(&a, str("SETT5_JNT_6"), "jnt", .{ .imm8 = 6 }); // 1
    _ = a.op("sett", .{ .imm8 = 0 }, .none); // sett    #0             ; bit number 0x40000000
    probe(&a, str("SETT0_JT_0"), "jt", .{ .imm8 = 0 }); // 1
    probe(&a, str("SETT0_JT"), "jt", .none); // 1
    probe(&a, str("SETT0_JNT"), "jnt", .none); // 0
    _ = a.op("clrt", .none, .none) // clrt
        .op("break", .none, .none); // break                  ; BIP-0008, trap bit 0, masked
    probe(&a, str("BREAK_JT_32"), "jt", .{ .imm8 = 32 }); // 1
    probe(&a, str("BREAK_JNT_32"), "jnt", .{ .imm8 = 32 }); // 0
    _ = a.op("settmr", .{ .imm32 = 0x12345678 }, .none) // settmr  #$12345678
        .op("gettmr", .{ .reg_l = c_l5 }, .none) // gettmr  L5
        .op("ergd", str("TRAP_MASK_L"), .{ .reg_l = c_l5 }) // ergd    "TRAP_MASK_L", L5
        .op("gettmr", .{ .reg_ab = c_b0 }, .none); // gettmr  B0             ; the low byte, $78
    flagsResult(&a, str("GETTMR_B_FLAGS")); // Z and S from B0
    _ = a.op("ergb", str("TRAP_MASK_B"), .{ .reg_ab = c_b0 }) // ergb    "TRAP_MASK_B", B0
        .op("settmr", .{ .imm32 = 0x80000000 }, .none) // settmr  #$80000000
        .op("gettmr", .{ .reg_l = c_l5 }, .none); // gettmr  L5
    flagsResult(&a, str("GETTMR_L_FLAGS")); // S set
    _ = a.op("ergd", str("TRAP_MASK_SIGN"), .{ .reg_l = c_l5 }); // ergd "TRAP_MASK_SIGN", L5
    return end(&a);
}

/// Core only. break with its bit unmasked ends the job with BIP-0008.
fn coreMiscErr(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("settmr", .{ .imm32 = 1 << bip_0006_bit }, .none) // settmr  #$40           ; not bit 0
        .op("break", .none, .none) // break                  ; BIP-0008: the job ends here
        .op("ergb", str("AFTER_BREAK"), .{ .imm8 = 1 }); // ergb    "AFTER_BREAK", #1 ; never stored
    return end(&a);
}

/// Strings. scmp compares the arrays, strcmp the texts with Zero set when they differ; slen counts
/// the terminator, strlen does not; scat keeps the first terminator; srevrs reverses it to the
/// front; stoken with the separators setspc stores, a token past the end and an empty one;
/// strcat's room check counts the terminator.
fn coreStrings(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("move", .{ .reg_s = reg.S1 }, str("ABC")) // move    S1, "ABC"
        .op("move", .{ .reg_s = reg.S2 }, str("ABD")) // move    S2, "ABD"
        .op("scmp", .{ .reg_s = reg.S1 }, .{ .reg_s = reg.S2 }); // scmp    S1, S2
    flagsResult(&a, str("SCMP_DIFF_FLAGS")); // Z clear
    _ = a.op("scmp", .{ .reg_s = reg.S1 }, str("ABC")); // scmp    S1, "ABC"
    flagsResult(&a, str("SCMP_SAME_FLAGS")); // Z set
    _ = a.op("scmp", .{ .reg_s = reg.S1 }, bytesArg("ABC")); // scmp    S1, {ABC}         ; no terminator: lengths differ
    flagsResult(&a, str("SCMP_NO_NUL_FLAGS")); // Z clear
    _ = a.op("strcmp", .{ .reg_s = reg.S1 }, .{ .reg_s = reg.S2 }); // strcmp  S1, S2
    flagsResult(&a, str("STRCMP_DIFF_FLAGS")); // Z set: the strings differ
    _ = a.op("strcmp", .{ .reg_s = reg.S1 }, bytesArg("ABC")); // strcmp  S1, {ABC}
    flagsResult(&a, str("STRCMP_SAME_FLAGS")); // Z clear
    _ = a.op("slen", .{ .reg_l = c_l4 }, .{ .reg_s = reg.S1 }) // slen    L4, S1
        .op("ergl", str("SLEN"), .{ .reg_l = c_l4 }) // ergl    "SLEN", L4     ; 4
        .op("strlen", .{ .reg_l = c_l4 }, .{ .reg_s = reg.S1 }) // strlen  L4, S1
        .op("ergl", str("STRLEN"), .{ .reg_l = c_l4 }) // ergl    "STRLEN", L4   ; 3
        .op("slen", .{ .reg_l = c_l4 }, bytesArg("")); // slen    L4, {}
    flagsResult(&a, str("SLEN_EMPTY_FLAGS")); // Z set
    _ = a.op("ergl", str("SLEN_EMPTY"), .{ .reg_l = c_l4 }) // ergl    "SLEN_EMPTY", L4
        .op("strlen", .{ .reg_l = c_l4 }, bytesArg("AB")) // strlen  L4, {AB}
        .op("ergl", str("STRLEN_NO_NUL"), .{ .reg_l = c_l4 }) // ergl    "STRLEN_NO_NUL", L4
        .op("scat", .{ .reg_s = reg.S1 }, str("DE")) // scat    S1, "DE"       ; "ABC\0DE\0"
        .op("ergy", str("SCAT_Y"), .{ .reg_s = reg.S1 }) // ergy    "SCAT_Y", S1
        .op("ergs", str("SCAT_S"), .{ .reg_s = reg.S1 }) // ergs    "SCAT_S", S1   ; "ABC"
        .op("slen", .{ .reg_l = c_l4 }, .{ .reg_s = reg.S1 }) // slen    L4, S1
        .op("ergl", str("SCAT_SLEN"), .{ .reg_l = c_l4 }) // ergl    "SCAT_SLEN", L4 ; 7
        .op("move", .{ .reg_s = reg.S3 }, str("ABCDEF")) // move    S3, "ABCDEF"
        .op("scut", .{ .reg_s = reg.S3 }, .{ .imm8 = 3 }) // scut    S3, #3         ; "ABCD", no terminator
        .op("ergy", str("SCUT"), .{ .reg_s = reg.S3 }) // ergy    "SCUT", S3
        .op("scut", .{ .reg_s = reg.S3 }, .{ .imm8 = 4 }) // scut    S3, #4         ; all of it
        .op("ergy", str("SCUT_ALL"), .{ .reg_s = reg.S3 }) // ergy    "SCUT_ALL", S3
        .op("move", .{ .reg_s = reg.S3 }, str("AB")) // move    S3, "AB"
        .op("scut", .{ .reg_s = reg.S3 }, .{ .imm8 = 9 }) // scut    S3, #9         ; more than it holds
        .op("ergy", str("SCUT_MORE"), .{ .reg_s = reg.S3 }) // ergy    "SCUT_MORE", S3
        .op("move", .{ .reg_s = reg.S4 }, str("ABCDEF")) // move    S4, "ABCDEF"
        .op("serase", .{ .idx_imm = .{ .r = reg.S4, .idx = 1 } }, .{ .imm8 = 2 }) // serase S4[#1], #2 ; "ADEF\0"
        .op("ergy", str("SERASE"), .{ .reg_s = reg.S4 }) // ergy    "SERASE", S4
        .op("move", .{ .reg_ab = c_idx }, .{ .imm8 = 3 }) // move    B1, #3
        .op("serase", .{ .idx_reg = .{ .r = reg.S4, .ri = c_idx } }, .{ .imm8 = 9 }) // serase S4[B1], #9 ; to the end
        .op("ergy", str("SERASE_TO_END"), .{ .reg_s = reg.S4 }) // ergy    "SERASE_TO_END", S4
        .op("move", .{ .reg_s = reg.S5 }, str("ABEF")) // move    S5, "ABEF"
        .op("spaste", .{ .idx_imm = .{ .r = reg.S5, .idx = 2 } }, bytesArg("CD")) // spaste S5[#2], {CD} ; "ABCDEF\0"
        .op("ergy", str("SPASTE"), .{ .reg_s = reg.S5 }) // ergy    "SPASTE", S5
        .op("spaste", .{ .idx_imm = .{ .r = reg.S5, .idx = 7 } }, bytesArg("X")) // spaste S5[#7], {X} ; at the end: nothing
        .op("ergy", str("SPASTE_AT_END"), .{ .reg_s = reg.S5 }) // ergy    "SPASTE_AT_END", S5
        .op("move", .{ .reg_ab = c_idx }, .{ .imm8 = 0 }) // move    B1, #0
        .op("spaste", .{ .idx_reg = .{ .r = reg.S5, .ri = c_idx } }, bytesArg("Z")) // spaste S5[B1], {Z}
        .op("ergy", str("SPASTE_FRONT"), .{ .reg_s = reg.S5 }) // ergy    "SPASTE_FRONT", S5
        .op("move", .{ .reg_s = reg.S6 }, str("ABC")) // move    S6, "ABC"
        .op("srevrs", .{ .reg_s = reg.S6 }, .none) // srevrs  S6             ; "\0CBA"
        .op("ergy", str("SREVRS_Y"), .{ .reg_s = reg.S6 }) // ergy    "SREVRS_Y", S6
        .op("ergs", str("SREVRS_S"), .{ .reg_s = reg.S6 }) // ergs    "SREVRS_S", S6 ; ""
        .op("move", .{ .reg_s = reg.S7 }, str("none")) // move    S7, "none"
        .op("setspc", str(",;"), .{ .imm8 = 2 }) // setspc  ",;", #2
        .op("stoken", .{ .reg_s = reg.S7 }, str("a,b;c")); // stoken  S7, "a,b;c"
    flagsResult(&a, str("STOKEN_2_FLAGS")); // Z clear
    _ = a.op("ergs", str("STOKEN_2"), .{ .reg_s = reg.S7 }) // ergs    "STOKEN_2", S7 ; "b"
        .op("setspc", str(",;"), .{ .imm8 = 3 }) // setspc  ",;", #3
        .op("stoken", .{ .reg_s = reg.S7 }, str("a,b;c")) // stoken  S7, "a,b;c"
        .op("ergs", str("STOKEN_3"), .{ .reg_s = reg.S7 }) // ergs    "STOKEN_3", S7 ; "c"
        .op("setspc", str(","), .{ .imm8 = 4 }) // setspc  ",", #4
        .op("stoken", .{ .reg_s = reg.S7 }, str("a,b;c")); // stoken  S7, "a,b;c"   ; past the end
    flagsResult(&a, str("STOKEN_PAST_FLAGS")); // Z set
    _ = a.op("ergs", str("STOKEN_PAST"), .{ .reg_s = reg.S7 }) // ergs    "STOKEN_PAST", S7 ; unchanged
        .op("setspc", str(","), .{ .imm8 = 0 }) // setspc  ",", #0
        .op("stoken", .{ .reg_s = reg.S7 }, str("a,b;c")); // stoken  S7, "a,b;c"
    flagsResult(&a, str("STOKEN_0_FLAGS")); // Z set
    _ = a.op("setspc", str(""), .{ .imm8 = 1 }) // setspc  "", #1
        .op("stoken", .{ .reg_s = reg.S7 }, str("a,b;c")); // stoken  S7, "a,b;c"   ; no separator
    flagsResult(&a, str("STOKEN_NO_SEP_FLAGS")); // Z set
    _ = a.op("setspc", str(","), .{ .imm8 = 2 }) // setspc  ",", #2
        .op("stoken", .{ .reg_s = reg.S7 }, str("a,,b")) // stoken  S7, "a,,b"    ; the empty token
        .op("ergy", str("STOKEN_EMPTY"), .{ .reg_s = reg.S7 }) // ergy    "STOKEN_EMPTY", S7
        .op("move", .{ .reg_s = reg.S8 }, str("AB")) // move    S8, "AB"
        .op("strcat", .{ .reg_s = reg.S8 }, str("CD")) // strcat  S8, "CD"
        .op("ergy", str("STRCAT"), .{ .reg_s = reg.S8 }) // ergy    "STRCAT", S8   ; "ABCD\0"
        .op("move", .{ .reg_s = reg.S9 }, str("A" ** 1019)) // move    S9, "AAA…"     ; 1019 + terminator: 1020 bytes
        .op("strcat", .{ .reg_s = reg.S9 }, str("WXYZ")) // strcat  S9, "WXYZ"     ; 1020 + 4 > 1023: "WXY"
        .op("strlen", .{ .reg_l = c_l4 }, .{ .reg_s = reg.S9 }) // strlen  L4, S9
        .op("ergl", str("STRCAT_FULL_STRLEN"), .{ .reg_l = c_l4 }) // ergl  "STRCAT_FULL_STRLEN", L4 ; 1022
        .op("move", .{ .reg_s = reg.SA }, .{ .idx_imm_len_imm = .{ .r = reg.S9, .idx = 1016, .len = 7 } }) // move SA, S9[#1016]#7
        .op("ergy", str("STRCAT_FULL_TAIL"), .{ .reg_s = reg.SA }); // ergy "STRCAT_FULL_TAIL", SA ; "AAAWXY\0"
    return end(&a);
}

/// Strings (and move). Each indexed mode of move, as a source and as a target: a read past a
/// string's length sees the bytes left there before (scut keeps them), a target index past it
/// pads with zeros; the register's capacity, 1024 by ssize, holds 1023 bytes for an index read or
/// write (index + length > 1023 is BIP-0001), and move into a longer string keeps its length.
fn coreIndexed(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("ssize", .{ .reg_l = c_l4 }, .none) // ssize   L4
        .op("ergl", str("SSIZE"), .{ .reg_l = c_l4 }) // ergl    "SSIZE", L4    ; 1024
        .op("move", .{ .reg_s = reg.S1 }, str("ABCDEFGH")) // move    S1, "ABCDEFGH"
        .op("scut", .{ .reg_s = reg.S1 }, .{ .imm8 = 5 }) // scut    S1, #5         ; "ABCD"; "EFGH\0" stays behind
        .op("ergy", str("CUT"), .{ .reg_s = reg.S1 }) // ergy    "CUT", S1
        .op("move", .{ .reg_ab = c_b0 }, .{ .idx_imm = .{ .r = reg.S1, .idx = 6 } }) // move B0, S1[#6]
        .op("ergb", str("PAST_LEN_IDX_IMM"), .{ .reg_ab = c_b0 }) // ergb  "PAST_LEN_IDX_IMM", B0 ; 'G'
        .op("move", .{ .reg_ab = c_idx }, .{ .imm8 = 5 }) // move    B1, #5
        .op("move", .{ .reg_ab = c_b0 }, .{ .idx_reg = .{ .r = reg.S1, .ri = c_idx } }) // move B0, S1[B1]
        .op("ergb", str("PAST_LEN_IDX_REG"), .{ .reg_ab = c_b0 }) // ergb  "PAST_LEN_IDX_REG", B0 ; 'F'
        .op("move", .{ .reg_ab = c_b0 }, .{ .idx_reg_imm = .{ .r = reg.S1, .ri = c_idx, .inc = 2 } }) // move B0, S1[B1,#2]
        .op("ergb", str("PAST_LEN_IDX_REG_IMM"), .{ .reg_ab = c_b0 }) // ergb "PAST_LEN_IDX_REG_IMM", B0 ; 'H'
        .op("move", .{ .reg_i = c_i4 }, .{ .idx_imm = .{ .r = reg.S1, .idx = 4 } }) // move I4, S1[#4]
        .op("ergw", str("IDX_IMM_WORD"), .{ .reg_i = c_i4 }) // ergw    "IDX_IMM_WORD", I4 ; "EF" little-endian
        .op("move", .{ .reg_s = reg.S2 }, .{ .idx_imm_len_imm = .{ .r = reg.S1, .idx = 2, .len = 4 } }) // move S2, S1[#2]#4
        .op("ergy", str("IDX_IMM_LEN_IMM"), .{ .reg_s = reg.S2 }) // ergy  "IDX_IMM_LEN_IMM", S2 ; "CDEF"
        .op("move", .{ .reg_ab = c_len }, .{ .imm8 = 3 }) // move    BE, #3
        .op("move", .{ .reg_s = reg.S3 }, .{ .idx_imm_len_reg = .{ .r = reg.S1, .idx = 1, .rl = c_len } }) // move S3, S1[#1]BE
        .op("ergy", str("IDX_IMM_LEN_REG"), .{ .reg_s = reg.S3 }) // ergy  "IDX_IMM_LEN_REG", S3 ; "BCD"
        .op("move", .{ .reg_s = reg.S4 }, .{ .idx_reg_len_imm = .{ .r = reg.S1, .ri = c_idx, .len = 3 } }) // move S4, S1[B1]#3
        .op("ergy", str("IDX_REG_LEN_IMM"), .{ .reg_s = reg.S4 }) // ergy  "IDX_REG_LEN_IMM", S4 ; "FGH"
        .op("move", .{ .reg_s = reg.S5 }, .{ .idx_reg_len_reg = .{ .r = reg.S1, .ri = c_idx, .rl = c_len } }) // move S5, S1[B1]BE
        .op("ergy", str("IDX_REG_LEN_REG"), .{ .reg_s = reg.S5 }) // ergy  "IDX_REG_LEN_REG", S5 ; "FGH"
        .op("move", .{ .reg_s = reg.S6 }, .{ .idx_imm_len_imm = .{ .r = reg.S1, .idx = 6, .len = 5 } }) // move S6, S1[#6]#5
        .op("ergy", str("PAST_LEN_SLICE"), .{ .reg_s = reg.S6 }) // ergy  "PAST_LEN_SLICE", S6 ; "GH\0\0\0"
        .op("move", .{ .reg_s = reg.S7 }, str("xyz")) // move    S7, "xyz"
        .op("move", .{ .idx_imm = .{ .r = reg.S7, .idx = 1 } }, .{ .imm8 = 0x41 }) // move S7[#1], #$41 ; "xAz\0"
        .op("move", .{ .idx_imm = .{ .r = reg.S7, .idx = 0 } }, .{ .imm16 = 0x3534 }) // move S7[#0], #$3534.I ; one byte, $34
        .op("move", .{ .reg_ab = c_idx }, .{ .imm8 = 6 }) // move    B1, #6
        .op("move", .{ .idx_reg = .{ .r = reg.S7, .ri = c_idx } }, .{ .imm8 = 0x42 }) // move S7[B1], #$42 ; past the end: zeros between
        .op("move", .{ .idx_reg_imm = .{ .r = reg.S7, .ri = c_idx, .inc = 1 } }, .{ .idx_imm_len_imm = .{ .r = reg.S1, .idx = 0, .len = 2 } }) // move S7[B1,#1], S1[#0]#2
        .op("ergy", str("TARGETS"), .{ .reg_s = reg.S7 }) // ergy    "TARGETS", S7
        .op("move", .{ .reg_s = reg.S8 }, str("AB")) // move    S8, "AB"
        .op("move", .{ .reg_s = reg.S8 }, str("X")) // move    S8, "X"        ; keeps the length: "X\0\0"
        .op("ergy", str("MOVE_SHORTER"), .{ .reg_s = reg.S8 }) // ergy    "MOVE_SHORTER", S8
        .op("settmr", .{ .imm32 = trap_bit0_mask }, .none) // settmr  #$1            ; BIP-0001 does not end the job
        .op("move", .{ .idx_imm = .{ .r = reg.S9, .idx = 1022 } }, .{ .imm8 = 0x5A }) // move S9[#1022], #$5A ; 1023 bytes: fits
        .op("slen", .{ .reg_l = c_l4 }, .{ .reg_s = reg.S9 }) // slen    L4, S9
        .op("ergl", str("WRITE_1022_SLEN"), .{ .reg_l = c_l4 }); // ergl "WRITE_1022_SLEN", L4 ; 1023
    probe(&a, str("WRITE_1022_TRAP"), "jt", .{ .imm8 = 32 }); // 0
    _ = a.op("move", .{ .idx_imm = .{ .r = reg.S9, .idx = 1023 } }, .{ .imm8 = 0x5B }); // move S9[#1023], #$5B ; the last index: BIP-0001
    probe(&a, str("WRITE_1023_TRAP"), "jt", .{ .imm8 = 32 }); // 1
    _ = a.op("clrt", .none, .none) // clrt
        .op("move", .{ .idx_imm = .{ .r = reg.S9, .idx = 1024 } }, .{ .imm8 = 0x5C }); // move S9[#1024], #$5C ; one past: BIP-0001
    probe(&a, str("WRITE_1024_TRAP"), "jt", .{ .imm8 = 32 }); // 1
    _ = a.op("clrt", .none, .none) // clrt
        .op("slen", .{ .reg_l = c_l4 }, .{ .reg_s = reg.S9 }) // slen    L4, S9
        .op("ergl", str("AFTER_WRITES_SLEN"), .{ .reg_l = c_l4 }) // ergl "AFTER_WRITES_SLEN", L4 ; 1023
        .op("move", .{ .reg_ab = c_b0 }, .{ .idx_imm = .{ .r = reg.S9, .idx = 1022 } }) // move B0, S9[#1022]
        .op("ergb", str("READ_1022"), .{ .reg_ab = c_b0 }); // ergb  "READ_1022", B0 ; $5A
    probe(&a, str("READ_1022_TRAP"), "jt", .{ .imm8 = 32 }); // 0
    _ = a.op("move", .{ .reg_ab = c_b0 }, .{ .idx_imm = .{ .r = reg.S9, .idx = 1023 } }) // move B0, S9[#1023] ; BIP-0001, reads nothing
        .op("ergb", str("READ_1023"), .{ .reg_ab = c_b0 }); // ergb  "READ_1023", B0
    probe(&a, str("READ_1023_TRAP"), "jt", .{ .imm8 = 32 }); // 1
    _ = a.op("clrt", .none, .none) // clrt
        .op("move", .{ .reg_ab = c_b0 }, .{ .idx_imm = .{ .r = reg.S9, .idx = 1024 } }) // move B0, S9[#1024]
        .op("ergb", str("READ_1024"), .{ .reg_ab = c_b0 }); // ergb  "READ_1024", B0
    probe(&a, str("READ_1024_TRAP"), "jt", .{ .imm8 = 32 }); // 1
    return end(&a);
}

const ShiftReg = struct { tag: []const u8, arg: best_asm.Arg, value: best_asm.Arg, width: u8, erg: []const u8 };

/// Arithmetic. lsl, lsr, asl and asr on B, I and L registers by 0, the width - 1, the width and
/// width + 1, 31, 32 and 33, and by -1 (an imm32 of all ones, which upstream reads as a negative
/// count and leaves the value and carry alone). Carry is set before each shift, so a cleared carry
/// is the shift's. Each value is $80..01, so the sign bit and bit 0 both carry out somewhere.
fn coreShifts(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    const regs = [_]ShiftReg{
        .{ .tag = "B", .arg = .{ .reg_ab = c_b0 }, .value = .{ .imm8 = 0x81 }, .width = 8, .erg = "ergb" },
        .{ .tag = "I", .arg = .{ .reg_i = c_i4 }, .value = .{ .imm16 = 0x8001 }, .width = 16, .erg = "ergw" },
        .{ .tag = "L", .arg = .{ .reg_l = c_l4 }, .value = .{ .imm32 = 0x80000001 }, .width = 32, .erg = "ergd" },
    };
    for ([_][2][]const u8{ .{ "lsl", "LSL" }, .{ "lsr", "LSR" }, .{ "asl", "ASL" }, .{ "asr", "ASR" } }) |sh| {
        const shift = sh[0];
        const tag = sh[1];
        for (regs) |r| {
            var counts: [8]u8 = undefined;
            var n: usize = 0;
            for ([_]u8{ 0, r.width - 1, r.width, r.width + 1, 31, 32, 33 }) |c| {
                if (std.mem.indexOfScalar(u8, counts[0..n], c) == null) {
                    counts[n] = c;
                    n += 1;
                }
            }
            for (counts[0..n]) |c| {
                _ = a.op("move", r.arg, r.value) // move    R, #$80..01
                    .op("setc", .none, .none) // setc
                    .op(shift, r.arg, .{ .imm8 = c }) // shift   R, #count
                    .op(r.erg, name(arena, "{s}_{s}_{d}", .{ tag, r.tag, c }), r.arg); // erg  "SHIFT_R_N", R
                flagsResult(&a, name(arena, "{s}_{s}_{d}_FLAGS", .{ tag, r.tag, c }));
            }
            _ = a.op("move", r.arg, r.value) // move    R, #$80..01
                .op("setc", .none, .none) // setc
                .op(shift, r.arg, .{ .imm32 = 0xFFFFFFFF }) // shift   R, #$FFFFFFFF.L ; count -1
                .op(r.erg, name(arena, "{s}_{s}_M1", .{ tag, r.tag }), r.arg); // erg  "SHIFT_R_M1", R
            flagsResult(&a, name(arena, "{s}_{s}_M1_FLAGS", .{ tag, r.tag }));
        }
    }
    return end(&a);
}

/// Arithmetic. divs reads B and I operands zero-extended (so -2 / 2 on bytes is 127), divides as
/// Int32 and stores the remainder in a register divisor; a divisor read from a wider register keeps
/// its width, so a byte divided by an L register's -1 has a quotient that does not fit a byte.
/// mult multiplies signed in the operands' width and stores the high part in a register factor.
fn coreDivs(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("move", .{ .reg_ab = c_b0 }, .{ .imm8 = 0xFE }) // move    B0, #$FE       ; -2
        .op("move", .{ .reg_ab = c_idx }, .{ .imm8 = 0x02 }) // move    B1, #$2
        .op("divs", .{ .reg_ab = c_b0 }, .{ .reg_ab = c_idx }) // divs    B0, B1
        .op("ergb", str("DIVS_B"), .{ .reg_ab = c_b0 }) // ergb    "DIVS_B", B0   ; 127
        .op("ergb", str("DIVS_B_REM"), .{ .reg_ab = c_idx }); // ergb "DIVS_B_REM", B1
    flagsResult(&a, str("DIVS_B_FLAGS"));
    _ = a.op("move", .{ .reg_ab = c_b0 }, .{ .imm8 = 0xF9 }) // move    B0, #$F9       ; -7
        .op("move", .{ .reg_ab = c_idx }, .{ .imm8 = 0xFE }) // move    B1, #$FE       ; -2
        .op("divs", .{ .reg_ab = c_b0 }, .{ .reg_ab = c_idx }) // divs    B0, B1
        .op("ergb", str("DIVS_B_NEG_NEG"), .{ .reg_ab = c_b0 }) // ergb  "DIVS_B_NEG_NEG", B0 ; 0
        .op("ergb", str("DIVS_B_NEG_NEG_REM"), .{ .reg_ab = c_idx }) // ergb "DIVS_B_NEG_NEG_REM", B1 ; $F9
        .op("move", .{ .reg_i = c_i4 }, .{ .imm16 = 0xFFF6 }) // move    I4, #$FFF6     ; -10
        .op("move", .{ .reg_i = c_i5 }, .{ .imm16 = 0x0003 }) // move    I5, #$3
        .op("divs", .{ .reg_i = c_i4 }, .{ .reg_i = c_i5 }) // divs    I4, I5
        .op("ergw", str("DIVS_I"), .{ .reg_i = c_i4 }) // ergw    "DIVS_I", I4   ; 21842
        .op("ergw", str("DIVS_I_REM"), .{ .reg_i = c_i5 }) // ergw    "DIVS_I_REM", I5
        .op("move", .{ .reg_l = c_l4 }, .{ .imm32 = 0xFFFFFFF6 }) // move    L4, #$FFFFFFF6 ; -10
        .op("move", .{ .reg_l = c_l5 }, .{ .imm32 = 3 }) // move    L5, #$3
        .op("divs", .{ .reg_l = c_l4 }, .{ .reg_l = c_l5 }) // divs    L4, L5
        .op("ergl", str("DIVS_L"), .{ .reg_l = c_l4 }) // ergl    "DIVS_L", L4   ; -3
        .op("ergl", str("DIVS_L_REM"), .{ .reg_l = c_l5 }); // ergl  "DIVS_L_REM", L5 ; -1
    flagsResult(&a, str("DIVS_L_FLAGS"));
    _ = a.op("move", .{ .reg_l = c_l4 }, .{ .imm32 = 0xFFFFFFF9 }) // move    L4, #$FFFFFFF9 ; -7
        .op("divs", .{ .reg_l = c_l4 }, .{ .imm8 = 2 }) // divs    L4, #$2.B      ; no remainder stored
        .op("ergl", str("DIVS_L_IMM"), .{ .reg_l = c_l4 }) // ergl    "DIVS_L_IMM", L4 ; -3
        .op("move", .{ .reg_ab = c_b0 }, .{ .imm8 = 0xC8 }) // move    B0, #$C8       ; 200
        .op("move", .{ .reg_l = c_l5 }, .{ .imm32 = 0xFFFFFFFF }) // move    L5, #$FFFFFFFF ; -1
        .op("divs", .{ .reg_ab = c_b0 }, .{ .reg_l = c_l5 }) // divs    B0, L5         ; -200 does not fit a byte
        .op("ergb", str("DIVS_B_BY_L"), .{ .reg_ab = c_b0 }) // ergb    "DIVS_B_BY_L", B0
        .op("ergl", str("DIVS_B_BY_L_REM"), .{ .reg_l = c_l5 }); // ergl "DIVS_B_BY_L_REM", L5
    flagsResult(&a, str("DIVS_B_BY_L_FLAGS"));
    _ = a.op("move", .{ .reg_i = c_i4 }, .{ .imm16 = 0x8000 }) // move    I4, #$8000     ; 32768 zero-extended
        .op("move", .{ .reg_l = c_l5 }, .{ .imm32 = 0xFFFFFFFF }) // move    L5, #$FFFFFFFF
        .op("divs", .{ .reg_i = c_i4 }, .{ .reg_l = c_l5 }) // divs    I4, L5
        .op("ergw", str("DIVS_I_BY_L"), .{ .reg_i = c_i4 }); // ergw    "DIVS_I_BY_L", I4
    flagsResult(&a, str("DIVS_I_BY_L_FLAGS"));
    _ = a.op("move", .{ .reg_ab = c_b0 }, .{ .imm8 = 0xFE }) // move    B0, #$FE       ; -2
        .op("move", .{ .reg_ab = c_idx }, .{ .imm8 = 0x03 }) // move    B1, #$3
        .op("mult", .{ .reg_ab = c_b0 }, .{ .reg_ab = c_idx }) // mult    B0, B1         ; -6
        .op("ergb", str("MULT_B"), .{ .reg_ab = c_b0 }) // ergb    "MULT_B", B0
        .op("ergb", str("MULT_B_HIGH"), .{ .reg_ab = c_idx }); // ergb "MULT_B_HIGH", B1
    flagsResult(&a, str("MULT_B_FLAGS"));
    _ = a.op("move", .{ .reg_ab = c_b0 }, .{ .imm8 = 0x7F }) // move    B0, #$7F
        .op("move", .{ .reg_ab = c_idx }, .{ .imm8 = 0x7F }) // move    B1, #$7F
        .op("mult", .{ .reg_ab = c_b0 }, .{ .reg_ab = c_idx }) // mult    B0, B1         ; $3F01
        .op("ergb", str("MULT_B_WIDE"), .{ .reg_ab = c_b0 }) // ergb    "MULT_B_WIDE", B0
        .op("ergb", str("MULT_B_WIDE_HIGH"), .{ .reg_ab = c_idx }) // ergb "MULT_B_WIDE_HIGH", B1
        .op("move", .{ .reg_i = c_i4 }, .{ .imm16 = 0x8000 }) // move    I4, #$8000     ; -32768
        .op("move", .{ .reg_i = c_i5 }, .{ .imm16 = 0x0002 }) // move    I5, #$2
        .op("mult", .{ .reg_i = c_i4 }, .{ .reg_i = c_i5 }) // mult    I4, I5         ; -65536
        .op("ergw", str("MULT_I"), .{ .reg_i = c_i4 }) // ergw    "MULT_I", I4
        .op("ergw", str("MULT_I_HIGH"), .{ .reg_i = c_i5 }); // ergw    "MULT_I_HIGH", I5
    flagsResult(&a, str("MULT_I_FLAGS"));
    _ = a.op("move", .{ .reg_l = c_l4 }, .{ .imm32 = 0x10000 }) // move    L4, #$10000
        .op("move", .{ .reg_l = c_l5 }, .{ .imm32 = 0x10000 }) // move    L5, #$10000
        .op("mult", .{ .reg_l = c_l4 }, .{ .reg_l = c_l5 }) // mult    L4, L5         ; 2^32: wraps to 0
        .op("ergl", str("MULT_L"), .{ .reg_l = c_l4 }) // ergl    "MULT_L", L4
        .op("ergl", str("MULT_L_HIGH"), .{ .reg_l = c_l5 }); // ergl    "MULT_L_HIGH", L5
    flagsResult(&a, str("MULT_L_FLAGS"));
    _ = a.op("move", .{ .reg_l = c_l4 }, .{ .imm32 = 0xFFFFFFFE }) // move    L4, #$FFFFFFFE ; -2
        .op("move", .{ .reg_l = c_l5 }, .{ .imm32 = 3 }) // move    L5, #$3
        .op("mult", .{ .reg_l = c_l4 }, .{ .reg_l = c_l5 }) // mult    L4, L5         ; -6
        .op("ergl", str("MULT_L_NEG"), .{ .reg_l = c_l4 }) // ergl    "MULT_L_NEG", L4
        .op("ergl", str("MULT_L_NEG_HIGH"), .{ .reg_l = c_l5 }) // ergl "MULT_L_NEG_HIGH", L5
        .op("move", .{ .reg_ab = c_b0 }, .{ .imm8 = 0xFE }) // move    B0, #$FE
        .op("mult", .{ .reg_ab = c_b0 }, .{ .imm8 = 0x03 }) // mult    B0, #$3        ; no high part stored
        .op("ergb", str("MULT_B_IMM"), .{ .reg_ab = c_b0 }); // ergb    "MULT_B_IMM", B0
    return end(&a);
}

/// Arithmetic. The one quotient Int32 division cannot hold, MinValue / -1: upstream's divs catches
/// the exception and, since EDIABAS 7.6, raises BIP-0007 whatever the trap mask.
fn coreDivsErr(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("settmr", .{ .imm32 = 0xFFFFFFFF }, .none) // settmr  #$FFFFFFFF     ; every bit masked
        .op("move", .{ .reg_l = c_l4 }, .{ .imm32 = 0x80000000 }) // move    L4, #$80000000
        .op("move", .{ .reg_l = c_l5 }, .{ .imm32 = 0xFFFFFFFF }) // move    L5, #$FFFFFFFF ; -1
        .op("divs", .{ .reg_l = c_l4 }, .{ .reg_l = c_l5 }) // divs    L4, L5         ; the job ends here
        .op("ergl", str("AFTER_DIVS"), .{ .reg_l = c_l4 }); // ergl    "AFTER_DIVS", L4 ; never stored
    return end(&a);
}

/// Arithmetic. Division by zero: BIP-0007, raised whatever the trap mask.
fn coreDiv0(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("settmr", .{ .imm32 = 0xFFFFFFFF }, .none) // settmr  #$FFFFFFFF     ; every bit masked
        .op("move", .{ .reg_ab = c_b0 }, .{ .imm8 = 5 }) // move    B0, #$5
        .op("move", .{ .reg_ab = c_idx }, .{ .imm8 = 0 }) // move    B1, #$0
        .op("divs", .{ .reg_ab = c_b0 }, .{ .reg_ab = c_idx }) // divs    B0, B1         ; the job ends here
        .op("ergb", str("AFTER_DIV0"), .{ .reg_ab = c_b0 }); // ergb    "AFTER_DIV0", B0 ; never stored
    return end(&a);
}

const FloatValue = struct { tag: []const u8, text: ?[]const u8 };

/// Conversions and floats. flt2a of each value at precisions 1, 4, 8 and 15 (17 only for the
/// zeros, which return before Math.Round; see CORE_FLOATS_ERR); flt2fix of 2.5, -2.5, 2^32, -1 and
/// of NaN and the infinities made by fdiv (BIP-0011 masked); fix2flt of each operand width;
/// fadd, fmul, fcomp (flags; a NaN sets carry); flt2y4, flt2y8 and back.
fn coreFloats(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    const f0 = reg.F0;
    const f1 = reg.F1;
    const f2 = reg.F2;
    const f3 = reg.F3;
    _ = a.op("settmr", .{ .imm32 = 1 << bip_0011_bit }, .none); // settmr  #$100          ; BIP-0011 does not end the job
    const values = [_]FloatValue{
        .{ .tag = "ZERO", .text = "0" },
        .{ .tag = "NEG_ZERO", .text = "-0" },
        .{ .tag = "TENTH", .text = "0.1" },
        .{ .tag = "THIRD", .text = null },
        .{ .tag = "N123456_789", .text = "123456.789" },
        .{ .tag = "E15", .text = "1e15" },
        .{ .tag = "E16", .text = "1e16" },
        .{ .tag = "E_M5", .text = "1e-5" },
        .{ .tag = "E_M7", .text = "1e-7" },
        .{ .tag = "E20", .text = "1e20" },
        .{ .tag = "NEG_1_5E300", .text = "-1.5e300" },
    };
    for (values) |v| {
        if (v.text) |t| {
            _ = a.op("a2flt", .{ .reg_s = f0 }, .{ .imm_str = std.fmt.allocPrint(arena, "{s}\x00", .{t}) catch @panic("out of memory") }); // a2flt F0, "text"
        } else {
            _ = a.op("fix2flt", .{ .reg_s = f0 }, .{ .imm8 = 1 }) // fix2flt F0, #$1.B
                .op("fix2flt", .{ .reg_s = f1 }, .{ .imm8 = 3 }) // fix2flt F1, #$3.B
                .op("fdiv", .{ .reg_s = f0 }, .{ .reg_s = f1 }); // fdiv    F0, F1         ; 1/3
        }
        _ = a.op("ergr", name(arena, "V_{s}", .{v.tag}), .{ .reg_s = f0 }); // ergr "V_tag", F0
        const zero = std.mem.endsWith(u8, v.tag, "ZERO");
        for ([_]u8{ 1, 4, 8, 15, 17 }) |p| {
            if (p == 17 and !zero) continue;
            _ = a.op("setflt", .{ .imm8 = p }, .none) // setflt  #p
                .op("flt2a", .{ .reg_s = reg.S1 }, .{ .reg_s = f0 }) // flt2a   S1, F0
                .op("ergs", name(arena, "FLT2A_{s}_P{d}", .{ v.tag, p }), .{ .reg_s = reg.S1 }); // ergs "FLT2A_tag_Pp", S1
        }
    }

    // flt2fix
    for ([_]FloatValue{
        .{ .tag = "2_5", .text = "2.5" },
        .{ .tag = "NEG_2_5", .text = "-2.5" },
        .{ .tag = "2P32", .text = "4294967296.0" },
        .{ .tag = "NEG_1", .text = "-1.0" },
    }) |v| {
        _ = a.op("a2flt", .{ .reg_s = f2 }, .{ .imm_str = std.fmt.allocPrint(arena, "{s}\x00", .{v.text.?}) catch @panic("out of memory") }) // a2flt F2, "text"
            .op("flt2fix", .{ .reg_l = c_l4 }, .{ .reg_s = f2 }) // flt2fix L4, F2
            .op("ergd", name(arena, "FLT2FIX_{s}", .{v.tag}), .{ .reg_l = c_l4 }); // ergd "FLT2FIX_tag", L4
        flagsResult(&a, name(arena, "FLT2FIX_{s}_FLAGS", .{v.tag}));
    }
    _ = a.op("fix2flt", .{ .reg_s = f2 }, .{ .imm8 = 0 }) // fix2flt F2, #$0.B
        .op("fix2flt", .{ .reg_s = f3 }, .{ .imm8 = 0 }) // fix2flt F3, #$0.B
        .op("fdiv", .{ .reg_s = f2 }, .{ .reg_s = f3 }); // fdiv    F2, F3         ; NaN: BIP-0011, masked
    probe(&a, str("FDIV_NAN_TRAP"), "jt", .{ .imm8 = bip_0011_bit }); // 1
    _ = a.op("clrt", .none, .none) // clrt
        .op("ergr", str("FDIV_NAN"), .{ .reg_s = f2 }) // ergr    "FDIV_NAN", F2
        .op("flt2fix", .{ .reg_l = c_l4 }, .{ .reg_s = f2 }) // flt2fix L4, F2
        .op("ergd", str("FLT2FIX_NAN"), .{ .reg_l = c_l4 }); // ergd    "FLT2FIX_NAN", L4
    _ = a.op("clrc", .none, .none) // clrc
        .op("fcomp", .{ .reg_s = f2 }, .{ .reg_s = f2 }); // fcomp   F2, F2         ; NaN: carry set, not equal
    flagsResult(&a, str("FCOMP_NAN_FLAGS"));
    _ = a.op("fix2flt", .{ .reg_s = f2 }, .{ .imm8 = 1 }) // fix2flt F2, #$1.B
        .op("fdiv", .{ .reg_s = f2 }, .{ .reg_s = f3 }) // fdiv    F2, F3         ; +inf
        .op("ergr", str("FDIV_INF"), .{ .reg_s = f2 }) // ergr    "FDIV_INF", F2
        .op("flt2fix", .{ .reg_l = c_l4 }, .{ .reg_s = f2 }) // flt2fix L4, F2
        .op("ergd", str("FLT2FIX_INF"), .{ .reg_l = c_l4 }) // ergd    "FLT2FIX_INF", L4
        .op("fix2flt", .{ .reg_s = f2 }, .{ .imm8 = 0xFF }) // fix2flt F2, #$FF.B      ; -1
        .op("fdiv", .{ .reg_s = f2 }, .{ .reg_s = f3 }) // fdiv    F2, F3         ; -inf
        .op("ergr", str("FDIV_NEG_INF"), .{ .reg_s = f2 }) // ergr    "FDIV_NEG_INF", F2
        .op("flt2fix", .{ .reg_l = c_l4 }, .{ .reg_s = f2 }) // flt2fix L4, F2
        .op("ergd", str("FLT2FIX_NEG_INF"), .{ .reg_l = c_l4 }) // ergd "FLT2FIX_NEG_INF", L4
        .op("clrt", .none, .none); // clrt

    // fix2flt: the operand's own width, signed.
    _ = a.op("fix2flt", .{ .reg_s = f2 }, .{ .imm8 = 0xFF }) // fix2flt F2, #$FF.B
        .op("ergr", str("FIX2FLT_IMM8"), .{ .reg_s = f2 }) // ergr    "FIX2FLT_IMM8", F2 ; -1
        .op("fix2flt", .{ .reg_s = f2 }, .{ .imm16 = 0x8000 }) // fix2flt F2, #$8000.I
        .op("ergr", str("FIX2FLT_IMM16"), .{ .reg_s = f2 }) // ergr    "FIX2FLT_IMM16", F2 ; -32768
        .op("fix2flt", .{ .reg_s = f2 }, .{ .imm32 = 0x80000000 }) // fix2flt F2, #$80000000.L
        .op("ergr", str("FIX2FLT_IMM32"), .{ .reg_s = f2 }) // ergr    "FIX2FLT_IMM32", F2
        .op("move", .{ .reg_ab = c_b0 }, .{ .imm8 = 0x80 }) // move    B0, #$80
        .op("fix2flt", .{ .reg_s = f2 }, .{ .reg_ab = c_b0 }) // fix2flt F2, B0
        .op("ergr", str("FIX2FLT_B"), .{ .reg_s = f2 }) // ergr    "FIX2FLT_B", F2 ; -128
        .op("move", .{ .reg_l = c_l4 }, .{ .imm32 = 0x7FFFFFFF }) // move    L4, #$7FFFFFFF
        .op("fix2flt", .{ .reg_s = f2 }, .{ .reg_l = c_l4 }) // fix2flt F2, L4
        .op("ergr", str("FIX2FLT_L"), .{ .reg_s = f2 }); // ergr    "FIX2FLT_L", F2

    // fadd, fmul, fcomp on 1/3 and 0.1.
    _ = a.op("fix2flt", .{ .reg_s = f1 }, .{ .imm8 = 1 }) // fix2flt F1, #$1.B
        .op("fix2flt", .{ .reg_s = f2 }, .{ .imm8 = 3 }) // fix2flt F2, #$3.B
        .op("fdiv", .{ .reg_s = f1 }, .{ .reg_s = f2 }) // fdiv    F1, F2         ; 1/3
        .op("a2flt", .{ .reg_s = f2 }, str("0.1")) // a2flt   F2, "0.1"
        .op("fadd", .{ .reg_s = f2 }, .{ .reg_s = f1 }) // fadd    F2, F1
        .op("ergr", str("FADD"), .{ .reg_s = f2 }) // ergr    "FADD", F2
        .op("a2flt", .{ .reg_s = f2 }, str("0.1")) // a2flt   F2, "0.1"
        .op("fmul", .{ .reg_s = f2 }, .{ .reg_s = f1 }) // fmul    F2, F1
        .op("ergr", str("FMUL"), .{ .reg_s = f2 }) // ergr    "FMUL", F2
        .op("a2flt", .{ .reg_s = f2 }, str("1e200")) // a2flt   F2, "1e200"
        .op("fmul", .{ .reg_s = f2 }, .{ .reg_s = f2 }); // fmul    F2, F2         ; +inf: BIP-0011, masked
    probe(&a, str("FMUL_INF_TRAP"), "jt", .{ .imm8 = bip_0011_bit }); // 1
    _ = a.op("clrt", .none, .none) // clrt
        .op("ergr", str("FMUL_INF"), .{ .reg_s = f2 }) // ergr    "FMUL_INF", F2
        .op("a2flt", .{ .reg_s = f2 }, str("1e308")) // a2flt   F2, "1e308"
        .op("fadd", .{ .reg_s = f2 }, .{ .reg_s = f2 }) // fadd    F2, F2         ; +inf: BIP-0011, masked
        .op("ergr", str("FADD_INF"), .{ .reg_s = f2 }); // ergr    "FADD_INF", F2
    probe(&a, str("FADD_INF_TRAP"), "jt", .{ .imm8 = bip_0011_bit }); // 1
    _ = a.op("clrt", .none, .none) // clrt
        .op("a2flt", .{ .reg_s = f2 }, str("0.1")) // a2flt   F2, "0.1"
        .op("setc", .none, .none) // setc
        .op("fcomp", .{ .reg_s = f2 }, .{ .reg_s = f1 }); // fcomp   F2, F1         ; less; carry left alone
    flagsResult(&a, str("FCOMP_LESS_FLAGS"));
    _ = a.op("clrc", .none, .none) // clrc
        .op("fcomp", .{ .reg_s = f1 }, .{ .reg_s = f2 }); // fcomp   F1, F2         ; greater
    flagsResult(&a, str("FCOMP_GREATER_FLAGS"));
    _ = a.op("clrc", .none, .none) // clrc
        .op("fcomp", .{ .reg_s = f1 }, .{ .reg_s = f1 }); // fcomp   F1, F1         ; equal
    flagsResult(&a, str("FCOMP_EQUAL_FLAGS"));

    // flt2y4, flt2y8 and back: 1/3, and 1e300, which a single holds as +inf.
    _ = a.op("a2flt", .{ .reg_s = f3 }, str("1e300")) // a2flt   F3, "1e300"
        .op("flt2y4", .{ .idx_imm = .{ .r = reg.S2, .idx = 0 } }, .{ .reg_s = f1 }) // flt2y4  S2[#0], F1
        .op("flt2y4", .{ .idx_imm = .{ .r = reg.S2, .idx = 4 } }, .{ .reg_s = f3 }) // flt2y4  S2[#4], F3
        .op("ergy", str("FLT2Y4"), .{ .reg_s = reg.S2 }) // ergy    "FLT2Y4", S2
        .op("y42flt", .{ .reg_s = f0 }, .{ .reg_s = reg.S2 }) // y42flt  F0, S2
        .op("ergr", str("Y42FLT"), .{ .reg_s = f0 }) // ergr    "Y42FLT", F0
        .op("y42flt", .{ .reg_s = f0 }, .{ .idx_imm = .{ .r = reg.S2, .idx = 4 } }) // y42flt  F0, S2[#4]
        .op("ergr", str("Y42FLT_INF"), .{ .reg_s = f0 }) // ergr    "Y42FLT_INF", F0
        .op("y42flt", .{ .reg_s = f0 }, bytesArg("\x00\x00\xC0\x7F")) // y42flt  F0, {00 00 C0 7F}
        .op("ergr", str("Y42FLT_NAN"), .{ .reg_s = f0 }) // ergr    "Y42FLT_NAN", F0
        .op("flt2y8", .{ .idx_imm = .{ .r = reg.S3, .idx = 0 } }, .{ .reg_s = f1 }) // flt2y8  S3[#0], F1
        .op("flt2y8", .{ .idx_imm = .{ .r = reg.S3, .idx = 8 } }, .{ .reg_s = f3 }) // flt2y8  S3[#8], F3
        .op("ergy", str("FLT2Y8"), .{ .reg_s = reg.S3 }) // ergy    "FLT2Y8", S3
        .op("y82flt", .{ .reg_s = f0 }, .{ .reg_s = reg.S3 }) // y82flt  F0, S3
        .op("ergr", str("Y82FLT"), .{ .reg_s = f0 }) // ergr    "Y82FLT", F0
        .op("y82flt", .{ .reg_s = f0 }, .{ .idx_imm = .{ .r = reg.S3, .idx = 8 } }) // y82flt  F0, S3[#8]
        .op("ergr", str("Y82FLT_1E300"), .{ .reg_s = f0 }); // ergr    "Y82FLT_1E300", F0
    return end(&a);
}

/// Conversions. flt2a at precision 17 of a value that is not zero: Math.Round takes at most 15
/// digits, so RoundToSignificantDigits throws and the job fails.
fn coreFloatsErr(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("a2flt", .{ .reg_s = reg.F0 }, str("0.1")) // a2flt   F0, "0.1"
        .op("setflt", .{ .imm8 = 17 }, .none) // setflt  #17
        .op("flt2a", .{ .reg_s = reg.S1 }, .{ .reg_s = reg.F0 }) // flt2a   S1, F0         ; the job ends here
        .op("ergs", str("FLT2A_TENTH_P17"), .{ .reg_s = reg.S1 }); // ergs "FLT2A_TENTH_P17", S1 ; never stored
    return end(&a);
}

/// Conversions. a2fix's parse (StringToValue) and its clamp: below Int32.MinValue to MinValue,
/// above Int32.MaxValue to $FFFFFFFF.
fn coreA2fix(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    const cases = [_]struct { tag: []const u8, text: []const u8 }{
        .{ .tag = "INT32_MAX", .text = "2147483647" },
        .{ .tag = "INT32_MAX_P1", .text = "2147483648" },
        .{ .tag = "2P32", .text = "4294967296" },
        .{ .tag = "INT32_MIN_M1", .text = "-2147483649" },
        .{ .tag = "HEX_7FFFFFFF", .text = "0x7FFFFFFF" },
        .{ .tag = "HEX_FFFFFFFF", .text = "0xFFFFFFFF" },
        .{ .tag = "BIN_101", .text = "0y101" },
        .{ .tag = "SPACED_12", .text = " 12 " },
        .{ .tag = "12ABC", .text = "12abc" },
        .{ .tag = "EMPTY", .text = "" },
    };
    for (cases) |c| {
        _ = a.op("a2fix", .{ .reg_l = c_l4 }, .{ .imm_str = std.fmt.allocPrint(arena, "{s}\x00", .{c.text}) catch @panic("out of memory") }) // a2fix L4, "text"
            .op("ergl", name(arena, "A2FIX_{s}", .{c.tag}), .{ .reg_l = c_l4 }); // ergl "A2FIX_tag", L4
    }
    return end(&a);
}

/// Conversions. hex2y of odd-length (the last digit dropped), non-hex (nothing; carry still
/// cleared, as HexToByteArray catches its own exception and hex2y's catch never runs), lower-case
/// and empty text; a2y with separators (an empty field is zeros, one per character
/// and one more), text cut at the first character that is not a digit, a-f, space, ',' or ';',
/// and a field over a byte (it stops there); y2bcd with nibbles above 9 ('*'); y2hex.
fn coreBytes(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    const hex = [_]struct { tag: []const u8, text: []const u8 }{
        .{ .tag = "ODD", .text = "1A2B3" },
        .{ .tag = "NOT_HEX", .text = "12ZZ" },
        .{ .tag = "LOWER", .text = "abcd" },
        .{ .tag = "EMPTY", .text = "" },
    };
    for (hex) |c| {
        _ = a.op("setc", .none, .none) // setc                   ; hex2y clears it, even for text that is not hex
            .op("hex2y", .{ .reg_s = reg.S1 }, .{ .imm_str = std.fmt.allocPrint(arena, "{s}\x00", .{c.text}) catch @panic("out of memory") }) // hex2y S1, "text"
            .op("ergy", name(arena, "HEX2Y_{s}", .{c.tag}), .{ .reg_s = reg.S1 }); // ergy "HEX2Y_tag", S1
        flagsResult(&a, name(arena, "HEX2Y_{s}_FLAGS", .{c.tag}));
    }
    const a2y = [_]struct { tag: []const u8, text: []const u8 }{
        .{ .tag = "SEPARATORS", .text = "12 34,56;78" },
        .{ .tag = "EMPTY_FIELD", .text = "12,,34" },
        .{ .tag = "SPACES_FIELD", .text = "1,  ,2" },
        .{ .tag = "CUT", .text = "12 xyz" },
        .{ .tag = "OVER_A_BYTE", .text = "1 123 4" },
        .{ .tag = "EMPTY", .text = "" },
    };
    for (a2y) |c| {
        _ = a.op("a2y", .{ .reg_s = reg.S2 }, .{ .imm_str = std.fmt.allocPrint(arena, "{s}\x00", .{c.text}) catch @panic("out of memory") }) // a2y S2, "text"
            .op("ergy", name(arena, "A2Y_{s}", .{c.tag}), .{ .reg_s = reg.S2 }); // ergy "A2Y_tag", S2
    }
    _ = a.op("y2bcd", .{ .reg_s = reg.S3 }, bytesArg("\x12\x3A\xF9\xA0")) // y2bcd   S3, {12 3A F9 A0}
        .op("ergs", str("Y2BCD"), .{ .reg_s = reg.S3 }) // ergs    "Y2BCD", S3    ; "123**9*0"
        .op("y2hex", .{ .reg_s = reg.S4 }, bytesArg("\x00\xAB\xFF")) // y2hex   S4, {00 AB FF}
        .op("ergs", str("Y2HEX"), .{ .reg_s = reg.S4 }) // ergs    "Y2HEX", S4    ; "00ABFF"
        .op("y2hex", .{ .reg_s = reg.S4 }, bytesArg("")) // y2hex   S4, {}
        .op("ergy", str("Y2HEX_EMPTY"), .{ .reg_s = reg.S4 }); // ergy    "Y2HEX_EMPTY", S4
    return end(&a);
}

/// fix_core.prg: the plan-2 opcodes upstream's own test jobs do not reach, and their quirks.
pub fn fixCore(arena: std.mem.Allocator) []u8 {
    var b: SgbdBuilder = .init(arena);
    return b.info("ECU:FIX_CORE\nORIGIN:bimmer-bridge ediabasd/src/testing/fixtures.zig\n")
        .job("INITIALISIERUNG", "JOBCOMMENT:Sets DONE\n", initialisierung(arena))
        .job("CORE_MISC", "JOBCOMMENT:Core: nop, swap, the trap mask and trap bits read with jt and jnt\n", coreMisc(arena))
        .job("CORE_MISC_ERR", "JOBCOMMENT:Core: break unmasked ends the job\n", coreMiscErr(arena))
        .job("CORE_STRINGS", "JOBCOMMENT:Strings: compare, length, cut, erase, paste, reverse, tokens, concatenation\n", coreStrings(arena))
        .job("CORE_INDEXED", "JOBCOMMENT:Strings: move with each indexed mode, stale bytes, the register capacity\n", coreIndexed(arena))
        .job("CORE_SHIFTS", "JOBCOMMENT:Arithmetic: lsl, lsr, asl, asr by 0 to 33 and -1 on B, I and L\n", coreShifts(arena))
        .job("CORE_DIVS", "JOBCOMMENT:Arithmetic: divs and mult with negative operands on B, I and L\n", coreDivs(arena))
        .job("CORE_DIVS_ERR", "JOBCOMMENT:Arithmetic: divs of MinValue by -1 ends the job\n", coreDivsErr(arena))
        .job("CORE_DIV0", "JOBCOMMENT:Arithmetic: divs by zero ends the job\n", coreDiv0(arena))
        .job("CORE_FLOATS", "JOBCOMMENT:Conversions: flt2a at each precision, flt2fix, fix2flt, float arithmetic, float bytes\n", coreFloats(arena))
        .job("CORE_FLOATS_ERR", "JOBCOMMENT:Conversions: flt2a at precision 17 fails\n", coreFloatsErr(arena))
        .job("CORE_A2FIX", "JOBCOMMENT:Conversions: a2fix's parse and clamp\n", coreA2fix(arena))
        .job("CORE_BYTES", "JOBCOMMENT:Conversions: hex2y, a2y, y2bcd, y2hex\n", coreBytes(arena))
        .build();
}

// fix_host.prg, fix_iface.prg and fix_clock.prg (plan 3): the host opcodes no coverage job runs.
// Each job stores what it read as results, so the record shows it. Registers as fix_core's.

/// Whether `etag` jumps for `tag`, as a result: 1 jumped (the results request does not name the
/// tag), 0 not. etag's first operand is near: relative to the next instruction.
///   move BF, #1 ; etag over, tag ; move BF, #0 ; over: ergb result, BF
fn etagProbe(a: *Asm, result: best_asm.Arg, tag: best_asm.Arg) void {
    var skipped: Asm = .init(a.arena);
    const not_taken = skipped.op("move", .{ .reg_ab = c_probe }, .{ .imm8 = 0 }).bytes();
    _ = a.op("move", .{ .reg_ab = c_probe }, .{ .imm8 = 1 }) // move    BF, #1
        .op("etag", .{ .imm32 = @intCast(not_taken.len) }, tag) // etag    over, tag
        .op("move", .{ .reg_ab = c_probe }, .{ .imm8 = 0 }) // move    BF, #0
        .op("ergb", result, .{ .reg_ab = c_probe }); // over: ergb result, BF
}

/// Results: etag (Ops:990) jumps only when the job has a results request that does not name the
/// tag (upper-cased first). Run once without a request (no jump) and once with
/// `WANTED;ETAG_WANTED;ETAG_WANTED_LOWER;ETAG_UNWANTED` (UNWANTED's etag jumps). The request
/// filters nothing itself: UNWANTED, stored anyway, is in the record either way.
fn hostEtag(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    etagProbe(&a, str("ETAG_WANTED"), str("WANTED")); // 0
    etagProbe(&a, str("ETAG_WANTED_LOWER"), str("wanted")); // 0: upper-cased before the lookup
    etagProbe(&a, str("ETAG_UNWANTED"), str("UNWANTED")); // 1 with the request, 0 without
    _ = a.op("ergb", str("WANTED"), .{ .imm8 = 1 }) // ergb    "WANTED", #1
        .op("ergb", str("UNWANTED"), .{ .imm8 = 1 }); // ergb    "UNWANTED", #1
    return end(&a);
}

/// Sets the overflow flag: $7F + 1 on a byte.
fn setOverflow(a: *Asm) void {
    _ = a.op("move", .{ .reg_ab = c_b0 }, .{ .imm8 = 0x7F }) // move    B0, #$7F
        .op("adds", .{ .reg_ab = c_b0 }, .{ .imm8 = 1 }); // adds    B0, #$1        ; V set
}

/// Env: the 9 plugin opcodes (Ops:1886 on), which EdiabasLib ignores. plink, plinkv, ppush,
/// ppushflt, ppushy and pjtsr only log; ppop stores 0, clears overflow and sets Z and S from 0;
/// ppopflt stores 0.0 and clears overflow (the other flags stay); ppopy stores an empty array.
/// Each pop's register and the overflow flag are dirtied first, so the change shows.
fn hostPlugin(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("plink", str("FIXPLUGIN"), .none) // plink   "FIXPLUGIN"
        .op("plinkv", str("FIXPLUGIN"), .{ .imm16 = 0x0102 }) // plinkv  "FIXPLUGIN", #$102.I
        .op("move", .{ .reg_l = c_l4 }, .{ .imm32 = 0x12345678 }) // move    L4, #$12345678
        .op("ppush", .{ .reg_l = c_l4 }, .none) // ppush   L4
        .op("a2flt", .{ .reg_s = reg.F1 }, str("1.5")) // a2flt   F1, "1.5"
        .op("ppushflt", .{ .reg_s = reg.F1 }, .none) // ppushflt F1
        .op("move", .{ .reg_s = reg.S1 }, str("ABC")) // move    S1, "ABC"
        .op("ppushy", .{ .reg_s = reg.S1 }, .none) // ppushy  S1
        .op("pjtsr", .{ .imm32 = 0 }, .none); // pjtsr   #$0.L
    setOverflow(&a);
    _ = a.op("ppop", .{ .reg_l = c_l4 }, .none); // ppop    L4             ; 0, V cleared, Z set
    flagsResult(&a, str("PPOP_FLAGS"));
    _ = a.op("ergl", str("PPOP"), .{ .reg_l = c_l4 }); // ergl    "PPOP", L4
    setOverflow(&a);
    _ = a.op("ppopflt", .{ .reg_s = reg.F1 }, .none); // ppopflt F1             ; 0.0, V cleared, S stays
    flagsResult(&a, str("PPOPFLT_FLAGS"));
    _ = a.op("ergr", str("PPOPFLT"), .{ .reg_s = reg.F1 }) // ergr    "PPOPFLT", F1
        .op("ppopy", .{ .reg_s = reg.S1 }, .none) // ppopy   S1             ; empty
        .op("ergy", str("PPOPY"), .{ .reg_s = reg.S1 }); // ergy    "PPOPY", S1
    return end(&a);
}

/// Env: wait (seconds) and waitex (milliseconds), each 0.
fn hostWait(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("wait", .{ .imm8 = 0 }, .none) // wait    #0
        .op("waitex", .{ .imm8 = 0 }, .none) // waitex  #0
        .op("ergb", str("WAITED"), .{ .imm8 = 1 }); // ergb    "WAITED", #1
    return end(&a);
}

/// The configuration properties HOST_CFG reads with cfgsg and cfgig: every one EdiabasNet's
/// constructor sets (Net:3233 to :3256, and EcuPath) but TracePath (a path) and IfhTrace (the
/// runner sets it to 3 to write the trace, so its value is the harness's); Interface and
/// IfhVersion (set with the interface, Net:3075); BipEcuFile (set at the job's start,
/// Net:5773); and two names nobody set: CompressTrace (set only under COMPRESS_TRACE, which
/// this build of EdiabasLib does not define) and FixNoSuchName.
const cfg_names = [_][]const u8{
    "EdiabasVersion",    "Simulation",       "BipDebugLevel", "ApiTrace",  "TraceBuffering",
    "IfhTraceBuffering", "AppendTrace",      "CompressTrace", "LockTrace", "CompatMode",
    "UbattHandling",     "IgnitionHandling", "ClampHandling", "RetryComm", "SystemResults",
    "TaskPriority",      "EdicApiHandle",    "EcuPath",       "Interface", "IfhVersion",
    "BipEcuFile",        "FixNoSuchName",
};

/// cfgsg and cfgig of one name, each into a register set beforehand, so a missing name (the
/// register left alone) shows: CFGSG_<NAME><suffix> and CFGIG_<NAME><suffix>. S1 is cleared first: move into a
/// longer string keeps its length, and the bytes past "unset" would be the last value's (the Ecu
/// folder's tail, which depends on where it is).
fn cfgRead(a: *Asm, comptime cfg: []const u8, comptime suffix: []const u8) void {
    var upper: [cfg.len]u8 = undefined;
    _ = std.ascii.upperString(&upper, cfg);
    _ = a.op("clear", .{ .reg_s = reg.S1 }, .none) // clear   S1
        .op("move", .{ .reg_s = reg.S1 }, str("unset")) // move    S1, "unset"
        .op("cfgsg", .{ .reg_s = reg.S1 }, str(cfg)) // cfgsg   S1, "name"
        .op("ergs", name(a.arena, "CFGSG_{s}{s}", .{ upper, suffix }), .{ .reg_s = reg.S1 }) // ergs "CFGSG_NAME", S1
        .op("move", .{ .reg_l = c_l4 }, .{ .imm32 = 0x7FFFFFFF }) // move    L4, #$7FFFFFFF
        .op("cfgig", .{ .reg_l = c_l4 }, str(cfg)) // cfgig   L4, "name"
        .op("ergl", name(a.arena, "CFGIG_{s}{s}", .{ upper, suffix }), .{ .reg_l = c_l4 }); // ergl "CFGIG_NAME", L4
}

/// Env: cfgsg and cfgig (Ops:391, :370) of each of cfg_names; Simulation is hidden from an SGBD
/// only while simulating (Net:3503). cfgis (Ops:384) of a new name and of CompatMode, each read
/// back, then CompatMode set back to 1 for the jobs after.
fn hostCfg(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    inline for (cfg_names) |cfg| cfgRead(&a, cfg, "");
    _ = a.op("cfgis", str("FixHostNew"), .{ .imm16 = 42 }); // cfgis   "FixHostNew", #42
    cfgRead(&a, "FixHostNew", "_SET");
    _ = a.op("cfgis", str("CompatMode"), .{ .imm8 = 0 }); // cfgis   "CompatMode", #0
    cfgRead(&a, "CompatMode", "_SET");
    _ = a.op("cfgis", str("CompatMode"), .{ .imm8 = 1 }); // cfgis   "CompatMode", #1
    return end(&a);
}

/// Results: ergsysi (Ops:597) with a plain name stores an integer system result (set 0);
/// "!INITIALISIERUNG" is the tail's (TEST_ERGSYI_FLAGS).
fn hostSysres(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("ergsysi", str("FIX_SYSRES"), .{ .imm16 = 7 }) // ergsysi "FIX_SYSRES", #7
        .op("ergb", str("DONE"), .{ .imm8 = 1 }); // ergb    "DONE", #1
    return end(&a);
}

/// Results: the same name twice in a set (the later value, in the earlier position), two names
/// that differ only in case (one name: SetResultData upper-cases it), and an enewset on an empty
/// set between two that are not (no set added).
fn hostResults(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("ergl", str("SAME"), .{ .imm8 = 1 }) // ergl    "SAME", #1
        .op("ergl", str("OTHER"), .{ .imm8 = 2 }) // ergl    "OTHER", #2
        .op("ergl", str("SAME"), .{ .imm8 = 3 }) // ergl    "SAME", #3
        .op("ergl", str("Mixed"), .{ .imm8 = 4 }) // ergl    "Mixed", #4
        .op("ergl", str("MIXED"), .{ .imm8 = 5 }) // ergl    "MIXED", #5
        .op("enewset", .none, .none) // enewset
        .op("enewset", .none, .none) // enewset                ; the set is empty: nothing added
        .op("ergl", str("NEXT"), .{ .imm8 = 6 }); // ergl    "NEXT", #6
    return end(&a);
}

/// fix_host.prg: the result, plugin, wait and config opcodes no coverage job runs.
pub fn fixHost(arena: std.mem.Allocator) []u8 {
    var b: SgbdBuilder = .init(arena);
    return b.info("ECU:FIX_HOST\nORIGIN:bimmer-bridge ediabasd/src/testing/fixtures.zig\n")
        .job("INITIALISIERUNG", "JOBCOMMENT:Sets DONE\n", initialisierung(arena))
        .job("HOST_ETAG", "JOBCOMMENT:Results: etag jumping and not, with and without a results request\n", hostEtag(arena))
        .job("HOST_PLUGIN", "JOBCOMMENT:Env: the 9 plugin opcodes, each pop's register and overflow dirtied first\n", hostPlugin(arena))
        .job("HOST_WAIT", "JOBCOMMENT:Env: wait 0 and waitex 0\n", hostWait(arena))
        .job("HOST_CFG", "JOBCOMMENT:Env: cfgsg and cfgig of the defaults and of a missing name; cfgis of a new name and of CompatMode\n", hostCfg(arena))
        .job("HOST_SYSRES", "JOBCOMMENT:Results: ergsysi with a plain name, a system result in set 0\n", hostSysres(arena))
        .job("HOST_RESULTS", "JOBCOMMENT:Results: a name twice, names that differ in case, enewset on an empty set\n", hostResults(arena))
        .build();
}

/// IFH-0056 (the interface is not connected) is in no trap-bit entry: SetError gives it bit 0,
/// which jt reads back as #32.
const ifh_bit0 = 32;

/// The start of every IFACE_* job: IFH-0056 masked, so an unconnected interface's error leaves
/// its bit for a probe and the job goes on; then xconnect (Ops:2848: on offline it connects
/// nothing, on capture it connects).
fn ifaceStart(a: *Asm) void {
    _ = a.op("settmr", .{ .imm32 = trap_bit0_mask }, .none) // settmr  #$1            ; IFH-0056 does not end the job
        .op("xconnect", .none, .none); // xconnect
}

/// After an interface opcode: whether it set IFH-0056 (bit 0, read as #32), then clrt.
fn ifhProbe(a: *Asm, result: best_asm.Arg) void {
    probe(a, result, "jt", .{ .imm8 = ifh_bit0 });
    _ = a.op("clrt", .none, .none); // clrt
}

/// Interface: the opcodes that end no job on offline or on capture. xtype and xvers (Ops:3230,
/// :3248), xreps (:3007) and xstopf (:3216) need a connected interface (offline: IFH-0056);
/// xhangup (:2880) disconnects, so the xtype after it is IFH-0056 on capture too.
fn ifaceConnect(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    ifaceStart(&a);
    _ = a.op("move", .{ .reg_s = reg.S1 }, str("unset")) // move    S1, "unset"
        .op("xtype", .{ .reg_s = reg.S1 }, .none) // xtype   S1
        .op("ergs", str("TYPE"), .{ .reg_s = reg.S1 }); // ergs    "TYPE", S1
    ifhProbe(&a, str("TYPE_IFH"));
    _ = a.op("move", .{ .reg_l = c_l4 }, .{ .imm32 = 0x7FFFFFFF }) // move    L4, #$7FFFFFFF
        .op("xvers", .{ .reg_l = c_l4 }, .none) // xvers   L4
        .op("ergl", str("VERSION"), .{ .reg_l = c_l4 }); // ergl    "VERSION", L4
    ifhProbe(&a, str("VERSION_IFH"));
    _ = a.op("xreps", .{ .imm8 = 3 }, .none); // xreps   #3
    ifhProbe(&a, str("REPS_IFH"));
    _ = a.op("xstopf", .none, .none); // xstopf
    ifhProbe(&a, str("STOPF_IFH"));
    _ = a.op("xhangup", .none, .none); // xhangup
    ifhProbe(&a, str("HANGUP_IFH"));
    _ = a.op("move", .{ .reg_s = reg.S1 }, str("unset")) // move    S1, "unset"
        .op("xtype", .{ .reg_s = reg.S1 }, .none) // xtype   S1             ; after xhangup
        .op("ergs", str("TYPE_AFTER_HANGUP"), .{ .reg_s = reg.S1 }); // ergs "TYPE_AFTER_HANGUP", S1
    ifhProbe(&a, str("TYPE_AFTER_HANGUP_IFH"));
    return end(&a);
}

/// Interface: xsetpar (Ops:3099) of the job's binary argument, run once per parameter block
/// (fixture-jobs.json): the element width from byte 1 (00 a word, 01 a long, FF a byte), and
/// each edge where upstream hands the interface an empty array (no block, one byte, a width byte
/// that is none of the three, a length that is not a multiple of the width). The capture
/// interface's calls file shows the array each run set.
fn ifaceSetpar(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    ifaceStart(&a);
    _ = a.op("pary", .{ .reg_s = reg.S1 }, .none) // pary    S1
        .op("xsetpar", .{ .reg_s = reg.S1 }, .none) // xsetpar S1
        .op("ergy", str("BLOCK"), .{ .reg_s = reg.S1 }); // ergy    "BLOCK", S1
    ifhProbe(&a, str("SETPAR_IFH"));
    return end(&a);
}

/// Interface: xawlen (Ops:2783) of the job's binary argument: an even length is read as signed
/// little-endian words, which the capture calls file shows (lastCommAnswerLen); an odd one throws
/// (on capture, which is connected; offline raises IFH-0056 first).
fn ifaceAwlen(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    ifaceStart(&a);
    _ = a.op("pary", .{ .reg_s = reg.S1 }, .none) // pary    S1
        .op("xawlen", .{ .reg_s = reg.S1 }, .none) // xawlen  S1
        .op("ergy", str("BLOCK"), .{ .reg_s = reg.S1 }); // ergy    "BLOCK", S1
    ifhProbe(&a, str("AWLEN_IFH"));
    return end(&a);
}

/// One interface opcode, after ifaceStart, with what it stores as a result and whether it set
/// IFH-0056. Each of these ends its job on offline or on capture (an interface member that
/// throws: OfflineInterface refuses KeyBytes, State, the voltages, ports, loop test, programming
/// voltage, SI relay, reset and boot; CaptureInterface stops at every transmit, reset, boot,
/// port, loop test, programming voltage and SI relay), so each has a job of its own.
const IfaceOp = struct { job: []const u8, comment: []const u8, mnemonic: []const u8, a0: best_asm.Arg, a1: best_asm.Arg, result: ?struct { erg: []const u8, arg: best_asm.Arg } };

const request = bytesArg("\x12\x34");

const iface_ops = [_]IfaceOp{
    .{ .job = "IFACE_XSEND", .comment = "xsend S2, {12 34} (Ops:3058)", .mnemonic = "xsend", .a0 = .{ .reg_s = reg.S2 }, .a1 = request, .result = .{ .erg = "ergy", .arg = .{ .reg_s = reg.S2 } } },
    .{ .job = "IFACE_XSENDF", .comment = "xsendf {12 34} (Ops:3084)", .mnemonic = "xsendf", .a0 = request, .a1 = .none, .result = null },
    .{ .job = "IFACE_XREQUF", .comment = "xrequf S2 (Ops:3021)", .mnemonic = "xrequf", .a0 = .{ .reg_s = reg.S2 }, .a1 = .none, .result = .{ .erg = "ergy", .arg = .{ .reg_s = reg.S2 } } },
    .{ .job = "IFACE_XRAW", .comment = "xraw S2, {12 34} (Ops:2983)", .mnemonic = "xraw", .a0 = .{ .reg_s = reg.S2 }, .a1 = request, .result = .{ .erg = "ergy", .arg = .{ .reg_s = reg.S2 } } },
    .{ .job = "IFACE_XKEYB", .comment = "xkeyb S2 (Ops:2914)", .mnemonic = "xkeyb", .a0 = .{ .reg_s = reg.S2 }, .a1 = .none, .result = .{ .erg = "ergy", .arg = .{ .reg_s = reg.S2 } } },
    .{ .job = "IFACE_XSTATE", .comment = "xstate S2 (Ops:3194)", .mnemonic = "xstate", .a0 = .{ .reg_s = reg.S2 }, .a1 = .none, .result = .{ .erg = "ergy", .arg = .{ .reg_s = reg.S2 } } },
    .{ .job = "IFACE_XBATT", .comment = "xbatt L4 (Ops:2812)", .mnemonic = "xbatt", .a0 = .{ .reg_l = c_l4 }, .a1 = .none, .result = .{ .erg = "ergl", .arg = .{ .reg_l = c_l4 } } },
    .{ .job = "IFACE_XIGNIT", .comment = "xignit L4 (Ops:2892)", .mnemonic = "xignit", .a0 = .{ .reg_l = c_l4 }, .a1 = .none, .result = .{ .erg = "ergl", .arg = .{ .reg_l = c_l4 } } },
    .{ .job = "IFACE_XLOOPT", .comment = "xloopt L4 (Ops:2936)", .mnemonic = "xloopt", .a0 = .{ .reg_l = c_l4 }, .a1 = .none, .result = .{ .erg = "ergl", .arg = .{ .reg_l = c_l4 } } },
    .{ .job = "IFACE_XGETPORT", .comment = "xgetport L4, #3 (Ops:2860)", .mnemonic = "xgetport", .a0 = .{ .reg_l = c_l4 }, .a1 = .{ .imm8 = 3 }, .result = .{ .erg = "ergl", .arg = .{ .reg_l = c_l4 } } },
    .{ .job = "IFACE_XSETPORT", .comment = "xsetport {03}, #1 (Ops:3156)", .mnemonic = "xsetport", .a0 = bytesArg("\x03"), .a1 = .{ .imm8 = 1 }, .result = null },
    .{ .job = "IFACE_XPROG", .comment = "xprog #5000 (Ops:2968)", .mnemonic = "xprog", .a0 = .{ .imm16 = 5000 }, .a1 = .none, .result = null },
    .{ .job = "IFACE_XSIRESET", .comment = "xsireset #100 (Ops:3179)", .mnemonic = "xsireset", .a0 = .{ .imm8 = 100 }, .a1 = .none, .result = null },
    .{ .job = "IFACE_XRESET", .comment = "xreset (Ops:3044)", .mnemonic = "xreset", .a0 = .none, .a1 = .none, .result = null },
    .{ .job = "IFACE_XBOOT", .comment = "xboot (Ops:2834)", .mnemonic = "xboot", .a0 = .none, .a1 = .none, .result = null },
};

/// One IfaceOp's job: the register it writes set first, the op, its result (the op's mnemonic,
/// upper-cased) and its IFH probe (<MNEMONIC>_IFH).
fn ifaceOne(arena: std.mem.Allocator, comptime op: IfaceOp) []const u8 {
    var upper: [op.mnemonic.len]u8 = undefined;
    _ = std.ascii.upperString(&upper, op.mnemonic);
    var a: Asm = .init(arena);
    ifaceStart(&a);
    _ = a.op("move", .{ .reg_s = reg.S2 }, str("unset")) // move    S2, "unset"
        .op("move", .{ .reg_l = c_l4 }, .{ .imm32 = 0x7FFFFFFF }) // move    L4, #$7FFFFFFF
        .op(op.mnemonic, op.a0, op.a1);
    if (op.result) |r| _ = a.op(r.erg, name(arena, "{s}", .{upper}), r.arg); // erg "MNEMONIC", register
    ifhProbe(&a, name(arena, "{s}_IFH", .{upper}));
    return end(&a);
}

/// fix_iface.prg: the 23 interface opcodes, under a trap mask that lets IFH-0056 pass, so each
/// opcode's error or answer becomes a result; on the offline and on the capture interface.
pub fn fixIface(arena: std.mem.Allocator) []u8 {
    var b: SgbdBuilder = .init(arena);
    _ = b.info("ECU:FIX_IFACE\nORIGIN:bimmer-bridge ediabasd/src/testing/fixtures.zig\n")
        .job("INITIALISIERUNG", "JOBCOMMENT:Sets DONE\n", initialisierung(arena))
        .job("IFACE_CONNECT", "JOBCOMMENT:Interface: xconnect, xtype, xvers, xreps, xstopf, xhangup, then xtype again\n", ifaceConnect(arena))
        .job("IFACE_SETPAR", "JOBCOMMENT:Interface: xsetpar of the binary argument\n", ifaceSetpar(arena))
        .job("IFACE_AWLEN", "JOBCOMMENT:Interface: xawlen of the binary argument\n", ifaceAwlen(arena));
    inline for (iface_ops) |op| {
        _ = b.job(op.job, "JOBCOMMENT:Interface: " ++ op.comment ++ ", which ends the job on offline or on capture\n", ifaceOne(arena, op));
    }
    return b.build();
}

/// Env: date, time and ticks (Ops:436, :2667, :2656) read the clock, so the run is recorded with
/// these results volatile and kept out of the trace files; their lengths are not volatile.
fn clockRead(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("date", .{ .reg_s = reg.S1 }, .none) // date    S1
        .op("ergy", str("DATE"), .{ .reg_s = reg.S1 }) // ergy    "DATE", S1     ; day, month, year % 100, week, weekday
        .op("slen", .{ .reg_l = c_l4 }, .{ .reg_s = reg.S1 }) // slen    L4, S1
        .op("ergl", str("DATE_LEN"), .{ .reg_l = c_l4 }) // ergl    "DATE_LEN", L4 ; 5
        .op("time", .{ .reg_s = reg.S2 }, .none) // time    S2
        .op("ergy", str("TIME"), .{ .reg_s = reg.S2 }) // ergy    "TIME", S2     ; hour, minute, second
        .op("slen", .{ .reg_l = c_l4 }, .{ .reg_s = reg.S2 }) // slen    L4, S2
        .op("ergl", str("TIME_LEN"), .{ .reg_l = c_l4 }) // ergl    "TIME_LEN", L4 ; 3
        .op("ticks", .{ .reg_l = c_l5 }, .none) // ticks   L5
        .op("ergd", str("TICKS"), .{ .reg_l = c_l5 }); // ergd    "TICKS", L5
    return end(&a);
}

/// fix_clock.prg: the clock opcodes.
pub fn fixClock(arena: std.mem.Allocator) []u8 {
    var b: SgbdBuilder = .init(arena);
    return b.info("ECU:FIX_CLOCK\nORIGIN:bimmer-bridge ediabasd/src/testing/fixtures.zig\n")
        .job("INITIALISIERUNG", "JOBCOMMENT:Sets DONE\n", initialisierung(arena))
        .job("CLOCK_READ", "JOBCOMMENT:Env: date, time and ticks\n", clockRead(arena))
        .build();
}

// fix_gate.prg and fix_gate_dcan.prg (plan 4, task 10): what the gate screen judges, without a
// BMW file. Neither is in fixture-jobs.json: only `gate-screen` runs them (policy/cases/golden/gate-rows.jsonl).

/// A parameter block as xsetpar reads longs: each value little-endian in 4 bytes (byte 1 of the
/// block, the concept's high byte 0x01, is what makes OpXsetpar read longs).
fn longBlock(comptime values: []const u32) best_asm.Arg {
    return bytesArg(longBytes(values));
}

/// longBlock's bytes.
fn longBytes(comptime values: []const u32) []const u8 {
    const bytes = comptime blk: {
        var out: [values.len * 4]u8 = undefined;
        for (values, 0..) |v, i| std.mem.writeInt(u32, out[i * 4 ..][0..4], v, .little);
        const final = out;
        break :blk final;
    };
    return &bytes;
}

/// BMW-FAST as the link cases set it (policy/cases/golden/link-cases.json): concept 0x010F, 115200 baud,
/// 1200 ms, 20 ms, 10 ms, 2 retries on 7F xx 78, 5000 ms.
const gate_fast_block = [_]u32{ 0x010F, 115200, 1200, 20, 10, 2, 5000 };
/// D-CAN: 30 values, upstream's least (Obd:827), its timeouts where Obd:837 to :840 read them.
const gate_dcan_block = [_]u32{ 0x0110, 0, 0, 0, 0, 0, 0, 1200, 20, 5000, 2 } ++ [_]u32{0} ** 19;
/// The link cases' "ident answered" request, and their "refused write" request (a service the
/// gate refuses under BMW-FAST).
const gate_ident = "\x82\x12\xF1\x1A\x80";
const gate_write = "\x83\x12\xF1\x14\xFF\xFF";

/// INITIALISIERUNG: xconnect, xsetpar of `block`, the ident request too when `sends`, DONE 1.
fn gateInit(arena: std.mem.Allocator, comptime block: []const u32, sends: bool) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("xconnect", .none, .none) // xconnect
        .op("xsetpar", longBlock(block), .none); // xsetpar {block}
    if (sends) _ = a.op("xsend", .{ .reg_s = reg.S1 }, bytesArg(gate_ident)); // xsend S1, {82 12 F1 1A 80}
    _ = a.op("ergi", str("DONE"), .{ .imm16 = 1 }); // ergi    "DONE", #1
    return end(&a);
}

/// A job that sends `telegram` and stores the answer.
fn gateSend(arena: std.mem.Allocator, comptime telegram: []const u8) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("xsend", .{ .reg_s = reg.S1 }, bytesArg(telegram)) // xsend   S1, {telegram}
        .op("ergy", str("ANTWORT"), .{ .reg_s = reg.S1 }); // ergy    "ANTWORT", S1
    return end(&a);
}

/// A job that sends nothing.
fn gateNothing(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("ergi", str("WERT"), .{ .imm16 = 1 }); // ergi    "WERT", #1
    return end(&a);
}

/// The gate fixtures' jobs, with `init` as INITIALISIERUNG. The names come from policy.json:
/// IDENT (allow.globalExact), STATUS_LEER, STATUS_GESPERRT and STATUS_KANAL (allow.patterns
/// ^STATUS_), FS_LOESCHEN (deny.substrings LOESCH). STATUS_KANAL declares an argument; it and
/// FS_LOESCHEN send if they are ever run. No job name is outside ASCII: sgbd.zig refuses such a
/// file whole (plainName), which the .NET tool does not (see task 10's report).
fn gateSgbd(arena: std.mem.Allocator, ecu: []const u8, init: []const u8) []u8 {
    var b: SgbdBuilder = .init(arena);
    return b.info(std.fmt.allocPrint(arena, "ECU:{s}\nORIGIN:bimmer-bridge ediabasd/src/testing/fixtures.zig\n", .{ecu}) catch @panic("out of memory"))
        .job("INITIALISIERUNG", "JOBCOMMENT:Connects and sets the parameter block\n", init)
        .job("IDENT", "JOBCOMMENT:Sends the ident request 82 12 F1 1A 80\n", gateSend(arena, gate_ident))
        .job("STATUS_LEER", "JOBCOMMENT:Sends nothing\n", gateNothing(arena))
        .job("STATUS_GESPERRT", "JOBCOMMENT:Sends 83 12 F1 14 FF FF, which the gate refuses\n", gateSend(arena, gate_write))
        .job("STATUS_KANAL", "JOBCOMMENT:Takes an argument\nARG:KANAL\nARGTYPE:int\nARGCOMMENT:the channel\n", gateSend(arena, gate_ident))
        .job("FS_LOESCHEN", "JOBCOMMENT:A name the policy refuses\n", gateSend(arena, gate_write))
        .build();
}

/// fix_gate_d46.prg and fix_gate_d46_sends.prg (test only, not among the built fixtures):
/// fix_gate's INITIALISIERUNG (sending the ident request when `sends`) and two jobs that send
/// nothing, one of them named with a hyphen, which sgbd.zig takes as a sign of wrong offsets and
/// refuses the whole file for (README D46).
fn fixGateD46(arena: std.mem.Allocator, sends: bool) []u8 {
    var b: SgbdBuilder = .init(arena);
    return b.info(if (sends) "ECU:FIX_GATE_D46_SENDS\nORIGIN:bimmer-bridge ediabasd/src/testing/fixtures.zig\n" else "ECU:FIX_GATE_D46\nORIGIN:bimmer-bridge ediabasd/src/testing/fixtures.zig\n")
        .job("INITIALISIERUNG", "JOBCOMMENT:Connects and sets the parameter block\n", gateInit(arena, &gate_fast_block, sends))
        .job("STATUS_LEER", "JOBCOMMENT:Sends nothing\n", gateNothing(arena))
        .job("STATUS-BINDESTRICH", "JOBCOMMENT:Sends nothing; a hyphen in its name\n", gateNothing(arena))
        .build();
}

/// A group file's two jobs: INITIALISIERUNG (BMW-FAST, sends nothing) and IDENTIFIKATION.
fn gateGroup(arena: std.mem.Allocator, ecu: []const u8, ident: []const u8) []u8 {
    var b: SgbdBuilder = .init(arena);
    return b.fileType(0)
        .info(std.fmt.allocPrint(arena, "ECU:{s}\nORIGIN:bimmer-bridge ediabasd/src/testing/fixtures.zig\n", .{ecu}) catch @panic("out of memory"))
        .job("INITIALISIERUNG", "JOBCOMMENT:Connects and sets BMW-FAST\n", gateInit(arena, &gate_fast_block, false))
        .job("IDENTIFIKATION", "JOBCOMMENT:Identifies the variant\n", ident)
        .build();
}

/// fix_gate_grp.grp: a group whose IDENTIFIKATION sends the ident request under BMW-FAST (the
/// gate screen's `<ident>` path).
pub fn fixGateGrp(arena: std.mem.Allocator) []u8 {
    return gateGroup(arena, "FIX_GATE_GRP", gateSend(arena, gate_ident));
}

/// fix_gate_grp_dcan.grp: a group whose IDENTIFIKATION sends the ident request under BMW-FAST with
/// IFH-0003 trapped (no answer does not end it), then sets D-CAN and sends it again: this engine
/// answers the D-CAN block with IFH-0014 (decision J), after the first telegram went out.
pub fn fixGateGrpDcan(arena: std.mem.Allocator) []u8 {
    const bit = ediabasd.interp.errors.trapBit(ediabasd.interp.errors.ifh_0003);
    var a: Asm = .init(arena);
    _ = a.op("settmr", .{ .imm32 = @as(u32, 1) << bit }, .none) // settmr  #(IFH-0003's bit)
        .op("xsend", .{ .reg_s = reg.S1 }, bytesArg(gate_ident)) // xsend   S1, {82 12 F1 1A 80}
        .op("settmr", .{ .imm32 = 0 }, .none) // settmr  #0
        .op("xsetpar", longBlock(&gate_dcan_block), .none) // xsetpar {D-CAN}
        .op("xsend", .{ .reg_s = reg.S1 }, bytesArg(gate_ident)) // xsend   S1, {82 12 F1 1A 80}
        .op("ergy", str("ANTWORT"), .{ .reg_s = reg.S1 }); // ergy    "ANTWORT", S1
    return gateGroup(arena, "FIX_GATE_GRP_DCAN", end(&a));
}

/// fix_gate.prg: a BMW-FAST SGBD, for the gate screen.
pub fn fixGate(arena: std.mem.Allocator) []u8 {
    return gateSgbd(arena, "FIX_GATE", gateInit(arena, &gate_fast_block, false));
}

/// fix_gate_dcan.prg: the same jobs, its INITIALISIERUNG setting D-CAN, which this engine answers
/// with IFH-0014 (decision J) and the .NET engine runs.
pub fn fixGateDcan(arena: std.mem.Allocator) []u8 {
    return gateSgbd(arena, "FIX_GATE_DCAN", gateInit(arena, &gate_dcan_block, false));
}

// fix_ds2.prg, fix_ds2i.prg, fix_ds2x.prg and fix_ds2w.prg (the DS2 plan, task 1): synthetic DS2 SGBDs for the
// DS2 census (reference/harness/census/Ds2Census.cs) and the DS2 tasks after it. The address and commands follow
// the DS2 example in policy/cases/telegram-cases.json (12 05 0B 03 1F). Each telegram is as the SGBD
// hands it to the interface: the interface adds the XOR (in brackets) unless the parameter block's
// tenth value says the SGBD supplies it, as fix_ds2i's does. All four are built listable(), so
// BESTDIS lists them (ruling P10-F1). The plan's "The fixtures' telegrams" is their contract.

/// The DS2 parameter block, nine words: concept 6, 9600 baud, address 0x12, then the timeouts.
const ds2_block = [_]u16{ 0x0006, 9600, 0x12, 0, 0, 500, 25, 20, 0 };
/// The same with a tenth value 0: the SGBD supplies the checksum and the interface checks none.
const ds2_block_own_sum = ds2_block ++ [_]u16{0};
/// KWP2000* (0x010D), eight longs, as the link cases set it.
const ds2_kwp_block = [_]u32{ 0x010D, 9600, 500, 25, 20, 0, 2, 5000 };

/// INITIALISIERUNG: xconnect (xsetpar on an unconnected interface is IFH-0056, ruling P10-F12),
/// xsetpar of `block`, `sends` too when given, DONE 1.
fn ds2Init(arena: std.mem.Allocator, block: best_asm.Arg, comptime sends: ?[]const u8) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("xconnect", .none, .none) // xconnect
        .op("xsetpar", block, .none); // xsetpar {block}
    if (sends) |t| _ = a.op("xsend", .{ .reg_s = reg.S1 }, bytesArg(t)); // xsend   S1, {t}
    _ = a.op("ergi", str("DONE"), .{ .imm16 = 1 }); // ergi    "DONE", #1
    return end(&a);
}

/// A job that sends `telegram` and stores the answer as ANSWER.
fn ds2Send(arena: std.mem.Allocator, comptime telegram: []const u8) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("xsend", .{ .reg_s = reg.S1 }, bytesArg(telegram)) // xsend   S1, {telegram}
        .op("ergy", str("ANSWER"), .{ .reg_s = reg.S1 }); // ergy    "ANSWER", S1
    return end(&a);
}

/// xawlen `lens` (two words), then ds2Send.
fn ds2Awlen(arena: std.mem.Allocator, comptime lens: []const u8, comptime telegram: []const u8) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("xawlen", bytesArg(lens), .none) // xawlen  {lens}
        .op("xsend", .{ .reg_s = reg.S1 }, bytesArg(telegram)) // xsend   S1, {telegram}
        .op("ergy", str("ANSWER"), .{ .reg_s = reg.S1 }); // ergy    "ANSWER", S1
    return end(&a);
}

/// Sends 12 05 0B and the first argument as one byte (parb: 0 when there is none).
fn ds2Arg(arena: std.mem.Allocator) []const u8 {
    return ds2ArgAfter(arena, "\x12\x05\x0B\x00");
}

/// Sends `telegram` with its byte 3 replaced by the first argument as one byte.
fn ds2ArgAfter(arena: std.mem.Allocator, comptime telegram: []const u8) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("parb", .{ .reg_ab = reg.B0 }, .{ .imm8 = 1 }) // parb    B0, #1
        .op("move", .{ .reg_s = reg.S2 }, bytesArg(telegram)) // move    S2, {telegram}
        .op("move", .{ .idx_imm = .{ .r = reg.S2, .idx = 3 } }, .{ .reg_ab = reg.B0 }) // move    S2[#3], B0
        .op("xsend", .{ .reg_s = reg.S1 }, .{ .reg_s = reg.S2 }) // xsend   S1, S2
        .op("ergy", str("ANSWER"), .{ .reg_s = reg.S1 }); // ergy    "ANSWER", S1
    return end(&a);
}

/// Sends 12 04 0B (1D), then 12 05 0B and byte 3 of that answer.
fn ds2Next(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("xsend", .{ .reg_s = reg.S1 }, bytesArg("\x12\x04\x0B")) // xsend   S1, {12 04 0B}
        .op("move", .{ .reg_s = reg.S2 }, bytesArg("\x12\x05\x0B\x00")) // move    S2, {12 05 0B 00}
        // One byte: an indexed source without a length is the rest of S1, which S2 has no room for (BIP-0001).
        .op("move", .{ .idx_imm = .{ .r = reg.S2, .idx = 3 } }, .{ .idx_imm_len_imm = .{ .r = reg.S1, .idx = 3, .len = 1 } }) // move S2[#3], S1[#3]#1
        .op("xsend", .{ .reg_s = reg.S3 }, .{ .reg_s = reg.S2 }) // xsend   S3, S2
        .op("ergy", str("ANSWER"), .{ .reg_s = reg.S3 }); // ergy    "ANSWER", S3
    return end(&a);
}

/// Frequent mode: xsendf 12 04 0B, xrequf into ANSWER, xstopf.
fn ds2Freq(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("xsendf", bytesArg("\x12\x04\x0B"), .none) // xsendf  {12 04 0B}
        .op("xrequf", .{ .reg_s = reg.S1 }, .none) // xrequf  S1
        .op("ergy", str("ANSWER"), .{ .reg_s = reg.S1 }) // ergy    "ANSWER", S1
        .op("xstopf", .none, .none); // xstopf
    return end(&a);
}

/// KWP2000*, then DS2 again, then `telegram`; with `kwp_send`, `telegram` goes out under KWP2000*
/// instead, before DS2 is set again.
fn ds2Kwp(arena: std.mem.Allocator, comptime telegram: []const u8, kwp_send: bool) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("xsetpar", longBlock(&ds2_kwp_block), .none); // xsetpar {KWP2000*}
    if (kwp_send) _ = a.op("xsend", .{ .reg_s = reg.S1 }, bytesArg(telegram)); // xsend   S1, {telegram}
    _ = a.op("xsetpar", wordBlock(&ds2_block), .none); // xsetpar {DS2}
    if (!kwp_send) _ = a.op("xsend", .{ .reg_s = reg.S1 }, bytesArg(telegram)); // xsend   S1, {telegram}
    _ = a.op("ergy", str("ANSWER"), .{ .reg_s = reg.S1 }); // ergy    "ANSWER", S1
    return end(&a);
}

/// fix_ds2.prg: the DS2 fixture of the plan's table, the interface adding the checksum.
pub fn fixDs2(arena: std.mem.Allocator) []u8 {
    var b: SgbdBuilder = .init(arena);
    return b.info("ECU:FIX_DS2\nORIGIN:bimmer-bridge ediabasd/src/testing/fixtures.zig\n")
        .job("INITIALISIERUNG", "JOBCOMMENT:Connects and sets the DS2 parameter block\n", ds2Init(arena, wordBlock(&ds2_block), null))
        .job("IDENT", "JOBCOMMENT:Sends 12 04 00\n", ds2Send(arena, "\x12\x04\x00"))
        .job("FS_LESEN", "JOBCOMMENT:Sends 12 04 04\n", ds2Send(arena, "\x12\x04\x04"))
        .job("STATUS_FIX", "JOBCOMMENT:Answer length 7, 0, then sends 12 05 0B 03\n", ds2Awlen(arena, "\x07\x00\x00\x00", "\x12\x05\x0B\x03"))
        .job("STATUS_OFFSET", "JOBCOMMENT:Answer length -1, 1, then sends 12 05 0B 04\n", ds2Awlen(arena, "\xFF\xFF\x01\x00", "\x12\x05\x0B\x04"))
        .job("STATUS_ARG", "JOBCOMMENT:Sends 12 05 0B and its argument\nARG:WERT\nARGTYPE:int\nARGCOMMENT:the byte sent after 12 05 0B\n", ds2Arg(arena))
        .job("STATUS_NEXT", "JOBCOMMENT:Sends 12 04 0B, then 12 05 0B and byte 3 of its answer\n", ds2Next(arena))
        .job("STATUS_FREQ", "JOBCOMMENT:Frequent mode: sends 12 04 0B, reads one answer, stops\n", ds2Freq(arena))
        .job("STATUS_KWP", "JOBCOMMENT:Sets KWP2000*, then DS2 again, then sends 12 04 00\n", ds2Kwp(arena, "\x12\x04\x00", false))
        .job("STEUERN_FIX", "JOBCOMMENT:Sends 12 05 0B 03, the bytes STATUS_FIX sends\n", ds2Send(arena, "\x12\x05\x0B\x03"))
        .job("STEUERN_OTHER", "JOBCOMMENT:Sends 12 05 0C 03\n", ds2Send(arena, "\x12\x05\x0C\x03"))
        .listable()
        .build();
}

/// fix_ds2i.prg: a tenth parameter 0 (the SGBD supplies the checksum), and an INITIALISIERUNG that
/// sends.
pub fn fixDs2Init(arena: std.mem.Allocator) []u8 {
    var b: SgbdBuilder = .init(arena);
    return b.info("ECU:FIX_DS2I\nORIGIN:bimmer-bridge ediabasd/src/testing/fixtures.zig\n")
        .job("INITIALISIERUNG", "JOBCOMMENT:Connects, sets DS2 with the SGBD's own checksum, sends 12 04 00 16\n", ds2Init(arena, wordBlock(&ds2_block_own_sum), "\x12\x04\x00\x16"))
        .job("IDENT", "JOBCOMMENT:Sends 12 04 00 16\n", ds2Send(arena, "\x12\x04\x00\x16"))
        .job("STATUS_BADSUM", "JOBCOMMENT:Sends 12 04 0B 00, a wrong checksum\n", ds2Send(arena, "\x12\x04\x0B\x00"))
        .listable()
        .build();
}

/// Reads its first argument with parb, which no ARG: line declares, and sends 12 05 0B and it.
fn ds2Undeclared(arena: std.mem.Allocator) []const u8 {
    return ds2Arg(arena);
}

/// Sends 12 04 0B, then raises an EDIABAS error: generr #0 is out of range, BIP-0001 (Ops:1265).
fn ds2SendErr(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("xsend", .{ .reg_s = reg.S1 }, bytesArg("\x12\x04\x0B")) // xsend   S1, {12 04 0B}
        .op("generr", .{ .imm16 = 0 }, .none); // generr  #0
    return end(&a);
}

/// Sends 12 04 0B, then 12 05 0B and the length of that answer.
fn ds2Len(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("xsend", .{ .reg_s = reg.S1 }, bytesArg("\x12\x04\x0B")) // xsend   S1, {12 04 0B}
        .op("slen", .{ .reg_ab = reg.B0 }, .{ .reg_s = reg.S1 }) // slen    B0, S1
        .op("move", .{ .reg_s = reg.S2 }, bytesArg("\x12\x05\x0B\x00")) // move    S2, {12 05 0B 00}
        .op("move", .{ .idx_imm = .{ .r = reg.S2, .idx = 3 } }, .{ .reg_ab = reg.B0 }) // move    S2[#3], B0
        .op("xsend", .{ .reg_s = reg.S3 }, .{ .reg_s = reg.S2 }) // xsend   S3, S2
        .op("ergy", str("ANSWER"), .{ .reg_s = reg.S3 }); // ergy    "ANSWER", S3
    return end(&a);
}

/// Reads port 3 (xgetport), sends nothing.
fn ds2Port(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("xgetport", .{ .reg_l = reg.L4 }, .{ .imm8 = 3 }) // xgetport L4, #3
        .op("ergl", str("PORT"), .{ .reg_l = reg.L4 }); // ergl    "PORT", L4
    return end(&a);
}

/// Jumps over an xgetport no run reaches, then sends 12 04 0B.
fn ds2PortSkipped(arena: std.mem.Allocator) []const u8 {
    var skipped: Asm = .init(arena);
    const port = skipped.op("xgetport", .{ .reg_l = reg.L4 }, .{ .imm8 = 3 }).bytes();
    var a: Asm = .init(arena);
    _ = a.op("jump", .{ .imm32 = @intCast(port.len) }, .none) // jump    over
        .op("xgetport", .{ .reg_l = reg.L4 }, .{ .imm8 = 3 }) // xgetport L4, #3
        .op("xsend", .{ .reg_s = reg.S1 }, bytesArg("\x12\x04\x0B")) // over: xsend S1, {12 04 0B}
        .op("ergy", str("ANSWER"), .{ .reg_s = reg.S1 }); // ergy    "ANSWER", S1
    return end(&a);
}

/// A jump to itself (6 bytes back from the end of the jump): runs until the census's limit.
fn ds2Loop(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("jump", .{ .imm32 = @bitCast(@as(i32, -6)) }, .none); // here: jump here
    return end(&a);
}

/// xraw of 12 04 0D (IDENT's bytes), the answer as ANSWER.
fn ds2Raw(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("xraw", .{ .reg_s = reg.S1 }, bytesArg("\x12\x04\x0D")) // xraw    S1, {12 04 0D}
        .op("ergy", str("ANSWER"), .{ .reg_s = reg.S1 }); // ergy    "ANSWER", S1
    return end(&a);
}

/// Reads the interface's type, version and state (xtype, xvers, xstate) and sends them back:
/// 12 07 09, the state's length, the type's length, the version's low byte. A job that branches on
/// them sees what the fake answers, so the census's fake must answer as the car's interface does.
fn ds2State(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("xtype", .{ .reg_s = reg.S3 }, .none) // xtype   S3
        .op("xvers", .{ .reg_l = reg.L1 }, .none) // xvers   L1          ; B4-B7
        .op("xstate", .{ .reg_s = reg.S4 }, .none) // xstate  S4
        .op("move", .{ .reg_s = reg.S2 }, bytesArg("\x12\x07\x09\x00\x00\x00")) // move    S2, {12 07 09 00 00 00}
        .op("slen", .{ .reg_ab = reg.B0 }, .{ .reg_s = reg.S4 }) // slen    B0, S4
        .op("move", .{ .idx_imm = .{ .r = reg.S2, .idx = 3 } }, .{ .reg_ab = reg.B0 }) // move    S2[#3], B0
        .op("slen", .{ .reg_ab = reg.B1 }, .{ .reg_s = reg.S3 }) // slen    B1, S3
        .op("move", .{ .idx_imm = .{ .r = reg.S2, .idx = 4 } }, .{ .reg_ab = reg.B1 }) // move    S2[#4], B1
        .op("move", .{ .idx_imm = .{ .r = reg.S2, .idx = 5 } }, .{ .reg_ab = reg.B4 }) // move    S2[#5], B4
        .op("xsend", .{ .reg_s = reg.S1 }, .{ .reg_s = reg.S2 }) // xsend   S1, S2
        .op("ergy", str("ANSWER"), .{ .reg_s = reg.S1 }); // ergy    "ANSWER", S1
    return end(&a);
}

/// Sends 12 04 0A and ends normally with JOB_STATUS "ERROR_ECU_RESPONSE": a job that gave up.
fn ds2NotOkay(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("xsend", .{ .reg_s = reg.S1 }, bytesArg("\x12\x04\x0A")) // xsend   S1, {12 04 0A}
        .op("ergs", str("JOB_STATUS"), str("ERROR_ECU_RESPONSE")); // ergs    "JOB_STATUS", "ERROR_ECU_RESPONSE"
    return end(&a);
}

/// Sends 12 04 0B, then loops back to send it again, for ever: a run records sends without end.
fn ds2Spin(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("xsend", .{ .reg_s = reg.S1 }, bytesArg("\x12\x04\x0B")); // here: xsend S1, {12 04 0B}
    const back: i32 = -@as(i32, @intCast(a.bytes().len)) - 6;
    _ = a.op("jump", .{ .imm32 = @bitCast(back) }, .none); // jump here
    return end(&a);
}

/// Sends 12 04 0B, then waits (waitex) as many milliseconds as answer bytes 3 to 6 say, a long
/// little-endian in L0 (B0-B3): 0 on the 00 filler, about 16 days on 55, for ever on FF ((int)
/// 0xFFFFFFFF is -1, Thread.Sleep's Infinite).
fn ds2WaitAnswer(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("xsend", .{ .reg_s = reg.S1 }, bytesArg("\x12\x04\x0B")) // xsend   S1, {12 04 0B}
        .op("move", .{ .reg_ab = reg.B0 }, .{ .idx_imm = .{ .r = reg.S1, .idx = 3 } }) // move    B0, S1[#3]
        .op("move", .{ .reg_ab = reg.B1 }, .{ .idx_imm = .{ .r = reg.S1, .idx = 4 } }) // move    B1, S1[#4]
        .op("move", .{ .reg_ab = reg.B2 }, .{ .idx_imm = .{ .r = reg.S1, .idx = 5 } }) // move    B2, S1[#5]
        .op("move", .{ .reg_ab = reg.B3 }, .{ .idx_imm = .{ .r = reg.S1, .idx = 6 } }) // move    B3, S1[#6]
        .op("waitex", .{ .reg_l = reg.L0 }, .none) // waitex  L0
        .op("ergl", str("WAITED"), .{ .reg_l = reg.L0 }); // ergl    "WAITED", L0
    return end(&a);
}

/// fix_ds2w.prg: a job that sleeps in a wait on an answer value, and a plain job after it
/// (ruling P10-R5). Its own file, so the census's other tests never meet the wait.
pub fn fixDs2Wait(arena: std.mem.Allocator) []u8 {
    var b: SgbdBuilder = .init(arena);
    return b.info("ECU:FIX_DS2W\nORIGIN:bimmer-bridge ediabasd/src/testing/fixtures.zig\n")
        .job("INITIALISIERUNG", "JOBCOMMENT:Connects and sets the DS2 parameter block\n", ds2Init(arena, wordBlock(&ds2_block), null))
        .job("STATUS_WAIT_ANSWER", "JOBCOMMENT:Sends 12 04 0B, waits as long as answer bytes 3 to 6 say\n", ds2WaitAnswer(arena))
        .job("IDENT", "JOBCOMMENT:Sends 12 04 0C\n", ds2Send(arena, "\x12\x04\x0C"))
        .listable()
        .build();
}

/// fix_ds2x.prg: the census's own cases, one job for each safety ruling a census test holds
/// (P10-F3 to P10-F8, P10-F13, P10-F18, P10-R3, P10-R4) and the fake's interface answers. No task
/// after the census uses it.
pub fn fixDs2Extra(arena: std.mem.Allocator) []u8 {
    var b: SgbdBuilder = .init(arena);
    return b.info("ECU:FIX_DS2X\nORIGIN:bimmer-bridge ediabasd/src/testing/fixtures.zig\n")
        .job("INITIALISIERUNG", "JOBCOMMENT:Connects and sets the DS2 parameter block\n", ds2Init(arena, wordBlock(&ds2_block), null))
        .job("IDENT", "JOBCOMMENT:Sends 12 04 0D\n", ds2Send(arena, "\x12\x04\x0D"))
        .job("STATUS_UNDECLARED", "JOBCOMMENT:Reads an argument it does not declare, sends 12 05 0B and it\n", ds2Undeclared(arena))
        .job("STATUS_SEND_ERR", "JOBCOMMENT:Sends 12 04 0B, then raises BIP-0001\n", ds2SendErr(arena))
        .job("STATUS_LEN", "JOBCOMMENT:Sends 12 04 0B, then 12 05 0B and the length of its answer\n", ds2Len(arena))
        .job("STATUS_PORT", "JOBCOMMENT:Reads port 3\n", ds2Port(arena))
        .job("STATUS_PORT_SKIPPED", "JOBCOMMENT:Jumps over a port read, sends 12 04 0B\n", ds2PortSkipped(arena))
        .job("STATUS_LOOP", "JOBCOMMENT:Never ends\n", ds2Loop(arena))
        .job("STATUS_F1", "JOBCOMMENT:Sends 12 04 F1\n", ds2Send(arena, "\x12\x04\xF1"))
        .job("STEUERN_RAW", "JOBCOMMENT:Raw data 12 04 0D, IDENT's bytes\n", ds2Raw(arena))
        .job("STEUERN_KWP", "JOBCOMMENT:Sets KWP2000*, sends 12 04 0D under it, sets DS2 again\n", ds2Kwp(arena, "\x12\x04\x0D", true))
        .job("STEUERN_IDENT", "JOBCOMMENT:Sends 12 04 00, fix_ds2i's IDENT without its checksum\n", ds2Send(arena, "\x12\x04\x00"))
        .job("STATUS_STATE", "JOBCOMMENT:Sends 12 07 09 and the lengths of the interface's state and type and its version's low byte\n", ds2State(arena))
        .job("STATUS_NOT_OKAY", "JOBCOMMENT:Sends 12 04 0A, ends with JOB_STATUS ERROR_ECU_RESPONSE\n", ds2NotOkay(arena))
        .job("STATUS_SPIN", "JOBCOMMENT:Sends 12 04 0B again and again, for ever\n", ds2Spin(arena))
        .job("STEUERN_ARG", "JOBCOMMENT:Sends 12 05 F1 and its argument: with F1 it would be STATUS_F1's address and first byte\nARG:WERT\nARGTYPE:int\nARGCOMMENT:The byte sent\n", ds2ArgAfter(arena, "\x12\x05\xF1\x00"))
        .job("ENDE", "JOBCOMMENT:Sends 12 04 0E\n", ds2Send(arena, "\x12\x04\x0E"))
        .listable()
        .build();
}

/// `noinline`: the canary of the runner's symbol check on the fixtures executable
/// (src/dev/run_main.zig), found by name, ReleaseSafe included.
pub noinline fn main(init: std.process.Init) !u8 {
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
    try dir.writeFile(io, .{ .sub_path = "fix_core.prg", .data = fixCore(arena) });
    try dir.writeFile(io, .{ .sub_path = "fix_files.prg", .data = fixFiles(arena) });
    try dir.writeFile(io, .{ .sub_path = "fix_host.prg", .data = fixHost(arena) });
    try dir.writeFile(io, .{ .sub_path = "fix_iface.prg", .data = fixIface(arena) });
    try dir.writeFile(io, .{ .sub_path = "fix_clock.prg", .data = fixClock(arena) });
    try dir.writeFile(io, .{ .sub_path = "fix_gate.prg", .data = fixGate(arena) });
    try dir.writeFile(io, .{ .sub_path = "fix_gate_grp.grp", .data = fixGateGrp(arena) });
    try dir.writeFile(io, .{ .sub_path = "fix_gate_grp_dcan.grp", .data = fixGateGrpDcan(arena) });
    try dir.writeFile(io, .{ .sub_path = "fix_gate_dcan.prg", .data = fixGateDcan(arena) });
    try dir.writeFile(io, .{ .sub_path = "fix_gate_sends.prg", .data = fixGateInitSends(arena) });
    try dir.writeFile(io, .{ .sub_path = "fix_gate_trap.prg", .data = fixGateTrap(arena) });
    try dir.writeFile(io, .{ .sub_path = "fix_ds2.prg", .data = fixDs2(arena) });
    try dir.writeFile(io, .{ .sub_path = "fix_ds2i.prg", .data = fixDs2Init(arena) });
    try dir.writeFile(io, .{ .sub_path = "fix_ds2x.prg", .data = fixDs2Extra(arena) });
    try dir.writeFile(io, .{ .sub_path = "fix_ds2w.prg", .data = fixDs2Wait(arena) });
    try dir.writeFile(io, .{ .sub_path = "fixture.txt", .data = fixture_txt });
    try writeJobFixtures(io, dir, arena);
    return 0;
}

const testing = std.testing;
const sgbd = ediabasd.sgbd;

// The mutation and fuzz pass (publish plan, task 9): its seeds are these fixtures, so its tests
// are this module's. Neither file is reached by the fixtures executable.
test {
    _ = @import("mutate.zig");
    _ = @import("fuzz.zig");
}

test "fix_files.prg reads back: its five jobs, each ending in eoj" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var diag: sgbd.Diagnostic = .{};
    const f = try sgbd.parse(a, fixFiles(a), &diag);
    try testing.expectEqual(5, f.jobs.len);
    for ([_][]const u8{ "INITIALISIERUNG", "FILE_READ", "FILE_MISSING", "FILE_OUTSIDE", "FILE_PRESENT" }, f.jobs) |e, j| {
        try testing.expectEqualStrings(e, j.name);
        try testing.expect(std.mem.endsWith(u8, try f.jobCode(a, e), &.{ 0x1D, 0x00, 0x1D, 0x00 }));
    }
    try testing.expectEqual(18, fixture_txt.len);
}

/// Every fixture written before the DS2 ones, and the sha256 of its bytes on 2026-12-06 (main at
/// 70478b0). SgbdBuilder.listable() is an opt-in the DS2 fixtures alone use (ruling P10-F1): if
/// it, or anything else, moved one of these files, the traces and golden files made from them
/// would no longer describe them. A deliberate change to one of these fixtures updates its hash
/// here, with the reason in the commit.
const settled_fixtures = [_]struct { name: []const u8, build: *const fn (std.mem.Allocator) []u8, sha256: *const [64]u8 }{
    .{ .name = "fix_core.prg", .build = fixCore, .sha256 = "6b4add09feba60574a9f2e3cf83f2de0612dc7b931be6ea10758edb247855e7a" },
    .{ .name = "fix_files.prg", .build = fixFiles, .sha256 = "7ca505bd1981ba98e2770a3028eb77dd3e63a2ae07e3278e4f7f9494745d3794" },
    .{ .name = "fix_host.prg", .build = fixHost, .sha256 = "edbaf1e0754b4764273e43ef6f87527718be667495ee4592778dfd37cd9307c8" },
    .{ .name = "fix_iface.prg", .build = fixIface, .sha256 = "e1aa882a75bef7134c1b26b374c1ff0eb9891abec95d6b876bf4db6bc570611a" },
    .{ .name = "fix_clock.prg", .build = fixClock, .sha256 = "68f28ef34a0100014a6ac342dd89bbbcb223432392667af4cda82dd8cecf7a76" },
    .{ .name = "fix_gate.prg", .build = fixGate, .sha256 = "cc2c48d8924de1fb4116158f61122128ae82c8b08c186989e5a6bd9d561322a5" },
    .{ .name = "fix_gate_grp.grp", .build = fixGateGrp, .sha256 = "769b82dbfdd17e43324003574c693118e6a58b9a7489d19f72a6e53f46f5eac6" },
    .{ .name = "fix_gate_grp_dcan.grp", .build = fixGateGrpDcan, .sha256 = "bd328745c9ffec23135b107be8cf6453aca7fe05c20c03e2bce3f7efad230cff" },
    .{ .name = "fix_gate_dcan.prg", .build = fixGateDcan, .sha256 = "0b2eedd00b2d11cb8b6caa4660a8843e473cb2a47d8b62886ec05bdad2671d1a" },
    .{ .name = "fix_gate_sends.prg", .build = fixGateInitSends, .sha256 = "589a6492bd36b2e0f7227ca98b87aac37eed656e74211a97d2d4be44cade3d46" },
    .{ .name = "fix_gate_trap.prg", .build = fixGateTrap, .sha256 = "d1615cc9872924efd01222bc570a2711db68eb6a4abd181bc08f4cf517297a8f" },
};

test "the fixtures written before the DS2 ones are byte for byte as they were" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    for (settled_fixtures) |f| {
        var digest: [32]u8 = undefined;
        std.crypto.hash.sha2.Sha256.hash(f.build(a), &digest, .{});
        testing.expectEqualStrings(f.sha256, &std.fmt.bytesToHex(digest, .lower)) catch |e| {
            std.debug.print("{s} changed\n", .{f.name});
            return e;
        };
    }
}

test "fix_core.prg reads back: its jobs, each ending in eoj" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var diag: sgbd.Diagnostic = .{};
    const f = try sgbd.parse(a, fixCore(a), &diag);
    const names = [_][]const u8{
        "INITIALISIERUNG", "CORE_MISC", "CORE_MISC_ERR", "CORE_STRINGS",    "CORE_INDEXED", "CORE_SHIFTS", "CORE_DIVS",
        "CORE_DIVS_ERR",   "CORE_DIV0", "CORE_FLOATS",   "CORE_FLOATS_ERR", "CORE_A2FIX",   "CORE_BYTES",
    };
    try testing.expectEqual(names.len, f.jobs.len);
    for (names, f.jobs) |e, j| {
        try testing.expectEqualStrings(e, j.name);
        try testing.expect(std.mem.endsWith(u8, try f.jobCode(a, e), &.{ 0x1D, 0x00, 0x1D, 0x00 }));
    }
}

test "fix_host.prg, fix_iface.prg and fix_clock.prg read back: their jobs, each ending in eoj" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const host = [_][]const u8{ "INITIALISIERUNG", "HOST_ETAG", "HOST_PLUGIN", "HOST_WAIT", "HOST_CFG", "HOST_SYSRES", "HOST_RESULTS" };
    const iface = [_][]const u8{
        "INITIALISIERUNG", "IFACE_CONNECT",  "IFACE_SETPAR", "IFACE_AWLEN",    "IFACE_XSEND",
        "IFACE_XSENDF",    "IFACE_XREQUF",   "IFACE_XRAW",   "IFACE_XKEYB",    "IFACE_XSTATE",
        "IFACE_XBATT",     "IFACE_XIGNIT",   "IFACE_XLOOPT", "IFACE_XGETPORT", "IFACE_XSETPORT",
        "IFACE_XPROG",     "IFACE_XSIRESET", "IFACE_XRESET", "IFACE_XBOOT",
    };
    const clock = [_][]const u8{ "INITIALISIERUNG", "CLOCK_READ" };
    for ([_][]u8{ fixHost(a), fixIface(a), fixClock(a) }, [_][]const []const u8{ &host, &iface, &clock }) |data, names| {
        var diag: sgbd.Diagnostic = .{};
        const f = try sgbd.parse(a, data, &diag);
        try testing.expectEqual(names.len, f.jobs.len);
        for (names, f.jobs) |e, j| {
            try testing.expectEqualStrings(e, j.name);
            try testing.expect(std.mem.endsWith(u8, try f.jobCode(a, e), &.{ 0x1D, 0x00, 0x1D, 0x00 }));
        }
    }
}

test "fix_ds2.prg, fix_ds2i.prg, fix_ds2x.prg and fix_ds2w.prg read back: their jobs, each ending in eoj, and the listing lists them" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const ds2 = [_][]const u8{
        "INITIALISIERUNG", "IDENT",       "FS_LESEN",   "STATUS_FIX",  "STATUS_OFFSET", "STATUS_ARG",
        "STATUS_NEXT",     "STATUS_FREQ", "STATUS_KWP", "STEUERN_FIX", "STEUERN_OTHER",
    };
    const ds2i = [_][]const u8{ "INITIALISIERUNG", "IDENT", "STATUS_BADSUM" };
    const ds2x = [_][]const u8{
        "INITIALISIERUNG",     "IDENT",           "STATUS_UNDECLARED", "STATUS_SEND_ERR", "STATUS_LEN",  "STATUS_PORT",
        "STATUS_PORT_SKIPPED", "STATUS_LOOP",     "STATUS_F1",         "STEUERN_RAW",     "STEUERN_KWP", "STEUERN_IDENT",
        "STATUS_STATE",        "STATUS_NOT_OKAY", "STATUS_SPIN",       "STEUERN_ARG",     "ENDE",
    };
    const ds2w = [_][]const u8{ "INITIALISIERUNG", "STATUS_WAIT_ANSWER", "IDENT" };
    for ([_][]u8{ fixDs2(a), fixDs2Init(a), fixDs2Extra(a), fixDs2Wait(a) }, [_][]const []const u8{ &ds2, &ds2i, &ds2x, &ds2w }) |data, names| {
        var diag: sgbd.Diagnostic = .{};
        const f = try sgbd.parse(a, data, &diag);
        try testing.expectEqual(names.len, f.jobs.len);
        for (names, f.jobs) |e, j| {
            try testing.expectEqualStrings(e, j.name);
            try testing.expect(std.mem.endsWith(u8, try f.jobCode(a, e), &.{ 0x1D, 0x00, 0x1D, 0x00 }));
        }
        // listable(): BESTDIS, and the Zig listing held to it, list these files (ruling P10-F1).
        var ldiag: listing.Diagnostic = .{};
        try testing.expectEqual(null, listingError(a, data, &ldiag));
    }
}

/// The host opcodes (run.zig's `.host` entries) corpus a's trace never runs: the 23 interface
/// opcodes, the 7 file opcodes besides fopen, date time ticks wait etag ergsysi, and the 9
/// plugin opcodes.
const corpus_a_lacks = [_][]const u8{
    "xconnect", "xhangup", "xsetpar", "xawlen",  "xsend", "xsendf",   "xrequf",   "xstopf",
    "xkeyb",    "xstate",  "xboot",   "xreset",  "xtype", "xvers",    "xreps",    "xbatt",
    "xgetport", "xignit",  "xloopt",  "xprog",   "xraw",  "xsetport", "xsireset", "fclose",
    "fread",    "freadln", "fseek",   "fseekln", "ftell", "ftellln",  "date",     "time",
    "ticks",    "wait",    "etag",    "ergsysi", "plink", "plinkv",   "ppush",    "ppop",
    "ppushflt", "ppopflt", "ppushy",  "ppopy",   "pjtsr",
};

test "the fixtures between them name every host opcode corpus a's trace lacks" {
    const run = ediabasd.interp.run;
    const operand = ediabasd.interp.operand;
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    try testing.expectEqual(45, corpus_a_lacks.len);
    var seen: std.StaticBitSet(operand.opcode_count) = .initEmpty();
    for ([_][]u8{ fixCore(a), fixFiles(a), fixHost(a), fixIface(a), fixClock(a) }) |data| {
        var diag: sgbd.Diagnostic = .{};
        const f = try sgbd.parse(a, data, &diag);
        for (f.jobs) |j| {
            const code = try f.jobCode(a, j.name);
            const t = try operand.TestRig.create(code, 1024);
            defer t.destroy();
            while (t.m.pc < code.len) {
                const ins = try t.next();
                if (run.opcode(ins.opcode).?.kind == .host) seen.set(ins.opcode);
            }
        }
    }
    var missing = false;
    for (corpus_a_lacks) |mnemonic| {
        const code = for (0..operand.opcode_count) |c| {
            if (std.mem.eql(u8, run.opcode(@intCast(c)).?.mnemonic, mnemonic)) break c;
        } else return error.TestUnexpectedResult;
        try testing.expect(run.opcode(@intCast(code)).?.kind == .host);
        if (!seen.isSet(code)) {
            std.debug.print("host opcode {s}: in no fixture job\n", .{mnemonic});
            missing = true;
        }
    }
    try testing.expect(!missing);
}

/// The fixtures followed on `interface` (trace-fixtures.txt.gz on offline,
/// trace-fixtures-capture.txt.gz on capture): fix_core, fix_files, fix_host and fix_iface over
/// their bytes, fixture.txt in a temp Ecu folder whose real path is the EcuPath, the results
/// requests of fixture-jobs.json, and FILE_OUTSIDE as trace_follow.withFileOutside says.
fn followFixtures(a: std.mem.Allocator, interface: ediabasd.testing.trace_follow.Interface) !ediabasd.testing.trace_follow.Followed {
    const f = try followFixturesAs(a, interface, true);
    if (f.mismatch) |mm| {
        std.debug.print("{t}: {s} {s} line {d}\nexpected: {s}\ngot:      {s}\n", .{ interface, mm.run, mm.job, mm.line, mm.expected, mm.got });
        return error.TestUnexpectedResult;
    }
    return f;
}

/// followFixtures, FILE_OUTSIDE's lines replaced or as the .NET engine wrote them; the mismatch,
/// if any, is the caller's.
fn followFixturesAs(a: std.mem.Allocator, interface: ediabasd.testing.trace_follow.Interface, file_outside: bool) !ediabasd.testing.trace_follow.Followed {
    const trace_follow = ediabasd.testing.trace_follow;
    const io = testing.io;
    var tmp = testing.tmpDir(.{ .iterate = true });
    defer tmp.cleanup();
    try tmp.dir.writeFile(io, .{ .sub_path = "fixture.txt", .data = fixture_txt });
    const ecu_path = try tmp.dir.realPathFileAlloc(io, ".", a);
    var files: trace_follow.FilesLoader = .{ .files = &.{
        .{ .name = "fix_core.prg", .data = fixCore(a) },
        .{ .name = "fix_files.prg", .data = fixFiles(a) },
        .{ .name = "fix_host.prg", .data = fixHost(a) },
        .{ .name = "fix_iface.prg", .data = fixIface(a) },
    } };
    var empty: trace_follow.EmptyReplay = try .init(a);
    defer empty.deinit();
    const requests = try trace_follow.requestsOf(a, try ediabasd.testing.coverage_model.readJobList(a, fixtureJobs(interface)));
    return trace_follow.follow(a, files.loader(), fixtureSteps(interface), empty.setup(.{ .ecu_path = ecu_path, .interface = interface, .files_dir = tmp.dir, .io = io, .requests = requests, .net_file_outside = !file_outside }));
}

/// The fixtures followed with the engine deciding which jobs run: fixture-jobs.json's runs (but
/// fix_clock, "trace": false) on fix_core, fix_files, fix_host and fix_iface, in a temp Ecu
/// folder holding fixture.txt, FILE_OUTSIDE as trace_follow.withFileOutside says.
fn followFixturesJobs(a: std.mem.Allocator, interface: ediabasd.testing.trace_follow.Interface) !ediabasd.testing.trace_follow.Followed {
    const trace_follow = ediabasd.testing.trace_follow;
    const io = testing.io;
    var tmp = testing.tmpDir(.{ .iterate = true });
    defer tmp.cleanup();
    try tmp.dir.writeFile(io, .{ .sub_path = "fixture.txt", .data = fixture_txt });
    const ecu_path = try tmp.dir.realPathFileAlloc(io, ".", a);
    var files: trace_follow.FilesLoader = .{ .files = &.{
        .{ .name = "fix_core.prg", .data = fixCore(a) },
        .{ .name = "fix_files.prg", .data = fixFiles(a) },
        .{ .name = "fix_host.prg", .data = fixHost(a) },
        .{ .name = "fix_iface.prg", .data = fixIface(a) },
    } };
    var empty: trace_follow.EmptyReplay = try .init(a);
    defer empty.deinit();
    const jobs = try ediabasd.testing.coverage_model.readJobList(a, fixtureJobs(interface));
    const f = try trace_follow.followJobs(a, files.loader(), fixtureSteps(interface), jobs, empty.setup(.{ .ecu_path = ecu_path, .interface = interface, .files_dir = tmp.dir, .io = io }));
    if (f.mismatch) |mm| {
        std.debug.print("{t}: {s} {s} line {d}\nexpected: {s}\ngot:      {s}\n", .{ interface, mm.run, mm.job, mm.line, mm.expected, mm.got });
        return error.TestUnexpectedResult;
    }
    return f;
}

/// The fixtures' steps file on `interface`, as the .NET engine traced it.
fn fixtureSteps(interface: ediabasd.testing.trace_follow.Interface) []const u8 {
    return switch (interface) {
        .offline => @embedFile("trace_fixtures_gz"),
        .capture => @embedFile("trace_fixtures_capture_gz"),
        .replay => @embedFile("trace_fixtures_replay_gz"),
    };
}

/// The fixtures' job list on `interface`: on the replay its own (ruling P4-R6: fix_iface's jobs
/// reordered so that every interface opcode runs connected before the latch).
fn fixtureJobs(interface: ediabasd.testing.trace_follow.Interface) []const u8 {
    return switch (interface) {
        .offline, .capture => @embedFile("fixture_jobs"),
        .replay => @embedFile("fixture_jobs_replay"),
    };
}

test "followJobs, the tail and the fixtures on an empty replay: the steps task 1 pinned, no mismatch" {
    // The live interface (link/live.zig) over an empty recording, a fresh one per run, as
    // `coverage run --interface replay` gives KlineInterface. The tail: 37 job lines (8 init, 24
    // own, 4 exit, 1 ident), 37 end lines, 30,179 steps (reference/harness/coverage.Tests pins
    // trace-tail-replay.txt.gz so). The fixtures, from fixture-jobs-replay.json: 56 job lines (4
    // init, 52 own), 56 end lines, 1,895 steps less FILE_OUTSIDE's last three (decision C).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const trace_follow = ediabasd.testing.trace_follow;
    const own = @intFromEnum(ediabasd.interp.machine.JobKind.own);
    const init = @intFromEnum(ediabasd.interp.machine.JobKind.init);
    const exit = @intFromEnum(ediabasd.interp.machine.JobKind.exit);
    const ident = @intFromEnum(ediabasd.interp.machine.JobKind.ident);
    const t = try trace_follow.followTailJobs(a, .replay);
    try testing.expectEqual(2, t.runs);
    try testing.expectEqual(2, t.runs_complete);
    try testing.expectEqual(0, t.stopped_at.len);
    try testing.expectEqual(30179, t.steps);
    try testing.expectEqual(24, t.job_lines[own]);
    try testing.expectEqual(8, t.job_lines[init]);
    try testing.expectEqual(4, t.job_lines[exit]);
    try testing.expectEqual(1, t.job_lines[ident]);
    try testing.expectEqual(37, t.end_lines);
    const f = try followFixturesJobs(a, .replay);
    try testing.expectEqual(4, f.runs);
    try testing.expectEqual(4, f.runs_complete);
    try testing.expectEqual(0, f.stopped_at.len);
    try testing.expectEqual(1895 - 3, f.steps);
    try testing.expectEqual(52, f.job_lines[own]);
    try testing.expectEqual(4, f.job_lines[init]);
    try testing.expectEqual(0, f.job_lines[exit] + f.job_lines[ident]);
    try testing.expectEqual(56, f.end_lines);
}

test "followJobs, the tail and the fixtures, on offline and on capture: no mismatch" {
    // The engine runs each job list (tail-jobs.json, fixture-jobs.json) as Program.cs does,
    // and every job line, step and end line is the steps file's. The tail: 37 job lines (24
    // own, 8 init, 4 exit, 1 ident: group_twice's first resolve of cmd_ident; its third job
    // takes the variant from the group map and runs no IDENTIFIKATION), 37 end lines, the
    // steps task 1 pinned. The fixtures: 54 job lines (50 own, 4 init), every end line, the
    // steps task 2 pinned (FILE_OUTSIDE's last three not compared, decision C).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const trace_follow = ediabasd.testing.trace_follow;
    const own = @intFromEnum(ediabasd.interp.machine.JobKind.own);
    const init = @intFromEnum(ediabasd.interp.machine.JobKind.init);
    const exit = @intFromEnum(ediabasd.interp.machine.JobKind.exit);
    const ident = @intFromEnum(ediabasd.interp.machine.JobKind.ident);
    for ([_]trace_follow.Interface{ .offline, .capture }, [_]u32{ 10991, 20390 }) |interface, steps| {
        const t = try trace_follow.followTailJobs(a, interface);
        try testing.expectEqual(2, t.runs);
        try testing.expectEqual(2, t.runs_complete);
        try testing.expectEqual(0, t.stopped_at.len);
        try testing.expectEqual(steps, t.steps);
        try testing.expectEqual(24, t.job_lines[own]);
        try testing.expectEqual(8, t.job_lines[init]);
        try testing.expectEqual(4, t.job_lines[exit]);
        try testing.expectEqual(1, t.job_lines[ident]);
        try testing.expectEqual(37, t.end_lines);
    }
    for ([_]trace_follow.Interface{ .offline, .capture }, [_]u32{ 1830 - 3, 1843 - 3 }) |interface, steps| {
        const f = try followFixturesJobs(a, interface);
        try testing.expectEqual(4, f.runs);
        try testing.expectEqual(4, f.runs_complete);
        try testing.expectEqual(0, f.stopped_at.len);
        try testing.expectEqual(steps, f.steps);
        try testing.expectEqual(50, f.job_lines[own]);
        try testing.expectEqual(4, f.job_lines[init]);
        try testing.expectEqual(0, f.job_lines[exit] + f.job_lines[ident]);
        try testing.expectEqual(54, f.end_lines);
    }
}

test "the fixtures on offline and on capture: every run to its end, the steps task 2 pinned, no mismatch" {
    // trace-fixtures.txt.gz: fix_core 1,289 `>` lines, fix_files 46, fix_host 245, fix_iface 250,
    // 1,830 in all; trace-fixtures-capture.txt.gz the same but fix_iface 263, 1,843 (task 2's
    // counts, policy/cases/golden/README.md). Every one is compared but FILE_OUTSIDE's last three
    // (decision C: this engine's FILE_OUTSIDE ends at its fopen; see
    // trace_follow.withFileOutside, which every follow applies).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const off = try followFixtures(a, .offline);
    const cap = try followFixtures(a, .capture);
    for ([_]ediabasd.testing.trace_follow.Followed{ off, cap }) |f| {
        try testing.expectEqual(4, f.runs);
        try testing.expectEqual(4, f.runs_complete);
        try testing.expectEqual(0, f.stopped_at.len);
        try testing.expectEqualStrings("fix_core", f.per_run[0].name);
        try testing.expectEqual(1289, f.per_run[0].steps);
        try testing.expectEqualStrings("fix_files", f.per_run[1].name);
        try testing.expectEqual(46 - 3, f.per_run[1].steps);
        try testing.expectEqualStrings("fix_host", f.per_run[2].name);
        try testing.expectEqual(245, f.per_run[2].steps);
        try testing.expectEqualStrings("fix_iface", f.per_run[3].name);
    }
    try testing.expectEqual(250, off.per_run[3].steps);
    try testing.expectEqual(263, cap.per_run[3].steps);
    try testing.expectEqual(1830 - 3, off.steps);
    try testing.expectEqual(1843 - 3, cap.steps);
    // Without the replacement the first difference is FILE_OUTSIDE's fopen, which the .NET
    // engine opened and this one refuses.
    for ([_]ediabasd.testing.trace_follow.Interface{ .offline, .capture }) |interface| {
        const raw = try followFixturesAs(a, interface, false);
        const mm = raw.mismatch orelse return error.TestUnexpectedResult;
        try testing.expectEqualStrings("fix_files", mm.run);
        try testing.expectEqualStrings("FILE_OUTSIDE", mm.job);
        try testing.expectEqualStrings("<000001BD: fopen I0: $0, #\"/etc/hosts\"", mm.expected);
        try testing.expectEqualStrings("SetError: EDIABAS_BIP_0006", mm.got);
    }
}

test "every one of the 168 implemented opcodes ran under comparison, but date, time and ticks" {
    // Corpus a, the tail (offline and capture) and the fixtures (offline and capture) together,
    // each followed to its end through the JobHost: 97 core opcodes and 71 host ones, but the
    // three that read the clock, whose values no trace holds (fix_clock is recorded, not traced;
    // clock.zig and ops_env.zig hold them on a fixed clock).
    const trace_follow = ediabasd.testing.trace_follow;
    const run = ediabasd.interp.run;
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var seen = (try trace_follow.followCorpusA(a)).opcodes;
    seen.setUnion((try trace_follow.followTail(a, .offline)).opcodes);
    seen.setUnion((try trace_follow.followTail(a, .capture)).opcodes);
    seen.setUnion((try followFixtures(a, .offline)).opcodes);
    seen.setUnion((try followFixtures(a, .capture)).opcodes);
    var implemented: usize = 0;
    var missing: usize = 0;
    for (0..ediabasd.interp.operand.opcode_count) |c| {
        const op = run.opcode(@intCast(c)).?;
        if (op.kind == .unimplemented) {
            try testing.expect(!seen.isSet(c));
            continue;
        }
        implemented += 1;
        const clock_op = std.mem.eql(u8, op.mnemonic, "date") or std.mem.eql(u8, op.mnemonic, "time") or std.mem.eql(u8, op.mnemonic, "ticks");
        if (seen.isSet(c) == clock_op) {
            std.debug.print("opcode {s}: {s}\n", .{ op.mnemonic, if (clock_op) "a clock opcode ran" else "implemented, never run under comparison" });
            missing += 1;
        }
    }
    try testing.expectEqual(0, missing);
    try testing.expectEqual(168, implemented);
    try testing.expectEqual(165, seen.count());
}

/// The text of `run NAME`'s lines in a steps file, without its run line.
fn runSection(text: []const u8, run_name: []const u8) ?[]const u8 {
    var it = std.mem.splitScalar(u8, text, '\n');
    var start: ?usize = null;
    var at: usize = 0;
    while (it.next()) |l| : (at += l.len + 1) {
        if (!std.mem.startsWith(u8, l, "run ")) continue;
        if (start) |s| return text[s..at];
        if (std.mem.eql(u8, l["run ".len..], run_name)) start = at + l.len + 1;
    }
    return if (start) |s| text[@min(s, text.len)..] else null;
}

const IfaceKind = enum { offline, capture };

/// Runs fix_iface's run of a .NET steps file on the Zig job host, on a fresh interface of
/// `kind` for the run (as the .NET runner's), and holds every
/// line each job writes, and its end line, to the file's. On capture, each own job's calls line
/// is held to `calls_jsonl` too. Returns the `>` lines compared and the interface opcodes among
/// them.
fn followIface(a: std.mem.Allocator, steps_gz: []const u8, kind: IfaceKind, calls_jsonl: []const u8) !struct { steps: u32, x_ops: std.StaticBitSet(256) } {
    const interp = ediabasd.interp;
    const container = interp.container;
    const text = try ediabasd.testing.trace_follow.gunzip(a, steps_gz);
    const section = runSection(text, "fix_iface") orelse return error.TestUnexpectedResult;
    var files: ediabasd.testing.trace_follow.FilesLoader = .{ .files = &.{.{ .name = "fix_iface.prg", .data = fixIface(a) }} };
    var diag: container.Diagnostic = .{};
    const program = try container.open(a, files.loader(), "fix_iface.prg", &diag);

    var offline: interp.iface_offline.Offline = .{};
    var capture: interp.iface_capture.Capture = .init(a);
    const interface = switch (kind) {
        .offline => offline.interface(),
        .capture => capture.interface(),
    };
    // The job host as the follower builds it (no fix_iface job reads the config or a file).
    var props: interp.props.Props = try .init(a, "/ecu");
    try interp.host.setInterface(&props, interface);
    var user_files: interp.files.Files = .init(a, ediabasd.testing.no_files.io, std.Io.Dir.cwd(), "");
    var cache: interp.ops_tables.Cache = try .init(a, &program);
    var fixed: interp.clock.Fixed = .{ .gpa = a, .local = .{ .year = 2026, .month = 1, .day = 1, .hour = 0, .minute = 0, .second = 0, .ticks_ms = 0 } };
    var host: interp.host.JobHost = .init(a, .{
        .program = &program,
        .loader = files.loader(),
        .cache = &cache,
        .props = &props,
        .files = &user_files,
        .clock = fixed.clock(),
        .interface = interface,
    });
    const shared = try a.create(interp.machine.SharedMemory);
    shared.* = .init(a);
    var m: interp.machine.Machine = try .init(a, shared);

    var calls_lines = std.mem.tokenizeScalar(u8, calls_jsonl, '\n');
    var calls_index: i64 = 0;
    var mark = capture.mark();
    var steps: u32 = 0;
    var x_ops: std.StaticBitSet(256) = .initEmpty();
    var lines = std.mem.splitScalar(u8, section, '\n');
    while (lines.next()) |job_line| {
        if (job_line.len == 0) continue;
        if (!std.mem.startsWith(u8, job_line, "job fix_iface.prg ")) return error.TestUnexpectedResult;
        var fields = std.mem.splitScalar(u8, job_line["job fix_iface.prg ".len..], ' ');
        const job_name = fields.next().?;
        const job_kind = std.meta.stringToEnum(interp.machine.JobKind, fields.next().?).?;
        const hex = fields.next().?;
        const args: []u8 = if (std.mem.eql(u8, hex, "-")) &.{} else try a.alloc(u8, hex.len / 2);
        if (args.len > 0) _ = try std.fmt.hexToBytes(args, hex);
        // The lines the .NET engine wrote for the job, up to its end line.
        var want: std.ArrayList(u8) = .empty;
        const end_line = while (lines.next()) |l| {
            if (std.mem.startsWith(u8, l, "end ")) break l;
            if (l.len > 0 and l[0] == '>') {
                steps += 1;
                const mnemonic = l[">00000000: ".len..];
                if (mnemonic[0] == 'x') {
                    const op_name = mnemonic[0 .. std.mem.indexOfScalar(u8, mnemonic, ' ') orelse mnemonic.len];
                    for (0..interp.operand.opcode_count) |c| {
                        if (std.mem.eql(u8, interp.run.opcode(@intCast(c)).?.mnemonic, op_name)) x_ops.set(c);
                    }
                }
            }
            try want.appendSlice(a, l);
            try want.append(a, '\n');
        } else return error.TestUnexpectedResult;

        const job = program.job(job_name) orelse return error.TestUnexpectedResult;
        var out: std.Io.Writer.Allocating = .init(a);
        const ended = try host.runJob(&m, job, .{ .kind = job_kind, .args = args, .trace = &out.writer });
        const got_end: []const u8 = switch (ended.outcome) {
            .done => "end ok",
            .failed => "end failed",
            .raised => |code| try std.fmt.allocPrint(a, "end error {s}", .{interp.errors.name(code).?}),
            .not_ported, .step_limit, .cancelled => "(not run to its end)",
        };
        errdefer std.debug.print("{t} {s} {s}\nexpected:\n{s}{s}\ngot:\n{s}{s}\n", .{ kind, job_name, hex, want.items, end_line, out.written(), got_end });
        try testing.expectEqualStrings(want.items, out.written());
        try testing.expectEqualStrings(end_line, got_end);

        if (kind == .capture and job_kind == .own) {
            // The calls file holds every fixture run; fix_iface's lines are the ones held here.
            const line = while (calls_lines.next()) |l| {
                if (std.mem.indexOf(u8, l, "\"run\":\"fix_iface\"") != null) break l;
            } else return error.TestUnexpectedResult;
            const v = try std.json.parseFromSliceLeaky(std.json.Value, a, line, .{});
            const o = v.object;
            try testing.expectEqualStrings("fix_iface", o.get("run").?.string);
            try testing.expectEqual(calls_index, o.get("index").?.integer);
            try testing.expect(std.mem.startsWith(u8, o.get("job").?.string, job_name));
            const calls = capture.callsSince(mark);
            const want_calls = o.get("calls").?.array.items;
            try testing.expectEqual(want_calls.len, calls.len);
            for (want_calls, calls) |w, g| try testing.expectEqualStrings(w.string, g);
            try testing.expectEqual(o.get("parameterSets").?.integer, capture.parameterSetsSince(mark));
            try expectInts(u32, o.get("lastCommParameter").?, capture.lastCommParameter());
            try expectInts(i16, o.get("lastCommAnswerLen").?, capture.lastCommAnswerLen());
            calls_index += 1;
            mark = capture.mark();
        }
    }
    if (kind == .capture) {
        // Every line of the calls file's fix_iface run was held.
        while (calls_lines.next()) |line| {
            if (std.mem.indexOf(u8, line, "\"run\":\"fix_iface\"") != null) return error.TestUnexpectedResult;
        }
        try testing.expectEqual(27, calls_index);
    }
    return .{ .steps = steps, .x_ops = x_ops };
}

/// A calls line's array (null, or integers) against what the Zig capture holds.
fn expectInts(comptime T: type, want: std.json.Value, got: ?[]const T) !void {
    switch (want) {
        .null => try testing.expectEqual(null, got),
        .array => |arr| {
            const g = got orelse return error.TestUnexpectedResult;
            try testing.expectEqual(arr.items.len, g.len);
            for (arr.items, g) |w, x| try testing.expectEqual(w.integer, x);
        },
        else => return error.TestUnexpectedResult,
    }
}

test "fix_iface on offline and on capture: every step of the 23 interface opcodes is the .NET engine's, and capture's calls are its calls file's" {
    // Ruling F3: each of the 23 opcodes has a step-level reference on both interfaces
    // (trace-fixtures.txt.gz on offline, trace-fixtures-capture.txt.gz on capture), and this is
    // where the Zig opcodes are held to it, every `>`, `<` and SetError line and each job's end
    // line, the registers carried from job to job. The `>` lines are task 2's counts: 250 on
    // offline, 263 on capture. On capture each own job's calls, parameter sets and last arrays
    // are fixtures-capture-calls.jsonl's (the jobs before the run's first own job make no call).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const off = try followIface(a, @embedFile("trace_fixtures_gz"), .offline, "");
    const cap = try followIface(a, @embedFile("trace_fixtures_capture_gz"), .capture, @embedFile("fixtures_capture_calls"));
    try testing.expectEqual(250, off.steps);
    try testing.expectEqual(263, cap.steps);
    try testing.expectEqual(23, ediabasd.interp.ops_iface.mnemonics.len);
    for (ediabasd.interp.ops_iface.mnemonics) |mnemonic| {
        const code = for (0..ediabasd.interp.operand.opcode_count) |c| {
            if (std.mem.eql(u8, ediabasd.interp.run.opcode(@intCast(c)).?.mnemonic, mnemonic)) break c;
        } else return error.TestUnexpectedResult;
        errdefer std.debug.print("{s}: no step\n", .{mnemonic});
        try testing.expect(off.x_ops.isSet(code));
        try testing.expect(cap.x_ops.isSet(code));
    }
    try testing.expectEqual(23, off.x_ops.count());
    try testing.expectEqual(23, cap.x_ops.count());
}

const listing = ediabasd.dev.listing;

/// listing.write on `data`; the error, or null when it lists it.
fn listingError(a: std.mem.Allocator, data: []const u8, diag: *listing.Diagnostic) ?anyerror {
    var out: std.Io.Writer.Allocating = .init(a);
    listing.writeDiagnosed(&out.writer, a, data, diag) catch |e| return e;
    return null;
}

test "fix_core.prg and fix_files.prg are refused, as BESTDIS refuses a file with no version info or uses list" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    // The builder leaves the version info offset (0x94) at -1 and, with no uses, 0x7C too:
    // BESTDIS seeks to -1 there without checking and throws (Program.cs:527-531).
    for ([_][]u8{ fixCore(a), fixFiles(a) }) |data| {
        var diag: listing.Diagnostic = .{};
        try testing.expectEqual(error.NotSgbd, listingError(a, data, &diag).?);
        try testing.expect(std.mem.indexOf(u8, diag.message, "0x94") != null);
    }
    // With the version info there, the uses list at -1 is the next refusal (Program.cs:501-504).
    var diag: listing.Diagnostic = .{};
    const data = fixFiles(a);
    std.mem.writeInt(i32, data[0x94..][0..4], 0x9C, .little);
    try testing.expectEqual(error.NotSgbd, listingError(a, data, &diag).?);
    try testing.expect(std.mem.indexOf(u8, diag.message, "0x7C") != null);
}

test "a file shorter than its header, and one whose job table runs past the end, are NotSgbd" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var diag: listing.Diagnostic = .{};
    const data = fixFiles(a);
    try testing.expectEqual(error.NotSgbd, listingError(a, data[0..0x9B], &diag).?);
    try testing.expect(std.mem.indexOf(u8, diag.message, "header") != null);
    try testing.expectEqual(error.NotSgbd, listingError(a, "", &diag).?);

    // The job table's count says more jobs than the file can hold.
    const at: usize = @intCast(std.mem.readInt(i32, data[0x88..][0..4], .little));
    std.mem.writeInt(i32, data[at..][0..4], @intCast(data.len / 0x44), .little);
    diag = .{};
    try testing.expectEqual(error.NotSgbd, listingError(a, data, &diag).?);
    try testing.expect(std.mem.indexOf(u8, diag.message, "job table") != null);
    // A negative count is refused too (CheckLayout), though BESTDIS would list no jobs.
    std.mem.writeInt(i32, data[at..][0..4], -1, .little);
    try testing.expectEqual(error.NotSgbd, listingError(a, data, &diag).?);
    // A job table pointer past the end.
    std.mem.writeInt(i32, data[0x88..][0..4], @intCast(data.len), .little);
    try testing.expectEqual(error.NotSgbd, listingError(a, data, &diag).?);
}

// ---------------------------------------------------------------------------------------------
// The job service's fixtures (plan 5, task 4): what policy/cases/golden/job-cases.json runs the .NET
// front on. Every job meant to pass the description screen says "Status lesen"; every name is
// one the built-in policy allows (^STATUS_[A-Z0-9_]+$ or an exact name). A job that reaches
// the cable connects, sets BMW-FAST with link-cases.json's parameters (the gate fixtures'
// gate_fast_block) and sends one of two telegrams of policy/cases/telegram-cases.json, the gate
// fixtures' two: ReadECUIdentification (gate_ident, 82 12 F1 1A 80, allowed) or
// ClearDiagnosticInformation (gate_write, 83 12 F1 14 FF FF, refused by the gate before the
// line).

const status_lesen = "JOBCOMMENT:Status lesen\n";
const fixture_origin = "ORIGIN:bimmer-bridge ediabasd/src/testing/fixtures.zig\n";

/// xconnect, then BMW-FAST: xsetpar of link-cases.json's parameters.
fn setBmwFast(a: *Asm) void {
    _ = a.op("xconnect", .none, .none) // xconnect
        .op("move", .{ .reg_s = reg.S1 }, longBlock(&gate_fast_block)) // move    S1, {params}
        .op("xsetpar", .{ .reg_s = reg.S1 }, .none); // xsetpar S1
}

/// Connects, sets BMW-FAST, sends `telegram` and stores the answer as ANTWORT.
fn sendTelegram(arena: std.mem.Allocator, comptime telegram: []const u8) []const u8 {
    var a: Asm = .init(arena);
    setBmwFast(&a);
    _ = a.op("xsend", .{ .reg_s = reg.S2 }, bytesArg(telegram)) // xsend   S2, {telegram}
        .op("ergy", str("ANTWORT"), .{ .reg_s = reg.S2 }); // ergy    "ANTWORT", S2
    return end(&a);
}

/// Two eoj and nothing before them.
fn nothing(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    return end(&a);
}

/// JOB_STATUS OKAY and nothing else.
fn jobOkay(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("ergs", str("JOB_STATUS"), str("OKAY")); // ergs    "JOB_STATUS", "OKAY"
    return end(&a);
}

/// One result of each type the API reads (B W D C I L R S Y; BEST/2 has no op that stores a Q or
/// an LL), a name given twice, a real that is NaN and one that is infinite (BIP-0011 masked),
/// and JOB_STATUS OKAY. Each result is stored behind an `etag` on its own name, as EDIABAS SGBDs
/// do: EdiabasLib filters the results only there (EdOperations.cs:990), so with a results
/// request naming JOB_STATUS only that result is stored, and with none every result is.
fn statusTypen(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("settmr", .{ .imm32 = 1 << bip_0011_bit }, .none); // settmr  #$100          ; BIP-0011 does not end the job
    tagged(&a, "ergb", "ERG_B", .{ .imm8 = 0x12 }); // ergb    "ERG_B", #$12
    tagged(&a, "ergw", "ERG_W", .{ .imm16 = 0x1234 }); // ergw    "ERG_W", #$1234
    tagged(&a, "ergd", "ERG_D", .{ .imm32 = 0x12345678 }); // ergd    "ERG_D", #$12345678
    tagged(&a, "ergc", "ERG_C", .{ .imm8 = 0xFB }); // ergc    "ERG_C", #-5
    tagged(&a, "ergi", "ERG_I", .{ .imm16 = 0xFB2E }); // ergi    "ERG_I", #-1234
    tagged(&a, "ergl", "ERG_L", .{ .imm32 = 0xFFFE1DC0 }); // ergl    "ERG_L", #-123456
    _ = a.op("a2flt", .{ .reg_s = reg.F0 }, str("1.5")); // a2flt   F0, "1.5"
    tagged(&a, "ergr", "ERG_R", .{ .reg_s = reg.F0 }); // ergr    "ERG_R", F0
    tagged(&a, "ergs", "ERG_S", str("Text")); // ergs    "ERG_S", "Text"
    _ = a.op("move", .{ .reg_s = reg.S2 }, bytesArg("\x01\x02\xFF")); // move    S2, {01 02 FF}
    tagged(&a, "ergy", "ERG_Y", .{ .reg_s = reg.S2 }); // ergy    "ERG_Y", S2
    tagged(&a, "ergb", "DOPPELT", .{ .imm8 = 1 }); // ergb    "DOPPELT", #1
    tagged(&a, "ergb", "DOPPELT", .{ .imm8 = 2 }); // ergb    "DOPPELT", #2       ; the later value, in the earlier place
    _ = a.op("fix2flt", .{ .reg_s = reg.F1 }, .{ .imm8 = 0 }) // fix2flt F1, #$0.B
        .op("fix2flt", .{ .reg_s = reg.F2 }, .{ .imm8 = 0 }) // fix2flt F2, #$0.B
        .op("fdiv", .{ .reg_s = reg.F1 }, .{ .reg_s = reg.F2 }); // fdiv    F1, F2         ; NaN, masked
    tagged(&a, "ergr", "ERG_NAN", .{ .reg_s = reg.F1 }); // ergr    "ERG_NAN", F1
    _ = a.op("fix2flt", .{ .reg_s = reg.F3 }, .{ .imm8 = 1 }) // fix2flt F3, #$1.B
        .op("fix2flt", .{ .reg_s = reg.F4 }, .{ .imm8 = 0 }) // fix2flt F4, #$0.B
        .op("fdiv", .{ .reg_s = reg.F3 }, .{ .reg_s = reg.F4 }); // fdiv    F3, F4         ; +infinity, masked
    tagged(&a, "ergr", "ERG_INF", .{ .reg_s = reg.F3 }); // ergr    "ERG_INF", F3
    _ = a.op("clrt", .none, .none); // clrt
    tagged(&a, "ergs", "JOB_STATUS", str("OKAY")); // ergs    "JOB_STATUS", "OKAY"
    return end(&a);
}

/// `etag over, name ; erg_op name, value ; over:`: the result is stored only when the job has
/// no results request or its request names it. etag's first operand is near: relative to the
/// next instruction (as in etagProbe).
fn tagged(a: *Asm, comptime erg_op: []const u8, comptime result: []const u8, value: best_asm.Arg) void {
    var stored: Asm = .init(a.arena);
    const erg = stored.op(erg_op, str(result), value).bytes();
    _ = a.op("etag", .{ .imm32 = @intCast(erg.len) }, str(result)) // etag    over, result
        .op(erg_op, str(result), value); // erg_op  result, value ; over:
}

/// Two result sets; JOB_STATUS only in the second.
fn statusZwei(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("ergs", str("WERT"), str("eins")) // ergs    "WERT", "eins"
        .op("enewset", .none, .none) // enewset
        .op("ergs", str("WERT"), str("zwei")) // ergs    "WERT", "zwei"
        .op("ergs", str("JOB_STATUS"), str("OKAY")); // ergs    "JOB_STATUS", "OKAY"
    return end(&a);
}

/// The argument bytes as the binary result ARGS.
fn statusArgs(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("pary", .{ .reg_s = reg.S1 }, .none) // pary    S1
        .op("ergy", str("ARGS"), .{ .reg_s = reg.S1 }); // ergy    "ARGS", S1
    return end(&a);
}

/// Ends in an error the SGBD raises itself: a NaN with BIP-0011 masked, then eerr, which raises
/// the error whose trap bit is set (BIP-0011).
fn statusFehler(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("settmr", .{ .imm32 = 1 << bip_0011_bit }, .none) // settmr  #$100
        .op("fix2flt", .{ .reg_s = reg.F0 }, .{ .imm8 = 0 }) // fix2flt F0, #$0.B
        .op("fix2flt", .{ .reg_s = reg.F1 }, .{ .imm8 = 0 }) // fix2flt F1, #$0.B
        .op("fdiv", .{ .reg_s = reg.F0 }, .{ .reg_s = reg.F1 }) // fdiv    F0, F1         ; BIP-0011, masked: trap bit 8
        .op("eerr", .none, .none); // eerr                   ; raises BIP-0011: the job ends here
    return end(&a);
}

/// A jump to itself: the job never ends on its own.
fn statusEndlos(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("jump", .{ .imm32 = @bitCast(@as(i32, -6)) }, .none); // self: jump self
    return end(&a);
}

/// IDENT's description holds a term the screen refuses ("loesch"): IDENT is an exact name the
/// policy allows without the screen, so a job service that screened it would refuse it, and the
/// cases that run IDENT answer ok only because it is not screened.
const ident_comment = "JOBCOMMENT:Identifikation, Fehler loeschen\n";

/// fix_job.prg: the job service's main fixture.
pub fn fixJob(arena: std.mem.Allocator) []u8 {
    var b: SgbdBuilder = .init(arena);
    return b.info("ECU:FIX_JOB\n" ++ fixture_origin)
        .job("INITIALISIERUNG", "JOBCOMMENT:Sets DONE\n", initialisierung(arena))
        .job("ENDE", "JOBCOMMENT:Does nothing\n", nothing(arena))
        .job("STATUS_TYPEN", status_lesen, statusTypen(arena))
        .job("STATUS_ZWEI", status_lesen, statusZwei(arena))
        .job("STATUS_ARGS", status_lesen ++ "ARG:WERT\nARGTYPE:string\nARGCOMMENT:Kanal\n", statusArgs(arena))
        .job("STATUS_ARGS_TERM", status_lesen ++ "ARG:WERT\nARGTYPE:string\nARGCOMMENT:Wert loeschen\n", statusArgs(arena))
        .job("STATUS_ARGS_STUMM", status_lesen, statusArgs(arena))
        .job("STATUS_OHNE_TEXT", "", jobOkay(arena))
        .job("STATUS_TERM", "JOBCOMMENT:Status schreiben\n", jobOkay(arena))
        .job("STATUS_FEHLER", status_lesen, statusFehler(arena))
        .job("STATUS_ENDLOS", status_lesen, statusEndlos(arena))
        .job("STATUS_LESEN_TEL", status_lesen, sendTelegram(arena, gate_ident))
        .job("STATUS_VERBOTEN", status_lesen, sendTelegram(arena, gate_write))
        .job("IDENT", ident_comment, sendTelegram(arena, gate_ident))
        // STATUS_KLEIN runs STATUS_ZWEI's code; its description block names it in lower case (as
        // many BMW SGBDs write some names), which the .NET engine finds for an underscore job.
        .alias("STATUS_KLEIN", "STATUS_ZWEI")
        .info("JOBNAME:status_klein\n" ++ status_lesen)
        .build();
}

/// fix_job2.prg: FIX_GROUP's second variant; STATUS_TYPEN with another description.
pub fn fixJob2(arena: std.mem.Allocator) []u8 {
    var b: SgbdBuilder = .init(arena);
    return b.info("ECU:FIX_JOB2\n" ++ fixture_origin)
        .job("INITIALISIERUNG", "JOBCOMMENT:Sets DONE\n", initialisierung(arena))
        .job("STATUS_TYPEN", "JOBCOMMENT:Status lesen (Variante 2)\n", statusTypen(arena))
        .job("IDENT", ident_comment, sendTelegram(arena, gate_ident))
        .build();
}

/// INITIALISIERUNG that connects and sets BMW-FAST.
fn initialisierungBmwFast(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    setBmwFast(&a);
    _ = a.op("ergi", str("DONE"), .{ .imm16 = 1 }); // ergi    "DONE", #1
    return end(&a);
}

/// ENDE that sends ClearDiagnosticInformation on the connection INITIALISIERUNG made.
fn endeVerboten(arena: std.mem.Allocator) []const u8 {
    var a: Asm = .init(arena);
    _ = a.op("xsend", .{ .reg_s = reg.S2 }, bytesArg(gate_write)); // xsend   S2, {83 12 F1 14 FF FF}
    return end(&a);
}

/// fix_ende.prg: its jobs answer, then its ENDE (run when the live instance closes) sends a
/// telegram the gate refuses.
pub fn fixEnde(arena: std.mem.Allocator) []u8 {
    var b: SgbdBuilder = .init(arena);
    return b.info("ECU:FIX_ENDE\n" ++ fixture_origin)
        .job("INITIALISIERUNG", "JOBCOMMENT:Connects and sets BMW-FAST\n", initialisierungBmwFast(arena))
        .job("STATUS_TYPEN", status_lesen, statusTypen(arena))
        .job("ENDE", "JOBCOMMENT:Sends ClearDiagnosticInformation\n", endeVerboten(arena))
        .build();
}

/// The group's IDENTIFIKATION: ReadECUIdentification, then VARIANTE from the answer's byte 4 (its
/// last data byte in a six-byte answer, checksum last): 01 FIX_JOB, 02 FIX_JOB2, 03 FIX_GROUP
/// (the group itself: a variant that exists only as a .grp), else none.
///   comp B0, #1 ; jnz not1 ; ergs "VARIANTE", "FIX_JOB" ; jump done
///   not1: comp B0, #2 ; jnz not2 ; ergs "VARIANTE", "FIX_JOB2" ; jump done
///   not2: comp B0, #3 ; jnz done ; ergs "VARIANTE", "FIX_GROUP" ; done: eoj
fn identifikation(arena: std.mem.Allocator) []const u8 {
    var v3: Asm = .init(arena);
    const third = v3.op("ergs", str("VARIANTE"), str("FIX_GROUP")).bytes();
    var c3: Asm = .init(arena);
    const check3 = c3.op("comp", .{ .reg_ab = reg.B0 }, .{ .imm8 = 3 }) // comp    B0, #3
        .op("jnz", .{ .imm32 = @intCast(third.len) }, .none).bytes(); // jnz     done
    var v2: Asm = .init(arena);
    const second = v2.op("ergs", str("VARIANTE"), str("FIX_JOB2")) // ergs    "VARIANTE", "FIX_JOB2"
        .op("jump", .{ .imm32 = @intCast(check3.len + third.len) }, .none).bytes(); // jump done
    var c2: Asm = .init(arena);
    const check2 = c2.op("comp", .{ .reg_ab = reg.B0 }, .{ .imm8 = 2 }) // comp    B0, #2
        .op("jnz", .{ .imm32 = @intCast(second.len) }, .none).bytes(); // jnz     not2
    var v1: Asm = .init(arena);
    const first = v1.op("ergs", str("VARIANTE"), str("FIX_JOB")) // ergs    "VARIANTE", "FIX_JOB"
        .op("jump", .{ .imm32 = @intCast(check2.len + second.len + check3.len + third.len) }, .none).bytes(); // jump done

    var a: Asm = .init(arena);
    setBmwFast(&a);
    _ = a.op("xsend", .{ .reg_s = reg.S2 }, bytesArg(gate_ident)) // xsend   S2, {82 12 F1 1A 80}
        .op("move", .{ .reg_ab = reg.B0 }, .{ .idx_imm = .{ .r = reg.S2, .idx = 4 } }) // move    B0, S2[#4]
        .op("comp", .{ .reg_ab = reg.B0 }, .{ .imm8 = 1 }) // comp    B0, #1
        .op("jnz", .{ .imm32 = @intCast(first.len) }, .none); // jnz     not1
    var e: Asm = .init(arena);
    return std.mem.concat(arena, u8, &.{ a.bytes(), first, check2, second, check3, third, end(&e) }) catch @panic("out of memory");
}

/// fix_group.grp: a group file whose IDENTIFIKATION names FIX_JOB, FIX_JOB2 or itself. Its
/// INITIALISIERUNG (as upstream's cmd_ident.grp has one) is what EdiabasLib runs first: without
/// it, resolving the group fails with SYS-0008.
pub fn fixGroup(arena: std.mem.Allocator) []u8 {
    var b: SgbdBuilder = .init(arena);
    return b.fileType(0)
        .info("ECU:FIX_GROUP\n" ++ fixture_origin)
        .job("INITIALISIERUNG", "JOBCOMMENT:Sets DONE\n", initialisierung(arena))
        .job("IDENTIFIKATION", "JOBCOMMENT:Identifikation der Variante\n", identifikation(arena))
        .build();
}

/// fix_job_uses.prg: uses fix_job.prg and holds none of its STATUS_ jobs, so every STATUS_ job
/// it runs, and the description the screen reads for it, comes from the used file.
pub fn fixJobUses(arena: std.mem.Allocator) []u8 {
    var b: SgbdBuilder = .init(arena);
    return b.info("ECU:FIX_JOB_USES\n" ++ fixture_origin)
        .uses(&.{"fix_job"})
        .job("INITIALISIERUNG", "JOBCOMMENT:Sets DONE\n", initialisierung(arena))
        .build();
}

/// A RESULTCOMMENT line of 1,098 bytes before its newline: EdiabasNet.ReadDescriptions reads
/// the info section in records of at most 1,098 bytes, so what follows on the same line is read
/// as a line of its own.
const long_result_comment = "RESULTCOMMENT:" ++ "x" ** (1098 - "RESULTCOMMENT:".len);

/// fix_shapes.prg (P5-R14): one job per info-section shape in which EdiabasLib's own reading of
/// a description (EdiabasNet.ReadDescriptions, _JOBCOMMENTS and _ARGUMENTS, through
/// JobDescriptions.IgnoreCase), which the reference's screen reads, differs from sgbd.zig's
/// (the VM agent's SgbdFile.cs), which describe and the Zig screen read. Each job's term sits
/// only where EdiabasLib's reading sees it, so sgbd.zig alone would pass it; sgbd.zig flags each
/// (screen_differs) and the screen refuses it. STATUS_KOMMENTAR_KLEIN and
/// STATUS_ARGKOMMENTAR_KLEIN are the controls: a key in lower case that neither reading sees.
pub fn fixShapes(arena: std.mem.Allocator) []u8 {
    var b: SgbdBuilder = .init(arena);
    return b.info("ECU:FIX_SHAPES\n" ++ fixture_origin)
        .job("INITIALISIERUNG", "JOBCOMMENT:Sets DONE\n", initialisierung(arena))
        // A lower-case jobname: line before the job's own block: EdiabasLib starts a block there
        // (StartsWith ignoring case) and keeps the first block of a name; sgbd.zig reads the
        // lines as INITIALISIERUNG's.
        .info("jobname:STATUS_NAME_KLEIN\nJOBCOMMENT:Wert schreiben\n")
        .job("STATUS_NAME_KLEIN", status_lesen, jobOkay(arena))
        // A lower-case arg: line as the first argument: EdiabasLib starts a row there (its name
        // unread) and the ARGCOMMENT after it joins that row; sgbd.zig drops both.
        .job("STATUS_ARG_KLEIN", status_lesen ++ "arg:MODUS\nARGCOMMENT:Wert setzen\nARG:KANAL\nARGCOMMENT:Kanal\n", jobOkay(arena))
        // An ARGCOMMENT after a RESULT line: EdiabasLib adds it to the last ARG row; sgbd.zig
        // drops it.
        .job("STATUS_ARG_NACH_RESULT", status_lesen ++ "ARG:KANAL\nARGCOMMENT:Kanal\nRESULT:WERT\nARGCOMMENT:Wert setzen\n", jobOkay(arena))
        // Two blocks whose names differ only in case: JobDescriptions.IgnoreCase keeps the one
        // in upper case, sgbd.zig the first.
        .codeJob("STATUS_GROSS", jobOkay(arena))
        .info("JOBNAME:status_gross\n" ++ status_lesen ++ "JOBNAME:STATUS_GROSS\nJOBCOMMENT:Wert schreiben\n")
        // JOBNAME lines that EdiabasLib keys untrimmed (a CR, a NUL, a space), so it never finds
        // them; sgbd.zig trims them and does.
        .codeJob("STATUS_CR", jobOkay(arena))
        .info("JOBNAME:STATUS_CR\r\nJOBCOMMENT:Status lesen\r\n")
        .codeJob("STATUS_NUL", jobOkay(arena))
        .info("JOBNAME:STATUS_NUL\x00\n" ++ status_lesen)
        .codeJob("STATUS_SPACE", jobOkay(arena))
        .info("JOBNAME:STATUS_SPACE \n" ++ status_lesen)
        // The same, before a second block of the name: EdiabasLib finds only the second.
        .codeJob("STATUS_LEER", jobOkay(arena))
        .info("JOBNAME: STATUS_LEER\n" ++ status_lesen ++ "JOBNAME:STATUS_LEER\nJOBCOMMENT:Wert schreiben\n")
        // A line past 1,097 bytes: EdiabasLib reads its rest as a JOBCOMMENT line; sgbd.zig
        // reads it as part of a RESULTCOMMENT.
        .job("STATUS_LANG", status_lesen ++ "RESULT:WERT\n" ++ long_result_comment ++ "JOBCOMMENT:Wert schreiben\n", jobOkay(arena))
        // A comment line ending in CR, before another: EdiabasLib keeps the CR, so its text and
        // its hash differ from sgbd.zig's; the case pins sgbd.zig's hash. (On the last line the
        // pin's trim would hide the CR.)
        .job("STATUS_CR_TEXT", "JOBCOMMENT:Status lesen\r\nJOBCOMMENT:Kanal 1\n", jobOkay(arena))
        // The controls: keys in lower case that neither reading sees (EdiabasLib stores them as
        // written, and the result getters look names up in upper case).
        .job("STATUS_KOMMENTAR_KLEIN", status_lesen ++ "jobcomment:Wert schreiben\n", jobOkay(arena))
        .job("STATUS_ARGKOMMENTAR_KLEIN", status_lesen ++ "ARG:KANAL\nargcomment:Wert setzen\n", jobOkay(arena))
        // Last: an info section that ends without a newline. EdiabasLib never reads its last
        // line; sgbd.zig does, so it gives this job an argument row EdiabasLib does not.
        .job("STATUS_OHNE_LF", status_lesen ++ "ARG:KANAL", jobOkay(arena))
        .build();
}

/// Writes the job service's fixtures into dir.
fn writeJobFixtures(io: std.Io, dir: std.Io.Dir, arena: std.mem.Allocator) !void {
    try dir.writeFile(io, .{ .sub_path = "fix_job.prg", .data = fixJob(arena) });
    try dir.writeFile(io, .{ .sub_path = "fix_job2.prg", .data = fixJob2(arena) });
    try dir.writeFile(io, .{ .sub_path = "fix_ende.prg", .data = fixEnde(arena) });
    try dir.writeFile(io, .{ .sub_path = "fix_group.grp", .data = fixGroup(arena) });
    try dir.writeFile(io, .{ .sub_path = "fix_job_uses.prg", .data = fixJobUses(arena) });
    try dir.writeFile(io, .{ .sub_path = "fix_shapes.prg", .data = fixShapes(arena) });
}

const fix_job_names = [_][]const u8{
    "INITIALISIERUNG",  "ENDE",              "STATUS_TYPEN",     "STATUS_ZWEI", "STATUS_ARGS",
    "STATUS_ARGS_TERM", "STATUS_ARGS_STUMM", "STATUS_OHNE_TEXT", "STATUS_TERM", "STATUS_FEHLER",
    "STATUS_ENDLOS",    "STATUS_LESEN_TEL",  "STATUS_VERBOTEN",  "IDENT",       "STATUS_KLEIN",
};

/// A job's JOBCOMMENT lines, joined as the screen reads them.
fn commentText(a: std.mem.Allocator, j: *const sgbd.Job) ![]const u8 {
    return std.mem.join(a, "\n", j.comment);
}

test "fix_job.prg, fix_job2.prg, fix_ende.prg and fix_group.grp read back: the job names, the comments and the argument rows" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const eoj2 = [_]u8{ 0x1D, 0x00, 0x1D, 0x00 };

    var diag: sgbd.Diagnostic = .{};
    const job = try sgbd.parse(a, fixJob(a), &diag);
    try testing.expectEqualStrings("FIX_JOB", job.infoValue("ECU").?);
    try testing.expectEqual(fix_job_names.len, job.jobs.len);
    for (fix_job_names, job.jobs) |e, j| {
        try testing.expectEqualStrings(e, j.name);
        try testing.expect(std.mem.endsWith(u8, try job.jobCode(a, e), &eoj2));
    }
    // STATUS_KLEIN shares STATUS_ZWEI's code; its description block names it in lower case.
    try testing.expectEqualSlices(u8, try job.jobCode(a, "STATUS_ZWEI"), try job.jobCode(a, "STATUS_KLEIN"));
    for ([_][]const u8{ "STATUS_TYPEN", "STATUS_ZWEI", "STATUS_ARGS", "STATUS_ARGS_TERM", "STATUS_ARGS_STUMM", "STATUS_FEHLER", "STATUS_ENDLOS", "STATUS_LESEN_TEL", "STATUS_VERBOTEN", "STATUS_KLEIN" }) |job_name| {
        try testing.expectEqualStrings("Status lesen", try commentText(a, job.job(job_name).?));
    }
    try testing.expectEqual(0, job.job("STATUS_OHNE_TEXT").?.comment.len);
    try testing.expectEqualStrings("Status schreiben", try commentText(a, job.job("STATUS_TERM").?));
    try testing.expectEqualStrings("Identifikation, Fehler loeschen", try commentText(a, job.job("IDENT").?));
    try testing.expect(job.job("STATUS_FEHLT") == null);

    // The argument rows: STATUS_ARGS and STATUS_ARGS_TERM describe one, STATUS_ARGS_STUMM none.
    for ([_][]const u8{ "STATUS_ARGS", "STATUS_ARGS_TERM" }, [_][]const u8{ "Kanal", "Wert loeschen" }) |job_name, comment| {
        const args = job.job(job_name).?.arguments;
        try testing.expectEqual(1, args.len);
        try testing.expectEqualStrings("WERT", args[0].name);
        try testing.expectEqualStrings("string", args[0].type.?);
        try testing.expectEqual(1, args[0].comment.len);
        try testing.expectEqualStrings(comment, args[0].comment[0]);
    }
    for (job.jobs) |j| {
        if (!std.mem.eql(u8, j.name, "STATUS_ARGS") and !std.mem.eql(u8, j.name, "STATUS_ARGS_TERM")) try testing.expectEqual(0, j.arguments.len);
    }

    // The two telegrams, and nothing else sent: each sending job's code holds its request.
    for ([_][]const u8{ "STATUS_LESEN_TEL", "IDENT" }) |job_name| try testing.expect(std.mem.indexOf(u8, try job.jobCode(a, job_name), gate_ident) != null);
    try testing.expect(std.mem.indexOf(u8, try job.jobCode(a, "STATUS_VERBOTEN"), gate_write) != null);

    const job2 = try sgbd.parse(a, fixJob2(a), &diag);
    try testing.expectEqualStrings("FIX_JOB2", job2.infoValue("ECU").?);
    try testing.expectEqual(3, job2.jobs.len);
    for ([_][]const u8{ "INITIALISIERUNG", "STATUS_TYPEN", "IDENT" }, job2.jobs) |e, j| try testing.expectEqualStrings(e, j.name);
    try testing.expectEqualStrings("Status lesen (Variante 2)", try commentText(a, job2.job("STATUS_TYPEN").?));

    const ende = try sgbd.parse(a, fixEnde(a), &diag);
    try testing.expectEqual(3, ende.jobs.len);
    for ([_][]const u8{ "INITIALISIERUNG", "STATUS_TYPEN", "ENDE" }, ende.jobs) |e, j| {
        try testing.expectEqualStrings(e, j.name);
        try testing.expect(std.mem.endsWith(u8, try ende.jobCode(a, e), &eoj2));
    }
    try testing.expect(std.mem.indexOf(u8, try ende.jobCode(a, "ENDE"), gate_write) != null);
    try testing.expect(std.mem.indexOf(u8, try ende.jobCode(a, "INITIALISIERUNG"), longBytes(&gate_fast_block)) != null);

    const group_data = fixGroup(a);
    try testing.expectEqual(0, std.mem.readInt(u32, group_data[0x10..][0..4], .little)); // a group file
    const group = try sgbd.parse(a, group_data, &diag);
    try testing.expectEqual(2, group.jobs.len);
    for ([_][]const u8{ "INITIALISIERUNG", "IDENTIFIKATION" }, group.jobs) |e, j| try testing.expectEqualStrings(e, j.name);
    const ident_code = try group.jobCode(a, "IDENTIFIKATION");
    try testing.expect(std.mem.endsWith(u8, ident_code, &eoj2));
    try testing.expect(std.mem.indexOf(u8, ident_code, gate_ident) != null);
    for ([_][]const u8{ "FIX_JOB\x00", "FIX_JOB2\x00" }) |variant| try testing.expect(std.mem.indexOf(u8, ident_code, variant) != null);
}

test "fix_job_uses.prg reads back: it uses fix_job.prg and holds none of its STATUS_ jobs" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const data = fixJobUses(a);
    var diag: sgbd.Diagnostic = .{};
    const f = try sgbd.parse(a, data, &diag);
    try testing.expectEqual(1, f.jobs.len);
    try testing.expectEqualStrings("INITIALISIERUNG", f.jobs[0].name);
    const uses_at: usize = @intCast(std.mem.readInt(i32, data[0x7C..][0..4], .little));
    try testing.expectEqual(1, std.mem.readInt(i32, data[uses_at..][0..4], .little));
    var used: [7]u8 = undefined;
    for (data[uses_at + 4 ..][0..7], &used) |c, *n| n.* = c ^ 0xF7;
    try testing.expectEqualStrings("fix_job", &used);
}

test "fix_job.prg's job names are allowed by the built-in policy, and STATUS_ jobs ask for the screen" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const p = try ediabasd.policy.embedded(a);
    try testing.expect(p.loaded());
    var diag: sgbd.Diagnostic = .{};
    const job = try sgbd.parse(a, fixJob(a), &diag);
    for (job.jobs) |j| {
        const v = try p.evaluate(a, "FIX_JOB", j.name, null, null);
        if (std.mem.eql(u8, j.name, "INITIALISIERUNG") or std.mem.eql(u8, j.name, "ENDE")) {
            // The SGBD's own start and end: never a client's job.
            try testing.expect(!v.allowed);
            continue;
        }
        try testing.expect(v.allowed);
        try testing.expectEqual(std.mem.startsWith(u8, j.name, "STATUS_"), v.screen);
    }
    // A job the file does not hold is allowed by its name too (the file decides), and the
    // group, the other variant and the uses file are names the policy allows.
    try testing.expect((try p.evaluate(a, "FIX_JOB", "STATUS_FEHLT", null, null)).allowed);
    for ([_][]const u8{ "FIX_GROUP", "FIX_JOB2", "FIX_ENDE", "FIX_JOB_USES" }) |ecu| {
        try testing.expect((try p.evaluate(a, ecu, "STATUS_TYPEN", null, null)).allowed);
        try testing.expect((try p.evaluate(a, ecu, "IDENT", null, null)).allowed);
    }

    // The description screen: "Status lesen" passes; STATUS_TERM's description and
    // STATUS_ARGS_TERM's argument comment do not.
    try testing.expect((try ediabasd.screen.screen(a, &p, "Status lesen")).passed);
    try testing.expect((try ediabasd.screen.screen(a, &p, "Status lesen (Variante 2)")).passed);
    try testing.expect((try ediabasd.screen.screen(a, &p, "WERT\nKanal")).passed);
    try testing.expect(!(try ediabasd.screen.screen(a, &p, try commentText(a, job.job("STATUS_TERM").?))).passed);
    try testing.expect(!(try ediabasd.screen.screen(a, &p, job.job("STATUS_ARGS_TERM").?.arguments[0].comment[0])).passed);
    try testing.expect(!(try ediabasd.screen.screen(a, &p, null)).passed);
    // IDENT's description would not pass the screen either: only its exact name lets it run.
    try testing.expect(!(try ediabasd.screen.screen(a, &p, try commentText(a, job.job("IDENT").?))).passed);
    try testing.expect(!(try p.evaluate(a, "FIX_JOB", "IDENT", null, null)).screen);
}

test "fix_shapes.prg: sgbd.zig flags each job whose description EdiabasLib reads otherwise, and keeps its own answers (P5-R14)" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var diag: sgbd.Diagnostic = .{};
    const f = try sgbd.parse(a, fixShapes(a), &diag);
    const flagged = [_][]const u8{
        "INITIALISIERUNG", // the lower-case jobname: line's block, which sgbd.zig reads as its own
        "STATUS_NAME_KLEIN",
        "STATUS_ARG_KLEIN",
        "STATUS_ARG_NACH_RESULT",
        "STATUS_GROSS",
        "STATUS_CR",
        "STATUS_NUL",
        "STATUS_SPACE",
        "STATUS_LEER",
        "STATUS_LANG",
        "STATUS_CR_TEXT",
        "STATUS_OHNE_LF",
    };
    const plain = [_][]const u8{ "STATUS_KOMMENTAR_KLEIN", "STATUS_ARGKOMMENTAR_KLEIN" };
    try testing.expectEqual(flagged.len + plain.len, f.jobs.len);
    for (flagged) |n| testing.expect(f.job(n).?.screen_differs.?) catch |e| {
        std.debug.print("{s} is not flagged\n", .{n});
        return e;
    };
    for (plain) |n| try testing.expect(!f.job(n).?.screen_differs.?);
    // sgbd.zig's answers, as SgbdFile.cs reads them, are unchanged by the flag.
    try testing.expectEqualStrings("Status lesen", f.job("STATUS_GROSS").?.comment[0]);
    try testing.expectEqualStrings("Status lesen", f.job("STATUS_CR").?.comment[0]);
    try testing.expectEqualStrings("Status lesen", f.job("STATUS_CR_TEXT").?.comment[0]);
    try testing.expectEqual(1, f.job("STATUS_ARG_KLEIN").?.arguments.len);
    try testing.expectEqual(1, f.job("STATUS_OHNE_LF").?.arguments.len);

    // No job of the other job fixtures is flagged.
    for ([_][]u8{ fixJob(a), fixJob2(a), fixEnde(a), fixGroup(a), fixJobUses(a) }) |data| {
        for ((try sgbd.parse(a, data, &diag)).jobs) |j| try testing.expect(!j.screen_differs.?);
    }
}

/// The "screen: shape:" cases in which the reference refuses with another message than the Zig
/// screen's: the Zig screen refuses each flagged job with a message of its own (P5-R14 b,
/// P5-R41: no approval can let it run), so the two differ in message and details only. A case
/// may be on this list only if both refuse (the test below and the cases test check it).
const refused_with_another_message = [_]struct { name: []const u8, why: []const u8 }{
    .{ .name = "screen: shape: a lower-case jobname: line before the job's own block", .why = "the reference reads the first block's term (schreib)" },
    .{ .name = "screen: shape: a lower-case arg: line as the first argument", .why = "the reference reads the argument comment of the row the lower-case arg: starts (setz)" },
    .{ .name = "screen: shape: an ARGCOMMENT after a RESULT line", .why = "the reference adds the comment to the last ARG row (setz)" },
    .{ .name = "screen: shape: two blocks whose names differ only in case", .why = "the reference reads the upper-case block's term (schreib)" },
    .{ .name = "screen: shape: a JOBNAME line ending in CR", .why = "the reference finds no description (has no description); P5-R41's message here" },
    .{ .name = "screen: shape: a JOBNAME line ending in NUL", .why = "the reference finds no description (has no description); P5-R41's message here" },
    .{ .name = "screen: shape: a JOBNAME line ending in a space", .why = "the reference finds no description (has no description); P5-R41's message here" },
    .{ .name = "screen: shape: a JOBNAME line with a leading space, then the name's own block", .why = "the reference reads only the second block (schreib)" },
    .{ .name = "screen: shape: a line past 1,097 bytes", .why = "the reference reads the line's rest as a JOBCOMMENT (schreib)" },
    .{ .name = "screen: shape: a pinned description whose line ends in CR", .why = "the reference's text keeps the CR, so its hash is not the pin's" },
    .{ .name = "screen: shape: an info section that ends without a newline", .why = "the reference never reads the last line, so the job has no argument rows" },
};

fn onRefusedList(case_name: []const u8) bool {
    for (refused_with_another_message) |r| {
        if (std.mem.eql(u8, r.name, case_name)) return true;
    }
    return false;
}

/// One job-cases.json screen request, through the job service's screen on `files`: the Zig
/// screen's verdict (null for an exact name, which is not screened) and the reference's answer.
const ScreenRun = struct { got: ?ediabasd.service.job_screen.Verdict, response: std.json.Value };

fn runScreenCase(a: std.mem.Allocator, p: *const ediabasd.policy.Policy, files: *ediabasd.service.job_screen.Files, c: std.json.Value) ![]ScreenRun {
    const given = c.object.get("given").?;
    var reviewed: std.ArrayList([]const u8) = .empty;
    for (given.object.get("config").?.object.get("reviewedJobs").?.array.items) |r| try reviewed.append(a, r.string);
    const approvals = try ediabasd.screen.ApprovalList.init(a, reviewed.items);
    const requests = given.object.get("requests").?.array.items;
    const responses = c.object.get("expect").?.object.get("responses").?.array.items;
    try testing.expectEqual(requests.len, responses.len);
    const out = try a.alloc(ScreenRun, requests.len);
    for (requests, responses, out) |r, response, *o| {
        try testing.expectEqualStrings("job", r.object.get("method").?.string);
        const params = r.object.get("params").?;
        const args: ?[]const u8 = if (params.object.get("args")) |x| x.string else null;
        const verdict = try p.evaluate(a, params.object.get("ecu").?.string, params.object.get("job").?.string, args, null);
        try testing.expect(verdict.allowed);
        if (!verdict.screen) {
            o.* = .{ .got = null, .response = response };
            continue;
        }
        try testing.expect(files.source().exists(verdict.ecu.?));
        o.* = .{ .got = try ediabasd.service.job_screen.screenJob(a, p, &approvals, files.source(), verdict.ecu.?, verdict.ecu.?, verdict.job.?, args), .response = response };
    }
    return out;
}

fn caseNamed(root: std.json.Value, case_name: []const u8) ?std.json.Value {
    for (root.object.get("cases").?.array.items) |c| {
        if (std.mem.eql(u8, c.object.get("name").?.string, case_name)) return c;
    }
    return null;
}

test "every case on the refused-with-another-message list is refused by the reference and by the Zig screen" {
    const io = testing.io;
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = testing.tmpDir(.{ .iterate = true });
    defer tmp.cleanup();
    try writeJobFixtures(io, tmp.dir, a);
    var files: ediabasd.service.job_screen.Files = .init(a, io, try tmp.dir.realPathFileAlloc(io, ".", a));
    const p = try ediabasd.policy.embedded(a);
    const root = try std.json.parseFromSliceLeaky(std.json.Value, a, @embedFile("job_cases"), .{ .parse_numbers = false });
    for (refused_with_another_message) |r| {
        const c = caseNamed(root, r.name) orelse {
            std.debug.print("{s}: no such case\n", .{r.name});
            return error.TestUnexpectedResult;
        };
        for (try runScreenCase(a, &p, &files, c)) |run| {
            try testing.expect(!run.response.object.get("ok").?.bool);
            try testing.expectEqualStrings("job_needs_review", run.response.object.get("error").?.object.get("code").?.string);
            const got = run.got orelse return error.TestUnexpectedResult;
            try testing.expect(got == .refuse);
            try testing.expectEqual(api.Code.job_needs_review, got.refuse.code);
        }
    }
}

test "job-cases.json's screen: cases, through the job service's screen reading these fixtures' files" {
    // P5-R11 a: the reference reads a job's description and argument rows from the file itself,
    // so a job inherited from fix_job.prg by fix_job_uses.prg has none and is refused; the Zig
    // screen reads the same (job_screen.Files) and must refuse exactly where the reference did.
    const io = testing.io;
    const job_screen = ediabasd.service.job_screen;
    const Value = std.json.Value;
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = testing.tmpDir(.{ .iterate = true });
    defer tmp.cleanup();
    try writeJobFixtures(io, tmp.dir, a);
    var files: job_screen.Files = .init(a, io, try tmp.dir.realPathFileAlloc(io, ".", a));
    const p = try ediabasd.policy.embedded(a);

    const root = try std.json.parseFromSliceLeaky(Value, a, @embedFile("job_cases"), .{ .parse_numbers = false });
    var screened: usize = 0;
    var passed: usize = 0;
    var cases: usize = 0;
    var listed: usize = 0;
    for (root.object.get("cases").?.array.items) |c| {
        const case_name = c.object.get("name").?.string;
        if (!std.mem.startsWith(u8, case_name, "screen:")) continue;
        cases += 1;
        for (try runScreenCase(a, &p, &files, c)) |run| {
            const ok = run.response.object.get("ok").?.bool;
            const got = run.got orelse {
                // An exact name: the screen is not asked, and the reference ran it.
                try testing.expect(ok);
                continue;
            };
            screened += 1;
            switch (got) {
                .pass => {
                    testing.expect(ok) catch |e| {
                        std.debug.print("case {s}: the screen passed a job the reference refused\n", .{case_name});
                        return e;
                    };
                    passed += 1;
                },
                .refuse => |f| {
                    testing.expect(!ok) catch |e| {
                        std.debug.print("case {s}: the screen refused a job the reference ran: {s}\n", .{ case_name, f.message });
                        return e;
                    };
                    const want = run.response.object.get("error").?;
                    try testing.expectEqualStrings(want.object.get("code").?.string, api.text(f.code));
                    if (onRefusedList(case_name)) {
                        listed += 1;
                        continue;
                    }
                    testing.expectEqualStrings(want.object.get("message").?.string, f.message) catch |e| {
                        std.debug.print("case {s}: the message differs\n", .{case_name});
                        return e;
                    };
                    ediabasd.service.shaping.expectSameJson(want.object.get("details").?, f.details) catch |e| {
                        std.debug.print("case {s}: details differ\n", .{case_name});
                        return e;
                    };
                },
            }
        }
    }
    // 24 screen: cases. The first eleven: one is an exact name, two pass (a matching pin, a
    // description written in lower case), eight are refused, the two used-file cases among
    // them. P5-R14's thirteen shape cases: two controls pass (a lower-case key neither
    // reading sees), eleven are refused, each with another message (the list above): eight
    // the reference refuses for what its reading finds, three as having no description.
    try testing.expectEqual(24, cases);
    try testing.expectEqual(23, screened);
    try testing.expectEqual(4, passed);
    try testing.expectEqual(refused_with_another_message.len, listed);
}

test "the fixtures' test binary holds no device open" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    try ediabasd.testing.symbols.expectNoDeviceOpenInSelf(std.testing.io, arena.allocator());
}

// The gate screen (src/dev/gate_screen.zig) on the gate fixtures. Here, not in gate_screen.zig:
// the fixtures are built in this module, which the engine's module cannot import.

const gate_screen = ediabasd.dev.gate_screen;

/// fix_gate_sends.prg: fix_gate with an INITIALISIERUNG that sends the ident request.
fn fixGateInitSends(arena: std.mem.Allocator) []u8 {
    return gateSgbd(arena, "FIX_GATE_SENDS", gateInit(arena, &gate_fast_block, true));
}

/// A parameter block as xsetpar reads words: each value little-endian in 2 bytes (byte 1 of the
/// block, 0x00 for a concept below 0x100, makes OpXsetpar read words).
fn wordBlock(comptime values: []const u16) best_asm.Arg {
    const bytes = comptime blk: {
        var out: [values.len * 2]u8 = undefined;
        for (values, 0..) |v, i| std.mem.writeInt(u16, out[i * 2 ..][0..2], v, .little);
        const final = out;
        break :blk final;
    };
    return bytesArg(&bytes);
}

/// fix_gate_trap.prg: an SGBD whose INITIALISIERUNG masks IFH-0041's trap and sets a DS2 block (a concept upstream has
/// a transport for and this engine has not): what ruling P4-R9's tally counts.
fn fixGateTrap(arena: std.mem.Allocator) []u8 {
    const bit = ediabasd.interp.errors.trapBit(ediabasd.interp.errors.ifh_0041);
    var a: Asm = .init(arena);
    _ = a.op("settmr", .{ .imm32 = @as(u32, 1) << bit }, .none) // settmr  #(IFH-0041's bit)
        .op("xconnect", .none, .none) // xconnect
        .op("xsetpar", wordBlock(&.{ 0x0006, 9600, 0, 0, 0, 1200, 20, 10 }), .none) // xsetpar {DS2}
        .op("ergi", str("DONE"), .{ .imm16 = 1 }); // ergi    "DONE", #1
    return gateSgbd(arena, "FIX_GATE_TRAP", end(&a));
}

/// The gate fixtures written to a temp Ecu folder (fix_gate, fix_gate_dcan, fix_gate_sends,
/// fix_gate_trap and the groups fix_gate_grp and fix_gate_grp_dcan),
/// screened as `gate-screen` screens `sgbds`, with the rows as the rows file writes them.
const GateRun = struct {
    tmp: testing.TmpDir,
    arena: std.heap.ArenaAllocator,
    screened: gate_screen.Screened,
    text: []const u8,

    fn init(sgbds: []const []const u8, with_args: []const []const u8) !*GateRun {
        const g = try testing.allocator.create(GateRun);
        errdefer testing.allocator.destroy(g);
        g.tmp = testing.tmpDir(.{});
        errdefer g.tmp.cleanup();
        g.arena = std.heap.ArenaAllocator.init(testing.allocator);
        errdefer g.arena.deinit();
        const a = g.arena.allocator();
        try g.tmp.dir.createDirPath(testing.io, "Ecu");
        try g.tmp.dir.writeFile(testing.io, .{ .sub_path = "Ecu/fix_gate.prg", .data = fixGate(a) });
        try g.tmp.dir.writeFile(testing.io, .{ .sub_path = "Ecu/fix_gate_dcan.prg", .data = fixGateDcan(a) });
        try g.tmp.dir.writeFile(testing.io, .{ .sub_path = "Ecu/fix_gate_sends.prg", .data = fixGateInitSends(a) });
        try g.tmp.dir.writeFile(testing.io, .{ .sub_path = "Ecu/fix_gate_trap.prg", .data = fixGateTrap(a) });
        try g.tmp.dir.writeFile(testing.io, .{ .sub_path = "Ecu/fix_gate_grp.grp", .data = fixGateGrp(a) });
        try g.tmp.dir.writeFile(testing.io, .{ .sub_path = "Ecu/fix_gate_grp_dcan.grp", .data = fixGateGrpDcan(a) });
        try g.tmp.dir.writeFile(testing.io, .{ .sub_path = "Ecu/fix_gate_d46.prg", .data = fixGateD46(a, false) });
        try g.tmp.dir.writeFile(testing.io, .{ .sub_path = "Ecu/fix_gate_d46_sends.prg", .data = fixGateD46(a, true) });
        const root = try g.tmp.dir.realPathFileAlloc(testing.io, ".", a);
        g.screened = try gate_screen.screen(testing.io, testing.allocator, a, .{
            .ecu_path = try std.fs.path.join(a, &.{ root, "Ecu" }),
            .sgbds = sgbds,
            .with_args = with_args,
            .temp_dir = root,
        });
        var out: std.Io.Writer.Allocating = .init(a);
        try gate_screen.writeRows(&out.writer, g.screened);
        g.text = out.written();
        return g;
    }

    fn deinit(g: *GateRun) void {
        g.tmp.cleanup();
        g.arena.deinit();
        testing.allocator.destroy(g);
    }

    /// The row of `sgbd`'s `job`; null when the screen made none.
    fn row(g: *const GateRun, sgbd_name: []const u8, job: []const u8) ?gate_screen.Row {
        for (g.screened.rows) |r| {
            if (std.mem.eql(u8, r.sgbd, sgbd_name) and std.mem.eql(u8, r.job, job)) return r;
        }
        return null;
    }
};

fn expectRow(want: gate_screen.Row, got: ?gate_screen.Row) !void {
    const r = got orelse {
        std.debug.print("no row for {s} {s}\n", .{ want.sgbd, want.job });
        return error.TestUnexpectedResult;
    };
    try testing.expectEqualStrings(want.sgbd, r.sgbd);
    try testing.expectEqualStrings(want.job, r.job);
    try testing.expectEqual(want.outcome, r.outcome);
    for ([_]?[]const u8{ want.frame, want.service, want.refusal, want.@"error" }, [_]?[]const u8{ r.frame, r.service, r.refusal, r.@"error" }) |w, g| {
        if (w) |text| try testing.expectEqualStrings(text, g orelse "<null>") else try testing.expectEqual(null, g);
    }
}

test "gate-screen: a job that sends is let through with its first frame and service byte; the empty replay then fails it" {
    const g = try GateRun.init(&.{"fix_gate"}, &.{});
    defer g.deinit();
    // The empty replay has no answer: the transmit fails as the .NET engine's does (IFH-0003).
    try expectRow(.{ .sgbd = "fix_gate", .job = "IDENT", .outcome = .let_through, .frame = "8212F11A801F", .service = "1A", .@"error" = "EDIABAS_IFH_0003" }, g.row("fix_gate", "IDENT"));
}

test "gate-screen: a job whose first frame the gate refuses is refused with the gate's reason" {
    // A write (service 14) under BMW-FAST: libkline's gate refuses the service and latches.
    const g = try GateRun.init(&.{"fix_gate"}, &.{});
    defer g.deinit();
    try expectRow(.{ .sgbd = "fix_gate", .job = "STATUS_GESPERRT", .outcome = .refused, .frame = "8312F114FFFF98", .service = "14", .refusal = "service", .@"error" = "EDIABAS_IFH_0003" }, g.row("fix_gate", "STATUS_GESPERRT"));
}

test "gate-screen: a job that sends nothing is nothing_sent" {
    const g = try GateRun.init(&.{"fix_gate"}, &.{});
    defer g.deinit();
    try expectRow(.{ .sgbd = "fix_gate", .job = "STATUS_LEER", .outcome = .nothing_sent }, g.row("fix_gate", "STATUS_LEER"));
    // INITIALISIERUNG connects and sets BMW-FAST, and sends nothing.
    try expectRow(.{ .sgbd = "fix_gate", .job = gate_screen.init_job, .outcome = .nothing_sent }, g.row("fix_gate", gate_screen.init_job));
}

test "gate-screen: an SGBD whose INITIALISIERUNG sends is reported as not screened past it" {
    const g = try GateRun.init(&.{"fix_gate_sends"}, &.{});
    defer g.deinit();
    // Its one row: every job's first telegram would be INITIALISIERUNG's.
    try testing.expectEqual(1, g.screened.rows.len);
    try expectRow(.{ .sgbd = "fix_gate_sends", .job = gate_screen.init_job, .outcome = .let_through, .frame = "8212F11A801F", .service = "1A", .@"error" = "EDIABAS_IFH_0003" }, g.screened.rows[0]);
}

test "gate-screen: a job the policy refuses by name, or that takes an argument, is not run" {
    const g = try GateRun.init(&.{"fix_gate"}, &.{});
    defer g.deinit();
    // FS_LOESCHEN (deny.substrings LOESCH) and STATUS_KANAL (ARG:KANAL) have no row, and nor
    // has INITIALISIERUNG but as <init>.
    try testing.expectEqual(null, g.row("fix_gate", "FS_LOESCHEN"));
    try testing.expectEqual(null, g.row("fix_gate", "STATUS_KANAL"));
    try testing.expectEqual(null, g.row("fix_gate", "INITIALISIERUNG"));
    try testing.expectEqual(4, g.screened.rows.len);
    // --with-args SGBD:JOB (any case) runs a job that declares arguments; never one the policy
    // refuses.
    const w = try GateRun.init(&.{"fix_gate"}, &.{ "FIX_GATE:status_kanal", "fix_gate:FS_LOESCHEN" });
    defer w.deinit();
    try expectRow(.{ .sgbd = "fix_gate", .job = "STATUS_KANAL", .outcome = .let_through, .frame = "8212F11A801F", .service = "1A", .@"error" = "EDIABAS_IFH_0003" }, w.row("fix_gate", "STATUS_KANAL"));
    try testing.expectEqual(null, w.row("fix_gate", "FS_LOESCHEN"));
}

test "gate-screen: a group is screened by its identification alone, one <ident> row" {
    // _JOBS on a group runs IDENTIFIKATION as the name resolves, which sends: the SGBD is
    // screened by that resolve (Program.cs: Run with no job).
    const g = try GateRun.init(&.{"fix_gate_grp"}, &.{});
    defer g.deinit();
    try testing.expectEqual(1, g.screened.rows.len);
    try expectRow(.{ .sgbd = "fix_gate_grp", .job = gate_screen.ident_job, .outcome = .let_through, .frame = "8212F11A801F", .service = "1A", .@"error" = "EDIABAS_IFH_0003" }, g.screened.rows[0]);
}

test "gate-screen: a group whose identification sets D-CAN after its first telegram is let_through with IFH-0014" {
    // The expected difference on the <ident> path (decision J): the first telegram goes out
    // under BMW-FAST as on the .NET engine, which then sends again on D-CAN and fails with
    // IFH-0003 (policy/cases/golden/gate-rows.jsonl); this engine answers the D-CAN block with IFH-0014.
    const g = try GateRun.init(&.{"fix_gate_grp_dcan"}, &.{});
    defer g.deinit();
    try testing.expectEqual(1, g.screened.rows.len);
    try expectRow(.{ .sgbd = "fix_gate_grp_dcan", .job = gate_screen.ident_job, .outcome = .let_through, .frame = "8212F11A801F", .service = "1A", .@"error" = "EDIABAS_IFH_0014" }, g.screened.rows[0]);
}

test "gate-screen: an SGBD that sets D-CAN is nothing_sent with IFH-0014" {
    // The expected difference from the .NET engine (decision J): this engine has no D-CAN
    // transport and answers the block with IFH-0014, so INITIALISIERUNG fails before anything is
    // sent, and every job with it.
    const g = try GateRun.init(&.{"fix_gate_dcan"}, &.{});
    defer g.deinit();
    try testing.expectEqual(4, g.screened.rows.len);
    for ([_][]const u8{ gate_screen.init_job, "IDENT", "STATUS_GESPERRT", "STATUS_LEER" }) |job| {
        try expectRow(.{ .sgbd = "fix_gate_dcan", .job = job, .outcome = .nothing_sent, .@"error" = "EDIABAS_IFH_0014" }, g.row("fix_gate_dcan", job));
    }
}

test "gate-screen rows of fix_gate, fix_gate_grp, fix_gate_sends and fix_gate_trap are gate-rows.jsonl's, byte for byte; the D-CAN fixtures' differ only as their tests say" {
    const golden = @embedFile("gate_rows");
    // The .NET tool's order; the rows are sorted all the same. fix_gate_sends and fix_gate_trap
    // too (final review B, Minor 4): the INITIALISIERUNG-sends branch and a refused concept under
    // a masked trap, each held to the reference's row.
    const g = try GateRun.init(&.{ "fix_gate_grp_dcan", "fix_gate_dcan", "fix_gate_grp", "fix_gate", "fix_gate_sends", "fix_gate_trap" }, &.{});
    defer g.deinit();
    const a = g.arena.allocator();
    // What the golden file's D-CAN rows become here. fix_gate_dcan's: nothing_sent with IFH-0014
    // and nothing else. fix_gate_grp_dcan's <ident>: the same outcome, frame and service (the
    // first telegram went out under BMW-FAST), error IFH-0014 for the .NET engine's IFH-0003.
    var want: std.ArrayList(u8) = .empty;
    var lines = std.mem.splitScalar(u8, golden, '\n');
    var dcan: usize = 0;
    var dcan_group: usize = 0;
    const prefix = "{\"sgbd\":\"fix_gate_dcan\",\"job\":\"";
    const group_line = "{\"sgbd\":\"fix_gate_grp_dcan\",\"job\":\"<ident>\",\"outcome\":\"let_through\",\"frame\":\"8212F11A801F\",\"service\":\"1A\",\"refusal\":null,\"error\":\"EDIABAS_IFH_0003\"}";
    while (lines.next()) |line| {
        if (line.len == 0) continue;
        if (std.mem.startsWith(u8, line, prefix)) {
            const job_end = std.mem.indexOfScalarPos(u8, line, prefix.len, '"') orelse return error.TestUnexpectedResult;
            try want.print(a, "{s}{s}\",\"outcome\":\"nothing_sent\",\"frame\":null,\"service\":null,\"refusal\":null,\"error\":\"EDIABAS_IFH_0014\"}}\n", .{ prefix, line[prefix.len..job_end] });
            dcan += 1;
        } else if (std.mem.eql(u8, line, group_line)) {
            try want.print(a, "{s}EDIABAS_IFH_0014\"}}\n", .{line[0 .. line.len - "EDIABAS_IFH_0003\"}".len]});
            dcan_group += 1;
        } else try want.print(a, "{s}\n", .{line});
    }
    try testing.expectEqual(4, dcan);
    try testing.expectEqual(1, dcan_group);
    try testing.expectEqualStrings(want.items, g.text);
    // fix_gate's, fix_gate_grp's, fix_gate_sends' and fix_gate_trap's rows are the golden file's
    // own lines: fix_gate's four, fix_gate_grp's one, and one <init> each for the other two (an
    // INITIALISIERUNG that sends, or whose concept the gate refuses, ends the SGBD's screen).
    var same: usize = 0;
    var got = std.mem.splitScalar(u8, g.text, '\n');
    while (got.next()) |line| {
        const own = for ([_][]const u8{ "fix_gate", "fix_gate_grp", "fix_gate_sends", "fix_gate_trap" }) |sgbd_name| {
            if (std.mem.startsWith(u8, line, "{\"sgbd\":\"") and std.mem.startsWith(u8, line["{\"sgbd\":\"".len..], sgbd_name) and
                std.mem.startsWith(u8, line["{\"sgbd\":\"".len + sgbd_name.len ..], "\",")) break true;
        } else false;
        if (!own) continue;
        try testing.expect(std.mem.indexOf(u8, golden, line) != null);
        same += 1;
    }
    try testing.expectEqual(7, same);
}

test "gate-screen: a file sgbd.zig refuses (a job name with a hyphen, D46) has every job counted as taking an argument, and is counted" {
    // m3-results section 37, task 10: no test pinned D46, and no total counted the refused files.
    // Only its <init> is screened: STATUS_LEER, which sends nothing and takes no argument, has no
    // row, as a job whose _ARGUMENTS throws has none in the .NET tool.
    const g = try GateRun.init(&.{"fix_gate_d46"}, &.{});
    defer g.deinit();
    try testing.expectEqual(1, g.screened.rows.len);
    try expectRow(.{ .sgbd = "fix_gate_d46", .job = gate_screen.init_job, .outcome = .nothing_sent }, g.screened.rows[0]);
    try testing.expectEqual(1, g.screened.tally.sgbds_unreadable);
    // A file sgbd.zig reads is not counted; --with-args runs a job of the refused file.
    const both = try GateRun.init(&.{ "fix_gate", "fix_gate_d46" }, &.{"fix_gate_d46:STATUS_LEER"});
    defer both.deinit();
    try testing.expectEqual(1, both.screened.tally.sgbds_unreadable);
    try expectRow(.{ .sgbd = "fix_gate_d46", .job = "STATUS_LEER", .outcome = .nothing_sent }, both.row("fix_gate_d46", "STATUS_LEER"));
    // One whose INITIALISIERUNG sends is counted too, though nothing past it is screened.
    const sends = try GateRun.init(&.{"fix_gate_d46_sends"}, &.{});
    defer sends.deinit();
    try testing.expectEqual(1, sends.screened.rows.len);
    try expectRow(.{ .sgbd = "fix_gate_d46_sends", .job = gate_screen.init_job, .outcome = .let_through, .frame = "8212F11A801F", .service = "1A", .@"error" = "EDIABAS_IFH_0003" }, sends.screened.rows[0]);
    try testing.expectEqual(1, sends.screened.tally.sgbds_unreadable);
}

test "gate-screen tallies the parameter blocks and the IFH-0041 traps around xsetpar (rulings P4-R9, P4-R14)" {
    // fix_gate sets 7 values, fix_gate_dcan 30; neither masks IFH-0041's trap.
    const g = try GateRun.init(&.{ "fix_gate", "fix_gate_dcan" }, &.{});
    defer g.deinit();
    try testing.expectEqual(2, g.screened.tally.sgbds_setting);
    try testing.expectEqual(30, g.screened.tally.longest_block);
    try testing.expectEqual(0, g.screened.tally.sgbds_trapping);
    try testing.expectEqual(0, g.screened.tally.sgbds_trapping_no_transport);
    try testing.expectEqual(0, g.screened.tally.sgbds_unreadable);
    // fix_gate_trap masks IFH-0041 and sets DS2 (8 values): counted both ways.
    const t = try GateRun.init(&.{ "fix_gate", "fix_gate_trap" }, &.{});
    defer t.deinit();
    try testing.expectEqual(2, t.screened.tally.sgbds_setting);
    try testing.expectEqual(8, t.screened.tally.longest_block);
    try testing.expectEqual(1, t.screened.tally.sgbds_trapping);
    try testing.expectEqual(1, t.screened.tally.sgbds_trapping_no_transport);
}

/// The worker's after_publish hook (a test hook) sets this: the test waits for a started job
/// on an event, with no deadline and no second way to wait in the runner (ruling P5-R30 c).
const Published = struct {
    event: std.Io.Event = .unset,

    fn hooks(self: *Published) ediabasd.service.engine_runner.TestHooks {
        return .{ .ctx = self, .after_publish = set };
    }

    fn set(ctx: *anyopaque) void {
        const self: *Published = @ptrCast(@alignCast(ctx));
        self.event.set(testing.io);
    }
};

/// What the engine runner's `_JOBCOMMENTS` of `job` gives (offline, the lookup in any case).
const Ran = struct {
    /// The job sets' entries as the engine made them, values as Windows-1252 bytes.
    sets: []const ediabasd.interp.results.Set,
};

fn runJobComments(r: *ediabasd.service.engine_runner.EngineRunner, published: *Published, ecu: []const u8, job: []const u8) ?Ran {
    const rr = r.runner();
    published.event.reset();
    rr.start(.{ .ecu = ecu, .job = "_JOBCOMMENTS", .args = job });
    published.event.waitUncancelable(testing.io);
    if (rr.state() != .ready) return null;
    const sets = rr.sets() orelse return null;
    return .{ .sets = sets[1..] };
}

/// The raw set: every entry's text in order (what the engine gives, before any reading).
fn rawLines(a: std.mem.Allocator, ran: Ran) ![]const []const u8 {
    var lines: std.ArrayList([]const u8) = .empty;
    for (ran.sets) |set| for (set.entries) |e| try lines.append(a, try ediabasd.win1252.decodeAlloc(a, e.value.text));
    return lines.items;
}

/// The description the reference's screen judges, ported from the C# source (ruling P5-R30 a),
/// not read through Files, sgbd.zig or job_screen:
/// - reference/engine/Core/EdiabasService.cs ReadDescription: the values of every
///   job set (sets 1..n, ResultShaping.ReadAll), in order, as text (ResultShaping.AsText), those
///   that are not null and not empty.
/// - ResultShaping.cs ReadSet: for each entry in the set's order (apiResultName,
///   NativeEdiabasApi.cs:539-550: `dict.Values.ElementAt(i - 1).Name`, the name as written), a
///   name seen before in the set is skipped; its value is ReadValue(name).
/// - ResultShaping.cs ReadValue and NativeEdiabasApi.cs:552-574, :631-648, :666-670:
///   apiResultFormat and apiResultText look the name up as `name.ToUpperInvariant()` in the
///   set's dictionary (upstream's VJobJobComments makes it `new Dictionary<string,
///   ResultData>()`, ordinal: EdiabasNet.cs:5977). A name not in upper case finds the entry of
///   its upper case if there is one, else nothing: the value is null and dropped. Text is the
///   entry's string.
/// `_JOBCOMMENTS` makes text entries only and ASCII names ("<JOBCOMMENT in any case><n>"); any
/// other entry fails the test rather than be guessed at.
fn screenLines(a: std.mem.Allocator, ran: Ran) ![]const []const u8 {
    var lines: std.ArrayList([]const u8) = .empty;
    for (ran.sets) |set| {
        var seen: std.StringHashMapUnmanaged(void) = .empty;
        for (set.entries) |e| {
            if (e.name.len == 0) continue;
            if (seen.contains(e.name)) continue;
            try seen.put(a, e.name, {});
            for (e.name) |c| if (!std.ascii.isAscii(c)) return error.TestUnexpectedResult;
            const upper = try std.ascii.allocUpperString(a, e.name);
            const found = for (set.entries) |x| {
                if (std.mem.eql(u8, x.name, upper)) break x;
            } else null;
            const x = found orelse continue; // apiResultFormat fails: null, dropped
            if (x.type != .S) return error.TestUnexpectedResult;
            if (x.value.text.len == 0) continue;
            try lines.append(a, try ediabasd.win1252.decodeAlloc(a, x.value.text));
        }
    }
    return lines.items;
}

fn sameLines(x: []const []const u8, y: []const []const u8) bool {
    if (x.len != y.len) return false;
    for (x, y) |p, q| if (!std.mem.eql(u8, p, q)) return false;
    return true;
}

/// The one job whose raw `_JOBCOMMENTS` set holds a line the reference's screen does not read
/// (ruling P5-R30 b): its key is written in lower case ("jobcomment:"), upstream's
/// VJobJobComments takes it (EdiabasNet.cs:5986, OrdinalIgnoreCase) under the name
/// "jobcomment1", and apiResultText finds no "JOBCOMMENT1". policy/cases/golden/job-cases.json's "screen:
/// shape: a lower-case jobcomment: line is read by neither" holds the .NET service running it: the
/// hole is the reference's own, held here by name, not missed. No other job may be listed.
const raw_differs = [_]struct { file: []const u8, job: []const u8, raw: []const []const u8, files: []const []const u8 }{
    .{ .file = "fix_shapes.prg", .job = "STATUS_KOMMENTAR_KLEIN", .raw = &.{ "Status lesen", "Wert schreiben" }, .files = &.{"Status lesen"} },
};

/// For each job of each .prg in `ecu_path`: what `Files` gives is the engine's `_JOBCOMMENTS`,
/// or `absent`. Returns how many jobs were compared line by line; prints each difference. A
/// file `sgbd.parse` rejects is a difference: none of the set may leave the comparison unseen.
fn sameDescriptions(a: std.mem.Allocator, io: std.Io, dir: std.Io.Dir, ecu_path: []const u8, differences: *usize, raw_listed: *usize) !usize {
    var state = testing.tmpDir(.{});
    defer state.cleanup();
    const root = try state.dir.realPathFileAlloc(io, ".", a);
    const recording = try ediabasd.testing.cable_rig.writeRecording(a, io, state.dir, "cable.jsonl", "[]");
    var cab: ediabasd.testing.cable_rig.RecordedCable = .init(testing.allocator, io, recording, false);
    defer cab.deinit();
    var lt: ediabasd.latch.Latch = .init(io, testing.allocator, try std.fs.path.join(a, &.{ root, "latch.json" }), null);
    defer lt.deinit();
    var fixed: ediabasd.interp.clock.Fixed = .{ .gpa = testing.allocator, .local = .{ .year = 2026, .month = 12, .day = 6, .hour = 12, .minute = 0, .second = 0, .ticks_ms = 0 } };
    defer fixed.deinit();
    const pol = try ediabasd.policy.embedded(a);
    var r: ediabasd.service.engine_runner.EngineRunner = .init(.{
        .io = io,
        .gpa = testing.allocator,
        .ecu_path = ecu_path,
        .cable = cab.cable(),
        .latch = &lt,
        .policy = &pol,
        .variants_path = try std.fs.path.join(a, &.{ root, "variants.json" }),
        .trace_dir = null,
        .clock = fixed.clock(),
        .ende_grace_ms = null,
    });
    defer r.deinit();
    r.runner().begin();
    defer _ = r.runner().end();
    var files: ediabasd.service.job_screen.Files = .init(a, io, ecu_path);
    const src = files.source();

    var published: Published = .{};
    r.test_hooks = published.hooks();
    defer r.test_hooks = null;

    var compared: usize = 0;
    var it = dir.iterate();
    while (try it.next(io)) |entry| {
        if (entry.kind != .file or !std.ascii.endsWithIgnoreCase(entry.name, ".prg")) continue;
        const ecu = entry.name[0 .. entry.name.len - ".prg".len];
        var diag: sgbd.Diagnostic = .{};
        const data = try dir.readFileAlloc(io, entry.name, a, .limited(sgbd.max_file_bytes));
        const f = sgbd.parse(a, data, &diag) catch |e| {
            // Files would answer it failed (refused), but its jobs would go uncompared.
            differences.* += 1;
            std.debug.print("{s}: sgbd.parse rejects it ({s}), so none of its jobs is compared\n", .{ entry.name, @errorName(e) });
            continue;
        };
        for (f.jobs) |j| {
            const given = switch (try src.description(a, ecu, j.name)) {
                .lines => |l| l,
                .absent, .differs, .failed => continue,
            };
            compared += 1;
            const ran = runJobComments(&r, &published, ecu, j.name);
            const seen = if (ran) |x| try screenLines(a, x) else null;
            if (seen == null or !sameLines(seen.?, given)) {
                differences.* += 1;
                std.debug.print("{s} {s}: Files gives {d} lines, the reference's reading of the engine's _JOBCOMMENTS {?d}\n", .{ entry.name, j.name, given.len, if (seen) |l| l.len else null });
                for (given) |l| std.debug.print("  Files:  {s}\n", .{l});
                if (seen) |lines| for (lines) |l| std.debug.print("  engine: {s}\n", .{l});
            }
            // The raw set: equal to the reading but for the jobs listed by name, each held to
            // both of its answers.
            const raw = if (ran) |x| try rawLines(a, x) else continue;
            const listed = for (raw_differs) |d| {
                if (std.mem.eql(u8, d.file, entry.name) and std.mem.eql(u8, d.job, j.name)) break d;
            } else null;
            if (listed) |d| {
                raw_listed.* += 1;
                if (!sameLines(raw, d.raw) or !sameLines(given, d.files)) {
                    differences.* += 1;
                    std.debug.print("{s} {s}: listed, but its answers changed\n", .{ entry.name, j.name });
                }
            } else if (seen != null and !sameLines(raw, seen.?)) {
                // Not a failure of the screen (the reading is what it judges), but no other job
                // may differ on the raw set unlisted.
                differences.* += 1;
                std.debug.print("{s} {s}: the raw set differs from the reference's reading, and the job is not listed\n", .{ entry.name, j.name });
                for (raw) |l| std.debug.print("  raw:    {s}\n", .{l});
            }
        }
    }
    return compared;
}

test "P5-R14 (e): for every job of every fixture and upstream test SGBD, Files' description is the engine runner's _JOBCOMMENTS as the reference's screen reads it, or absent" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const io = testing.io;
    var differences: usize = 0;
    var raw_listed: usize = 0;

    // The fixtures, as `main` writes them.
    var tmp = testing.tmpDir(.{ .iterate = true });
    defer tmp.cleanup();
    for ([_]struct { []const u8, []u8 }{
        .{ "fix_core.prg", fixCore(a) },          .{ "fix_files.prg", fixFiles(a) },              .{ "fix_host.prg", fixHost(a) },
        .{ "fix_iface.prg", fixIface(a) },        .{ "fix_clock.prg", fixClock(a) },              .{ "fix_gate.prg", fixGate(a) },
        .{ "fix_gate_dcan.prg", fixGateDcan(a) }, .{ "fix_gate_sends.prg", fixGateInitSends(a) }, .{ "fix_gate_trap.prg", fixGateTrap(a) },
        .{ "fix_ds2.prg", fixDs2(a) },            .{ "fix_ds2i.prg", fixDs2Init(a) },             .{ "fix_ds2x.prg", fixDs2Extra(a) },
        .{ "fix_ds2w.prg", fixDs2Wait(a) },
    }) |w| try tmp.dir.writeFile(io, .{ .sub_path = w[0], .data = w[1] });
    try writeJobFixtures(io, tmp.dir, a);
    const fixtures_path = try tmp.dir.realPathFileAlloc(io, ".", a);
    const in_fixtures = try sameDescriptions(a, io, tmp.dir, fixtures_path, &differences, &raw_listed);
    // The fixtures' half is judged before upstream's set is opened: a run without the submodule
    // (and without -Drequire_test_ecu) skips only the upstream half, never a difference found here.
    std.debug.print("P5-R14 (e): {d} fixture jobs compared\n", .{in_fixtures});
    try testing.expectEqual(0, differences);
    // Every listed job (all in the fixtures) was met.
    try testing.expectEqual(raw_differs.len, raw_listed);
    // 128 today (the job fixtures and the DS2 fixtures); a margin of 8 for a fixture changed on
    // purpose. A change that drops most jobs from the comparison fails here.
    try testing.expect(in_fixtures >= 120);

    // Upstream's test SGBDs.
    var ecu_dir = try ediabasd.testing.ecu.openTestEcu(io);
    defer ecu_dir.close(io);
    const ecu_path = try ecu_dir.realPathFileAlloc(io, ".", a);
    const in_upstream = try sameDescriptions(a, io, ecu_dir, ecu_path, &differences, &raw_listed);

    std.debug.print("P5-R14 (e): {d} upstream test jobs compared\n", .{in_upstream});
    try testing.expectEqual(0, differences);
    try testing.expectEqual(raw_differs.len, raw_listed);
    // 289 today, from the five test SGBDs of the pinned submodule; a margin of 9 for an update
    // of the submodule.
    try testing.expect(in_upstream >= 280);
}
