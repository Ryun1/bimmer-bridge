//! ediabasd: the Zig engine's read-only layers.

pub const config = @import("config.zig");
pub const ecu_folder = @import("ecu_folder.zig");
pub const pattern = @import("pattern.zig");
pub const policy = @import("policy.zig");
pub const screen = @import("screen.zig");
pub const sgbd = @import("sgbd.zig");
pub const win1252 = @import("win1252.zig");

test {
    @import("std").testing.refAllDecls(@This());
}
