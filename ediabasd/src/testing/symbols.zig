//! The symbol check: a compiled binary of this package, read whole and its symbol table searched
//! for libkline's device opens. What the compiler kept is what the binary can run, however the
//! source spelled it (an alias, a decl literal, an escaped identifier, a name built at compile
//! time, a type reached through reflection), so this holds every binary the package builds, the
//! test binaries included, to "no Zig engine code opens a real device" where the source scans in
//! src/structure_test.zig cannot (ruling P4-R10 a).
//!
//! Each check first finds a symbol the binary must have (a canary): without a symbol table (a
//! stripped build) it fails, as it could see nothing. A release build (ReleaseSafe, which the
//! car and the release run) inlines a function into its caller and its name leaves the symbol
//! table: so every function a check looks for, a canary or a needle, is declared `noinline`
//! (the test "every function the symbol checks look for is noinline" in src/structure_test.zig holds the
//! needles' to it), and the checks mean the same in Debug and in ReleaseSafe. The words are
//! built from pieces, so that no source file holds them.
//!
//! It imports nothing but std. The installed executable's own check is src/main.zig's (main.zig
//! cannot import this file); its needles are held equal to these by a test in src/structure_test.zig.

const std = @import("std");

/// libkline's device opens: the session's (both of its functions), the port's own, and libkline's
/// C entry points that open a device (kline/src/capi.zig). Each is kept in pieces and joined only
/// at run time, so that no binary holds the whole word as data: the binary running this check
/// is one of those it reads.
pub const device_opens = [_][]const []const u8{
    &.{ "session.", "Session.", "open", "Device" },
    &.{ "port.", "Port", ".open" },
    &.{ "kline", "_open" },
};

/// The needles, joined.
pub fn joined(a: std.mem.Allocator, pieces: []const []const []const u8) ![]const []const u8 {
    const out = try a.alloc([]const u8, pieces.len);
    for (pieces, out) |p, *o| o.* = try std.mem.concat(a, u8, p);
    return out;
}

/// The names in a binary's symbol table: the string table of a Mach-O's LC_SYMTAB or of an
/// ELF's SHT_SYMTAB. A binary of any other kind, or with no symbol table, fails the test. Every
/// offset and size read from the file is checked against the file before it is used, with
/// arithmetic that cannot overflow: a malformed binary is an error, never a panic.
pub fn symbolNames(bin: []const u8) ![]const u8 {
    if (bin.len >= 32 and std.mem.readInt(u32, bin[0..4], .little) == 0xfeedfacf) {
        const ncmds = std.mem.readInt(u32, bin[16..20], .little);
        var at: usize = 32;
        for (0..ncmds) |_| {
            const cmd_bytes = try within(bin, at, 24);
            const cmd = std.mem.readInt(u32, cmd_bytes[0..4], .little);
            const size = std.mem.readInt(u32, cmd_bytes[4..8], .little);
            if (cmd == 0x2) { // LC_SYMTAB
                const stroff = std.mem.readInt(u32, cmd_bytes[16..20], .little);
                const strsize = std.mem.readInt(u32, cmd_bytes[20..24], .little);
                return within(bin, stroff, strsize);
            }
            // A load command is at least its 8-byte header (cmd, cmdsize).
            if (size < 8) return error.TestUnexpectedResult;
            at = std.math.add(usize, at, size) catch return error.TestUnexpectedResult;
        }
    } else if (bin.len >= 64 and std.mem.eql(u8, bin[0..4], "\x7fELF") and bin[4] == 2 and bin[5] == 1) {
        const shoff = std.mem.readInt(u64, bin[0x28..0x30], .little);
        const shentsize = std.mem.readInt(u16, bin[0x3A..0x3C], .little);
        const shnum = std.mem.readInt(u16, bin[0x3C..0x3E], .little);
        // An Elf64_Shdr is 64 bytes; every field read below lies in its first 64.
        if (shentsize < 64) return error.TestUnexpectedResult;
        for (0..shnum) |k| {
            const sh = try sectionHeader(bin, shoff, shentsize, k);
            if (std.mem.readInt(u32, sh[4..8], .little) != 2) continue; // SHT_SYMTAB
            const link = std.mem.readInt(u32, sh[40..44], .little);
            if (link >= shnum) return error.TestUnexpectedResult;
            const str = try sectionHeader(bin, shoff, shentsize, link);
            const off = std.mem.readInt(u64, str[24..32], .little);
            const size = std.mem.readInt(u64, str[32..40], .little);
            return within(bin, off, size);
        }
    }
    return error.TestUnexpectedResult;
}

