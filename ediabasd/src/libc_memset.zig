//! `memset` on macOS and Linux: not compiler_rt's byte loop.
//!
//! Zig 0.16 links its compiler_rt into every executable (lib/zig/compiler_rt.zig). Its `memset`
//! stores one byte per loop turn, and it is exported weak and hidden next to routines libSystem
//! does not have (f128 arithmetic: `__divtf3`, `__getf2`, `roundq`, which std.json's number
//! parsing reaches). Once the linker takes compiler_rt for one of those, its weak `memset` is a
//! definition inside the executable, and it wins over libSystem's: every `@memset` (each
//! allocation filled with 0xAA in Debug and ReleaseSafe, each buffer zeroed) ran a byte at a
//! time, 1.7 ms for 5.5 MB against libSystem's 0.05 ms. A strong definition here wins over the
//! weak one and hands the work to libSystem's documented `bzero` and `memset_pattern16`, which
//! LLVM does not turn back into a call to `memset`. Hidden: nothing outside the executable binds
//! to it. compiler_rt's `memcpy` and `memmove` copy 16 bytes a turn, as fast as libSystem's at
//! these sizes, and are left alone.
//!
//! On Linux compiler_rt is linked too, and its `memset` wins over the C library's in the same
//! way. There is no routine there to hand the work to: glibc and musl have no
//! `memset_pattern16` for the 0xAA fill, LLVM turns a `__memset_chk` whose size is known to fit
//! back into `memset`, and `bzero` serves a zero fill only (and musl's is a call to `memset`). So
//! the strong definition there is `memsetWords` below: plain Zig, eight bytes a store, about 8
//! times the byte loop on a large fill and on a 64-byte one (measured on the Mac; on Linux it is
//! linked and run by CI only). Hidden as on macOS, but for one build: Zig's own x86_64 backend,
//! which compiles Debug for x86_64 Linux, drops the visibility, and a Debug binary there (a test
//! binary; the installed ones are ReleaseSafe) has `memset` in its dynamic symbol table, where a
//! shared object loaded into the process would bind to it. This file exports nothing for any
//! other target.

const builtin = @import("builtin");
const std = @import("std");

extern "c" fn bzero(dest: ?*anyopaque, len: usize) void;
extern "c" fn memset_pattern16(dest: ?*anyopaque, pattern: *const [16]u8, len: usize) void;

/// C's `memset(dest, c, len)`: `len` bytes of `dest` set to `c` converted to a byte.
pub fn memset(dest: ?[*]u8, c: c_int, len: usize) callconv(.c) ?[*]u8 {
    const byte: u8 = @truncate(@as(c_uint, @bitCast(c)));
    if (byte == 0) {
        bzero(dest, len);
    } else {
        const pattern: [16]u8 = @splat(byte);
        memset_pattern16(dest, &pattern, len);
    }
    return dest;
}

/// C's `memset(dest, c, len)` in word stores, for Linux: whole 8-byte words from the start,
/// then one word that ends at the last byte (it overlaps the words before it when the length is
/// no multiple of 8); a shorter fill is two stores of 4 or of 2 bytes, or one byte. It calls
/// nothing: no arithmetic here can trap, and no store can be merged into a call (`store`). A
/// null `dest` with a length is the caller's fault, as in C: the first store faults at address
/// 0, as the C library's would; with length 0 nothing is stored.
pub fn memsetWords(dest: ?[*]u8, c: c_int, len: usize) callconv(.c) ?[*]u8 {
    const d: [*]allowzero u8 = @ptrCast(dest);
    const byte: u8 = @truncate(@as(c_uint, @bitCast(c)));
    const word: u64 = @as(u64, byte) *% 0x0101010101010101;
    if (len >= 8) {
        const last = len -% 8;
        var i: usize = 0;
        while (i < last) : (i +%= 8) store(u64, d + i, word);
        store(u64, d + last, word);
    } else if (len >= 4) {
        store(u32, d, @truncate(word));
        store(u32, d + (len -% 4), @truncate(word));
    } else if (len >= 2) {
        store(u16, d, @truncate(word));
        store(u16, d + (len -% 2), @truncate(word));
    } else if (len == 1) {
        store(u8, d, byte);
    }
    return dest;
}

