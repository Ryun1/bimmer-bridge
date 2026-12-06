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
pub const stdio = @import("stdio.zig");
pub const variants = @import("variants.zig");
pub const win1252 = @import("win1252.zig");

/// The BEST/2 interpreter: reached only from tests and the dev runner.
pub const interp = struct {
    pub const container = @import("interp/container.zig");
    pub const engine = @import("interp/engine.zig");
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
    pub const vjobs = @import("interp/vjobs.zig");
};

/// Developer tools, reached only from tests and the dev runner (src/dev/run_main.zig).
pub const dev = struct {
    pub const init_census = @import("dev/init_census.zig");
    pub const listing = @import("dev/listing.zig");
    pub const run_jobs = @import("dev/run_jobs.zig");
};

/// Test helpers: the writers of test SGBD files (for tests and src/testing/fixtures.zig), the
/// coverage record model the golden files are read with, and the opener of upstream's test SGBDs.
pub const testing = struct {
    pub const best_asm = @import("testing/best_asm.zig");
    pub const coverage_model = @import("testing/coverage_model.zig");
    pub const ecu = @import("testing/ecu.zig");
    pub const sgbd_builder = @import("testing/sgbd_builder.zig");
    pub const trace_follow = @import("testing/trace_follow.zig");
};

const std = @import("std");

test {
    std.testing.refAllDecls(@This());
    std.testing.refAllDecls(testing);
    std.testing.refAllDecls(interp);
    std.testing.refAllDecls(dev);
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

/// Where the interpreter may be named from: itself, the dev runner, the test helpers and this
/// file. The job-service plan widens it on purpose, in the commit that gives the installed
/// binary `job` (ruling R-nointerp).
const interp_allowed = [_][]const u8{ "interp/", "dev/", "testing/", "root.zig" };

/// Whether `code` (a source file with its whole-line comments left out) names the interpreter:
/// an import path into its folder, a declaration `.interp` (ediabasd.interp, root.interp,
/// @This().interp), or the name as a string (@field). Built from pieces so that this file does
/// not name it itself.
fn namesInterp(code: []const u8) bool {
    const name = "inter" ++ "p";
    if (std.mem.indexOf(u8, code, name ++ "/") != null) return true;
    if (std.mem.indexOf(u8, code, "\"" ++ name ++ "\"") != null) return true;
    var at: usize = 0;
    while (std.mem.indexOfPos(u8, code, at, "." ++ name)) |i| : (at = i + 1) {
        const after = i + 1 + name.len;
        if (after >= code.len) return true;
        const c = code[after];
        if (!std.ascii.isAlphanumeric(c) and c != '_') return true;
    }
    return false;
}

test "R-nointerp: no source file outside the interpreter, the dev runner and the test helpers reaches the interpreter" {
    // The installed ediabasd (main.zig, front.zig and the files they import) runs no job until
    // the job-service plan: this holds that by a test, not by lazy compilation alone.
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
    next: while (try walker.next(io)) |entry| {
        if (entry.kind != .file or !std.mem.endsWith(u8, entry.basename, ".zig")) continue;
        for (interp_allowed) |allowed| {
            if (std.mem.startsWith(u8, entry.path, allowed) and (allowed[allowed.len - 1] == '/' or entry.path.len == allowed.len)) continue :next;
        }
        files += 1;
        const text = try entry.dir.readFileAlloc(io, entry.basename, a, .unlimited);
        var code: std.ArrayList(u8) = .empty;
        var lines = std.mem.splitScalar(u8, text, '\n');
        while (lines.next()) |line| {
            if (std.mem.startsWith(u8, std.mem.trimStart(u8, line, " \t"), "//")) continue;
            try code.appendSlice(a, line);
            try code.append(a, '\n');
        }
        if (namesInterp(code.items)) {
            found += 1;
            std.debug.print("{s} reaches the interpreter\n", .{entry.path});
        }
    }
    // The scan saw main.zig, front.zig and the rest of this folder's own files.
    try std.testing.expect(files >= 15);
    try std.testing.expectEqual(0, found);
}

test "R-nointerp: what counts as naming the interpreter" {
    const name = "inter" ++ "p";
    for ([_][]const u8{ "const e = @import(\"" ++ name ++ "/engine.zig\");", "_ = ediabasd." ++ name ++ ".engine.Engine;", "const i = root." ++ name ++ ";", "@field(root, \"" ++ name ++ "\")", "x." ++ name }) |code| {
        try std.testing.expect(namesInterp(code));
    }
    for ([_][]const u8{ "\"no_" ++ name ++ "reter\"", "the " ++ name ++ "reter", "x." ++ name ++ "reter" }) |code| {
        try std.testing.expect(!namesInterp(code));
    }
}
