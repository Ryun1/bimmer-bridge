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

/// Whether a value of type T holds the port or hands it on: through pointers, fields, and a
/// function's parameters and answer. A session is not looked into; its fields are read on their own.
fn reachesPort(comptime T: type, comptime depth: usize) bool {
    if (T == Port) return true;
    if (T == Session or depth == 0) return false;
    switch (@typeInfo(T)) {
        .pointer => |p| return reachesPort(p.child, depth - 1),
        .optional => |o| return reachesPort(o.child, depth - 1),
        .array => |x| return reachesPort(x.child, depth - 1),
        .error_union => |e| return reachesPort(e.payload, depth - 1),
        .@"struct" => |s| {
            inline for (s.fields) |f| if (reachesPort(f.type, depth - 1)) return true;
            return false;
        },
        .@"union" => |u| {
            inline for (u.fields) |f| if (reachesPort(f.type, depth - 1)) return true;
            return false;
        },
        .@"fn" => |f| {
            inline for (f.params) |p| if (p.type) |t| if (reachesPort(t, depth - 1)) return true;
            return if (f.return_type) |t| reachesPort(t, depth - 1) else false;
        },
        else => return false,
    }
}

test "a session's port is reached by the field ungated_device and by no other field or member" {
    @setEvalBranchQuota(200_000);
    const std = @import("std");
    const depth = 6;
    inline for (@typeInfo(Session).@"struct".fields) |f| {
        const reaches = comptime reachesPort(f.type, depth);
        try std.testing.expectEqual(comptime std.mem.eql(u8, f.name, "ungated_device"), reaches);
    }
    inline for (comptime std.meta.declarations(Session)) |d| {
        try std.testing.expect(!comptime reachesPort(@TypeOf(@field(Session, d.name)), depth));
    }
    // What root.zig hands the engine beside the session.
    inline for (.{
        session.Reason,                  session.RefusalInfo,         session.SentFrame,
        session.OpenError,               port.LineSettings,           port.Parity,
        cable_state.CableState,          @TypeOf(holders.list),       @TypeOf(session.reasonOf),
        @TypeOf(cable_state.cableState), @TypeOf(identity.findCable),
    }) |T| try std.testing.expect(!comptime reachesPort(T, depth));
    // The walk sees one: a pointer, a function that takes it, one that answers it.
    try std.testing.expect(comptime reachesPort(*const Port, depth));
    try std.testing.expect(comptime reachesPort(@TypeOf(Port.close), depth));
    try std.testing.expect(comptime reachesPort(@TypeOf(Port.open), depth));
}
