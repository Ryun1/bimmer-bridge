//! The symbol check: a compiled binary of this package, read whole and its symbol table searched
//! for libkline's device opens. What the compiler kept is what the binary can run, however the
//! source spelled it (an alias, a decl literal, an escaped identifier, a name built at compile
//! time, a type reached through reflection), so this holds every binary the package builds, the
//! test binaries included, to "no Zig engine code opens a real device" where the source scans in
//! src/root.zig cannot (ruling P4-R10 a).
//!
//! Each check first finds a symbol the binary must have (a canary): without a symbol table (a
//! stripped build) it fails, as it could see nothing. A release build could inline a call away;
//! the checks run on the build the tests run on, and the canary is the defence against a build
//! that keeps no names at all. The words are built from pieces, so that no source file holds them.
//!
//! Imported by the front's tests (src/main.zig) as well, so it imports nothing but std.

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
/// ELF's SHT_SYMTAB. A binary of any other kind, or with no symbol table, fails the test.
pub fn symbolNames(bin: []const u8) ![]const u8 {
    if (bin.len >= 32 and std.mem.readInt(u32, bin[0..4], .little) == 0xfeedfacf) {
        const ncmds = std.mem.readInt(u32, bin[16..20], .little);
        var at: usize = 32;
        for (0..ncmds) |_| {
            if (at + 24 > bin.len) break;
            const cmd = std.mem.readInt(u32, bin[at..][0..4], .little);
            const size = std.mem.readInt(u32, bin[at + 4 ..][0..4], .little);
            if (cmd == 0x2) { // LC_SYMTAB
                const stroff = std.mem.readInt(u32, bin[at + 16 ..][0..4], .little);
                const strsize = std.mem.readInt(u32, bin[at + 20 ..][0..4], .little);
                if (@as(usize, stroff) + strsize > bin.len) return error.TestUnexpectedResult;
                return bin[stroff..][0..strsize];
            }
            if (size == 0) break;
            at += size;
        }
    } else if (bin.len >= 64 and std.mem.eql(u8, bin[0..4], "\x7fELF") and bin[4] == 2 and bin[5] == 1) {
        const shoff = std.mem.readInt(u64, bin[0x28..0x30], .little);
        const shentsize = std.mem.readInt(u16, bin[0x3A..0x3C], .little);
        const shnum = std.mem.readInt(u16, bin[0x3C..0x3E], .little);
        if (shoff + @as(u64, shentsize) * shnum > bin.len) return error.TestUnexpectedResult;
        for (0..shnum) |k| {
            const sh = bin[@intCast(shoff + k * shentsize)..];
            if (std.mem.readInt(u32, sh[4..8], .little) != 2) continue; // SHT_SYMTAB
            const link = std.mem.readInt(u32, sh[40..44], .little);
            if (link >= shnum) return error.TestUnexpectedResult;
            const str = bin[@intCast(shoff + link * shentsize)..];
            const off = std.mem.readInt(u64, str[24..32], .little);
            const size = std.mem.readInt(u64, str[32..40], .little);
            if (off + size > bin.len) return error.TestUnexpectedResult;
            return bin[@intCast(off)..][0..@intCast(size)];
        }
    }
    return error.TestUnexpectedResult;
}

/// Fails if the symbol table of the binary at `path` lacks `canary` (a stripped build, or one
/// this check cannot read), and counts the `needles` it holds, printing each if `say`.
pub fn count(io: std.Io, a: std.mem.Allocator, path: []const u8, canary: []const u8, needles: []const []const u8, say: bool) !usize {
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

/// The device opens are held by no symbol of the binary at `path`.
pub fn expectNoDeviceOpen(io: std.Io, a: std.mem.Allocator, path: []const u8, canary: []const u8) !void {
    try std.testing.expectEqual(0, try count(io, a, path, canary, try joined(a, &device_opens), true));
}

/// The running test binary holds no device open. Its canary is this function, which is compiled
/// into every binary that calls it.
pub fn expectNoDeviceOpenInSelf(io: std.Io, a: std.mem.Allocator) !void {
    const self = try std.process.executablePathAlloc(io, a);
    try expectNoDeviceOpen(io, a, self, "symbols.expectNoDeviceOpenInSelf");
}

test "the root test binary holds no device open" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    try expectNoDeviceOpenInSelf(std.testing.io, arena.allocator());
}

test "the check sees what it looks for: this binary's symbols hold the session's own functions" {
    // The root test binary runs the link over recordings, so libkline's session is in it; its
    // device opens are not. A needle that could never match would pass every binary.
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const self = try std.process.executablePathAlloc(std.testing.io, a);
    try std.testing.expectEqual(1, try count(std.testing.io, a, self, "symbols.count", try joined(a, &.{&.{ "session.", "Session.", "setConcept" }}), false));
}
