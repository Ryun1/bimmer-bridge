//! kline_core: every file of the cable layer, as one module. Only kline/build.zig can import it (it
//! is not published): the CLI, the C ABI and this folder's tests are built on it. The engine gets
//! `kline` (root.zig), which has no ungated way to the cable; its device opener alone also gets
//! `kline_device` (device.zig), the device open.

pub const sys = struct {
    pub const darwin = @import("sys/darwin.zig");
    pub const linux = @import("sys/linux.zig");
    pub const libc = @import("sys/libc.zig");
};

pub const port = @import("port.zig");
pub const cable_state = @import("cable_state.zig");
pub const holders = @import("holders.zig");
pub const identity = @import("identity.zig");
pub const gate = @import("gate.zig");
pub const recording = @import("recording.zig");
pub const session = @import("session.zig");
pub const Session = session.Session;
/// Pty and temp-dir helpers, for tests here and in the C ABI module.
pub const testing = @import("testing/pty.zig");
pub const Port = port.Port;

/// libkline's version (kline_version).
pub const version = "0.1.0";

test {
    _ = port;
    _ = cable_state;
    _ = holders;
    _ = identity;
    _ = gate;
    _ = recording;
    _ = session;
    _ = sys.darwin;
    _ = sys.linux;
}
