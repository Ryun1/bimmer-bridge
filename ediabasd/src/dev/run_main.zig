//! ediabasd-run: the Zig interpreter's developer runner. Never installed by `zig build`'s default
//! step; `zig build runner` installs zig-out/dev/ediabasd-run.
//!
//!     ediabasd-run listing FILE                    BESTDIS's listing of one SGBD to stdout
//!     ediabasd-run listing-hashes DIR --out FILE   one line per .prg/.grp of DIR, as
//!                                                  `census listing-hashes` writes them
//!
//! Exit 0 ok, 1 an error, 2 usage. Nothing here opens a port or talks to a car.

const std = @import("std");
const ediabasd = @import("ediabasd");
const listing = ediabasd.dev.listing;
const Allocator = std.mem.Allocator;

const exit_ok = 0;
const exit_error = 1;
const exit_usage = 2;

/// The largest file read, as the SGBD reader's limit.
const max_file_bytes = ediabasd.sgbd.max_file_bytes;

const usage_text =
    \\usage: ediabasd-run listing FILE
    \\       ediabasd-run listing-hashes DIR --out FILE
    \\
    \\listing: upstream BESTDIS's listing of one SGBD to stdout, its bytes as BESTDIS writes them (Windows-1252).
    \\listing-hashes: one line per .prg/.grp of DIR (extension in any case), written to FILE,
    \\  "<sha256 of the listing, lower-case hex>  <file name>\n" or "error  <file name>\n" for a file
    \\  whose layout is refused or that BESTDIS throws on (the reason goes to stderr as
    \\  "<file name>: <reason>", never into FILE). Lines are sorted by the file name as on disk, by byte.
    \\  FILE must not be inside DIR.
    \\
;

pub fn main(init: std.process.Init) !u8 {
    const io = init.io;
    const arena = init.arena.allocator();
    const argv = try init.minimal.args.toSlice(arena);
    var out_buf: [64 * 1024]u8 = undefined;
    var stdout = std.Io.File.stdout().writerStreaming(io, &out_buf);
    var err_buf: [1024]u8 = undefined;
    var stderr = std.Io.File.stderr().writerStreaming(io, &err_buf);
    defer stdout.interface.flush() catch {};
    defer stderr.interface.flush() catch {};
    return run(io, init.gpa, if (argv.len > 0) argv[1..] else argv, &stdout.interface, &stderr.interface);
}

/// Parses `args` (without the program name), runs the command, returns the exit code.
pub fn run(io: std.Io, gpa: Allocator, args: []const []const u8, out: *std.Io.Writer, err: *std.Io.Writer) !u8 {
    if (args.len == 0) return usage(err, "no command", .{});
    const command = args[0];
    if (std.mem.eql(u8, command, "listing")) {
        if (args.len != 2) return usage(err, "listing needs FILE", .{});
        return listingCommand(io, gpa, args[1], out, err);
    }
    if (std.mem.eql(u8, command, "listing-hashes")) {
        var dir: ?[]const u8 = null;
        var out_file: ?[]const u8 = null;
        var i: usize = 1;
        while (i < args.len) : (i += 1) {
            if (std.mem.eql(u8, args[i], "--out")) {
                if (i + 1 >= args.len or out_file != null) return usage(err, "--out needs one FILE", .{});
                i += 1;
                out_file = args[i];
            } else if (dir == null) {
                dir = args[i];
            } else return usage(err, "listing-hashes takes one DIR", .{});
        }
        if (dir == null or out_file == null) return usage(err, "listing-hashes needs DIR and --out FILE", .{});
        return listingHashes(io, gpa, dir.?, out_file.?, out, err);
    }
    return usage(err, "unknown command {s}", .{command});
}

fn usage(err: *std.Io.Writer, comptime fmt: []const u8, args: anytype) !u8 {
    try err.print("ediabasd-run: " ++ fmt ++ "\n" ++ usage_text, args);
    try err.flush();
    return exit_usage;
}