/// `bin[off..][0..len]`, or an error if any of it lies outside `bin`.
fn within(bin: []const u8, off: u64, len: u64) ![]const u8 {
    const end = std.math.add(u64, off, len) catch return error.TestUnexpectedResult;
    if (end > bin.len) return error.TestUnexpectedResult;
    // Both at most bin.len, so they fit a usize.
    return bin[@intCast(off)..@intCast(end)];
}

/// The first 64 bytes of the ELF section header `k`, or an error if they lie outside `bin`.
fn sectionHeader(bin: []const u8, shoff: u64, shentsize: u16, k: u64) !*const [64]u8 {
    const rel = std.math.mul(u64, k, shentsize) catch return error.TestUnexpectedResult;
    const at = std.math.add(u64, shoff, rel) catch return error.TestUnexpectedResult;
    return (try within(bin, at, 64))[0..64];
}

/// Fails if the symbol table of the binary at `path` lacks `canary` (a stripped build, or one
/// this check cannot read), and counts the `needles` it holds, printing each if `say`.
/// `noinline`: the canary of "the check sees what it looks for" (below), found by name,
/// ReleaseSafe included.
pub noinline fn count(io: std.Io, a: std.mem.Allocator, path: []const u8, canary: []const u8, needles: []const []const u8, say: bool) !usize {
    const bin = try std.Io.Dir.cwd().readFileAlloc(io, path, a, .unlimited);
    const names = symbolNames(bin) catch |e| {
        std.debug.print("{s}: no symbol table this check can read\n", .{path});
        return e;
    };
    if (std.mem.indexOf(u8, names, canary) == null) {
        std.debug.print("{s}'s symbols do not hold \"{s}\"\n", .{ path, canary });
        return error.TestUnexpectedResult;
    }
    var found: usize = 0;
    for (needles) |n| if (std.mem.indexOf(u8, names, n)) |at| {
        found += 1;
        if (say) std.debug.print("{s}'s symbols hold \"{s}\" at {d}\n", .{ path, n, at });
    };
    return found;
}

/// The address of the first non-debugging symbol named `name` in a Mach-O's LC_SYMTAB, or null
/// when it has none. A binary of any other kind, or with no symbol table, is an error; every
/// offset and size is checked against the file, as in `symbolNames`.
pub fn machoSymbolAddress(bin: []const u8, name: []const u8) !?u64 {
    if (bin.len < 32 or std.mem.readInt(u32, bin[0..4], .little) != 0xfeedfacf) return error.TestUnexpectedResult;
    const ncmds = std.mem.readInt(u32, bin[16..20], .little);
    var at: usize = 32;
    for (0..ncmds) |_| {
        const cmd_bytes = try within(bin, at, 24);
        const cmd = std.mem.readInt(u32, cmd_bytes[0..4], .little);
        const size = std.mem.readInt(u32, cmd_bytes[4..8], .little);
        if (cmd == 0x2) { // LC_SYMTAB
            const symoff = std.mem.readInt(u32, cmd_bytes[8..12], .little);
            const nsyms = std.mem.readInt(u32, cmd_bytes[12..16], .little);
            const strings = try within(bin, std.mem.readInt(u32, cmd_bytes[16..20], .little), std.mem.readInt(u32, cmd_bytes[20..24], .little));
            // An nlist_64 is 16 bytes: n_strx (4), n_type (1), n_sect (1), n_desc (2), n_value (8).
            const table = try within(bin, symoff, @as(u64, nsyms) * 16);
            for (0..nsyms) |k| {
                const entry = table[k * 16 ..][0..16];
                if (entry[4] & 0xe0 != 0) continue; // N_STAB: a debugging entry
                const strx = std.mem.readInt(u32, entry[0..4], .little);
                if (strx >= strings.len) return error.TestUnexpectedResult;
                const end = std.mem.indexOfScalarPos(u8, strings, strx, 0) orelse return error.TestUnexpectedResult;
                if (std.mem.eql(u8, strings[strx..end], name)) return std.mem.readInt(u64, entry[8..16], .little);
            }
            return null;
        }
        if (size < 8) return error.TestUnexpectedResult;
        at = std.math.add(usize, at, size) catch return error.TestUnexpectedResult;
    }
    return error.TestUnexpectedResult;
}

