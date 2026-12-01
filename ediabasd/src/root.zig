//! ediabasd: the Zig engine's read-only layers.

pub const win1252 = @import("win1252.zig");

test {
    @import("std").testing.refAllDecls(@This());
}
