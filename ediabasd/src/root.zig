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

/// The link: what an SGBD's interface opcodes say to the cable, ported from EdiabasLib's
/// EdInterfaceObd. Reached only from tests (and, later, the dev runner); with the recording
/// opener under testing/, the only code that names libkline's session.
pub const link = struct {
    pub const obd = @import("link/obd.zig");
    pub const params = @import("link/params.zig");
};

/// Developer tools, reached only from tests and the dev runner (src/dev/run_main.zig).
pub const dev = struct {
    pub const listing = @import("dev/listing.zig");
};

/// Test helpers: the writers of test SGBD files (for tests and src/testing/fixtures.zig), the
/// coverage record model the golden files are read with, the opener of upstream's test SGBDs,
/// the reader of the link's golden files, and the only opener of a recording in place of the
/// cable.
pub const testing = struct {
    pub const best_asm = @import("testing/best_asm.zig");
    pub const coverage_model = @import("testing/coverage_model.zig");
    pub const ecu = @import("testing/ecu.zig");
    pub const link_cases = @import("testing/link_cases.zig");
    pub const replay = @import("testing/replay.zig");
    pub const sgbd_builder = @import("testing/sgbd_builder.zig");
    pub const trace_follow = @import("testing/trace_follow.zig");
};

const std = @import("std");

test {
    std.testing.refAllDecls(@This());
    std.testing.refAllDecls(testing);
    std.testing.refAllDecls(interp);
    std.testing.refAllDecls(link);
    std.testing.refAllDecls(dev);
}

// The structure tests: the roadmap's anti-goals, tested. No Zig engine code can open a real
// device; a recording is opened in place of the cable only by the opener under testing/; and
// nothing the installed ediabasd is built from reaches the link, the interpreter, the dev tools or
// that opener.
//
// Each walks the real tree (src/ and the package around it), never a list of files, and fails on
// a file it cannot read, a symbolic link, or anything that is neither a file nor a folder. The
// words they look for are built from pieces, so that this file does not hold them itself. What a
// scan of the source cannot see (a name built at compile time, say) is caught for the installed
// executable by the symbol check in src/main.zig's tests; what neither can see is said in the
// test's comment.

/// A file under src/ (any kind of file: a scan of text does not care what it is), read whole.
const Source = struct {
    /// Relative to src/, with '/' between folders.
    path: []const u8,
    text: [:0]const u8,

    fn isZig(f: Source) bool {
        return std.mem.endsWith(u8, f.path, ".zig");
    }

    fn under(f: Source, folder: []const u8) bool {
        return std.mem.startsWith(u8, f.path, folder) and f.path.len > folder.len and f.path[folder.len] == '/';
    }

    fn holds(f: Source, needle: []const u8) bool {
        return std.mem.indexOf(u8, f.text, needle) != null;
    }
};

/// The engine's package folder (ediabasd/) and its src/ folder.
fn srcDir() []const u8 {
    return @import("build_options").src_dir;
}

fn packageDir() ![]const u8 {
    return std.fs.path.dirname(srcDir()) orelse error.TestUnexpectedResult;
}

/// An entry a structure test cannot look through: a symbolic link (it may lead anywhere), or a
/// device, pipe, socket or anything else that is not a file or a folder.
fn refuseKind(path: []const u8, kind: std.Io.File.Kind) !void {
    switch (kind) {
        .file, .directory => {},
        else => {
            std.debug.print("{s} is a {t}: the structure tests read only files and folders\n", .{ path, kind });
            return error.TestUnexpectedResult;
        },
    }
}

/// Every file under src/, read.
fn readSources(a: std.mem.Allocator) ![]const Source {
    const io = std.testing.io;
    var dir = try std.Io.Dir.cwd().openDir(io, srcDir(), .{ .iterate = true });
    defer dir.close(io);
    var walker = try dir.walk(a);
    defer walker.deinit();
    var files: std.ArrayList(Source) = .empty;
    while (try walker.next(io)) |entry| {
        try refuseKind(entry.path, entry.kind);
        if (entry.kind != .file) continue;
        const text = try entry.dir.readFileAllocOptions(io, entry.basename, a, .unlimited, .of(u8), 0);
        const path = try a.dupe(u8, entry.path);
        std.mem.replaceScalar(u8, path, std.fs.path.sep, '/');
        try files.append(a, .{ .path = path, .text = text });
    }
    // The scan saw this folder (main.zig, root.zig, health.zig and the rest).
    if (files.items.len < 40) return error.TestUnexpectedResult;
    return files.items;
}