/// On macOS: the binary at `path` calls src/libc_memset.zig's `memset` (libSystem's code), not
/// compiler_rt's byte loop: its symbol `_memset` is at the address of `_ediabasd_memset`, that
/// file's second name for its function (the only one a ReleaseSafe build keeps). Elsewhere it checks
/// nothing: this reads a Mach-O. On Linux only libc_memset.zig's own test holds the test binary's
/// `memset` to memsetWords; the installed Linux binaries' symbol tables are not read.
pub fn expectLibcMemset(io: std.Io, a: std.mem.Allocator, path: []const u8) !void {
    if (@import("builtin").os.tag != .macos) return;
    const bin = try std.Io.Dir.cwd().readFileAlloc(io, path, a, .unlimited);
    if (try memsetBreaks(bin)) |why| {
        std.debug.print("{s}: {s}\n", .{ path, why });
        return error.TestUnexpectedResult;
    }
}

/// Why a Mach-O's `memset` is not src/libc_memset.zig's, or null when it is.
fn memsetBreaks(bin: []const u8) !?[]const u8 {
    const linked = try machoSymbolAddress(bin, "_memset") orelse return "no _memset in its symbol table";
    const ours = try machoSymbolAddress(bin, "_ediabasd_memset") orelse return "no _ediabasd_memset in its symbol table";
    if (linked != ours) return "_memset is not libc_memset.zig's";
    return null;
}

test "the root test binary's memset is libc_memset.zig's, and the check refuses compiler_rt's" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    try expectLibcMemset(std.testing.io, a, try std.process.executablePathAlloc(std.testing.io, a));
    // A Mach-O with one LC_SYMTAB (at 32) and three symbols (at 64), named in the string table
    // at 112; `_memset` at the address of each other one in turn.
    var macho: [176]u8 = @splat(0);
    std.mem.writeInt(u32, macho[0..4], 0xfeedfacf, .little);
    std.mem.writeInt(u32, macho[16..20], 1, .little);
    std.mem.writeInt(u32, macho[32..36], 0x2, .little);
    std.mem.writeInt(u32, macho[36..40], 24, .little);
    std.mem.writeInt(u32, macho[40..44], 64, .little);
    std.mem.writeInt(u32, macho[44..48], 3, .little);
    std.mem.writeInt(u32, macho[48..52], 112, .little);
    std.mem.writeInt(u32, macho[52..56], 46, .little);
    const names = "\x00_memset\x00_ediabasd_memset\x00_compiler_rt.memset\x00";
    @memcpy(macho[112..][0..names.len], names);
    const strx = [_]u32{ 1, 9, 26 };
    for (strx, 0..) |s, k| {
        std.mem.writeInt(u32, macho[64 + k * 16 ..][0..4], s, .little);
        macho[64 + k * 16 + 4] = 0x0e; // N_SECT
        std.mem.writeInt(u64, macho[64 + k * 16 + 8 ..][0..8], 0x1000 + k, .little);
    }
    try std.testing.expectEqualStrings("_memset is not libc_memset.zig's", (try memsetBreaks(&macho)).?);
    std.mem.writeInt(u64, macho[64 + 8 ..][0..8], 0x1001, .little);
    try std.testing.expectEqual(null, try memsetBreaks(&macho));
    // A debugging entry of the same name is not the symbol.
    macho[64 + 16 + 4] = 0x24; // N_FUN
    try std.testing.expectEqualStrings("no _ediabasd_memset in its symbol table", (try memsetBreaks(&macho)).?);
    macho[64 + 16 + 4] = 0x0e;
    // A string index past the table is an error, not a panic.
    std.mem.writeInt(u32, macho[64..68], 200, .little);
    try std.testing.expectError(error.TestUnexpectedResult, memsetBreaks(&macho));
}

/// The device opens are held by no symbol of the binary at `path`.
pub fn expectNoDeviceOpen(io: std.Io, a: std.mem.Allocator, path: []const u8, canary: []const u8) !void {
    try std.testing.expectEqual(0, try count(io, a, path, canary, try joined(a, &device_opens), true));
}

/// The running test binary holds no device open. Its canary is this function, which is compiled
/// into every binary that calls it (`noinline`: inlined into its one caller, its name would be
/// gone in ReleaseSafe).
pub noinline fn expectNoDeviceOpenInSelf(io: std.Io, a: std.mem.Allocator) !void {
    const self = try std.process.executablePathAlloc(io, a);
    try expectNoDeviceOpen(io, a, self, "symbols.expectNoDeviceOpenInSelf");
}

