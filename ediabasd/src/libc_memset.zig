//! `memset` on macOS: libSystem's, not compiler_rt's byte loop.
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
//! macOS only. On Linux compiler_rt is linked too, and its `memset` wins over glibc's in the same
//! way, but nothing there has been run: this file exports nothing for any other target.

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

// The second name is the symbol checks' handle on this function (src/testing/symbols.zig): a
// ReleaseSafe build keeps the exported names in the symbol table and drops the function's own.
comptime {
    if (builtin.os.tag == .macos) {
        @export(&memset, .{ .name = "memset", .linkage = .strong, .visibility = .hidden });
        @export(&memset, .{ .name = "ediabasd_memset", .linkage = .strong, .visibility = .hidden });
    }
}

test "the executable's memset is this file's on macOS" {
    if (builtin.os.tag != .macos) return;
    // The address the linker gave the name `memset` is this function's: compiler_rt's weak one
    // lost, so `@memset` and every allocation's fill run libSystem's code.
    const linked = @extern(*const fn (?[*]u8, c_int, usize) callconv(.c) ?[*]u8, .{ .name = "memset" });
    try std.testing.expectEqual(@intFromPtr(&memset), @intFromPtr(linked));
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