/// Every .zig file of the package outside src/ (build.zig), read. Its caches are skipped; any
/// other .zig file outside src/ fails the test, since the build could make a module of it.
fn readPackageZig(a: std.mem.Allocator) ![]const Source {
    const io = std.testing.io;
    var dir = try std.Io.Dir.cwd().openDir(io, try packageDir(), .{ .iterate = true });
    defer dir.close(io);
    var walker = try dir.walkSelectively(a);
    defer walker.deinit();
    var files: std.ArrayList(Source) = .empty;
    while (try walker.next(io)) |entry| {
        try refuseKind(entry.path, entry.kind);
        if (entry.kind == .directory) {
            const top = entry.depth() == 1;
            if (top and (std.mem.eql(u8, entry.basename, "src") or std.mem.eql(u8, entry.basename, ".zig-cache") or
                std.mem.eql(u8, entry.basename, "zig-out"))) continue;
            try walker.enter(io, entry);
            continue;
        }
        if (!std.mem.endsWith(u8, entry.basename, ".zig")) continue;
        if (!std.mem.eql(u8, entry.path, "build.zig")) {
            std.debug.print("{s}: a .zig file outside src/ other than build.zig\n", .{entry.path});
            return error.TestUnexpectedResult;
        }
        const text = try entry.dir.readFileAllocOptions(io, entry.basename, a, .unlimited, .of(u8), 0);
        try files.append(a, .{ .path = try a.dupe(u8, entry.path), .text = text });
    }
    if (files.items.len != 1) return error.TestUnexpectedResult;
    return files.items;
}

fn tokensOf(a: std.mem.Allocator, text: [:0]const u8) ![]const std.zig.Token {
    var t = std.zig.Tokenizer.init(text);
    var list: std.ArrayList(std.zig.Token) = .empty;
    while (true) {
        const tok = t.next();
        if (tok.tag == .eof) break;
        try list.append(a, tok);
    }
    return list.items;
}

fn tokenText(text: []const u8, tok: std.zig.Token) []const u8 {
    return text[tok.loc.start..tok.loc.end];
}

/// An identifier's name: `@"x"` is `x`.
fn identName(raw: []const u8) []const u8 {
    if (raw.len >= 3 and raw[0] == '@' and raw[1] == '"') return raw[2 .. raw.len - 1];
    return raw;
}

/// A string literal's contents (the imports and paths these tests read have no escapes; one that
/// does fails the test).
fn literal(a: std.mem.Allocator, raw: []const u8) ![]const u8 {
    return std.zig.string_literal.parseAlloc(a, raw) catch error.TestUnexpectedResult;
}

/// What a source file imports: the files (resolved, relative to src/) and, per module, the
/// members it names. A module import is followed only as `const n = @import("m");` with every
/// later `n` written `n.member`, or as `@import("m").member`: anything else (an alias of the
/// module, passing it on, an import that is not a string) fails the test, which then could not
/// tell what the file reaches.
const Imports = struct {
    files: []const []const u8,
    modules: []const struct { name: []const u8, members: []const []const u8 },

    fn members(self: Imports, module: []const u8) []const []const u8 {
        for (self.modules) |m| if (std.mem.eql(u8, m.name, module)) return m.members;
        return &.{};
    }
};

/// The module names a source file may import. Any other is one these tests cannot see into.
const known_modules = [_][]const u8{ "std", "builtin", "kline", "ediabasd", "build_options", "cli_options" };

