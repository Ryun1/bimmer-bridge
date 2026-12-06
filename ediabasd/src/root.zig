//! ediabasd: the Zig engine's read-only layers.

pub const audit = @import("audit.zig");
pub const config = @import("config.zig");
pub const describe = @import("describe.zig");
pub const ecu_folder = @import("ecu_folder.zig");
pub const front = @import("front.zig");
pub const health = @import("health.zig");
pub const latch = @import("latch.zig");
pub const pattern = @import("pattern.zig");
pub const policy = @import("policy.zig");
pub const screen = @import("screen.zig");
pub const sgbd = @import("sgbd.zig");
pub const state_files = @import("state_files.zig");
pub const stdio = @import("stdio.zig");
pub const variants = @import("variants.zig");
pub const win1252 = @import("win1252.zig");

/// The job service: what a job or jobs request is turned into before it runs, the screen it
/// passes before it runs, what an engine error is answered with, and how its results are
/// answered.
pub const service = struct {
    pub const request = @import("service/request.zig");
    pub const error_map = @import("service/error_map.zig");
    pub const job_screen = @import("service/job_screen.zig");
    pub const shaping = @import("service/shaping.zig");
    pub const runner = @import("service/runner.zig");
    pub const service = @import("service/service.zig");
};

/// The BEST/2 interpreter: reached only from tests and the dev runner.
pub const interp = struct {
    pub const container = @import("interp/container.zig");
    pub const errors = @import("interp/errors.zig");
    pub const files = @import("interp/files.zig");
    pub const host = @import("interp/host.zig");
    pub const iface = @import("interp/iface.zig");
    pub const iface_capture = @import("interp/iface_capture.zig");
    pub const iface_offline = @import("interp/iface_offline.zig");
    pub const machine = @import("interp/machine.zig");
    pub const numbers = @import("interp/numbers.zig");
    pub const operand = @import("interp/operand.zig");
    pub const ops_args = @import("interp/ops_args.zig");
    pub const ops_arith = @import("interp/ops_arith.zig");
    pub const ops_convert = @import("interp/ops_convert.zig");
    pub const ops_core = @import("interp/ops_core.zig");
    pub const clock = @import("interp/clock.zig");
    pub const ops_env = @import("interp/ops_env.zig");
    pub const ops_files = @import("interp/ops_files.zig");
    pub const ops_iface = @import("interp/ops_iface.zig");
    pub const ops_results = @import("interp/ops_results.zig");
    pub const ops_string = @import("interp/ops_string.zig");
    pub const ops_tables = @import("interp/ops_tables.zig");
    pub const props = @import("interp/props.zig");
    pub const results = @import("interp/results.zig");
    pub const tables = @import("interp/tables.zig");
    pub const run = @import("interp/run.zig");
    pub const trace = @import("interp/trace.zig");
};

/// Developer tools, reached only from tests and the dev runner (src/dev/run_main.zig).
pub const dev = struct {
    pub const listing = @import("dev/listing.zig");
};

/// Test helpers: the writers of test SGBD files (for tests and src/testing/fixtures.zig), the
/// coverage record model the golden files are read with, and the opener of upstream's test SGBDs.
pub const testing = struct {
    pub const best_asm = @import("testing/best_asm.zig");
    pub const coverage_model = @import("testing/coverage_model.zig");
    pub const ecu = @import("testing/ecu.zig");
    pub const scripted_runner = @import("testing/scripted_runner.zig");
    pub const sgbd_builder = @import("testing/sgbd_builder.zig");
    pub const trace_follow = @import("testing/trace_follow.zig");
};

const std = @import("std");

test {
    std.testing.refAllDecls(@This());
    std.testing.refAllDecls(testing);
    std.testing.refAllDecls(interp);
    std.testing.refAllDecls(dev);
    std.testing.refAllDecls(service);
}

/// The parts of libkline that open the cable or write a session's recording. Built from pieces
/// so that this file does not name them itself.
const cable_openers = [_][]const u8{ "port", "session", "Port", "Session", "recording" };

test "D1: no source file reaches the parts of libkline that open the cable" {
    const io = std.testing.io;
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var dir = try std.Io.Dir.cwd().openDir(io, @import("build_options").src_dir, .{ .iterate = true });
    defer dir.close(io);
    var walker = try dir.walk(a);
    defer walker.deinit();
    var files: usize = 0;
    var found: usize = 0;
    while (try walker.next(io)) |entry| {
        if (entry.kind != .file or !std.mem.endsWith(u8, entry.basename, ".zig")) continue;
        files += 1;
        const text = try entry.dir.readFileAlloc(io, entry.basename, a, .unlimited);
        for (cable_openers) |name| {
            const needle = try std.mem.concat(a, u8, &.{ "kline.", name });
            if (std.mem.indexOf(u8, text, needle) != null) {
                found += 1;
                std.debug.print("{s} names {s}\n", .{ entry.path, needle });
            }
        }
    }
    // The scan saw this folder's files (main.zig, root.zig, health.zig and the rest).
    try std.testing.expect(files >= 15);
    try std.testing.expectEqual(0, found);
}
