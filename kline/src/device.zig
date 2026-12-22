//! kline_device: libkline's device open, and nothing else. ediabasd/build.zig gives this module to
//! the device opener of the installed executable (ediabasd/src/service/device.zig) alone; any other
//! code that names the open does not compile.

const core = @import("kline_core");

/// Opens the cable (session.zig): FTDI only, with its lock, exclusive access and latency. The
/// open that skips the FTDI check is not here: only kline/'s own tests use it, on a pty.
pub const openDevice = core.session.openDevice;

test "kline_device exports the device open and nothing else" {
    const std = @import("std");
    const decls = comptime std.meta.declarations(@This());
    try std.testing.expectEqual(1, decls.len);
    try std.testing.expectEqualStrings("openDevice", decls[0].name);
}
