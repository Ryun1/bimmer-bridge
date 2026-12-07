//! An Io for the interpreter's user files in tests and dev runs: every open fails (BIP-0006) and
//! nothing on disk is read. std.Io.failing with a folder listing that ends empty: std.Io.failing's
//! own dirRead (Zig 0.16's noDirRead) returns no entries without marking the listing finished, so
//! Dir.Reader.next asks again forever, and a job's first fopen (ecu_folder.findFile) never
//! returns. That hung the mutation pass's first run (publish plan, task 9) for 94 minutes.

const std = @import("std");

pub const io: std.Io = .{ .userdata = null, .vtable = &vtable };

const vtable: std.Io.VTable = v: {
    var v = std.Io.failing.vtable.*;
    v.dirRead = endedDirRead;
    break :v v;
};

fn endedDirRead(_: ?*anyopaque, r: *std.Io.Dir.Reader, _: []std.Io.Dir.Entry) std.Io.Dir.Reader.Error!usize {
    r.state = .finished;
    return 0;
}

test "a folder listing ends empty, so a lookup in it fails instead of hanging" {
    var out: [16]u8 = undefined;
    // On std.Io.failing this call never returns.
    try std.testing.expectEqual(null, try @import("../ecu_folder.zig").findFile(io, std.Io.Dir.cwd(), "x.dat", &out));
}