fn importsOf(a: std.mem.Allocator, f: Source) !Imports {
    const toks = try tokensOf(a, f.text);
    var files: std.ArrayList([]const u8) = .empty;
    var mods: std.ArrayList(@typeInfo(@FieldType(Imports, "modules")).pointer.child) = .empty;
    const here = std.fs.path.dirnamePosix(f.path) orelse "";
    for (toks, 0..) |tok, i| {
        if (tok.tag != .builtin or !std.mem.eql(u8, tokenText(f.text, tok), "@" ++ "import")) continue;
        if (i + 3 >= toks.len or toks[i + 1].tag != .l_paren or toks[i + 2].tag != .string_literal or toks[i + 3].tag != .r_paren) {
            std.debug.print("{s}: an import this test cannot read\n", .{f.path});
            return error.TestUnexpectedResult;
        }
        const target = try literal(a, tokenText(f.text, toks[i + 2]));
        if (std.mem.endsWith(u8, target, ".zig") or std.mem.endsWith(u8, target, ".zon")) {
            const resolved = try std.fs.path.resolvePosix(a, &.{ here, target });
            if (std.mem.startsWith(u8, resolved, "..") or std.fs.path.isAbsolutePosix(resolved)) {
                std.debug.print("{s}: imports {s}, outside src/\n", .{ f.path, target });
                return error.TestUnexpectedResult;
            }
            try files.append(a, resolved);
            continue;
        }
        for (known_modules) |m| {
            if (std.mem.eql(u8, m, target)) break;
        } else {
            std.debug.print("{s}: imports the module \"{s}\", which these tests do not know\n", .{ f.path, target });
            return error.TestUnexpectedResult;
        }
        var members: std.ArrayList([]const u8) = .empty;
        if (i + 5 < toks.len and toks[i + 4].tag == .period and toks[i + 5].tag == .identifier) {
            // @import("m").member
            try members.append(a, identName(tokenText(f.text, toks[i + 5])));
        } else if (i >= 3 and toks[i - 1].tag == .equal and toks[i - 2].tag == .identifier and
            (toks[i - 3].tag == .keyword_const or toks[i - 3].tag == .keyword_var) and
            i + 4 < toks.len and toks[i + 4].tag == .semicolon)
        {
            // const n = @import("m"); then every n is n.member.
            const binding = identName(tokenText(f.text, toks[i - 2]));
            for (toks, 0..) |t, j| {
                if (j == i - 2 or t.tag != .identifier or !std.mem.eql(u8, identName(tokenText(f.text, t)), binding)) continue;
                if (j + 2 >= toks.len or toks[j + 1].tag != .period or toks[j + 2].tag != .identifier) {
                    std.debug.print("{s}: {s} (the module \"{s}\") is used other than as {s}.member\n", .{ f.path, binding, target, binding });
                    return error.TestUnexpectedResult;
                }
                try members.append(a, identName(tokenText(f.text, toks[j + 2])));
            }
        } else {
            std.debug.print("{s}: the module \"{s}\" is imported in a way this test cannot follow\n", .{ f.path, target });
            return error.TestUnexpectedResult;
        }
        try mods.append(a, .{ .name = target, .members = members.items });
    }
    return .{ .files = files.items, .modules = mods.items };
}

fn named(list: []const []const u8, name: []const u8) bool {
    for (list) |n| if (std.mem.eql(u8, n, name)) return true;
    return false;
}

/// The parts of libkline that open the cable, open or write a recording, and its raw system calls
/// and pty helpers.
const cable_parts = [_][]const u8{ "port", "session", "Port", "Session", "recording", "sys", "testing" };

/// The files that may name `cable_parts`: the link, and the recording opener under testing/.
fn mayNameCable(f: Source) bool {
    return f.under("link") or std.mem.eql(u8, f.path, "testing/" ++ "re" ++ "play.zig");
}

test "D1: only src/link/ and src/testing/replay.zig name the parts of libkline that open the cable" {
    // Catches, outside those files: libkline's module name, a period and one of the parts, written
    // out (in code or a comment), the libkline module imported under another name and used as `k.Session`, the
    // module passed on or aliased (refused: the test could not follow it), a module these tests
    // do not know (refused), and an import through a path that leaves src/. Cannot see: a member
    // named at compile time (`@field(k, "Ses" ++ "sion")`), or libkline's session reached through
    // a public type of the link (`*Session` in obd.OpenResult): the installed executable is held
    // to neither by the symbol check in src/main.zig; code in tests and the dev tools is not.
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var named_in_link: usize = 0;
    var found: usize = 0;
    for (try readSources(a)) |f| {
        if (!f.isZig()) continue;
        const kline_members = (try importsOf(a, f)).members("kline");
        for (cable_parts) |part| {
            const needle = try std.mem.concat(a, u8, &.{ "kl" ++ "ine.", part });
            const names = f.holds(needle) or named(kline_members, part);
            if (!names) continue;
            if (mayNameCable(f)) {
                named_in_link += 1;
            } else {
                found += 1;
                std.debug.print("{s} names libkline's {s}\n", .{ f.path, part });
            }
        }
    }
    try std.testing.expectEqual(0, found);
    // The scan sees what it looks for: link/obd.zig and testing/replay.zig name the session.
    try std.testing.expect(named_in_link >= 2);
}

