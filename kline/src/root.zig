//! kline: the K+DCAN cable layer (FTDI FT232R, K-line) as the engine sees it, for macOS and Linux:
//! the gated session and what is read about the cable without opening it. It names neither the
//! ungated port, nor the system calls, nor the device open (device.zig), so code given only this
//! module cannot name them: that does not compile.
//!
//! Nothing here is a file of libkline whole: each item is named, so a name added to one of those
//! files is not added here.
//!
//! What it cannot take away: Zig has no private fields, so a `Session`'s `ungated_device` field
//! still holds the port. ediabasd's structure tests refuse that word in every file of the engine,
//! and hold who names the session, and which members.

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
/// Which telegram rule libkline was built with. The gate itself is the session's.
pub const gate = struct {
    pub const rule_version = core.gate.rule_version;
    pub const list_sha256_12 = core.gate.list_sha256_12;
};
pub const cable_state = struct {
    pub const CableState = core.cable_state.CableState;
    pub const cableState = core.cable_state.cableState;
};
pub const holders = struct {
    pub const list = core.holders.list;
};
pub const identity = struct {
    pub const findCable = core.identity.findCable;
};
pub const version = core.version;

const std = @import("std");

test "kline exports the gated surface and nothing else" {
    // An allow-list: a name added here is a decision, made in this test too.
    try expectDecls(@This(), &.{ "Session", "session", "LineSettings", "Parity", "gate", "cable_state", "holders", "identity", "version" });
    try expectDecls(session, &.{ "Reason", "RefusalInfo", "SentFrame", "OpenError", "reasonOf" });
    try expectDecls(gate, &.{ "rule_version", "list_sha256_12" });
    try expectDecls(cable_state, &.{ "CableState", "cableState" });
    try expectDecls(holders, &.{"list"});
    try expectDecls(identity, &.{"findCable"});
    // And the types among them, by their own public members. (That none of these reaches the port by
    // its type is core.zig's test.)
    try expectDecls(Session, &.{
        "latencyLabel", "openReplay", "openReplayOpts", "replayMismatch",  "replayRemaining", "sentFrames", "close",
        "lastError",    "setLine",    "setDtr",         "setRts",          "getDsr",          "setBreak",   "setConcept",
        "setInterByte", "send",       "receive",        "receivedNothing", "purge",           "cancel",
    });
    try expectDecls(session.SentFrame, &.{"Status"});
    inline for (.{ session.Reason, session.RefusalInfo, session.SentFrame.Status, LineSettings, Parity, cable_state.CableState }) |T| {
        try expectDecls(T, &.{});
    }
}

fn expectDecls(comptime T: type, comptime want: []const []const u8) !void {
    const got = comptime std.meta.declarations(T);
    try std.testing.expectEqual(want.len, got.len);
    inline for (want, got) |w, g| try std.testing.expectEqualStrings(w, g.name);
}