/// One store the optimiser leaves as it is: LLVM never merges a volatile store with its
/// neighbours into a `memset`, which in this function would be a call to itself.
inline fn store(comptime T: type, at: [*]allowzero u8, value: T) void {
    const p: *allowzero align(1) volatile T = @ptrCast(at);
    p.* = value;
}

// The second name is the symbol checks' handle on the function (src/testing/symbols.zig): a
// ReleaseSafe build keeps the exported names in the symbol table and drops the function's own.
comptime {
    if (builtin.os.tag == .macos) {
        @export(&memset, .{ .name = "memset", .linkage = .strong, .visibility = .hidden });
        @export(&memset, .{ .name = "ediabasd_memset", .linkage = .strong, .visibility = .hidden });
    }
    if (builtin.os.tag == .linux) {
        @export(&memsetWords, .{ .name = "memset", .linkage = .strong, .visibility = .hidden });
        @export(&memsetWords, .{ .name = "ediabasd_memset", .linkage = .strong, .visibility = .hidden });
    }
}

test "the executable's memset is this file's, on macOS and on Linux" {
    // The address the linker gave the name `memset` is this file's function for the target:
    // compiler_rt's weak one lost, so `@memset` and every allocation's fill run libSystem's code
    // on macOS and memsetWords on Linux. Within one compilation the name resolves to the export
    // itself, so on Linux this shows the export is there; that a whole linked engine binds its
    // calls to it was read from cross-linked binaries (README, "Build and test").
    const ours: *const fn (?[*]u8, c_int, usize) callconv(.c) ?[*]u8 = switch (builtin.os.tag) {
        .macos => &memset,
        .linux => &memsetWords,
        else => return,
    };
    const linked = @extern(*const fn (?[*]u8, c_int, usize) callconv(.c) ?[*]u8, .{ .name = "memset" });
    try std.testing.expectEqual(@intFromPtr(ours), @intFromPtr(linked));
}

test "memsetWords sets every byte, any value, any length, any alignment" {
    // Every target: the function is plain Zig. Each length from 0 to 299 takes each of its
    // branches and both ends of the word loop; 17 offsets take every alignment of a word.
    var buf: [400]u8 = undefined;
    for ([_]c_int{ 0, 0xAA, 0x1FF, -1 }) |c| {
        const want: u8 = @truncate(@as(c_uint, @bitCast(c)));
        for (0..300) |len| for (0..17) |off| {
            @memset(&buf, 0x55);
            const out = memsetWords(buf[off..].ptr, c, len);
            try std.testing.expectEqual(@intFromPtr(buf[off..].ptr), @intFromPtr(out.?));
            for (buf, 0..) |b, i| {
                const inside = i >= off and i < off + len;
                try std.testing.expectEqual(if (inside) want else 0x55, b);
            }
        };
    }
    try std.testing.expectEqual(null, memsetWords(null, 0, 0));
}

test "memset sets every byte, any value, any length, any alignment" {
    // macOS only, as the exports are: glibc has no `memset_pattern16`, so a test binary that
    // reached `memset` on Linux would not link.
    if (builtin.os.tag != .macos) return;
    var buf: [300]u8 = undefined;
    for ([_]c_int{ 0, 0xAA, 0x1FF, -1 }) |c| {
        const want: u8 = @truncate(@as(c_uint, @bitCast(c)));
        for ([_]usize{ 0, 1, 3, 15, 16, 17, 31, 64, 255 }) |len| for (0..17) |off| {
            @memset(&buf, 0x55);
            const out = memset(buf[off..].ptr, c, len);
            try std.testing.expectEqual(@intFromPtr(buf[off..].ptr), @intFromPtr(out.?));
            for (buf, 0..) |b, i| {
                const inside = i >= off and i < off + len;
                try std.testing.expectEqual(if (inside) want else 0x55, b);
            }
        };
    }
}