fn listingCommand(io: std.Io, gpa: Allocator, path: []const u8, out: *std.Io.Writer, err: *std.Io.Writer) !u8 {
    var arena_state = std.heap.ArenaAllocator.init(gpa);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    const name = std.fs.path.basename(path);
    const data = std.Io.Dir.cwd().readFileAlloc(io, path, arena, .limited(max_file_bytes + 1)) catch |e| {
        try err.print("ediabasd-run: cannot read {s}: {s}\n", .{ path, @errorName(e) });
        try err.flush();
        return exit_error;
    };
    // Whole before any of it is written: a refused file writes nothing to stdout.
    var text: std.Io.Writer.Allocating = .init(arena);
    var diag: listing.Diagnostic = .{};
    listOne(&text.writer, arena, data, &diag) catch |e| {
        try err.print("ediabasd-run: {s}: {s}\n", .{ name, reason(e, &diag) });
        try err.flush();
        return exit_error;
    };
    try out.writeAll(text.written());
    try out.flush();
    return exit_ok;
}

/// listing.write, and NotSgbd for a file larger than max_file_bytes.
fn listOne(w: *std.Io.Writer, arena: Allocator, data: []const u8, diag: *listing.Diagnostic) listing.Error!void {
    if (data.len > max_file_bytes) {
        diag.message = try std.fmt.allocPrint(arena, "the file is larger than {d} bytes", .{max_file_bytes});
        return error.NotSgbd;
    }
    return listing.writeDiagnosed(w, arena, data, diag);
}

fn reason(e: anyerror, diag: *const listing.Diagnostic) []const u8 {
    return if (e == error.NotSgbd) diag.message else @errorName(e);
}

/// SgbdFiles.Find (dev/census/ConceptCensus.cs): the regular files at DIR's top level whose
/// extension is .prg or .grp in any case (Path.GetExtension, from the last dot).
fn isSgbdName(name: []const u8) bool {
    const dot = std.mem.lastIndexOfScalar(u8, name, '.') orelse return false;
    const ext = name[dot..];
    return std.ascii.eqlIgnoreCase(ext, ".prg") or std.ascii.eqlIgnoreCase(ext, ".grp");
}

fn byName(_: void, a: []const u8, b: []const u8) bool {
    return std.mem.order(u8, a, b) == .lt;
}

fn listingHashes(io: std.Io, gpa: Allocator, dir_arg: []const u8, out_arg: []const u8, out: *std.Io.Writer, err: *std.Io.Writer) !u8 {
    var arena_state = std.heap.ArenaAllocator.init(gpa);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    const cwd = std.Io.Dir.cwd();

    var dir = cwd.openDir(io, dir_arg, .{ .iterate = true }) catch {
        try err.print("ediabasd-run: no such folder: {s}\n", .{dir_arg});
        try err.flush();
        return exit_error;
    };
    defer dir.close(io);
    const dir_path = try dir.realPathFileAlloc(io, ".", arena);
    // --out as an absolute path: its folder resolved, its name kept.
    const out_dir_path = cwd.realPathFileAlloc(io, std.fs.path.dirname(out_arg) orelse ".", arena) catch {
        try err.print("ediabasd-run: no folder for --out: {s}\n", .{out_arg});
        try err.flush();
        return exit_error;
    };
    const out_path = try std.fs.path.join(arena, &.{ out_dir_path, std.fs.path.basename(out_arg) });
    if (std.mem.eql(u8, out_dir_path, dir_path) or
        (std.mem.startsWith(u8, out_dir_path, dir_path) and out_dir_path.len > dir_path.len and out_dir_path[dir_path.len] == '/'))
    {
        try err.print("ediabasd-run: --out must not be inside the folder it reads: {s}\n", .{out_path});
        try err.flush();
        return exit_usage;
    }

    var names: std.ArrayList([]const u8) = .empty;
    var it = dir.iterate();
    while (try it.next(io)) |entry| {
        if (!isSgbdName(entry.name)) continue;
        const regular = switch (entry.kind) {
            .file => true,
            .sym_link, .unknown => (dir.statFile(io, entry.name, .{}) catch continue).kind == .file,
            else => false,
        };
        if (regular) try names.append(arena, try arena.dupe(u8, entry.name));
    }
    // Path.GetFileName with StringComparer.Ordinal: UTF-16 code units, the same order as UTF-8
    // bytes for names without characters beyond U+FFFF.
    std.mem.sort([]const u8, names.items, {}, byName);

    var text: std.ArrayList(u8) = .empty;
    var errors: usize = 0;
    for (names.items) |name| {
        var file_arena = std.heap.ArenaAllocator.init(gpa);
        defer file_arena.deinit();
        const fa = file_arena.allocator();
        var diag: listing.Diagnostic = .{};
        const hash = hashOne(io, fa, dir, name, &diag) catch |e| {
            errors += 1;
            try text.print(arena, "error  {s}\n", .{name});
            try err.print("{s}: {s}\n", .{ name, reason(e, &diag) });
            continue;
        };
        try text.print(arena, "{s}  {s}\n", .{ &hash, name });
    }
    try err.flush();
    cwd.writeFile(io, .{ .sub_path = out_path, .data = text.items }) catch |e| {
        try err.print("ediabasd-run: cannot write {s}: {s}\n", .{ out_path, @errorName(e) });
        try err.flush();
        return exit_error;
    };
    try out.print("{d} files, {d} errors: {s}\n", .{ names.items.len, errors, out_path });
    try out.flush();
    return exit_ok;
}