test "no source file names libkline's device open" {
    // Catches libkline's device open (both of its functions), the port's own open, and every C
    // entry point of libkline that opens anything (the needles below), anywhere under src/ and in
    // build.zig,
    // whatever the file. In the files that may name the session (link/, testing/replay.zig) no
    // name can be built at compile time either: they use no reflection builtin. Cannot see: a
    // name built at compile time elsewhere and applied to a type reached through the link; the
    // symbol check in src/main.zig holds the installed executable to it.
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const needles = [_][]const u8{ "open" ++ "Device", "Port" ++ ".open", "kline" ++ "_open" };
    const reflection = [_][]const u8{ "@" ++ "field(", "@" ++ "typeInfo(", "@" ++ "hasDecl(", "@" ++ "hasField(", "std" ++ ".meta." };
    var scanned: usize = 0;
    var found: usize = 0;
    for ([_][]const Source{ try readSources(a), try readPackageZig(a) }) |files| {
        for (files) |f| {
            scanned += 1;
            for (needles) |n| if (f.holds(n)) {
                found += 1;
                std.debug.print("{s} names {s}\n", .{ f.path, n });
            };
            if (f.isZig() and mayNameCable(f)) for (reflection) |n| if (f.holds(n)) {
                found += 1;
                std.debug.print("{s} may name libkline's session and uses {s}\n", .{ f.path, n });
            };
        }
    }
    try std.testing.expectEqual(0, found);
    try std.testing.expect(scanned >= 41);
}

test "the replay open is named only in src/testing/replay.zig" {
    // Catches libkline's replay open (both of its functions) anywhere else under src/ or in
    // build.zig (libkline's C entry point for it is the test above's). Cannot see a name built at compile
    // time (see the test above).
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const needle = "open" ++ "Re" ++ "play";
    var in_replay: usize = 0;
    var found: usize = 0;
    for ([_][]const Source{ try readSources(a), try readPackageZig(a) }) |files| {
        for (files) |f| {
            if (!f.holds(needle)) continue;
            if (std.mem.eql(u8, f.path, "testing/" ++ "re" ++ "play.zig")) {
                in_replay += 1;
            } else {
                found += 1;
                std.debug.print("{s} names {s}\n", .{ f.path, needle });
            }
        }
    }
    try std.testing.expectEqual(0, found);
    try std.testing.expectEqual(1, in_replay);
}

/// The folders the installed front reaches nothing of.
const not_installed = [_][]const u8{ "link", "interp", "dev", "testing" };

/// The test helpers under testing/ that front files import for their own tests: the SGBD
/// builder (front.zig, describe.zig) and the opener of upstream's test SGBDs (describe.zig).
const front_test_helpers = [_][]const u8{ "testing/sgbd_builder.zig", "testing/ecu.zig" };

fn inNotInstalled(path: []const u8) bool {
    for (not_installed) |d| {
        if (std.mem.startsWith(u8, path, d) and path.len > d.len and path[d.len] == '/') return true;
    }
    return false;
}