test "the root test binary holds no device open" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    try expectNoDeviceOpenInSelf(std.testing.io, arena.allocator());
}

test "the check sees what it looks for: this binary's symbols hold the session's own functions" {
    // The root test binary runs the link over recordings, so libkline's session is in it, with
    // its open of a recording; its device opens are not. A needle that could never match would
    // pass every binary. The recording open is spelled as the device needles are and declared
    // `noinline` as they are, so this holds in ReleaseSafe as in Debug: a session method that is
    // not (`setConcept`, before) is inlined away there.
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const self = try std.process.executablePathAlloc(std.testing.io, a);
    try std.testing.expectEqual(1, try count(std.testing.io, a, self, "symbols.count", try joined(a, &.{&.{ "session.", "Session.", "open", "Replay" }}), false));
}

test "a malformed binary is an error, not a panic: every offset and size read from it is checked" {
    const t = std.testing;
    // An ELF header (64-bit, little-endian) with its section header fields set by each case.
    var elf: [128]u8 = @splat(0);
    @memcpy(elf[0..4], "\x7fELF");
    elf[4] = 2;
    elf[5] = 1;
    const Case = struct { shoff: u64, shentsize: u16, shnum: u16 };
    for ([_]Case{
        // Section headers shorter than the fields read from them.
        .{ .shoff = 64, .shentsize = 8, .shnum = 1 },
        // Past the end of the file; an offset that overflows when the header's size is added.
        .{ .shoff = 100, .shentsize = 64, .shnum = 1 },
        .{ .shoff = std.math.maxInt(u64) - 10, .shentsize = 64, .shnum = 2 },
        .{ .shoff = std.math.maxInt(u64), .shentsize = 0xFFFF, .shnum = 0xFFFF },
    }) |c| {
        std.mem.writeInt(u64, elf[0x28..0x30], c.shoff, .little);
        std.mem.writeInt(u16, elf[0x3A..0x3C], c.shentsize, .little);
        std.mem.writeInt(u16, elf[0x3C..0x3E], c.shnum, .little);
        try t.expectError(error.TestUnexpectedResult, symbolNames(&elf));
    }
    // A symbol table section (at 64) whose string table's offset and size overflow, or lie past
    // the end, or whose link names no section.
    std.mem.writeInt(u64, elf[0x28..0x30], 64, .little);
    std.mem.writeInt(u16, elf[0x3A..0x3C], 64, .little);
    std.mem.writeInt(u16, elf[0x3C..0x3E], 1, .little);
    std.mem.writeInt(u32, elf[64 + 4 ..][0..4], 2, .little);
    for ([_][2]u64{ .{ std.math.maxInt(u64), 2 }, .{ 100, 100 } }) |os| {
        std.mem.writeInt(u64, elf[64 + 24 ..][0..8], os[0], .little);
        std.mem.writeInt(u64, elf[64 + 32 ..][0..8], os[1], .little);
        try t.expectError(error.TestUnexpectedResult, symbolNames(&elf));
    }
    std.mem.writeInt(u64, elf[64 + 24 ..][0..8], 0, .little);
    std.mem.writeInt(u64, elf[64 + 32 ..][0..8], 4, .little);
    try t.expectEqualStrings("\x7fELF", try symbolNames(&elf));
    std.mem.writeInt(u32, elf[64 + 40 ..][0..4], 1, .little);
    try t.expectError(error.TestUnexpectedResult, symbolNames(&elf));

    // A Mach-O header with one load command: a size that cannot be a command, a symbol table
    // past the end, a command that runs past the end.
    var macho: [64]u8 = @splat(0);
    std.mem.writeInt(u32, macho[0..4], 0xfeedfacf, .little);
    std.mem.writeInt(u32, macho[16..20], 2, .little);
    try t.expectError(error.TestUnexpectedResult, symbolNames(&macho)); // size 0
    std.mem.writeInt(u32, macho[32..36], 0x2, .little);
    std.mem.writeInt(u32, macho[48..52], 0xFFFF_FFFF, .little);
    std.mem.writeInt(u32, macho[52..56], 0xFFFF_FFFF, .little);
    try t.expectError(error.TestUnexpectedResult, symbolNames(&macho));
    std.mem.writeInt(u32, macho[32..36], 0x19, .little);
    std.mem.writeInt(u32, macho[36..40], 0xFFFF_FFF0, .little);
    try t.expectError(error.TestUnexpectedResult, symbolNames(&macho));
    try t.expectError(error.TestUnexpectedResult, symbolNames(macho[0..40]));
}