/// The sha256 of one file's listing, streamed (a listing is never held whole).
fn hashOne(io: std.Io, arena: Allocator, dir: std.Io.Dir, name: []const u8, diag: *listing.Diagnostic) ![64]u8 {
    const data = dir.readFileAlloc(io, name, arena, .limited(max_file_bytes + 1)) catch |e| switch (e) {
        error.StreamTooLong => {
            diag.message = try std.fmt.allocPrint(arena, "the file is larger than {d} bytes", .{max_file_bytes});
            return error.NotSgbd;
        },
        else => return e,
    };
    var buf: [64 * 1024]u8 = undefined;
    var hashing: std.Io.Writer.Hashing(std.crypto.hash.sha2.Sha256) = .init(&buf);
    try listOne(&hashing.writer, arena, data, diag);
    try hashing.writer.flush();
    return std.fmt.bytesToHex(hashing.hasher.finalResult(), .lower);
}

// ---- tests: the built executable, run as a child process ------------------------------------

const testing = std.testing;

/// Upstream's five test SGBDs, the files dev/golden/bestdis-listings.json holds.
const upstream_five = [_][]const u8{ "base1.prg", "base2.prg", "cmd_ident.grp", "cmd_test1.prg", "cmd_test2.prg" };

const Cli = struct {
    tmp: testing.TmpDir,
    arena: std.heap.ArenaAllocator,
    root: []const u8,

    fn init() !*Cli {
        const c = try testing.allocator.create(Cli);
        errdefer testing.allocator.destroy(c);
        c.tmp = testing.tmpDir(.{});
        c.arena = std.heap.ArenaAllocator.init(testing.allocator);
        c.root = try c.tmp.dir.realPathFileAlloc(testing.io, ".", c.arena.allocator());
        return c;
    }

    fn deinit(c: *Cli) void {
        c.tmp.cleanup();
        c.arena.deinit();
        testing.allocator.destroy(c);
    }

    const Result = struct { code: u8, stdout: []const u8, stderr: []const u8 };

    fn run(c: *Cli, args: []const []const u8) !Result {
        const a = c.arena.allocator();
        const exe = try std.Io.Dir.cwd().realPathFileAlloc(testing.io, @import("cli_options").exe_path, a);
        const argv = try std.mem.concat(a, []const u8, &.{ &.{exe}, args });
        const r = try std.process.run(a, testing.io, .{ .argv = argv, .cwd = .{ .path = c.root } });
        const code = switch (r.term) {
            .exited => |n| n,
            else => return error.NotExited,
        };
        return .{ .code = code, .stdout = r.stdout, .stderr = r.stderr };
    }

    /// Copies upstream's five test SGBDs into `sub` (created) under the temp folder.
    fn copyUpstreamFive(c: *Cli, sub: []const u8) !void {
        var src = try ediabasd.testing.ecu.openTestEcu(testing.io);
        defer src.close(testing.io);
        try c.tmp.dir.createDirPath(testing.io, sub);
        var dst = try c.tmp.dir.openDir(testing.io, sub, .{});
        defer dst.close(testing.io);
        for (upstream_five) |name| try src.copyFile(name, dst, name, testing.io, .{});
    }
};

