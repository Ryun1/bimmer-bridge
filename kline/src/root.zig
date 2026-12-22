//! kline: the K+DCAN cable layer (FTDI FT232R, K-line) as the engine sees it, for macOS and Linux:
//! the gated session and what is read about the cable without opening it. It names neither the
//! ungated port, nor the system calls, nor the device open (device.zig), so code given only this
//! module cannot name them: that does not compile.
//!
//! What it cannot take away: Zig has no private fields, so a `Session`'s `device` field still
//! holds the port. ediabasd's structure tests hold who names the session, and which members.

const core = @import("kline_core");

pub const Session = core.Session;
/// The types of a session's answers, and the reason an open's error stands for.
pub const session = struct {
    pub const Reason = core.session.Reason;
    pub const RefusalInfo = core.session.RefusalInfo;
    pub const SentFrame = core.session.SentFrame;
    pub const OpenError = core.session.OpenError;
    pub const reasonOf = core.session.reasonOf;
};
pub const LineSettings = core.port.LineSettings;
pub const Parity = core.port.Parity;
pub const gate = core.gate;
pub const cable_state = core.cable_state;
pub const holders = core.holders;
pub const identity = core.identity;
pub const recording = core.recording;
pub const version = core.version;

const std = @import("std");

test "kline exports the gated surface and nothing else" {
    // An allow-list: a name added here is a decision, made in this test too.
    try expectDecls(@This(), &.{ "Session", "session", "LineSettings", "Parity", "gate", "cable_state", "holders", "identity", "recording", "version" });
    try expectDecls(session, &.{ "Reason", "RefusalInfo", "SentFrame", "OpenError", "reasonOf" });
    // The files exported whole export neither the port nor the system calls themselves.
    inline for (.{ gate, cable_state, holders, identity, recording, Session }) |T| {
        inline for (.{ "port", "Port", "sys", "libc", "darwin", "linux", "openDevice", "openDeviceOpts" }) |name| {
            try std.testing.expect(!@hasDecl(T, name));
        }
    }
}

fn expectDecls(comptime T: type, comptime want: []const []const u8) !void {
    const got = comptime std.meta.declarations(T);
    try std.testing.expectEqual(want.len, got.len);
    inline for (want, got) |w, g| try std.testing.expectEqualStrings(w, g.name);
}