/// root.zig's file declarations, `pub const name = @import("path");`, by name; a namespace
/// (`pub const name = struct {`) maps to its name and "/".
fn rootDecls(a: std.mem.Allocator, root: Source) !std.StringHashMapUnmanaged([]const u8) {
    const toks = try tokensOf(a, root.text);
    var decls: std.StringHashMapUnmanaged([]const u8) = .empty;
    var depth: usize = 0;
    for (toks, 0..) |tok, i| {
        switch (tok.tag) {
            .l_brace => depth += 1,
            .r_brace => depth -|= 1,
            else => {},
        }
        if (depth != 0 or tok.tag != .keyword_pub or i + 4 >= toks.len) continue;
        if (toks[i + 1].tag != .keyword_const or toks[i + 2].tag != .identifier or toks[i + 3].tag != .equal) continue;
        const name = identName(tokenText(root.text, toks[i + 2]));
        if (toks[i + 4].tag == .keyword_struct) {
            try decls.put(a, name, try std.mem.concat(a, u8, &.{ name, "/" }));
        } else if (toks[i + 4].tag == .builtin and i + 6 < toks.len and toks[i + 6].tag == .string_literal) {
            try decls.put(a, name, try literal(a, tokenText(root.text, toks[i + 6])));
        }
    }
    return decls;
}

fn sourceAt(files: []const Source, path: []const u8) ?Source {
    for (files) |f| if (std.mem.eql(u8, f.path, path)) return f;
    return null;
}

test "front.zig, main.zig, stdio.zig and health.zig name nothing of link, interp or dev, and of testing only sgbd_builder" {
    // Catches, in the four files: an import by path of anything under link/, interp/, dev/ or
    // testing/ (but testing/sgbd_builder.zig), `ediabasd.link` and the like through the engine
    // module (under any name it is bound to), and an import these tests cannot follow. Then, more
    // than the four: every file the installed front reaches from main.zig, by path or through the
    // engine module, transitively, is held to the same (the test helpers front.zig and
    // describe.zig import for their own tests, sgbd_builder.zig and ecu.zig, are followed too).
    // Cannot see: an import made only in a test is followed though the executable never holds it
    // (a false alarm, not a miss); a file wired into the executable by build.zig without an import
    // (the build.zig test below); what the compiler keeps (the symbol check in src/main.zig).
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const files = try readSources(a);
    const decls = try rootDecls(a, sourceAt(files, "root.zig") orelse return error.TestUnexpectedResult);
    var found: usize = 0;
    for ([_][]const u8{ "front.zig", "main.zig", "stdio.zig", "health.zig" }) |path| {
        const imports = try importsOf(a, sourceAt(files, path) orelse return error.TestUnexpectedResult);
        for (imports.files) |target| {
            if (inNotInstalled(target) and !std.mem.eql(u8, target, front_test_helpers[0])) {
                found += 1;
                std.debug.print("{s} imports {s}\n", .{ path, target });
            }
        }
        for (imports.members("ediabasd")) |m| {
            if (named(&not_installed, m)) {
                found += 1;
                std.debug.print("{s} names ediabasd.{s}\n", .{ path, m });
            }
        }
    }
    try std.testing.expectEqual(0, found);

    // The closure from main.zig.
    var seen: std.StringHashMapUnmanaged(void) = .empty;
    var queue: std.ArrayList([]const u8) = .empty;
    try queue.append(a, "main.zig");
    try seen.put(a, "main.zig", {});
    while (queue.pop()) |path| {
        if (inNotInstalled(path) and !named(&front_test_helpers, path)) {
            found += 1;
            std.debug.print("the installed front reaches {s}\n", .{path});
            continue;
        }
        const f = sourceAt(files, path) orelse {
            std.debug.print("the installed front imports {s}, which is not a file under src/\n", .{path});
            return error.TestUnexpectedResult;
        };
        const imports = try importsOf(a, f);
        var next: std.ArrayList([]const u8) = .empty;
        try next.appendSlice(a, imports.files);
        for (imports.members("ediabasd")) |m| {
            const target = decls.get(m) orelse {
                std.debug.print("{s}: ediabasd.{s} is no declaration of root.zig\n", .{ path, m });
                return error.TestUnexpectedResult;
            };
            if (std.mem.endsWith(u8, target, "/")) {
                found += 1;
                std.debug.print("{s} names ediabasd.{s}\n", .{ path, m });
                continue;
            }
            try next.append(a, target);
        }
        for (next.items) |target| {
            if (seen.contains(target)) continue;
            try seen.put(a, target, {});
            try queue.append(a, target);
        }
    }
    try std.testing.expectEqual(0, found);
    // The closure holds what the installed front is built from.
    for ([_][]const u8{ "front.zig", "stdio.zig", "health.zig", "config.zig", "describe.zig", "latch.zig" }) |p| {
        try std.testing.expect(seen.contains(p));
    }
}

