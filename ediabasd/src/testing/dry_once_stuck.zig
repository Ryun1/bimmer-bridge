//! An allocator for the tests of a stuck exit (stdio.zig, cli.zig): it runs dry once a request has
//! left a job that does not stop.

const std = @import("std");
const Allocator = std.mem.Allocator;
const front_mod = @import("../front.zig");

/// The page allocator until `front` is stuck, then out of memory: what a request that left a
/// stuck job meets when nothing more can be allocated.
pub const DryOnceStuck = struct {
    front: *front_mod.Front,
    refused: usize = 0,

    pub fn allocator(self: *DryOnceStuck) Allocator {
        return .{ .ptr = self, .vtable = &.{ .alloc = alloc, .resize = Allocator.noResize, .remap = Allocator.noRemap, .free = free } };
    }

    fn alloc(ctx: *anyopaque, len: usize, alignment: std.mem.Alignment, ra: usize) ?[*]u8 {
        const self: *DryOnceStuck = @ptrCast(@alignCast(ctx));
        if (self.front.stuck()) {
            self.refused += 1;
            return null;
        }
        return std.heap.page_allocator.rawAlloc(len, alignment, ra);
    }

    fn free(_: *anyopaque, memory: []u8, alignment: std.mem.Alignment, ra: usize) void {
        std.heap.page_allocator.rawFree(memory, alignment, ra);
    }
};
