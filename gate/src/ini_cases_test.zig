//! Runs every file in policy/xgate-ini-cases.json (embedded by build.zig as
//! "xgate_ini_cases_json") through ini.parse: the agent's GateLog reads the same bytes, so the
//! agent and the gate agree on the mode and the log path. A case's bytes are its `text` as UTF-8
//! or its `hex` (space-separated bytes). A null text (no file) is the agent's case only: the
//! gate then keeps its defaults without parsing anything.

const std = @import("std");
const ini = @import("ini.zig");

const Case = struct { name: []const u8, text: ?[]const u8 = null, hex: ?[]const u8 = null, mode: []const u8, logPath: ?[]const u8 };

/// "4D 6F" → "Mo".
fn fromHex(allocator: std.mem.Allocator, hex: []const u8) ![]const u8 {
    const out = try allocator.alloc(u8, hex.len / 2 + 1);
    var n: usize = 0;
    var it = std.mem.tokenizeScalar(u8, hex, ' ');
    while (it.next()) |byte| : (n += 1) out[n] = try std.fmt.parseInt(u8, byte, 16);
    return out[0..n];
}
const File = struct { comment: []const u8, cases: []const Case };

test "policy/xgate-ini-cases.json" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const file = try std.json.parseFromSliceLeaky(File, arena.allocator(), @embedFile("xgate_ini_cases_json"), .{});
    try std.testing.expect(file.cases.len > 0);

    var failures: usize = 0;
    for (file.cases) |c| {
        const bytes: ?[]const u8 = if (c.hex) |hex| try fromHex(arena.allocator(), hex) else c.text;
        const cfg: ini.Config = if (bytes) |b| ini.parse(b) else .{};
        const mode_ok = std.mem.eql(u8, @tagName(cfg.mode), c.mode);
        const path_ok = if (c.logPath) |want| cfg.log_path != null and std.mem.eql(u8, cfg.log_path.?, want) else cfg.log_path == null;
        if (!mode_ok or !path_ok) {
            failures += 1;
            std.debug.print("ini case '{s}': expected mode={s} logPath={s}, got mode={s} logPath={s}\n", .{
                c.name,                c.mode,                         c.logPath orelse "(default)",
                @tagName(cfg.mode), cfg.log_path orelse "(default)",
            });
        }
    }
    try std.testing.expectEqual(@as(usize, 0), failures);
}