test "build.zig makes modules of main.zig, root.zig, testing/fixtures.zig and dev/run_main.zig only" {
    // Catches build.zig naming any other source file (testing/replay.zig, a file under link/, ...)
    // in a string, whole or in pieces that end in .zig or start with src: the way a module of it
    // could reach the installed executable's graph without an import the tests above would see.
    // Cannot see a path built without either.
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const build = (try readPackageZig(a))[0];
    const allowed = [_][]const u8{ "src", "src/root.zig", "src/main.zig", "src/testing/fixtures.zig", "src/dev/run_main.zig" };
    var roots: usize = 0;
    var found: usize = 0;
    for (try tokensOf(a, build.text)) |tok| {
        if (tok.tag != .string_literal) continue;
        const s = try literal(a, tokenText(build.text, tok));
        if (!std.mem.endsWith(u8, s, ".zig") and !std.mem.eql(u8, s, "src") and !std.mem.startsWith(u8, s, "src/")) continue;
        if (named(&allowed, s)) {
            roots += 1;
        } else {
            found += 1;
            std.debug.print("build.zig names \"{s}\"\n", .{s});
        }
    }
    try std.testing.expectEqual(0, found);
    try std.testing.expect(roots >= allowed.len);
}

test "outside link/, interp/, dev/ and testing/, no source file holds the word replay" {
    // Today's count is 0 (ruling P4-F8: root.zig is the one exception, and holds the word only in
    // its `testing` namespace and in these tests). Catches the word in any case, in code, strings
    // or comments, in any file under src/. Cannot see it built from pieces; a replay switch would
    // still have to reach testing/replay.zig or libkline's replay open, which the tests above
    // catch.
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const word = "re" ++ "play";
    var scanned: usize = 0;
    var found: usize = 0;
    var in_root: usize = 0;
    for (try readSources(a)) |f| {
        if (inNotInstalled(f.path)) continue;
        scanned += 1;
        const lower = try std.ascii.allocLowerString(a, f.text);
        var at: usize = 0;
        while (std.mem.indexOfPos(u8, lower, at, word)) |pos| : (at = pos + 1) {
            if (std.mem.eql(u8, f.path, "root.zig") and try inTestingOrTests(a, f.text, pos)) {
                in_root += 1;
                continue;
            }
            found += 1;
            const line = std.mem.count(u8, f.text[0..pos], "\n") + 1;
            std.debug.print("{s}:{d} holds the word\n", .{ f.path, line });
        }
    }
    try std.testing.expectEqual(0, found);
    try std.testing.expect(scanned >= 15);
    // The `testing` namespace declares the replay opener.
    try std.testing.expect(in_root >= 2);
}

/// Whether `pos` in root.zig lies in the `testing` namespace or in a test declaration.
fn inTestingOrTests(a: std.mem.Allocator, text: [:0]const u8, pos: usize) !bool {
    const toks = try tokensOf(a, text);
    for (toks, 0..) |tok, i| {
        const opens_testing = tok.tag == .keyword_const and i + 3 < toks.len and toks[i + 1].tag == .identifier and
            std.mem.eql(u8, tokenText(text, toks[i + 1]), "testing") and toks[i + 2].tag == .equal and toks[i + 3].tag == .keyword_struct;
        if (!opens_testing and tok.tag != .keyword_test) continue;
        // The block that follows: from its opening brace to the matching one.
        var j = i + 1;
        while (j < toks.len and toks[j].tag != .l_brace) j += 1;
        if (j == toks.len) return false;
        const start = tok.loc.start;
        var depth: usize = 0;
        while (j < toks.len) : (j += 1) {
            switch (toks[j].tag) {
                .l_brace => depth += 1,
                .r_brace => {
                    depth -= 1;
                    if (depth == 0) break;
                },
                else => {},
            }
        }
        if (j == toks.len) return false;
        if (pos >= start and pos < toks[j].loc.end) return true;
    }
    return false;
}