test "ediabasd-run listing-hashes on upstream's folder writes the golden hashes, sorted" {
    const c = try Cli.init();
    defer c.deinit();
    const a = c.arena.allocator();
    try c.copyUpstreamFive("ecu");
    // Not an SGBD by its extension: left out.
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "ecu/notes.txt", .data = "x" });

    const entries = try ediabasd.dev.listing.golden(a);
    var expected: std.ArrayList(u8) = .empty;
    for (entries, 0..) |e, i| {
        if (i > 0) try testing.expect(std.mem.order(u8, entries[i - 1].file, e.file) == .lt);
        try expected.print(a, "{s}  {s}\n", .{ e.sha256, e.file });
    }

    const r = try c.run(&.{ "listing-hashes", "ecu", "--out", "hashes.txt" });
    try testing.expectEqual(@as(u8, 0), r.code);
    try testing.expectEqualStrings("", r.stderr);
    const out_path = try std.fs.path.join(a, &.{ c.root, "hashes.txt" });
    try testing.expectEqualStrings(try std.fmt.allocPrint(a, "5 files, 0 errors: {s}\n", .{out_path}), r.stdout);
    const text = try c.tmp.dir.readFileAlloc(testing.io, "hashes.txt", a, .unlimited);
    try testing.expectEqualStrings(expected.items, text);
}

test "ediabasd-run listing-hashes gives a refused file an error line, its reason on stderr" {
    const c = try Cli.init();
    defer c.deinit();
    const a = c.arena.allocator();
    try c.copyUpstreamFive("ecu");
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "ecu/B_SHORT.PRG", .data = "too short" });
    const r = try c.run(&.{ "listing-hashes", "ecu", "--out", "hashes.txt" });
    try testing.expectEqual(@as(u8, 0), r.code);
    try testing.expect(std.mem.startsWith(u8, r.stderr, "B_SHORT.PRG: "));
    const text = try c.tmp.dir.readFileAlloc(testing.io, "hashes.txt", a, .unlimited);
    // Ordinal: upper case before lower case.
    try testing.expect(std.mem.startsWith(u8, text, "error  B_SHORT.PRG\n"));
    try testing.expectEqual(6, std.mem.count(u8, text, "\n"));
}

test "ediabasd-run listing writes one listing to stdout, and a refused file is exit 1 with nothing on stdout" {
    const c = try Cli.init();
    defer c.deinit();
    const a = c.arena.allocator();
    try c.copyUpstreamFive("ecu");
    const entries = try ediabasd.dev.listing.golden(a);
    const r = try c.run(&.{ "listing", "ecu/cmd_test1.prg" });
    try testing.expectEqual(@as(u8, 0), r.code);
    for (entries) |e| {
        if (std.mem.eql(u8, e.file, "cmd_test1.prg")) {
            try testing.expectEqual(e.bytes, r.stdout.len);
            try testing.expectEqualStrings(e.sha256, &ediabasd.dev.listing.sha256Hex(r.stdout));
        }
    }
    try c.tmp.dir.writeFile(testing.io, .{ .sub_path = "short.prg", .data = "too short" });
    const bad = try c.run(&.{ "listing", "short.prg" });
    try testing.expectEqual(@as(u8, 1), bad.code);
    try testing.expectEqualStrings("", bad.stdout);
    try testing.expect(std.mem.startsWith(u8, bad.stderr, "ediabasd-run: short.prg: "));
    const missing = try c.run(&.{ "listing", "nope.prg" });
    try testing.expectEqual(@as(u8, 1), missing.code);
}

test "ediabasd-run with no command, or an unknown one, is exit 2 with usage on stderr" {
    const c = try Cli.init();
    defer c.deinit();
    for ([_][]const []const u8{
        &.{},
        &.{"frobnicate"},
        &.{"listing"},
        &.{ "listing", "a", "b" },
        &.{ "listing-hashes", "dir" },
        &.{ "listing-hashes", "--out", "x" },
        &.{ "listing-hashes", "dir", "--out" },
        &.{ "listing-hashes", "dir", "other", "--out", "x" },
    }) |args| {
        const r = try c.run(args);
        try testing.expectEqual(@as(u8, 2), r.code);
        try testing.expectEqualStrings("", r.stdout);
        try testing.expect(std.mem.indexOf(u8, r.stderr, "usage: ediabasd-run listing FILE") != null);
    }
}

test "ediabasd-run listing-hashes refuses an --out inside the folder it reads" {
    const c = try Cli.init();
    defer c.deinit();
    try c.tmp.dir.createDirPath(testing.io, "ecu");
    const r = try c.run(&.{ "listing-hashes", "ecu", "--out", "ecu/hashes.txt" });
    try testing.expectEqual(@as(u8, 2), r.code);
    try testing.expect(std.mem.indexOf(u8, r.stderr, "--out must not be inside the folder it reads") != null);
    try testing.expectError(error.FileNotFound, c.tmp.dir.access(testing.io, "ecu/hashes.txt", .{}));
}
