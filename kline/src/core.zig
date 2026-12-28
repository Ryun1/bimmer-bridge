//! kline_core: every file of the cable layer, as one module. Only kline/build.zig can import it (it
//! is not published): the CLI, the C ABI and this folder's tests are built on it. The engine gets
//! `kline` (root.zig), which has no ungated way to the cable; its device opener alone also gets
//! `kline_device` (device.zig), the device open.

const std = @import("std");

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

/// Whether type T leads to the port: through pointers, fields, a function's parameters and answer,
/// and the public declarations of libkline's own types. Every type on the way is looked at once, so
/// there is no depth to run out of; past the test's branch quota the walk is a compile error. A
/// session is not looked into: its own fields and functions are each walked from. Cannot see an
/// `*anyopaque` or a bare descriptor inside one of these types.
fn reachesPort(comptime T: type) bool {
    comptime {
        var types: []const type = &.{T};
        var i: usize = 0;
        while (i < types.len) : (i += 1) {
            const t = types[i];
            if (t == Port) return true;
            if (t == Session) continue;
            var next: []const type = &.{};
            switch (@typeInfo(t)) {
                .pointer => |p| next = &.{p.child},
                .optional => |o| next = &.{o.child},
                .array => |x| next = &.{x.child},
                .error_union => |e| next = &.{e.payload},
                .@"struct" => |s| for (s.fields) |f| {
                    next = next ++ .{f.type};
                },
                .@"union" => |u| for (u.fields) |f| {
                    next = next ++ .{f.type};
                },
                .@"fn" => |f| {
                    for (f.params) |p| if (p.type) |param| {
                        next = next ++ .{param};
                    };
                    if (f.return_type) |answer| next = next ++ .{answer};
                },
                else => {},
            }
            if (isOurs(t)) for (declsOf(t)) |d| {
                const D = @TypeOf(@field(t, d.name));
                next = next ++ .{if (D == type) @field(t, d.name) else D};
            };
            for (next) |n| {
                if (std.mem.indexOfScalar(type, types, n) == null) types = types ++ .{n};
            }
        }
        return false;
    }
}

/// Whether t is declared in one of libkline's files, by the file its name starts with. The standard
/// library's types are walked by their fields alone.
fn isOurs(comptime t: type) bool {
    for ([_][]const u8{ "cable_state.", "core.", "gate.", "holders.", "identity.", "port.", "recording.", "session.", "sys." }) |file| {
        if (std.mem.startsWith(u8, @typeName(t), file)) return true;
    }
    return false;
}

fn declsOf(comptime t: type) []const std.builtin.Type.Declaration {
    return switch (@typeInfo(t)) {
        .@"struct", .@"union", .@"enum" => std.meta.declarations(t),
        else => &.{},
    };
}

test "a session's port is reached by the field ungated_device and by no other field or member" {
    @setEvalBranchQuota(2_000_000);
    // Its fields by name, as root.zig's test has its functions: a new one is a decision, made here.
    // The walk cannot tell a bare descriptor or an `*anyopaque` that leads to the port.
    const names = [_][]const u8{
        "alloc",        "ungated_device",     "concept",          "latched",    "refusal",       "last", "interbyte_ms", "line",
        "line_concept", "cancelled",          "rec",              "rec_failed", "latency_label", "sent", "sent_bytes",   "max_frames",
        "max_bytes",    "sent_since_receive", "received_nothing",
    };
    const fields = @typeInfo(Session).@"struct".fields;
    try std.testing.expectEqual(names.len, fields.len);
    inline for (names, fields) |name, f| {
        try std.testing.expectEqualStrings(name, f.name);
        try std.testing.expectEqual(comptime std.mem.eql(u8, f.name, "ungated_device"), comptime reachesPort(f.type));
    }
    inline for (comptime std.meta.declarations(Session)) |d| {
        try std.testing.expect(!comptime reachesPort(@TypeOf(@field(Session, d.name))));
    }
    // What root.zig hands the engine beside the session.
    inline for (.{
        session.Reason,                  session.RefusalInfo,         session.SentFrame,
        session.OpenError,               port.LineSettings,           port.Parity,
        cable_state.CableState,          @TypeOf(holders.list),       @TypeOf(session.reasonOf),
        @TypeOf(cable_state.cableState), @TypeOf(identity.findCable),
    }) |T| try std.testing.expect(!comptime reachesPort(T));
    // The walk sees one: a pointer, a function that takes it, one that answers it, one far down,
    // and a public name for it in a type of libkline's.
    try std.testing.expect(comptime reachesPort(*const Port));
    try std.testing.expect(comptime reachesPort(@TypeOf(Port.close)));
    try std.testing.expect(comptime reachesPort(@TypeOf(Port.open)));
    try std.testing.expect(comptime reachesPort(?*const *const *const *const *const *const struct { p: [1]?*Port }));
    const Named = struct {
        pub const Wire = Port;
    };
    try std.testing.expect(comptime reachesPort(?*Named));
    try std.testing.expect(comptime isOurs(recording.Writer) and isOurs(session.SentFrame) and isOurs(cable_state.CableState));
}
